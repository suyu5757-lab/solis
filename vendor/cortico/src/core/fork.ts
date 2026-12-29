import type { ContextEvidenceInspection, GenerationEvidenceEnvelope, Logger, ModelSpec, SourceExposureRef, ToolCallContext, ToolDef, ToolOutcome } from './types.ts';
import type { SessionHandle } from './sessions.ts';
import { inputItem, message, functionResult, responseRecords, type ContextRecord } from '../protocol/open-responses/context.ts';
import { responseRequest, textOf } from '../protocol/open-responses/context-helpers.ts';
import { ResponseAccumulator } from '../protocol/open-responses/stream.ts';
import { GenerationError, type ProviderAttempt, type ResponseClient } from './generation.ts';
import { SessionGenerationScope } from './generation-scope.ts';
import { combineEvidenceStates, digestText, inspectRequestEvidence, joinAttemptId, joinResponseAttempt, requestSourcesCurrent, responseIdentityComplete, responseToolOutputs, trustedToolSchema, verifyToolTextOrigins, type SourceDependencyVerifier, type ToolTextTrust } from './evidence.ts';
import {
  NOT_EXECUTED_BARRIER,
  NOT_EXECUTED_INCOMPLETE,
  NOT_EXECUTED_THREAD_ENDED,
  forkUnknownTool,
  toolFailed,
} from './markers.ts';

export interface ForkLoopOptions {
  id: string;
  sessionId?: string;
  llm: ResponseClient;
  spec: ModelSpec;
  messages: ContextRecord[];
  tools: ToolDef[];
  maxRounds: number;
  softRounds?: number;
  log: Logger;
  stopWhen?: () => boolean;
  wrapUpHint?: string;
  capNote?: string;
  nudge?: { when: (lastContent: string) => boolean; message: string };
  track?: SessionHandle;
  generation?: SessionGenerationScope;
  shutdown?: AbortSignal;
  observeMessages?: (messages: ContextRecord[]) => void;
  recordGenerationEvidence?: (envelope: GenerationEvidenceEnvelope) => void;
  inheritedGenerationEvidence?: readonly GenerationEvidenceEnvelope[];
  validateEvidenceForRequest?: (sources: readonly SourceExposureRef[], inspection?: ContextEvidenceInspection) => boolean;
  toolOwner?: (name: string) => string | undefined;
  toolTextTrust?: ToolTextTrust;
  requireCompleteEvidence?: boolean;
  trustedToolSchemaDigests?: readonly string[];
  verifyDependency?: SourceDependencyVerifier;
}

function linkForkAttempts(sent: GenerationEvidenceEnvelope[], attempts: readonly ProviderAttempt[], record: ForkLoopOptions['recordGenerationEvidence']): void {
  for (const envelope of sent) {
    if (!envelope.providerAttemptId) {
      envelope.responseJoinState = 'missing';
      envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'missing');
      continue;
    }
    if (sent.filter(candidate => candidate.providerAttemptId === envelope.providerAttemptId).length > 1) {
      envelope.responseJoinState = 'ambiguous';
      envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'ambiguous');
    }
    else {
      const joined = joinAttemptId(envelope.providerAttemptId, attempts);
      if (joined.status !== 'matched') {
        envelope.responseJoinState = joined.status;
        envelope.mappingState = combineEvidenceStates(envelope.mappingState, joined.status);
      }
      else {
        envelope.providerGenerationId = joined.attempt.generationId;
        envelope.responseId = joined.attempt.responseId;
        envelope.responseJoinState = joined.attempt.responseId
          ? joinResponseAttempt(joined.attempt.responseId, attempts).status
          : 'missing';
        if (envelope.responseJoinState === 'missing' || envelope.responseJoinState === 'ambiguous') {
          envelope.mappingState = combineEvidenceStates(envelope.mappingState, envelope.responseJoinState);
        }
      }
    }
    record?.(envelope);
  }
}

