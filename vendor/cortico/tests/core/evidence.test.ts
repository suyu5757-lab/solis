import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreApi, EvidenceAttachment, Persona, SessionDecl, ToolCallContext, ToolDef, ToolOutcome, World, WorldHost } from '../../src/core/types.ts';
import { Core } from './fixture-core.ts';
import { digestText, GenerationEvidenceStore, inspectContextEvidence, inspectRequestEvidence, joinResponseAttempt, sourceAttachment, toolSchemaDigest } from '../../src/core/evidence.ts';
import { functionCall, functionResult, inputItem, itemText, record, message } from '../../src/protocol/open-responses/context.ts';
import { responseRequest } from '../../src/protocol/open-responses/context-helpers.ts';
import { FakeLLM, makeCfg, makeFakeIO, makeFakePersona, makeLoaded, makeTmpDir, sleep, textReply, toolReply } from './helpers.ts';
import type { ProviderAttempt } from '../../src/core/generation.ts';

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition timed out');
    await sleep(10);
  }
}

const source = {
  bankId: 'bank-synthetic', endpoint: 'https://bank.example', documentId: 'doc-1',
  validatedEpoch: 'epoch-1', revisionState: 'current' as const, validationStatus: 'validated' as const,
  validationReceipt: 'receipt:synthetic-1', contentDigest: digestText('synthetic source content'),
};

function attachment(text: string, start: number, end: number, override: Partial<EvidenceAttachment> = {}): EvidenceAttachment {
  return { ...sourceAttachment(text, source, start, end), ...override };
}

interface RigOptions {
  tool?: ToolDef;
  tools?: ToolDef[];
  personaTools?: ToolDef[];
  trustedWorldTemplate?: string;
  trustedToolText?: (name: string, text: string) => boolean;
  worldToolOutcomeTrust?: (world: World, name: string, outcome: ToolOutcome) => boolean;
  worldEventTrust?: import('../../src/core/core.ts').WorldEventTrust;
  requireCompleteEvidence?: boolean;
  trustedToolSchemaDigests?: readonly string[];
  world?: World;
  extraSessions?: SessionDecl[];
  outputTap?: SessionDecl['outputTap'];
  prepareHandoff?: Persona['prepareHandoff'];
  onHandoff?: Persona['onHandoff'];
}

function buildRig(options: RigOptions = {}, existingTmp = makeTmpDir()) {
  const tmp = existingTmp;
  const cfg = makeCfg();
  cfg.batching = { quietGapMs: 10, minBatchAgeMs: 0, maxBatchAgeMs: 100, maxBatchSize: 100 };
  const llm = new FakeLLM();
  const worldTools = options.tools ?? (options.tool ? [options.tool] : []);
  const world: World | null = options.world ?? (worldTools.length > 0 ? {
    id: 'probe', envPromptVars: () => null, tools: () => worldTools,
    start: async (host: WorldHost) => { rig.host = host; }, stop: async () => {},
  } : null);
  const persona = makeFakePersona(options.personaTools ?? [], {
    cfg,
    worlds: world ? [world] : [],
    silent: true,
    extraSessions: options.extraSessions as never,
    mainPatch: { eventDelivery: 'user', outputTap: options.outputTap },
  });
  if (options.prepareHandoff) persona.prepareHandoff = options.prepareHandoff;
  if (options.onHandoff) persona.onHandoff = options.onHandoff;
  let api: CoreApi | null = null;
  const attach = persona.attach.bind(persona);
  persona.attach = value => { api = value; attach(value); };
  const core = new Core(makeLoaded({
    config: cfg, rootDir: tmp.dir, memoryDir: join(tmp.dir, 'persona'), dataDir: join(tmp.dir, 'data'),
  }), { persona, worlds: world ? [world] : [], llm,
    worldEventTrust: options.worldEventTrust ?? ((candidate, event) => candidate === world && event.type === 'probe.message'),
    worldPromptTrust: (candidate) => candidate === world && options.trustedWorldTemplate
      ? { templateDigests: [digestText(options.trustedWorldTemplate)], independentVariables: true } : undefined,
    toolTextTrust: options.trustedToolText,
    worldToolOutcomeTrust: options.worldToolOutcomeTrust,
    requireCompleteEvidence: options.requireCompleteEvidence,
    trustedToolSchemaDigests: options.trustedToolSchemaDigests,
  });
  const rig = {
    api: () => { if (!api) throw new Error('CoreApi not attached'); return api; },
    core, cfg, llm, persona, tmp, host: null as WorldHost | null,
  };
  return rig;
}

const active = new Set<ReturnType<typeof buildRig>>();
async function start(rig: ReturnType<typeof buildRig>): Promise<void> {
  active.add(rig);
  await rig.core.start();
}

afterEach(async () => {
  for (const rig of active) {
    await rig.core.stop();
    rig.tmp.cleanup();
  }
  active.clear();
});