function forkResponseEvidence(
  responseId: string,
  attempts: readonly ProviderAttempt[],
  toolCalls: readonly { toolCallId: string; outputDigest: string }[],
  sent: GenerationEvidenceEnvelope[],
  sessionId: string,
  token: string,
  record: ForkLoopOptions['recordGenerationEvidence'],
): GenerationEvidenceEnvelope {
  linkForkAttempts(sent, attempts, record);
  const join = joinResponseAttempt(responseId, attempts);
  if (join.status === 'matched') {
    const matches = sent.filter(envelope => envelope.providerAttemptId === join.attempt.id);
    const attemptIdJoin = joinAttemptId(join.attempt.id, attempts);
    if (matches.length === 1 && attemptIdJoin.status === 'matched') {
      const envelope = matches[0];
      envelope.providerGenerationId = join.attempt.generationId;
      envelope.providerAttemptId = join.attempt.id;
      envelope.responseId = responseId;
      envelope.responseJoinState = 'matched';
      envelope.outputToolCalls = responseToolOutputs(toolCalls, responseId);
      if (envelope.outputToolCalls.some(output => output.joinState !== 'matched')) {
        envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'ambiguous');
      }
      record?.(envelope);
      return envelope;
    }
    const envelope: GenerationEvidenceEnvelope = {
      id: crypto.randomUUID(), sessionId, sessionGenerationToken: token,
      providerGenerationId: attemptIdJoin.status === 'matched' ? join.attempt.generationId : null,
      providerAttemptId: attemptIdJoin.status === 'matched' ? join.attempt.id : null, responseId,
      responseJoinState: attemptIdJoin.status === 'matched' ? 'matched' : 'ambiguous',
      requestState: 'unobserved', exposedSources: [],
      mappingState: attemptIdJoin.status === 'matched' ? 'missing' : 'ambiguous',
      actualEvidenceUsed: 'unknown',
      outputToolCalls: toolCalls.map(output => ({ ...output, responseId, joinState: attemptIdJoin.status === 'matched' ? 'matched' : 'ambiguous' })),
      items: [], serializedBodyDigest: '',
    };
    record?.(envelope);
    return envelope;
  }
  const envelope: GenerationEvidenceEnvelope = {
    id: crypto.randomUUID(), sessionId, sessionGenerationToken: token,
    providerGenerationId: null, providerAttemptId: null, responseId, responseJoinState: join.status,
    requestState: 'unobserved', exposedSources: [],
    mappingState: combineEvidenceStates('missing', join.status === 'ambiguous' ? 'ambiguous' : 'missing'),
    actualEvidenceUsed: 'unknown',
    outputToolCalls: toolCalls.map(output => ({ ...output, responseId, joinState: join.status })),
    items: [], serializedBodyDigest: '',
  };
  record?.(envelope);
  return envelope;
}

/** The caller hands the fork a client already bound to one provider instance; the Item sequence is retained across tool rounds. */
export async function runForkLoop(opts: ForkLoopOptions): Promise<string> {
  const { id, llm, spec, maxRounds, log } = opts;
  const tools = opts.requireCompleteEvidence ? opts.tools.flatMap(tool => {
    try {
      const candidate = { ...tool, parameters: structuredClone(tool.parameters) };
      return trustedToolSchema(candidate, opts.trustedToolSchemaDigests ?? []) ? [candidate] : [];
    } catch { return []; }
  }) : opts.tools;
  const generation = opts.generation ?? new SessionGenerationScope(opts.sessionId ?? id, id);
  const lease = generation.lease();
  const active = (): boolean => generation.isCurrent(lease.token) && !opts.shutdown?.aborted;
  const messages = [...opts.messages];
  const evidenceById = new Map<string, GenerationEvidenceEnvelope>(
    (opts.inheritedGenerationEvidence ?? []).map(envelope => [envelope.id, structuredClone(envelope)]),
  );
  const recordEvidence = (envelope: GenerationEvidenceEnvelope): void => {
    evidenceById.delete(envelope.id);
    evidenceById.set(envelope.id, structuredClone(envelope));
    while (evidenceById.size > 200) evidenceById.delete(evidenceById.keys().next().value as string);
    opts.recordGenerationEvidence?.(envelope);
  };
  const observed = [...messages];
  const generationStart = messages.length;
  opts.observeMessages?.(observed);
  const ctx: ToolCallContext = {
    role: id,
    log,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    generationToken: lease.token,
    generationSignal: lease.signal,
    ...(opts.shutdown ? { shutdownSignal: opts.shutdown } : {}),
    ...(opts.shutdown ? { signal: opts.shutdown } : {}),
  };
  const schemas = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const wrapUpAt = Math.min(Math.max(1, opts.softRounds ?? maxRounds - 1), Math.max(1, maxRounds - 1));
  const wrapUpHint = opts.wrapUpHint ?? 'Wrap up: give your conclusion next round, no more tool calls.';
  let lastContent = '';
  let sourceInvalidated = false;
  let responseUnresolved = false;
  const clearGenerated = (): void => {
    messages.splice(generationStart, messages.length - generationStart);
    observed.splice(generationStart, observed.length - generationStart);
    lastContent = '';
  };
  const removeInvalidationListener = generation.onInvalidate(invalidated => {
    if (invalidated.token !== lease.token) return;
    clearGenerated();
  });
  const runRound = async (round: number): Promise<'done' | 'continue'> => {
    if (!active()) return 'done';
    let draft = new ResponseAccumulator();
    const settledLength = observed.length;
    const requestContext = [...messages];
    const sentRequests: GenerationEvidenceEnvelope[] = [];
    const outputActive = (): boolean => {
      if (!active()) return false;
      if (!opts.requireCompleteEvidence) return true;
      if (!sourceInvalidated && requestSourcesCurrent(sentRequests, opts.validateEvidenceForRequest)) return true;
      sourceInvalidated = true;
      clearGenerated();
      return false;
    };
    const discardInvalidSource = (attempts?: readonly ProviderAttempt[]): void => {
      sourceInvalidated = true;
      clearGenerated();
      if (attempts) {
        linkForkAttempts(sentRequests, attempts, recordEvidence);
        opts.track?.recordAttempts(attempts, undefined, { outcome: 'discarded' });
      }
      for (const envelope of sentRequests) {
        envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'stale');
        recordEvidence(envelope);
      }
    };
    const sessionId = opts.sessionId ?? id;
    let generated;
    try {
      const signals = [opts.shutdown, lease.signal].filter((signal): signal is AbortSignal => signal !== undefined);
      const providerRequest = responseRequest(spec, requestContext, schemas);
      const request = llm.respond(providerRequest, {
        role: id, sessionId: opts.track?.id, context: messages, nativeSpec: spec,
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
        onRequestReady: (info) => {
          const inspection = inspectRequestEvidence(info.request, requestContext, info.body, [...evidenceById.values()], opts.verifyDependency,
            opts.requireCompleteEvidence ? opts.trustedToolSchemaDigests ?? [] : undefined, sessionId);
          let sourceCurrent = true;
          try {
            if (inspection.exposedSources.length) {
              sourceCurrent = opts.validateEvidenceForRequest?.(inspection.exposedSources, inspection) ?? !opts.requireCompleteEvidence;
            }
          } catch { sourceCurrent = false; }
          const generationCurrent = active();
          const mappingAllowed = inspection.mappingState !== 'unverified' && inspection.mappingState !== 'ambiguous'
            && inspection.mappingState !== 'stale' && (!opts.requireCompleteEvidence || inspection.mappingState === 'complete');
          const requestBlockReason = !generationCurrent ? 'generation-invalidated' as const
            : !sourceCurrent ? 'source-invalid' as const : !mappingAllowed ? 'mapping-incomplete' as const : undefined;
          const allowed = requestBlockReason === undefined;
          const items = inspection.items.map(item => ({
            ...item,
            disposition: allowed ? item.disposition : 'unknown-derived-incomplete' as const,
            mappingState: allowed || requestBlockReason === 'mapping-incomplete' ? item.mappingState : 'stale' as const,
            exposedSources: allowed ? item.exposedSources : [],
            spans: allowed ? item.spans : item.spans.map(span => ({ ...span,
              mappingState: requestBlockReason === 'mapping-incomplete' ? span.mappingState : 'stale' as const,
              exposedSources: [], serializedRanges: [] })),
          }));
          const envelope: GenerationEvidenceEnvelope = {
            id: crypto.randomUUID(), sessionId, sessionGenerationToken: lease.token,
            providerGenerationId: info.generationId, providerAttemptId: info.attemptId, responseId: null,
            responseJoinState: 'pending', requestState: allowed ? 'sent' : 'unobserved',
            ...(requestBlockReason ? { requestBlockReason } : {}),
            exposedSources: allowed ? inspection.exposedSources : [],
            mappingState: allowed || requestBlockReason === 'mapping-incomplete' ? inspection.mappingState : combineEvidenceStates(inspection.mappingState, 'stale'),
            actualEvidenceUsed: 'unknown', outputToolCalls: [], items,
            serializedBodyDigest: inspection.serializedBodyDigest ?? digestText(JSON.stringify(info.body ?? null)),
          };
          recordEvidence(envelope);
          if (!allowed) return false;
          sentRequests.push(envelope);
          return true;
        },
        onEvent: event => {
          if (!outputActive() || opts.requireCompleteEvidence) return;
          if (event.type === 'response.created') draft = new ResponseAccumulator();
          draft.accept(event);
          const snapshot = draft.snapshot();
          if (snapshot) {
            observed.splice(settledLength, observed.length - settledLength, ...snapshot.output.map(item => ({ version: 2 as const, item, context: { responseId: snapshot.id } })));
          }
        },
      });
      generated = await generation.trackWork(lease, 'provider', true, request);
    } catch (error) {
      if (!active()) return 'done';
      if (sentRequests.length > 0 && !outputActive()) {
        discardInvalidSource(error instanceof GenerationError ? error.attempts : []);
        return 'done';
      }
      if (error instanceof GenerationError) {
        if (error.partial && !opts.requireCompleteEvidence) {
          const toolCalls = error.partial.output.filter(item => item.type === 'function_call')
            .map(item => ({ toolCallId: item.call_id, outputDigest: digestText(JSON.stringify(item)) }));
          const envelope = forkResponseEvidence(error.partial.id, error.attempts, toolCalls, sentRequests, sessionId, lease.token, recordEvidence);
          const partial = responseRecords(error.partial, error.origin, { generationEvidenceId: envelope.id });
          observed.splice(settledLength, observed.length - settledLength, ...partial);
        } else linkForkAttempts(sentRequests, error.attempts, recordEvidence);
        opts.track?.recordAttempts(error.attempts, observed);
      } else linkForkAttempts(sentRequests, [], recordEvidence);
      throw error;
    }
    if (!active()) return 'done';
    if (!outputActive()) { discardInvalidSource(generated.attempts); return 'done'; }
    const toolCalls = generated.response.output.filter(item => item.type === 'function_call')
      .map(item => ({ toolCallId: item.call_id, outputDigest: digestText(JSON.stringify(item)) }));
    const envelope = forkResponseEvidence(generated.response.id, generated.attempts, toolCalls, sentRequests, sessionId, lease.token, recordEvidence);
    if (opts.requireCompleteEvidence && (!responseIdentityComplete(envelope) || sentRequests.at(-1) !== envelope)) {
      responseUnresolved = true;
      clearGenerated();
      opts.track?.recordAttempts(generated.attempts, undefined, { outcome: 'discarded' });
      return 'done';
    }
    const output = responseRecords(generated.response, generated.origin, { generationEvidenceId: envelope.id })
      .map(entry => ({ ...entry, context: { ...entry.context, generationEvidenceItemDigest: digestText(JSON.stringify(inputItem(entry))) } }));
    envelope.outputMessageDigests = output.filter(entry => entry.item.type === 'message' && entry.item.role === 'assistant')
      .map(entry => entry.context.generationEvidenceItemDigest!);
    recordEvidence(envelope);
    messages.push(...output);
    observed.splice(settledLength, observed.length - settledLength, ...output);
    opts.track?.recordAttempts(generated.attempts, observed);
    const text = output.filter(entry => entry.item.type === 'message').map(textOf).join('');
    if (text) lastContent = text;
    const calls = generated.response.output.filter(item => item.type === 'function_call');
    if (!calls.length) return 'done';
    let barrier = false;
    for (const [index, call] of calls.entries()) {
      if (!active()) return 'done';
      if (!outputActive()) { discardInvalidSource(); return 'done'; }
      const def = tools.find(tool => tool.name === call.name);
      let out: string;
      let evidence: ToolOutcome['evidence'];
      let sourceMapSpans: ToolOutcome['sourceMapSpans'];
      let ended = false;
      if (barrier) out = NOT_EXECUTED_BARRIER;
      else if (call.status !== 'completed') { out = NOT_EXECUTED_INCOMPLETE; barrier = true; }
      else if (!def) out = forkUnknownTool(call.name);
      else {
        try {
          const args = JSON.parse(call.arguments || '{}') as Record<string, unknown>;
          if (!active()) return 'done';
          const signals = def.interruptible
            ? [opts.shutdown, lease.signal].filter((signal): signal is AbortSignal => signal !== undefined)
            : opts.shutdown ? [opts.shutdown] : [];
          const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
          const handler = Promise.resolve().then(async () => {
            if (!outputActive()) return { kind: 'skipped' as const };
            const result = await def.handler(args, { ...ctx, callId: call.call_id, signal });
            return { kind: 'result' as const, result };
          });
          const invocation = generation.trackWork(lease, 'tool', def.interruptible === true, handler);
          const settled = await invocation;
          if (!active()) return 'done';
          if (!outputActive()) { discardInvalidSource(); return 'done'; }
          if (settled.kind === 'skipped') return 'done';
          const outcome: ToolOutcome = typeof settled.result === 'string' ? { text: settled.result } : settled.result;
          out = outcome.text;
          evidence = outcome.evidence;
          sourceMapSpans = verifyToolTextOrigins(call.name, outcome.text, outcome.sourceMapSpans,
            opts.toolOwner?.(call.name) ? undefined : opts.toolTextTrust);
          ended = def.endsTurn === true;
        } catch (error) { out = toolFailed(error instanceof Error ? error.message : String(error)); }
        if (!active()) return 'done';
        if (!outputActive()) { discardInvalidSource(); return 'done'; }
        if (def.barrierAfter) barrier = true;
      }
      if (round === wrapUpAt) {
        const hint = `\n[system] ${wrapUpHint}`;
        sourceMapSpans = [...sourceMapSpans ?? [], { start: out.length, end: out.length + hint.length, digest: digestText(hint), origin: 'core-generated' }];
        out += hint;
      }
      const receipt = functionResult(call.call_id, out, {
        toolCallId: call.call_id,
        toolResponseId: generated.response.id,
        generationEvidenceId: envelope.id,
        ...(evidence?.length ? { evidence } : {}),
        ...(sourceMapSpans?.length ? { sourceMapSpans: structuredClone(sourceMapSpans) } : {}),
      });
      messages.push(receipt); observed.push(receipt);
      if (ended || opts.stopWhen?.()) {
        for (const skipped of calls.slice(index + 1)) {
          const receipt = functionResult(skipped.call_id, NOT_EXECUTED_THREAD_ENDED);
          messages.push(receipt); observed.push(receipt);
        }
        return 'done';
      }
    }
    return 'continue';
  };
  let finished = false;
  for (let round = 1; round <= maxRounds; round++) {
    if (await runRound(round) === 'done') { finished = true; break; }
  }
  if (!finished) log.warn('工具循环达到硬上限,取最后内容为结果', { maxRounds });
  if (active() && !sourceInvalidated && !responseUnresolved && opts.nudge && !opts.stopWhen?.() && opts.nudge.when(lastContent)) {
    const reminder = message('user', opts.nudge.message);
    messages.push(reminder); observed.push(reminder);
    await runRound(maxRounds);
  }
  if (!finished && opts.capNote) lastContent = lastContent ? `${lastContent}\n\n${opts.capNote}` : opts.capNote;
  const result = active() ? lastContent : '';
  removeInvalidationListener();
  if (sourceInvalidated) throw new Error('Source evidence changed after provider dispatch');
  if (responseUnresolved) throw new Error('Provider response evidence is unresolved');
  return result;
}