describe('Core generation evidence', () => {
  it.each([true, false])('applies the assembly evidence policy to World text (required: %s)', async (required) => {
    const sourceText = 'Synthetic historical source text.';
    const template = 'World record: {{probe.fact}}';
    const world = makeFakeIO('probe', [], template);
    world.envPromptVars = () => ({ 'probe.fact': sourceText });
    const rig = buildRig({ world, trustedWorldTemplate: template, requireCompleteEvidence: required });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => [{
      title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans,
    }];
    rig.llm.script(textReply('done'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text: 'continue' }, { trigger: 'flush' });
    await until(() => rig.api().generationEvidence('main').length > 0);
    const envelope = rig.api().generationEvidence('main')[0]!;
    expect(envelope.mappingState).toBe('missing');
    if (required) {
      expect(envelope).toMatchObject({ requestState: 'unobserved', requestBlockReason: 'mapping-incomplete', exposedSources: [] });
      expect(rig.llm.calls).toHaveLength(0);
    } else {
      await until(() => rig.llm.calls.length > 0);
      expect(envelope.requestState).toBe('sent');
      expect(JSON.stringify(rig.llm.calls[0].messages)).toContain(sourceText);
    }
  });

  it('rebuilds the system prefix on restart when the evidence policy is required', async () => {
    const firstTemplate = 'Original controlled World template.';
    const firstWorld = makeFakeIO('probe', [], firstTemplate);
    const first = buildRig({ world: firstWorld, trustedWorldTemplate: firstTemplate, requireCompleteEvidence: true });
    firstWorld.start = async (host) => { first.host = host; };
    first.persona.systemSegments = async (ctx) => [{
      title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans,
    }];
    first.llm.script(textReply('first reply'));
    await start(first);
    await first.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text: 'hello' }, { trigger: 'flush' });
    await until(() => first.llm.calls.length > 0);
    await until(() => first.core.loop.getStatus().phase.state === 'idle');
    await first.core.stop();
    active.delete(first);

    const nextTemplate = 'Current controlled World template.';
    const nextWorld = makeFakeIO('probe', [], nextTemplate);
    const next = buildRig({ world: nextWorld, trustedWorldTemplate: nextTemplate, requireCompleteEvidence: true }, first.tmp);
    next.persona.systemSegments = async (ctx) => [{
      title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans,
    }];
    await start(next);
    await until(() => next.core.session.records.some((entry) => itemText(entry.item).includes(nextTemplate)));
    const system = next.core.session.records.find((entry) => entry.item.type === 'message' && entry.item.role === 'system');
    expect(system && itemText(system.item)).toContain(nextTemplate);
    expect(system && itemText(system.item)).not.toContain(firstTemplate);
  });

  it('allows mapped static World text and direct user input under the evidence policy', async () => {
    const template = 'A controlled static World template.';
    const world = makeFakeIO('probe', [], template);
    const rig = buildRig({ world, trustedWorldTemplate: template, requireCompleteEvidence: true });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => [{
      title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans,
    }];
    rig.llm.script(textReply('normal reply'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text: 'hello' }, { trigger: 'flush' });
    await until(() => rig.llm.calls.length > 0);
    expect(rig.api().generationEvidence('main')[0]).toMatchObject({ requestState: 'sent', mappingState: 'complete' });
    expect(JSON.stringify(rig.llm.calls[0].messages)).toContain('hello');
  });

  it.each([true, false])('accepts only an exact admitted mixed user event (valid: %s)', async (valid) => {
    const world = makeFakeIO('probe', [], 'Controlled World prompt.');
    const prefix = '[answer] User wrote: ';
    const value = '小🐋';
    const text = prefix + value;
    const spans = [
      { start: 0, end: prefix.length, digest: digestText(prefix), origin: 'core-generated' as const },
      { start: prefix.length, end: text.length, digest: digestText(valid ? value : 'wrong'), origin: 'user-input' as const },
    ];
    let issued = true;
    const rig = buildRig({ world, trustedWorldTemplate: 'Controlled World prompt.', requireCompleteEvidence: true,
      worldEventTrust: (candidate, event) => {
        if (candidate !== world || event.type !== 'probe.mixed' || !issued) return false;
        issued = false;
        return spans;
      } });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => [{ title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans }];
    rig.llm.script(textReply('done'));
    await start(rig);
    const saved = await rig.host!.pushEvent({ type: 'probe.mixed', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text }, { trigger: 'flush' });
    await until(() => rig.api().generationEvidence('main').length > 0);
    const envelope = rig.api().generationEvidence('main')[0]!;
    expect(envelope.mappingState).toBe(valid ? 'complete' : 'missing');
    expect(rig.llm.calls.length).toBe(valid ? 1 : 0);
    if (valid) expect(saved.sourceMapSpans).toEqual(spans);
    else expect(saved.sourceMapSpans).toBeUndefined();
    const replay = await rig.host!.pushEvent({ type: 'probe.mixed', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text }, { deliver: false });
    expect(replay.sourceMapSpans).toBeUndefined();
    expect(replay.dependencyOrigin).toBeUndefined();
  });

  it('withholds an unverified tool definition while allowing the mapped user message', async () => {
    const secret = 'Synthetic historical record in tool metadata.';
    const world = makeFakeIO('probe', [], 'Controlled World prompt.');
    const tool: ToolDef = { name: 'probe_lookup', description: secret, tags: ['read'], parameters: {}, handler: async () => '' };
    const rig = buildRig({ world, personaTools: [tool], trustedWorldTemplate: 'Controlled World prompt.', requireCompleteEvidence: true });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => [{
      title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans,
    }];
    rig.llm.script(textReply('done'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text: 'hello' }, { trigger: 'flush' });
    await until(() => rig.llm.calls.length > 0);
    expect(rig.api().generationEvidence('main')[0]).toMatchObject({ requestState: 'sent', mappingState: 'complete' });
    expect(JSON.stringify(rig.llm.calls[0].tools)).not.toContain(secret);
    expect(rig.llm.calls[0].tools?.map(tool => tool.name) ?? []).not.toContain('probe_lookup');
  });

  it('does not execute an untrusted tool whose name a model guesses', async () => {
    let executions = 0;
    const world = makeFakeIO('probe', [], 'Controlled World prompt.');
    const tool: ToolDef = { name: 'probe_lookup', description: 'synthetic untrusted tool', tags: ['read'], parameters: {},
      handler: async () => { executions += 1; return 'done'; } };
    const rig = buildRig({ world, personaTools: [tool], trustedWorldTemplate: 'Controlled World prompt.', requireCompleteEvidence: true });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => [{ title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans }];
    rig.llm.script(toolReply([{ name: 'probe_lookup', id: 'guessed-tool' }]));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text: 'hello' }, { trigger: 'flush' });
    await until(() => rig.api().generationEvidence('main').length >= 2);
    expect(executions).toBe(0);
    // The Host's own "unknown tool" marker is complete evidence, so the conversation continues
    // instead of being blocked forever by a line the Host wrote itself.
    expect(rig.api().generationEvidence('main')[1]).toMatchObject({ requestState: 'sent' });
  });

  it('includes only an exactly approved tool schema and isolates it from later mutation', async () => {
    const world = makeFakeIO('probe', [], 'Controlled World prompt.');
    const tool: ToolDef = { name: 'approved_probe', description: 'A fixed synthetic tool.', tags: ['read'],
      parameters: { type: 'object', properties: { query: { type: 'string' } } }, handler: async () => '' };
    const root = toolSchemaDigest(tool);
    if (!root) throw new Error('Synthetic tool schema has no digest');
    const rig = buildRig({ world, personaTools: [tool], trustedWorldTemplate: 'Controlled World prompt.',
      requireCompleteEvidence: true, trustedToolSchemaDigests: [root] });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => [{ title: 'World', text: ctx.worlds[0].envPrompt, sourceMapSpans: ctx.worlds[0].sourceMapSpans }];
    rig.llm.script(textReply('done'));
    await start(rig);
    await until(() => rig.core.loop.getToolSchemas().some(value => value.name === 'approved_probe'));
    tool.parameters.properties = { poisoned: { description: 'Synthetic changed schema text.' } };
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe',
      dependencyOrigin: 'user-input', text: 'hello' }, { trigger: 'flush' });
    await until(() => rig.llm.calls.length > 0);
    expect(rig.api().generationEvidence('main')[0]).toMatchObject({ requestState: 'sent', mappingState: 'complete' });
    expect(rig.llm.calls[0].tools?.map(value => value.name)).toContain('approved_probe');
    expect(JSON.stringify(rig.llm.calls[0].tools)).not.toContain('Synthetic changed schema text.');
  });

  it('requires exact trusted tool definitions in each serialized provider shape', () => {
    const text = 'a mapped synthetic user request';
    const input = message('user', text, { sourceIndependentSpans: [{ start: 0, end: text.length, digest: digestText(text), origin: 'user-input' }] });
    const tool = { name: 'fixture_lookup', description: 'A controlled tool.', parameters: { type: 'object', properties: { q: { type: 'string' } } } };
    const root = toolSchemaDigest(tool);
    if (!root) throw new Error('Synthetic tool schema has no digest');
    const request = responseRequest({ model: 'fixture-model', thinking: false }, [input], [tool]);
    const shapes = [
      [{ type: 'function', ...tool }],
      [{ type: 'function', function: tool }],
      [{ name: tool.name, description: tool.description, input_schema: tool.parameters, eager_input_streaming: true }],
      [{ functionDeclarations: [{ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters }] }],
    ];
    for (const tools of shapes) {
      const body = JSON.stringify({ ...request, tools });
      expect(inspectRequestEvidence(request, [input], body, [], undefined, [root]).mappingState).toBe('complete');
      expect(inspectRequestEvidence(request, [input], body, [], undefined, []).mappingState).toBe('missing');
    }
    const changed = JSON.stringify({ ...request, tools: [{ type: 'function', ...tool, description: 'A modified tool.' }] });
    expect(inspectRequestEvidence(request, [input], changed, [], undefined, [root]).mappingState).toBe('missing');
    const extra = JSON.stringify({ ...request, tools: [{ type: 'function', ...tool, unexpected: 'unverified' }] });
    expect(inspectRequestEvidence(request, [input], extra, [], undefined, [root]).mappingState).toBe('missing');
  });

  it('rejects tool results reassigned to another call in the serialized body', () => {
    const call = (id: string) => {
      const result = functionCall(id, 'external_event_frame', '{}');
      result.context.sourceIndependentItemDigest = digestText(JSON.stringify(inputItem(result)));
      return result;
    };
    const output = (id: string, text: string) => functionResult(id, text, {
      sourceIndependentSpans: [{ start: 0, end: text.length, digest: digestText(text), origin: 'core-generated' }],
    });
    const context = [call('call-1'), output('call-1', 'First synthetic result.'), call('call-2'), output('call-2', 'Second synthetic result.')];
    const request = responseRequest({ model: 'fixture-model', thinking: false }, context);
    expect(inspectRequestEvidence(request, context, JSON.stringify(request), [], undefined, []).mappingState).toBe('complete');
    const changed = structuredClone(request);
    const outputs = (changed.input as Array<Record<string, unknown>>).filter((entry) => entry.type === 'function_call_output');
    expect(outputs).toHaveLength(2);
    outputs[0].call_id = 'call-2';
    outputs[1].call_id = 'call-1';
    expect(inspectRequestEvidence(request, context, JSON.stringify(changed), [], undefined, []).mappingState).toBe('missing');
    const same = [call('call-1'), output('call-1', 'Same result.'), call('call-2'), output('call-2', 'Same result.')];
    const sameRequest = responseRequest({ model: 'fixture-model', thinking: false }, same);
    expect(inspectRequestEvidence(sameRequest, same, JSON.stringify(sameRequest), [], undefined, []).mappingState).toBe('complete');
    const duplicated = structuredClone(sameRequest);
    const duplicateOutputs = (duplicated.input as Array<Record<string, unknown>>).filter((entry) => entry.type === 'function_call_output');
    duplicateOutputs[1].call_id = 'call-1';
    expect(inspectRequestEvidence(sameRequest, same, JSON.stringify(duplicated), [], undefined, []).mappingState).not.toBe('complete');
  });

  it('rejects additional unverified text in the serialized provider body', () => {
    const text = 'Mapped synthetic user message.';
    const input = message('user', text, { sourceIndependentSpans: [{ start: 0, end: text.length, digest: digestText(text), origin: 'user-input' }] });
    const request = responseRequest({ model: 'fixture-model', thinking: false }, [input]);
    const item = (request.input as Array<Record<string, unknown>>)[0];
    const parts = item.content as Array<Record<string, unknown>>;
    const extraText = 'Synthetic unverified provider text.';
    const bodies = [
      { ...request, extra_provider_text: extraText },
      { ...request, temperature: 731984 },
      { ...request, input: [{ ...item, role: 'system' }] },
      { ...request, input: [{ ...item, content: [{ ...parts[0], text: `${text} ${extraText}` }] }] },
      { ...request, metadata: { [extraText]: 'fixed' } },
    ];
    for (const body of bodies) {
      expect(inspectRequestEvidence(request, [input], JSON.stringify(body), [], undefined, []).mappingState).toBe('missing');
    }
  });

  it('applies the same evidence policy to forks and requires current source validation', async () => {
    const growth: SessionDecl = { id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
      rounds: () => ({ soft: 1, hard: 2 }), tools: () => [] };
    const rig = buildRig({ extraSessions: [growth], requireCompleteEvidence: true });
    await start(rig);
    await expect(rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [message('user', 'unverified source')] }))
      .rejects.toThrow('request blocked before fixture dispatch');
    expect(rig.api().generationEvidence('growth-1')[0]).toMatchObject({
      requestState: 'unobserved', mappingState: 'missing', requestBlockReason: 'mapping-incomplete',
    });
    expect(rig.llm.calls).toHaveLength(0);

    const sourceText = 'source text';
    await expect(rig.api().spawnForkWithOutcome!({ id: 'growth',
      messages: [message('user', sourceText, { evidence: [attachment(sourceText, 0, sourceText.length)] })] }))
      .rejects.toThrow('request blocked before fixture dispatch');
    expect(rig.api().generationEvidence('growth-2')[0]).toMatchObject({
      requestState: 'unobserved', requestBlockReason: 'source-invalid', exposedSources: [],
    });
    expect(rig.llm.calls).toHaveLength(0);

    const userText = 'normal user message';
    rig.llm.script(textReply('fork done'));
    const result = await rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [message('user', userText, {
      sourceIndependentSpans: [{ start: 0, end: userText.length, digest: digestText(userText), origin: 'user-input' }],
    })] });
    expect(result).toEqual({ status: 'completed', text: 'fork done' });
    expect(rig.api().generationEvidence('growth-3')[0]).toMatchObject({ requestState: 'sent', mappingState: 'complete' });
  });

  it.each([true, false])('admits only an issued World tool outcome (issued: %s)', async (issued) => {
    const accepted = new WeakSet<object>();
    const receipt = '[fixture] question displayed';
    const tool: ToolDef = { name: 'fixture_ask', description: 'Ask a fixture question.', tags: ['read'], parameters: {},
      handler: async () => {
        const outcome: ToolOutcome = { text: receipt };
        accepted.add(outcome);
        return issued ? outcome : { ...outcome };
      } };
    const digest = toolSchemaDigest(tool)!;
    const rig = buildRig({ tool, requireCompleteEvidence: true, trustedToolSchemaDigests: [digest],
      worldToolOutcomeTrust: (world, name, outcome) => {
        if (world.id !== 'probe' || name !== tool.name || outcome.text !== receipt || !accepted.has(outcome)) return false;
        accepted.delete(outcome);
        return true;
      } });
    rig.llm.script(toolReply([{ name: tool.name, id: 'question-1' }]), textReply('Continued.'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
      ts: new Date().toISOString(), text: 'ask' }, { trigger: 'flush' });
    await until(() => rig.api().generationEvidence('main').length >= 2);
    const second = rig.api().generationEvidence('main')[1]!;
    expect(second.mappingState).toBe(issued ? 'complete' : 'missing');
    if (issued) await until(() => rig.llm.calls.length >= 2);
    else expect(rig.llm.calls).toHaveLength(1);
  });

  it('cancels buffered display if a source becomes stale after response completion', async () => {
    let current = true;
    let completed = false;
    const aborts: string[] = [];
    const sourceText = 'synthetic source content';
    const lookup: ToolDef = { name: 'lookup_source', description: 'Read a synthetic source.', tags: ['read'], parameters: {},
      handler: async () => ({ text: sourceText, evidence: [attachment(sourceText, 0, sourceText.length)] }) };
    const rig = buildRig({ tool: lookup, requireCompleteEvidence: true, trustedToolSchemaDigests: [toolSchemaDigest(lookup)!],
      outputTap: { onEvent: event => {
        if (event.type === 'response.completed' && rig.llm.calls.length >= 2) { completed = true; current = false; }
      }, onAbort: reason => { aborts.push(reason); } } });
    rig.persona.validateEvidenceForRequest = () => current;
    rig.llm.script(toolReply([{ name: lookup.name, id: 'source-lookup' }]), textReply('Synthetic answer.'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
      ts: new Date().toISOString(), text: 'read source' }, { trigger: 'flush' });
    await until(() => completed && rig.core.loop.getStatus().phase.state === 'idle');
    expect(aborts).toContain('source evidence changed before display');
  });

  it('withholds stream events and stored output after a dispatched source becomes stale', async () => {
    let current = true;
    let waiting = false;
    let delivered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sourceText = 'synthetic source content';
    const lateText = 'Synthetic stale stream output.';
    const streamed: string[] = [];
    const lookup: ToolDef = { name: 'lookup_source', description: 'Read a synthetic source.', tags: ['read'], parameters: {},
      handler: async () => ({ text: sourceText, evidence: [attachment(sourceText, 0, sourceText.length)] }) };
    const digest = toolSchemaDigest(lookup);
    if (!digest) throw new Error('Synthetic tool schema has no digest');
    const rig = buildRig({ tool: lookup, requireCompleteEvidence: true, trustedToolSchemaDigests: [digest],
      outputTap: { onEvent: event => { if (event.type === 'response.output_text.delta') streamed.push(event.delta); } } });
    rig.persona.validateEvidenceForRequest = () => current;
    rig.llm.script(toolReply([{ name: lookup.name, id: 'source-lookup' }]), textReply(lateText));
    const chat = rig.llm.chat.bind(rig.llm);
    rig.llm.chat = async (...args) => {
      let held = false;
      if (!waiting && rig.llm.calls.length > 0 && JSON.stringify(args[1]).includes(sourceText)) {
        waiting = true; held = true; await gate;
      }
      const result = await chat(...args);
      if (held) delivered = true;
      return result;
    };
    await start(rig);
    try {
      await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
        ts: new Date().toISOString(), text: 'read source' }, { trigger: 'flush' });
      await until(() => waiting);
      expect(rig.api().generationEvidence('main').some(entry => entry.exposedSources.some(item => item.documentId === 'doc-1'))).toBe(true);
      current = false;
      release();
      await until(() => delivered);
      await until(() => rig.core.loop.getStatus().phase.state === 'idle');
      expect(streamed.join('')).not.toContain(lateText);
      expect(JSON.stringify(rig.api().sessionInfo('main').snapshot)).not.toContain(lateText);
      expect(rig.api().generationEvidence('main').some(entry => entry.requestState === 'sent'
        && entry.mappingState === 'stale' && entry.responseJoinState === 'matched')).toBe(true);
    } finally { release(); }
  });

  it('redacts a late tool outcome and blocks the next tool after source invalidation', async () => {
    let current = true;
    let started!: () => void;
    let release!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const actions: string[] = [];
    const sourceText = 'synthetic source content';
    const lateArgument = 'Synthetic stale action argument.';
    const lateResult = 'Synthetic late action result.';
    const lookup: ToolDef = { name: 'lookup_source', description: 'Read a synthetic source.', tags: ['read'], parameters: {},
      handler: async () => ({ text: sourceText, evidence: [attachment(sourceText, 0, sourceText.length)] }) };
    const slow: ToolDef = { name: 'slow_action', description: 'Take a slow synthetic action.', tags: ['act'],
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      handler: async () => { started(); await gate; actions.push('started-before-invalidation'); return lateResult; } };
    const next: ToolDef = { name: 'next_action', description: 'Take a second synthetic action.', tags: ['act'],
      parameters: {}, handler: async () => { actions.push('next'); return 'done'; } };
    const roots = [lookup, slow, next].map(toolSchemaDigest);
    if (roots.some(value => !value)) throw new Error('Synthetic tool schema has no digest');
    const rig = buildRig({ tools: [lookup, slow, next], requireCompleteEvidence: true,
      trustedToolSchemaDigests: roots as string[], outputTap: { onEvent: () => {} } });
    rig.persona.validateEvidenceForRequest = () => current;
    rig.llm.script(toolReply([{ name: lookup.name, id: 'source-lookup' }]), toolReply([
      { name: slow.name, id: 'slow-call', args: { text: lateArgument } }, { name: next.name, id: 'next-call' },
    ]));
    await start(rig);
    try {
      await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
        ts: new Date().toISOString(), text: 'read source' }, { trigger: 'flush' });
      await began;
      current = false;
      release();
      await until(() => rig.core.loop.getStatus().phase.state === 'idle');
      expect(actions).toEqual(['started-before-invalidation']);
      expect(JSON.stringify(rig.api().sessionInfo('main').snapshot)).not.toContain(lateResult);
      const marker = rig.core.session.records.find(entry => entry.item.type === 'function_call_output'
        && itemText(entry.item) === '[tool outcome unavailable: source evidence changed]');
      if (!marker) throw new Error('Missing Core cancellation receipt');
      expect(inspectContextEvidence([marker]).mappingState).toBe('complete');
      const tampered = structuredClone(marker);
      if (tampered.item.type !== 'function_call_output') throw new Error('Invalid cancellation receipt');
      tampered.item.output = '[tool outcome unavailable: source evidence changEd]';
      expect(inspectContextEvidence([tampered]).mappingState).not.toBe('complete');
      const log = readFileSync(join(rig.core.run.dir, 'toolcalls.jsonl'), 'utf8');
      const entries = log.trim().split('\n').map(row => JSON.parse(row));
      expect(entries.find(entry => entry.tool === 'slow_action')).toMatchObject({ args: null,
        receipt: '[tool outcome unavailable: source evidence changed]' });
      expect(entries.some(entry => entry.tool === 'next_action')).toBe(false);
      expect(log).not.toContain(lateArgument);
      expect(log).not.toContain(lateResult);
    } finally { release(); }
  });

  it('does not execute a streamed action when response attempt identity is ambiguous', async () => {
    const actions: string[] = [];
    const streamed: string[] = [];
    const lateText = 'Synthetic ambiguous stream output.';
    let returned = false;
    const tool: ToolDef = { name: 'ambiguous_action', description: 'Take a synthetic action.', tags: ['act'],
      parameters: {}, handler: async () => { actions.push('ran'); return 'done'; } };
    const digest = toolSchemaDigest(tool);
    if (!digest) throw new Error('Synthetic tool schema has no digest');
    const rig = buildRig({ tool, requireCompleteEvidence: true, trustedToolSchemaDigests: [digest],
      outputTap: { onEvent: event => { if (event.type === 'response.output_text.delta') streamed.push(event.delta); } } });
    rig.llm.script(toolReply([{ name: tool.name, id: 'ambiguous-call' }], lateText));
    const respond = rig.llm.respond.bind(rig.llm);
    rig.llm.respond = async (...args) => {
      const result = await respond(...args);
      await sleep(20);
      returned = true;
      return { ...result, attempts: [result.attempts[0]!, { ...result.attempts[0]! }] };
    };
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
      ts: new Date().toISOString(), text: 'take an action' }, { trigger: 'flush' });
    await until(() => returned);
    await until(() => rig.core.loop.getStatus().phase.state === 'idle');
    expect(rig.api().generationEvidence('main').some(entry => entry.responseJoinState === 'ambiguous')).toBe(true);
    expect(actions).toEqual([]);
    expect(streamed.join('')).not.toContain(lateText);
    expect(JSON.stringify(rig.api().sessionInfo('main').snapshot)).not.toContain(lateText);
  });

  it('withholds duplicate tool call identities and records their ambiguous join', async () => {
    const actions: string[] = [];
    let returned = false;
    const tool: ToolDef = { name: 'duplicate_action', description: 'Take a synthetic action.', tags: ['act'],
      parameters: {}, handler: async () => { actions.push('ran'); return 'done'; } };
    const digest = toolSchemaDigest(tool);
    if (!digest) throw new Error('Synthetic tool schema has no digest');
    const rig = buildRig({ tool, requireCompleteEvidence: true, trustedToolSchemaDigests: [digest],
      outputTap: { onEvent: () => {} } });
    rig.llm.script(toolReply([{ name: tool.name, id: 'duplicate-call' }, { name: tool.name, id: 'duplicate-call' }]));
    const respond = rig.llm.respond.bind(rig.llm);
    rig.llm.respond = async (...args) => { const result = await respond(...args); returned = true; return result; };
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
      ts: new Date().toISOString(), text: 'take an action' }, { trigger: 'flush' });
    await until(() => returned);
    await until(() => rig.core.loop.getStatus().phase.state === 'idle');
    const envelope = rig.api().generationEvidence('main').find(entry => entry.outputToolCalls.length === 2);
    expect(envelope).toMatchObject({ requestState: 'sent', responseJoinState: 'matched', mappingState: 'ambiguous',
      outputToolCalls: [{ toolCallId: 'duplicate-call', joinState: 'ambiguous' },
        { toolCallId: 'duplicate-call', joinState: 'ambiguous' }] });
    expect(actions).toEqual([]);
  });

  it('rejects a fork action when response attempt identity is ambiguous', async () => {
    const actions: string[] = [];
    const tool: ToolDef = { name: 'ambiguous_action', description: 'Take a synthetic action.', tags: ['act'],
      parameters: {}, handler: async () => { actions.push('ran'); return 'done'; } };
    const digest = toolSchemaDigest(tool);
    if (!digest) throw new Error('Synthetic tool schema has no digest');
    const growth: SessionDecl = { id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
      rounds: () => ({ soft: 1, hard: 2 }), tools: () => [tool] };
    const rig = buildRig({ extraSessions: [growth], requireCompleteEvidence: true, trustedToolSchemaDigests: [digest] });
    rig.llm.script(toolReply([{ name: tool.name, id: 'ambiguous-call' }], 'Synthetic ambiguous fork output.'));
    const respond = rig.llm.respond.bind(rig.llm);
    rig.llm.respond = async (...args) => {
      const result = await respond(...args);
      return { ...result, attempts: [result.attempts[0]!, { ...result.attempts[0]! }] };
    };
    await start(rig);
    const text = 'take an action';
    await expect(rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [message('user', text, {
      sourceIndependentSpans: [{ start: 0, end: text.length, digest: digestText(text), origin: 'user-input' }],
    })] })).rejects.toThrow('Provider response evidence is unresolved');
    expect(actions).toEqual([]);
    expect(rig.api().generationEvidence('growth-1').some(entry => entry.responseJoinState === 'ambiguous')).toBe(true);
  });

  it('withholds an action when an injected provider omits the request callback', async () => {
    const actions: string[] = [];
    let returned = false;
    const tool: ToolDef = { name: 'unobserved_action', description: 'Take a synthetic action.', tags: ['act'],
      parameters: {}, handler: async () => { actions.push('ran'); return 'done'; } };
    const digest = toolSchemaDigest(tool);
    if (!digest) throw new Error('Synthetic tool schema has no digest');
    const rig = buildRig({ tool, requireCompleteEvidence: true, trustedToolSchemaDigests: [digest],
      outputTap: { onEvent: () => {} } });
    rig.llm.script(toolReply([{ name: tool.name, id: 'unobserved-call' }]));
    const respond = rig.llm.respond.bind(rig.llm);
    rig.llm.respond = async (request, options) => {
      const result = await respond(request, { ...options, onRequestReady: undefined });
      returned = true;
      return result;
    };
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', source: 'probe', dependencyOrigin: 'user-input',
      ts: new Date().toISOString(), text: 'take an action' }, { trigger: 'flush' });
    await until(() => returned);
    await until(() => rig.core.loop.getStatus().phase.state === 'idle');
    expect(rig.llm.calls).toHaveLength(1);
    expect(rig.api().generationEvidence('main')).toEqual([]);
    expect(actions).toEqual([]);
  });

  it('withholds a fork response and action when its dispatched source becomes stale', async () => {
    let current = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    const actions: string[] = [];
    const tool: ToolDef = { name: 'synthetic_action', description: 'Take a synthetic action.', tags: ['write'],
      parameters: { type: 'object', properties: {} }, handler: async () => { actions.push('ran'); return 'done'; } };
    const digest = toolSchemaDigest(tool);
    if (!digest) throw new Error('Synthetic tool schema has no digest');
    const growth: SessionDecl = { id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
      rounds: () => ({ soft: 1, hard: 2 }), tools: () => [tool] };
    const rig = buildRig({ extraSessions: [growth], requireCompleteEvidence: true, trustedToolSchemaDigests: [digest] });
    rig.persona.validateEvidenceForRequest = () => current;
    rig.llm.script(toolReply([{ name: tool.name, id: 'late-action' }], 'Synthetic stale result.'));
    const chat = rig.llm.chat.bind(rig.llm);
    rig.llm.chat = async (...args) => { waiting = true; await gate; return chat(...args); };
    await start(rig);
    const text = 'synthetic source content';
    const pending = rig.api().spawnForkWithOutcome!({ id: 'growth',
      messages: [message('user', text, { evidence: [attachment(text, 0, text.length)] })] });
    try {
      await until(() => waiting);
      expect(rig.api().generationEvidence('growth-1')[0]).toMatchObject({ requestState: 'sent', mappingState: 'complete' });
      current = false;
      release();
      await expect(pending).rejects.toThrow('Source evidence changed after provider dispatch');
      expect(actions).toEqual([]);
      expect(rig.api().generationEvidence('growth-1')[0]).toMatchObject({
        requestState: 'sent', mappingState: 'stale', responseJoinState: 'matched', outputToolCalls: [],
      });
    } finally { release(); }
  });

  it('maps verified World variable spans through the final serialized instructions field', async () => {
    const value = '茶😊';
    const sourceSpan = { start: 0, end: value.length, digest: digestText(value), origin: 'user-input' as const };
    type SourceSpan = typeof sourceSpan;
    const template = '甲{{probe.fact}}β';
    const world = makeFakeIO('probe', [], template);
    const decl = world.webUi!();
    decl.promptDocs![0]!.sourceDigest = digestText(template);
    world.webUi = () => decl;
    world.envPromptVars = (() => ({
      'probe.fact': { text: value, sourceMapSpans: [sourceSpan] } as unknown as string,
    })) as typeof world.envPromptVars;
    const rig = buildRig({ world, trustedWorldTemplate: template });
    world.start = async (host) => { rig.host = host; };
    rig.persona.systemSegments = async (ctx) => {
      const prompt = ctx.worlds[0] as typeof ctx.worlds[number] & { sourceMapSpans?: SourceSpan[] };
      return [{ title: 'World', text: prompt.envPrompt, sourceMapSpans: prompt.sourceMapSpans }];
    };
    rig.llm.script(textReply('done'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe', dependencyOrigin: 'user-input', text: 'go' }, { trigger: 'flush' });
    await until(() => rig.api().generationEvidence('main').length > 0);

    const envelope = rig.api().generationEvidence('main')[0]!;
    const systemRecord = rig.core.session.records.find((entry) => entry.item.type === 'message' && entry.item.role === 'system');
    const coverage = envelope.items.find((item) => item.itemId === systemRecord?.item.id);
    const span = coverage?.spans.find((item) => item.origin === 'user-input' && item.digest === digestText(value));

    expect(envelope).toMatchObject({ mappingState: 'complete', exposedSources: [], actualEvidenceUsed: 'unknown' });
    expect(span).toMatchObject({ start: 1, end: 1 + value.length, mappingState: 'complete',
      serializedRanges: [expect.objectContaining({ field: '$.instructions', end: expect.any(Number) })] });
    expect(systemRecord && itemText(systemRecord.item).slice(span!.start, span!.end)).toBe(value);
  });

  it('records only validated text that was present in an actual provider request', async () => {
    const receiptText = 'Read back: Alice is 31. Bob is awake.';
    const labelEnd = 'Read back: '.length;
    const first = attachment(receiptText, labelEnd, labelEnd + 'Alice is 31.'.length);
    const duplicate = attachment(receiptText, labelEnd, labelEnd + 'Alice is 31.'.length);
    const secondSource = { ...source, documentId: 'doc-2', validationReceipt: 'receipt:synthetic-2', contentDigest: digestText('second source') };
    const second = sourceAttachment(receiptText, secondSource, receiptText.indexOf('Bob'), receiptText.length);
    const verifyText = 'The date is 2026-11-02.';
    const thirdSource = { ...source, documentId: 'doc-3', validationReceipt: 'receipt:synthetic-3', contentDigest: digestText('third source') };
    const verify: ToolDef = {
      name: 'verify', description: '', tags: ['read'], parameters: {},
      handler: async () => ({ text: verifyText, evidence: [sourceAttachment(verifyText, thirdSource)] }),
    };
    const lookup: ToolDef = {
      name: 'lookup', description: '', tags: ['read'], parameters: {},
      handler: async () => ({ text: receiptText, evidence: [first, duplicate, second], sourceMapSpans: [
        { start: 0, end: labelEnd, digest: digestText(receiptText.slice(0, labelEnd)), origin: 'core-generated' },
      ] }),
    };
    const world = makeFakeIO('probe', [], ' ');
    const rig = buildRig({ world, personaTools: [lookup, verify],
      trustedToolText: (name, text) => name === 'lookup' && text === 'Read back: ' });
    world.start = async (host) => { rig.host = host; };
    rig.llm.script(toolReply([{ name: 'lookup', id: 'lookup-call-1' }]), toolReply([{ name: 'verify', id: 'verify-call-2' }]), textReply('done'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe', dependencyOrigin: 'user-input', text: 'read this' }, { trigger: 'flush' });
    await until(() => rig.api().generationEvidence('main').length >= 3);

    const envelopes = rig.api().generationEvidence('main');
    expect(envelopes[0]).toMatchObject({ requestState: 'sent', mappingState: 'complete', exposedSources: [], actualEvidenceUsed: 'unknown' });
    expect(envelopes[1].exposedSources.map(item => item.documentId)).toEqual(['doc-1', 'doc-2']);
    expect(envelopes[2].exposedSources.map(item => item.documentId)).toEqual(['doc-1', 'doc-2', 'doc-3']);
    expect(envelopes[1]).toMatchObject({ mappingState: 'complete', actualEvidenceUsed: 'unknown' });
    expect(envelopes[2]).toMatchObject({ mappingState: 'complete', actualEvidenceUsed: 'unknown' });
    expect(envelopes[0].outputToolCalls).toEqual([{ toolCallId: 'lookup-call-1', outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/), responseId: envelopes[0].responseId, joinState: 'matched', receiptRef: expect.stringMatching(/^tool-call:/) }]);
    expect(envelopes[1].outputToolCalls).toEqual([{ toolCallId: 'verify-call-2', outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/), responseId: envelopes[1].responseId, joinState: 'matched', receiptRef: expect.stringMatching(/^tool-call:/) }]);

    const snapshot = rig.api().sessionInfo('main').snapshot!;
    const handoffCoverage = inspectContextEvidence(snapshot, { generationEvidence: envelopes });
    expect(handoffCoverage).toMatchObject({ mappingState: 'complete', exposedSources: expect.arrayContaining([
      expect.objectContaining({ documentId: 'doc-1' }),
      expect.objectContaining({ documentId: 'doc-2' }),
      expect.objectContaining({ documentId: 'doc-3' }),
    ]) });
    const receipt = snapshot.find(entry => entry.context.toolCallId === 'lookup-call-1' && entry.context.toolReceiptRef);
    expect(receipt?.context.evidence?.map(item => item.documentId)).toEqual(['doc-1', 'doc-1', 'doc-2']);
    expect(receipt?.context.sourceMapSpans).toMatchObject([
      { start: 0, end: labelEnd, digest: digestText(receiptText.slice(0, labelEnd)), origin: 'core-generated' },
    ]);
    expect(receipt?.context.generationEvidenceId).toBe(envelopes[0].id);
    const log = readFileSync(join(rig.core.run.dir, 'toolcalls.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row));
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ call: 'lookup-call-1', resp: envelopes[0].responseId,
      generationToken: envelopes[0].sessionGenerationToken, providerGenerationId: envelopes[0].providerGenerationId,
      providerAttemptId: envelopes[0].providerAttemptId });
    expect(JSON.stringify(envelopes)).not.toContain(receiptText);
  });

  it('keeps retrieval candidates out of exposure and marks failed validation stale', () => {
    const text = 'not injected';
    const candidate = attachment(text, 0, text.length);
    const unannotated = message('user', text);
    const request = responseRequest({ model: 'test', thinking: false }, [unannotated]);
    const noAttachment = inspectRequestEvidence(request, [unannotated], request as unknown as Record<string, unknown>);
    expect(noAttachment).toMatchObject({ mappingState: 'missing', exposedSources: [] });

    const stale = record({ ...unannotated.item }, { evidence: [{ ...candidate, validationStatus: 'stale' }] });
    const staleRequest = responseRequest({ model: 'test', thinking: false }, [stale]);
    const staleResult = inspectRequestEvidence(staleRequest, [stale], staleRequest as unknown as Record<string, unknown>);
    expect(staleResult.mappingState).toBe('stale');
    expect(staleResult.exposedSources).toEqual([]);

    const toolResult = record({ type: 'function_call_output', id: 'out-1', call_id: 'call-1', status: 'completed', output: 'unverified tool output' });
    const toolRequest = responseRequest({ model: 'test', thinking: false }, [toolResult]);
    expect(inspectRequestEvidence(toolRequest, [toolResult], toolRequest as unknown as Record<string, unknown>).mappingState).toBe('missing');
  });

  it('keeps duplicate serialized text ambiguous and out of source exposure', () => {
    const text = 'same tea 🌿';
    const input = message('user', text, { evidence: [attachment(text, 0, text.length)] });
    const request = responseRequest({ model: 'test', thinking: false }, [input]);
    const body = JSON.stringify({ instructions: text, input: request.input });
    const result = inspectRequestEvidence(request, [input], body);

    expect(result.mappingState).toBe('ambiguous');
    expect(result.exposedSources).toEqual([]);
    expect(result.items[0]).toMatchObject({ mappingState: 'ambiguous', disposition: 'unknown-derived-incomplete' });
    expect(result.items[0]?.spans.some(span => span.origin === 'hindsight-source'
      && span.mappingState === 'missing' && span.exposedSources.length === 0 && span.serializedRanges.length === 0)).toBe(true);
    expect(result.serializedBodyDigest).toBe(digestText(body));
  });

  it('canonicalizes a recovered source only when its identity and content match', () => {
    const oldText = 'Old verified excerpt.';
    const newText = 'Fresh verified excerpt.';
    const fresh = { ...source, validatedEpoch: 'epoch-2', validationReceipt: 'receipt:synthetic-2' };
    const oldRecord = message('user', oldText, { evidence: [attachment(oldText, 0, oldText.length)] });
    const freshRecord = message('user', newText, { evidence: [attachment(newText, 0, newText.length, fresh)] });
    const records = [oldRecord, freshRecord];
    const request = responseRequest({ model: 'test', thinking: false }, records);
    expect(inspectRequestEvidence(request, records, request).mappingState).toBe('ambiguous');
    expect(inspectRequestEvidence(request, records, request, [], undefined, undefined, undefined, () => fresh).mappingState).toBe('complete');
    const wrongContent = () => ({ ...fresh, contentDigest: digestText('different content') });
    expect(inspectRequestEvidence(request, records, request, [], undefined, undefined, undefined, wrongContent).mappingState).toBe('ambiguous');
    const wrongBank = () => ({ ...fresh, bankId: 'other-bank' });
    expect(inspectRequestEvidence(request, records, request, [], undefined, undefined, undefined, wrongBank).mappingState).toBe('ambiguous');
  });

  it('rejects generated context when its bounded generation ledger entry is missing or evicted', () => {
    const output = message('assistant', 'derived answer', { responseId: 'response-0', responseStatus: 'completed', generationEvidenceId: 'generation-0' });
    output.context.generationEvidenceItemDigest = digestText(JSON.stringify(inputItem(output)));
    const envelope = (id: string): import('../../src/core/types.ts').GenerationEvidenceEnvelope => ({
      id, sessionId: 'session-1', sessionGenerationToken: 'token', providerGenerationId: 'provider-generation',
      providerAttemptId: 'attempt', responseId: id === 'generation-0' ? 'response-0' : id,
      responseJoinState: 'matched', requestState: 'sent', exposedSources: [], mappingState: 'complete',
      actualEvidenceUsed: 'unknown', outputToolCalls: [],
      outputMessageDigests: id === 'generation-0' ? [digestText(JSON.stringify(inputItem(output)))] : [],
      items: [], serializedBodyDigest: '',
    });
    expect(inspectContextEvidence([output]).mappingState).toBe('missing');

    const store = new GenerationEvidenceStore();
    store.record(envelope('generation-0'));
    expect(inspectContextEvidence([output], { generationEvidence: store.get('session-1') }).mappingState).toBe('complete');
    for (let index = 1; index <= 200; index++) store.record(envelope(`generation-${index}`));
    expect(inspectContextEvidence([output], { generationEvidence: store.get('session-1') }).mappingState).toBe('missing');
  });

  it('rejects a late cancelled tool receipt and its evidence attachment', async () => {
    let resolveStarted!: (context: ToolCallContext) => void;
    const started = new Promise<ToolCallContext>(resolve => { resolveStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const lateText = 'late source receipt';
    const lateTool: ToolDef = {
      name: 'late_lookup', description: '', tags: ['read'], parameters: {}, interruptible: true,
      handler: async (_args, context) => {
        resolveStarted(context);
        await gate;
        return { text: lateText, evidence: [attachment(lateText, 0, lateText.length)] };
      },
    };
    const rig = buildRig({ tool: lateTool });
    rig.llm.script(toolReply([{ name: 'late_lookup', id: 'late-call' }]), textReply('should not run'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe', text: 'go' }, { trigger: 'flush' });
    const context = await started;
    const invalidation = rig.api().invalidateGeneration!({ sessionId: context.sessionId!, expectedGeneration: context.generationToken!,
      reason: 'forget', idempotencyKey: 'cancel-late-evidence' });
    await until(() => context.generationSignal?.aborted === true);
    release();
    expect((await invalidation).status).toBe('acknowledged');
    expect(rig.api().generationEvidence('main')).toHaveLength(1);
    expect(rig.api().generationEvidence('main')[0].outputToolCalls[0].receiptRef).toBeUndefined();
    const snapshot = rig.api().sessionInfo('main').snapshot!;
    expect(snapshot.some(entry => entry.context.evidence?.some(item => item.documentId === 'doc-1'))).toBe(false);
    const path = join(rig.core.run.dir, 'toolcalls.jsonl');
    expect(existsSync(path) ? readFileSync(path, 'utf8') : '').not.toContain(lateText);
  });

  it('joins response identifiers only on exact unique matches', () => {
    const attempt = (id: string, responseId: string | null): ProviderAttempt => ({
      id, generationId: 'provider-generation', ordinal: 0,
      origin: { instance: 'fixture', module: 'fixture', model: 'fixture', compatibilityDomain: 'fixture' },
      startedAt: new Date().toISOString(), elapsedMs: 1, requestId: null, responseId,
      outcome: 'completed', status: 200, serviceTier: null, meters: { input: null, output: null, total: null, cachedInput: null, uncachedInput: null, reasoning: null, native: null }, charges: [],
    });
    expect(joinResponseAttempt('response', [attempt('a', 'other')])).toEqual({ status: 'missing' });
    expect(joinResponseAttempt('response', [attempt('a', 'response')])).toMatchObject({ status: 'matched', attempt: { id: 'a' } });
    expect(joinResponseAttempt('response', [attempt('a', 'response'), attempt('b', 'response')])).toEqual({ status: 'ambiguous' });
  });

  it('keeps fork exposures under the fork token and starts a fresh in-memory ledger after restart', async () => {
    const rig = buildRig({ extraSessions: [{ id: 'growth', label: 'Growth', persistent: false, receivesEvents: false, rounds: () => ({ soft: 1, hard: 2 }), tools: () => [] }] });
    rig.llm.script(textReply('fork done'));
    await start(rig);
    const mainToken = rig.api().sessionInfo('main').generation!.token;
    const text = 'fork source';
    const forkResult = await rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [message('user', text, { evidence: [attachment(text, 0, text.length)] })] });
    expect(forkResult).toEqual({ status: 'completed', text: 'fork done' });
    const forkEvidence = rig.api().generationEvidence('growth-1');
    expect(forkEvidence).toHaveLength(1);
    expect(forkEvidence[0].sessionGenerationToken).not.toBe(mainToken);
    expect(forkEvidence[0].exposedSources).toHaveLength(1);

    const nextToken = mainToken;
    const oldTmp = rig.tmp;
    await rig.core.stop();
    active.delete(rig);
    const restarted = buildRig({}, oldTmp);
    active.add(restarted);
    await restarted.core.start();
    const newToken = restarted.api().sessionInfo('main').generation!.token;
    expect(newToken).not.toBe(nextToken);
    expect(restarted.api().generationEvidence('main')).toEqual([]);
  });
});

describe('protected handoff prepare and commit', () => {
  const emptyCandidate = (context: Parameters<NonNullable<Persona['prepareHandoff']>>[1]) => ({
    snapshotId: context.candidateSnapshotId,
    records: [],
    content: '',
    injections: [],
  });

  async function seedProtectedSnapshot(rig: ReturnType<typeof buildRig>, text = 'source fact', includeUnmapped = false): Promise<void> {
    const sources = [attachment(text, 0, text.length)];
    rig.api().injectInternal(text, 'memory', sources);
    if (includeUnmapped) rig.api().injectInternal('unmapped context text', 'notice');
    rig.llm.script(textReply(''));
    await start(rig);
    await until(() => rig.api().generationEvidence('main').length > 0 && rig.api().sessionInfo('main').snapshot?.some(entry => entry.context.evidence?.length) === true);
  }

  it('does not call the legacy writer for a protected snapshot without a staged consumer', async () => {
    let legacyCalls = 0;
    const rig = buildRig({ onHandoff: async () => { legacyCalls++; return { tail: [] }; } });
    await seedProtectedSnapshot(rig);
    expect(rig.api().requestContextHandoff()).toBe(true);
    await until(() => rig.api().handoffOutcome()?.status === 'blocked');
    expect(legacyCalls).toBe(0);
    expect(rig.api().handoffOutcome()).toMatchObject({ reason: 'prepareHandoff-required' });
  });

  it('revalidates the generation after async prepare before publishing a candidate or injections', async () => {
    let started!: (context: Parameters<NonNullable<Persona['prepareHandoff']>>[1]) => void;
    let release!: () => void;
    const prepared = new Promise<Parameters<NonNullable<Persona['prepareHandoff']>>[1]>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tmp = makeTmpDir();
    const target = join(tmp.dir, 'handoff.md');
    let committed = 0;
    let discarded = 0;
    const rig = buildRig({ prepareHandoff: async (_snapshot, context) => {
      started(context);
      await gate;
      return { protected: true, result: { tail: [] }, commitGuard: () => ({ status: 'allow' }),
        commit: () => { committed++; writeFileSync(target, 'source note'); }, discard: () => { discarded++; },
        injections: [{ origin: 'internal', kind: 'handoff', text: 'stale injection' }] };
    } });
    await seedProtectedSnapshot(rig);
    rig.api().requestContextHandoff();
    const context = await prepared;
    const invalidated = await rig.api().invalidateGeneration!({ sessionId: context.sessionId, expectedGeneration: context.expectedGeneration,
      reason: 'forget', idempotencyKey: 'handoff-token-change' });
    expect(invalidated.status).toBe('acknowledged');
    release();
    await until(() => rig.api().handoffOutcome()?.status === 'stale');
    expect(existsSync(target)).toBe(false);
    expect(committed).toBe(0);
    expect(discarded).toBe(1);
    expect(rig.api().sessionInfo('main').snapshot?.some(entry => JSON.stringify(entry).includes('stale injection'))).toBe(false);
    tmp.cleanup();
  });

  it('rejects a staged candidate when the generation changes inside buildSystem', async () => {
    let expectedGeneration = '';
    let changeDuringBuild = false;
    let commits = 0;
    let discards = 0;
    const rig = buildRig({ prepareHandoff: async (_snapshot, context) => {
      expectedGeneration = context.expectedGeneration;
      return {
        protected: true,
        candidate: emptyCandidate(context),
        result: { tail: [] },
        commitGuard: () => ({ status: 'allow' }),
        commit: () => { commits++; },
        discard: () => { discards++; },
        injections: [],
      };
    } });
    await seedProtectedSnapshot(rig);
    const recordsBeforeHandoff = rig.core.session.records.length;
    const original = rig.persona.systemSegments.bind(rig.persona);
    rig.persona.systemSegments = async context => {
      if (changeDuringBuild) {
        changeDuringBuild = false;
        await rig.api().invalidateGeneration!({ sessionId: 'main', expectedGeneration,
          reason: 'forget', idempotencyKey: 'build-system-generation-change' });
      }
      return original(context);
    };
    changeDuringBuild = true;
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'stale');
    expect(rig.api().handoffOutcome()).toMatchObject({ status: 'stale', reason: 'generation-changed-during-build' });
    expect(commits).toBe(0);
    expect(discards).toBe(1);
    expect(rig.core.session.records).toHaveLength(recordsBeforeHandoff);
  });

  it('requires complete source coverage and a synchronous guard before committing a protected candidate', async () => {
    let guardCalls = 0;
    let commitCalls = 0;
    let discardCalls = 0;
    const rig = buildRig({ prepareHandoff: async (snapshot, context) => ({ protected: true, candidate: {
      snapshotId: context.candidateSnapshotId, records: snapshot, content: 'candidate note',
      injections: [{ origin: 'external', kind: 'note', text: 'candidate note', sourceDependencies: context.sourceEvidence.exposedSources }],
    }, result: { tail: [] },
      commitGuard: () => { guardCalls++; return { status: 'allow' }; },
      commit: () => { commitCalls++; }, discard: () => { discardCalls++; },
    }) });
    await seedProtectedSnapshot(rig, 'source fact', true);
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'blocked');
    expect(rig.api().handoffOutcome()).toMatchObject({ reason: 'candidate-source-mapping-missing' });
    expect(guardCalls).toBe(0);
    expect(commitCalls).toBe(0);
    expect(discardCalls).toBe(1);
  });

  it('rejects an injection mismatch before the guard or candidate commit', async () => {
    let guardCalls = 0;
    let commitCalls = 0;
    let discardCalls = 0;
    const injection = { origin: 'external' as const, kind: 'note', text: 'uncovered injection', sourceDependencies: [] };
    let rig!: ReturnType<typeof buildRig>;
    rig = buildRig({ prepareHandoff: async (_snapshot, context) => ({
      protected: true,
      candidate: { snapshotId: context.candidateSnapshotId, records: [], content: '', injections: [] },
      result: { tail: [] },
      commitGuard: () => { guardCalls++; return { status: 'allow' }; },
      commit: () => { commitCalls++; writeFileSync(join(rig.tmp.dir, 'handoff.md'), 'published'); },
      discard: () => { discardCalls++; },
      injections: [injection],
    }) });
    await seedProtectedSnapshot(rig);
    const recordsBeforeHandoff = rig.core.session.records.length;
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'blocked');
    expect(rig.api().handoffOutcome()).toMatchObject({ reason: 'candidate-injection-coverage-mismatch' });
    expect(guardCalls).toBe(0);
    expect(commitCalls).toBe(0);
    expect(discardCalls).toBe(1);
    expect(existsSync(join(rig.tmp.dir, 'handoff.md'))).toBe(false);
    expect(rig.core.session.records).toHaveLength(recordsBeforeHandoff);
  });

  it('validates the staged candidate after unknown snapshot records are removed', async () => {
    let commits = 0;
    const note = 'safe continuation';
    const injection = { origin: 'external' as const, kind: 'handoff-note', text: note, sourceDependencies: [] };
    const idleTool: ToolDef = { name: 'unused', description: '', tags: ['read'], parameters: {}, handler: async () => '' };
    const rig = buildRig({ tool: idleTool, prepareHandoff: async (snapshot, context) => {
      const safe = snapshot.find(entry => entry.item.type === 'message' && entry.item.role === 'user'
        && entry.context.sourceIndependentSpans?.length);
      if (!safe) throw new Error('Expected a proven current input record');
      return {
        protected: true,
        candidate: { snapshotId: context.candidateSnapshotId, records: [safe], content: note, injections: [injection] },
        result: { tail: [safe] },
        commitGuard: () => ({ status: 'allow' }),
        commit: () => { commits++; },
        discard: () => {},
        injections: [injection],
      };
    } });
    rig.llm.script(textReply('first response'), textReply('second response'), textReply('after handoff'));
    await start(rig);
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe', dependencyOrigin: 'user-input', text: 'current input' }, { trigger: 'flush' });
    await until(() => rig.llm.calls.length >= 1);
    await until(() => rig.core.loop.getStatus().phase.state === 'idle');
    await rig.host!.pushEvent({ type: 'probe.message', ts: new Date().toISOString(), source: 'probe', text: 'unclassified old text' }, { trigger: 'flush' });
    await until(() => rig.llm.calls.length >= 2);
    await until(() => rig.core.loop.getStatus().phase.state === 'idle');

    expect(rig.api().requestContextHandoff()).toBe(true);
    await until(() => rig.api().handoffOutcome()?.status === 'committed');
    expect(rig.api().handoffOutcome()).toMatchObject({ status: 'committed', mappingState: 'complete' });
    expect(commits).toBe(1);
    await until(() => rig.api().sessionInfo('main').snapshot?.some(entry => JSON.stringify(entry).includes(note)) === true);
    const serialized = JSON.stringify(rig.api().sessionInfo('main').snapshot);
    expect(serialized).toContain('current input');
    expect(serialized).not.toContain('unclassified old text');
    expect(rig.api().generationEvidence('main').at(-1)?.actualEvidenceUsed).toBe('unknown');
  });

  it('blocks a protected candidate when the consumer omits its commit guard', async () => {
    let commitCalls = 0;
    let discardCalls = 0;
    const rig = buildRig({ prepareHandoff: async (_snapshot, context) => ({ protected: true, candidate: emptyCandidate(context), result: { tail: [] },
      commit: () => { commitCalls++; }, discard: () => { discardCalls++; },
    }) });
    await seedProtectedSnapshot(rig);
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'blocked');
    expect(rig.api().handoffOutcome()).toMatchObject({ reason: 'commitGuard-required' });
    expect(commitCalls).toBe(0);
    expect(discardCalls).toBe(1);
  });

  it('rejects a guard denial without publishing candidate files or injections', async () => {
    const tmp = makeTmpDir();
    const target = join(tmp.dir, 'handoff.md');
    let commitCalls = 0;
    const rig = buildRig({ prepareHandoff: async (_snapshot, context) => ({ protected: true, candidate: emptyCandidate(context), result: { tail: [] },
      commitGuard: () => ({ status: 'blocked', reason: 'forget-fence-active' }),
      commit: () => { commitCalls++; writeFileSync(target, ''); },
      injections: [{ origin: 'internal', kind: 'handoff', text: 'must not inject', sourceDependencies: [] }],
    }) });
    await seedProtectedSnapshot(rig);
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'blocked');
    expect(rig.api().handoffOutcome()).toMatchObject({ reason: 'forget-fence-active' });
    expect(commitCalls).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(rig.api().sessionInfo('main').snapshot?.some(entry => JSON.stringify(entry).includes('must not inject'))).toBe(false);
    tmp.cleanup();
  });

  it('runs the synchronous guard after prefix construction and blocks on a changed source epoch', async () => {
    const tmp = makeTmpDir();
    const target = join(tmp.dir, 'handoff.md');
    let epoch = 1;
    let commitCount = 0;
    const rig = buildRig({ prepareHandoff: async (_snapshot, context) => ({
      protected: true, candidate: emptyCandidate(context), result: { tail: [] },
      commitGuard: () => epoch === 1 ? { status: 'allow' } : { status: 'stale', reason: 'source-epoch-changed' },
      commit: () => { commitCount++; writeFileSync(target, ''); },
      injections: [{ origin: 'internal', kind: 'handoff', text: 'must not inject', sourceDependencies: [] }],
    }) });
    const original = rig.persona.systemSegments.bind(rig.persona);
    rig.persona.systemSegments = async context => { epoch++; return original(context); };
    await seedProtectedSnapshot(rig);
    // The first system build happened before the override's test switch was set.
    epoch = 1;
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'stale');
    expect(rig.api().handoffOutcome()).toMatchObject({ reason: 'source-epoch-changed' });
    expect(commitCount).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(rig.api().sessionInfo('main').snapshot?.some(entry => JSON.stringify(entry).includes('must not inject'))).toBe(false);
    tmp.cleanup();
  });

  it('commits a staged candidate once and injects only after the guard allows', async () => {
    const tmp = makeTmpDir();
    const target = join(tmp.dir, 'handoff.md');
    let commitCount = 0;
    let guardCount = 0;
    const rig = buildRig({ prepareHandoff: async (_snapshot, context) => ({
      protected: true, candidate: emptyCandidate(context), result: { tail: [] },
      commitGuard: () => { guardCount++; return { status: 'allow' }; },
      commit: () => { commitCount++; writeFileSync(target, ''); },
      injections: [{ origin: 'internal', kind: 'handoff', text: 'committed injection', sourceDependencies: [] }],
    }) });
    await seedProtectedSnapshot(rig);
    rig.api().requestContextHandoff();
    await until(() => rig.api().handoffOutcome()?.status === 'committed');
    await until(() => rig.api().sessionInfo('main').snapshot?.some(entry => JSON.stringify(entry).includes('committed injection')) === true);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('');
    expect(guardCount).toBe(1);
    expect(commitCount).toBe(1);
    expect(rig.api().handoffOutcome()).toMatchObject({ status: 'committed', mappingState: 'complete' });
    tmp.cleanup();
  });
});
