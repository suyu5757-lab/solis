import { createHash } from 'node:crypto';
import { matchesLogImageDataUrl } from './blobs.ts';
import type {
  ContextEvidenceInspection,
  EvidenceSpanCoverage,
  EvidenceAttachment,
  EvidenceDisposition,
  EvidenceItemCoverage,
  EvidenceMappingState,
  GenerationEvidenceEnvelope,
  GenerationEvidenceToolOutput,
  SourceExposureRef,
  SerializedTextRange,
  SerializedValueProof,
  SourceMapOrigin,
  SourceMapSpan,
  SourceDependencySpan,
  SourceSliceProof,
  ToolSchema,
} from './types.ts';
import type { ProviderAttempt } from './generation.ts';
import { inputItem, itemText, reasoningTexts, type ContextRecord, type Item } from '../protocol/open-responses/context.ts';
import type { Request } from '../protocol/open-responses/index.ts';

export type EvidenceInspection = ContextEvidenceInspection;

/** Revalidate the exact source coverage admitted for each dispatched request. */
export function requestSourcesCurrent(
  sent: readonly GenerationEvidenceEnvelope[],
  validate?: (sources: readonly SourceExposureRef[], inspection?: ContextEvidenceInspection) => boolean,
): boolean {
  if (sent.length === 0) return false;
  try {
    return sent.every(envelope => envelope.requestState === 'sent' && envelope.mappingState === 'complete'
      && envelope.items.every(item => item.mappingState === 'complete')
      && (envelope.exposedSources.length === 0 || validate?.(envelope.exposedSources, envelope) === true));
  } catch { return false; }
}

/** Tool identities must be unique within the response that contains them. */
export function responseToolOutputs(
  outputs: readonly { toolCallId: string; outputDigest: string }[], responseId: string,
): GenerationEvidenceToolOutput[] {
  const counts = new Map<string, number>();
  for (const output of outputs) counts.set(output.toolCallId, (counts.get(output.toolCallId) ?? 0) + 1);
  return outputs.map(output => ({ ...output, responseId,
    joinState: output.toolCallId && counts.get(output.toolCallId) === 1 ? 'matched' : 'ambiguous' }));
}

/** A response is usable only when it joins one sent request and each call has a unique identity. */
export function responseIdentityComplete(envelope: GenerationEvidenceEnvelope): boolean {
  if (envelope.requestState !== 'sent' || envelope.mappingState !== 'complete'
    || envelope.responseJoinState !== 'matched' || !envelope.responseId) return false;
  const ids = new Set<string>();
  return envelope.outputToolCalls.every(call => {
    if (!call.toolCallId || ids.has(call.toolCallId) || call.responseId !== envelope.responseId || call.joinState !== 'matched') return false;
    ids.add(call.toolCallId);
    return true;
  });
}

/** Only the assembly may identify source-independent text emitted by a tool. */
export type ToolTextTrust = (toolName: string, text: string) => boolean;
export type SourceDependencyVerifier = (span: SourceDependencySpan, text: string) => readonly SourceExposureRef[] | null;

export function verifyToolTextOrigins(
  toolName: string,
  text: string,
  spans: SourceMapSpan[] | undefined,
  trust?: ToolTextTrust,
): SourceMapSpan[] | undefined {
  return spans?.map(span => {
    if (span.origin !== 'core-generated' && span.origin !== 'user-input') {
      return span.origin === 'user-config' ? { ...span, origin: 'unverified-derived' } : span;
    }
    const valid = Number.isInteger(span.start) && Number.isInteger(span.end)
      && span.start >= 0 && span.end > span.start && span.end <= text.length;
    const trusted = span.origin === 'core-generated' && valid
      && (trust?.(toolName, text.slice(span.start, span.end)) ?? false);
    return trusted ? span : { ...span, origin: 'unverified-derived' };
  });
}

export type ResponseAttemptJoin =
  | { status: 'matched'; attempt: ProviderAttempt }
  | { status: 'missing' }
  | { status: 'ambiguous' };

const DIGEST = /^[a-f0-9]{64}$/;

export function digestText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A digest of exactly the model-visible tool name, description and parameter schema. */
export function toolSchemaDigest(tool: ToolSchema): string | null {
  try {
    if (typeof tool.name !== 'string' || typeof tool.description !== 'string'
      || !tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) return null;
    const data: unknown = JSON.parse(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));
    const canonical = JSON.stringify(data, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value);
    return digestText(canonical);
  } catch { return null; }
}

export function trustedToolSchema(tool: ToolSchema, roots: readonly string[]): boolean {
  const digest = toolSchemaDigest(tool);
  return digest !== null && roots.includes(digest);
}

function serializedToolSchemasMatch(request: Request, body: unknown, roots: readonly string[]): boolean {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body); } catch { return false; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const wanted = request.tools ?? [];
  if (!Array.isArray(wanted)) return false;
  const asObject = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
  const keysOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every(key => keys.includes(key));
  const schema = (value: unknown, field: 'parameters' | 'input_schema' | 'parametersJsonSchema', extras: readonly string[]): ToolSchema | null => {
    const item = asObject(value);
    if (!item || !keysOnly(item, ['name', 'description', field, ...extras])
      || typeof item.name !== 'string' || typeof item.description !== 'string') return null;
    if ('strict' in item && item.strict !== null && typeof item.strict !== 'boolean') return null;
    if ('eager_input_streaming' in item && typeof item.eager_input_streaming !== 'boolean') return null;
    const parameters = asObject(item[field]);
    return parameters ? { name: item.name, description: item.description, parameters } : null;
  };
  const expected: string[] = [];
  for (const value of wanted) {
    const item = asObject(value);
    if (!item || item.type !== 'function') return false;
    const entry = schema(item, 'parameters', ['type', 'strict']);
    if (!entry || !trustedToolSchema(entry, roots)) return false;
    expected.push(toolSchemaDigest(entry)!);
  }
  const output = (parsed as Record<string, unknown>).tools;
  if (output === undefined || output === null) return expected.length === 0;
  if (!Array.isArray(output)) return false;
  const found: string[] = [];
  const add = (entry: ToolSchema | null): boolean => {
    if (!entry || !trustedToolSchema(entry, roots)) return false;
    found.push(toolSchemaDigest(entry)!);
    return true;
  };
  for (const value of output) {
    const item = asObject(value);
    if (!item) return false;
    if ('functionDeclarations' in item) {
      if (!keysOnly(item, ['functionDeclarations']) || !Array.isArray(item.functionDeclarations)) return false;
      for (const entry of item.functionDeclarations) if (!add(schema(entry, 'parametersJsonSchema', []))) return false;
    } else if (item.type === 'function' && 'function' in item) {
      if (!keysOnly(item, ['type', 'function']) || !add(schema(item.function, 'parameters', ['strict']))) return false;
    } else if (item.type === 'function') {
      if (!add(schema(item, 'parameters', ['type', 'strict']))) return false;
    } else if ('input_schema' in item) {
      if (!add(schema(item, 'input_schema', ['eager_input_streaming']))) return false;
    } else return false;
  }
  expected.sort();
  found.sort();
  return expected.length === found.length && expected.every((digest, index) => digest === found[index]);
}

/** Strict dispatch admits only mapped context text and known protocol fields. */
function serializedBodyIsMapped(
  request: Request,
  body: unknown,
  inputs: readonly Item[],
  sessionId?: string,
  reasoningTextsByIndex?: readonly (ReadonlySet<string> | undefined)[],
  syntheticCallIds?: ReadonlySet<string>,
  records: readonly ContextRecord[] = [],
): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  // `responsesInput()` inserts a synthetic reasoning item before a function call without a
  // recorded origin. It is protocol padding, not a model output; allow only that exact shape,
  // tied to the call id and the configured default text, and never let it cover other text.
  const SYNTHETIC_REASONING_TEXT = '-';
  const bodyInput = Array.isArray((body as Record<string, unknown>).input)
    ? (body as Record<string, unknown>).input as unknown[] : null;
  const syntheticIndexes = new Set<number>();
  const bodyToInputIndex = new Map<number, number>();
  const wireInputs = inputs.map((item, index) => ({ item, index }))
    .filter(({ item }) => !(item.type === 'message' && (item.role === 'system' || item.role === 'developer')));
  if (bodyInput) {
    const isSynthetic = (index: number): boolean => {
      const item = bodyInput[index];
      const next = bodyInput[index + 1];
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || !next || typeof next !== 'object' || Array.isArray(next)) return false;
      const reasoning = item as Record<string, unknown>;
      const call = next as Record<string, unknown>;
      if (reasoning.type !== 'reasoning' || typeof reasoning.id !== 'string'
        || !reasoning.id.startsWith('rs_') || reasoning.encrypted_content !== undefined
        || !Array.isArray(reasoning.summary) || reasoning.summary.length !== 0
        || !Array.isArray(reasoning.content) || reasoning.content.length !== 1) return false;
      const part = reasoning.content[0];
      if (!part || typeof part !== 'object' || Array.isArray(part)
        || (part as Record<string, unknown>).type !== 'reasoning_text'
        || (part as Record<string, unknown>).text !== SYNTHETIC_REASONING_TEXT) return false;
      if (call.type !== 'function_call' || typeof call.call_id !== 'string'
        || reasoning.id.slice(3) !== call.call_id || !syntheticCallIds?.has(call.call_id)) return false;
      return inputs.some(input => input.type === 'function_call' && input.call_id === call.call_id
        && input.name === call.name && input.arguments === call.arguments);
    };
    let inputCursor = 0;
    for (let index = 0; index < bodyInput.length; index++) {
      if (isSynthetic(index)) { syntheticIndexes.add(index); continue; }
      const entry = bodyInput[index];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const wire = entry as Record<string, unknown>;
      // Native Responses may omit reasoning when replay is disabled. Omitted entries carry no wire text.
      while (wireInputs[inputCursor]?.item.type === 'reasoning'
        && !(wire.type === 'reasoning' && wire.id === wireInputs[inputCursor]?.item.id)) inputCursor++;
      const source = wireInputs[inputCursor];
      if (!source || source.item.type !== wire.type) return false;
      bodyToInputIndex.set(index, source.index);
      inputCursor++;
    }
    while (wireInputs[inputCursor]?.item.type === 'reasoning') inputCursor++;
    if (inputCursor !== wireInputs.length) return false;
  }
  const keys = new Set([
    'model', 'input', 'instructions', 'messages', 'tools', 'reasoning', 'effort', 'temperature', 'max_output_tokens',
    'max_tokens', 'max_completion_tokens', 'stream', 'store', 'include', 'prompt_cache_key', 'stream_options',
    'include_usage', 'top_p', 'presence_penalty', 'frequency_penalty', 'parallel_tool_calls', 'tool_choice',
    'role', 'content', 'type', 'text', 'id', 'status', 'call_id', 'name', 'arguments', 'output', 'tool_calls',
    'function', 'tool_call_id', 'reasoning_content', 'reasoning_text', 'summary', 'encrypted_content', 'annotations', 'logprobs',
    'index', 'cache_control', 'system', 'thinking', 'budget_tokens', 'output_config', 'stop_sequences',
    'contents', 'parts', 'systemInstruction', 'generationConfig', 'thinkingConfig', 'thinkingBudget', 'maxOutputTokens',
    'topP', 'includeThoughts', 'thinkingLevel', 'functionCall', 'functionResponse', 'args', 'response', 'toolConfig', 'functionCallingConfig', 'mode',
    'allowedFunctionNames', 'is_error', 'tool_use_id', 'signature', 'thoughtSignature', 'reasoning_effort',
    'block_binding', 'prefix_mismatch_behavior', 'disable_parallel_tool_use',
    'chat_template_kwargs', 'enable_thinking',
  ]);
  const values = new Set(['message', 'input_text', 'output_text', 'text', 'function_call', 'function_call_output',
    'reasoning', 'reasoning_text', 'summary_text', 'refusal', 'function', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking',
    'ephemeral', 'auto', 'disabled', 'enabled', 'adaptive', 'none', 'high', 'low', 'medium', 'minimal', 'required',
    'user', 'assistant', 'system', 'developer', 'tool', 'model', 'in_progress', 'completed', 'incomplete',
    'between_tools', 'drop_block', 'any', 'xhigh', 'max',
    'AUTO', 'ANY', 'NONE', 'VALIDATED']);
  type WireRole = 'system' | 'user' | 'assistant' | 'tool' | 'none';
  const textInputs = inputs.map(item => ({ text: evidenceText(item), role: item.type === 'message'
    ? item.role === 'system' || item.role === 'developer' ? 'system' : item.role
    : item.type === 'function_call_output' ? 'tool' : 'assistant' })).filter(item => item.text)
    .sort((a, b) => b.text.length - a.text.length);
  const identifiers = new Set<string>();
  const argumentObjects: string[] = [];
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item);
  for (const item of inputs) {
    if (typeof item.id === 'string') identifiers.add(item.id);
    if (item.type === 'function_call') {
      identifiers.add(item.call_id); identifiers.add(item.name);
      try { argumentObjects.push(canonical(JSON.parse(item.arguments))); } catch { /* Invalid arguments remain text. */ }
    } else if (item.type === 'function_call_output') identifiers.add(item.call_id);
  }
  for (const tool of request.tools ?? []) if (tool.type === 'function') identifiers.add(tool.name);
  const matchesCall = (id: unknown, name: unknown, args: unknown): boolean => inputs.some(item => {
    if (item.type !== 'function_call' || item.call_id !== id || item.name !== name) return false;
    if (typeof args === 'string') return args === item.arguments;
    try { return canonical(args) === canonical(JSON.parse(item.arguments)); } catch { return false; }
  });
  const resultText = (value: unknown): string | null => {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return null;
    const parts: string[] = [];
    for (const part of value) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
      const item = part as Record<string, unknown>;
      if (typeof item.text === 'string') parts.push(item.text);
      else if (typeof item.refusal === 'string') parts.push(item.refusal);
      else return null;
    }
    return parts.join('');
  };
  const seenResults = new Set<string>();
  const matchesResult = (id: unknown, output: unknown, name?: unknown): boolean => {
    if (typeof id !== 'string' || seenResults.has(id)) return false;
    const results = inputs.filter((item) => item.type === 'function_call_output' && item.call_id === id);
    if (results.length !== 1 || resultText(output) !== itemText(results[0])) return false;
    if (name !== undefined) {
      const calls = inputs.filter((item) => item.type === 'function_call' && item.call_id === id);
      if (calls.length !== 1 || calls[0].type !== 'function_call' || calls[0].name !== name) return false;
    }
    seenResults.add(id);
    return true;
  };
  const covered = (text: string, role: WireRole): boolean => {
    let remaining = text;
    for (const source of textInputs) {
      const compatible = source.role === role || (role === 'user' && source.role === 'system');
      if (compatible) remaining = remaining.split(source.text).join('');
    }
    return remaining.trim().length === 0;
  };
  const valid = (value: unknown, path: string, key: string, role: WireRole = 'none'): boolean => {
    if (path === '$.tools') return true;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const bodyIndex = /^\$\.input\[(\d+)\]$/.exec(path);
      if (bodyIndex && syntheticIndexes.has(Number(bodyIndex[1]))) return true;
    }
    if (typeof value === 'string') {
      if (path === '$.model') return value === request.model;
      if (key === 'thoughtSignature') return value === 'skip_thought_signature_validator';
      if (path === '$.prompt_cache_key') return !!sessionId && value === sessionId;
      if (/^\$\.include\[\d+\]$/.test(path)) return value === 'reasoning.encrypted_content';
      if (['role', 'type', 'status', 'effort', 'reasoning_effort', 'thinkingLevel', 'mode', 'tool_choice', 'prefix_mismatch_behavior'].includes(key)) return values.has(value);
      if (['id', 'call_id', 'tool_call_id', 'tool_use_id', 'name'].includes(key)) return identifiers.has(value);
      const reasoningPath = /^\$\.input\[(\d+)\]\.(?:content|summary)\[\d+\]\.text$/.exec(path);
      if (reasoningPath) {
        const bodyIndex = Number(reasoningPath[1]);
        const inputIndex = bodyToInputIndex.get(bodyIndex);
        const source = inputIndex === undefined ? undefined : inputs[inputIndex];
        if (source?.type === 'reasoning') {
          const allowed = inputIndex === undefined ? undefined : reasoningTextsByIndex?.[inputIndex];
          return allowed ? allowed.has(value) : false;
        }
      }
      return covered(value, role);
    }
    if (value === null) return true;
    if (typeof value === 'number') {
      const configured: Record<string, unknown> = {
        temperature: request.temperature, top_p: request.top_p, topP: request.top_p,
        presence_penalty: request.presence_penalty, frequency_penalty: request.frequency_penalty,
        max_output_tokens: request.max_output_tokens, max_tokens: request.max_output_tokens ?? 16000,
        max_completion_tokens: request.max_output_tokens, maxOutputTokens: request.max_output_tokens,
      };
      if (key === 'thinkingBudget') return [-1, 0, 1024, 8192, 24576].includes(value);
      if (key === 'index') return Number.isSafeInteger(value) && value >= 0 && value <= inputs.length;
      return Object.hasOwn(configured, key) && configured[key] === value;
    }
    if (typeof value === 'boolean') {
      if (key === 'store') return value === false;
      return ['stream', 'include_usage', 'includeThoughts', 'parallel_tool_calls', 'is_error', 'disable_parallel_tool_use', 'enable_thinking'].includes(key);
    }
    if (Array.isArray(value)) return value.every((item, index) => valid(item, `${path}[${index}]`, key, role));
    if (typeof value !== 'object') return false;
    const object = value as Record<string, unknown>;
    let scope = role;
    if (path === '$.system' || path === '$.systemInstruction') scope = 'system';
    if (object.role === 'system' || object.role === 'developer') scope = 'system';
    else if (object.role === 'user') scope = 'user';
    else if (object.role === 'assistant' || object.role === 'model') scope = 'assistant';
    else if (object.role === 'tool') scope = 'tool';
    if (object.type === 'function_call' || object.type === 'tool_use' || object.functionCall) scope = 'assistant';
    if (object.type === 'function_call_output' || object.type === 'tool_result' || object.functionResponse) scope = 'tool';
    if (object.type === 'function_call_output' && !matchesResult(object.call_id, object.output)) return false;
    if (object.role === 'tool' && !matchesResult(object.tool_call_id, object.content)) return false;
    if (object.type === 'tool_result' && !matchesResult(object.tool_use_id, object.content)) return false;
    if ('functionResponse' in object) {
      if (!object.functionResponse || typeof object.functionResponse !== 'object' || Array.isArray(object.functionResponse)) return false;
      const result = object.functionResponse as Record<string, unknown>;
      if (typeof result.name !== 'string') return false;
      const response = result.response && typeof result.response === 'object' && !Array.isArray(result.response)
        ? result.response as Record<string, unknown> : null;
      if (!response || !matchesResult(result.id, response.output, result.name)) return false;
    }
    if (object.type === 'tool_use' && !matchesCall(object.id, object.name, object.input)) return false;
    if (object.type === 'function_call' && !matchesCall(object.call_id, object.name, object.arguments)) return false;
    if (object.type === 'function' && object.function && typeof object.function === 'object') {
      const call = object.function as Record<string, unknown>;
      if (!matchesCall(object.id, call.name, call.arguments)) return false;
    }
    if (object.functionCall && typeof object.functionCall === 'object') {
      const call = object.functionCall as Record<string, unknown>;
      if (!matchesCall(call.id, call.name, call.args)) return false;
    }
    if ((key === 'args' || (key === 'input' && path !== '$.input')) && argumentObjects.includes(canonical(value))) return true;
    for (const [childKey, item] of Object.entries(value)) {
      if (!keys.has(childKey)) {
        return false;
      }
      const nextRole = path === '$' && (childKey === 'instructions' || childKey === 'system' || childKey === 'systemInstruction') ? 'system' : scope;
      if (!valid(item, `${path}.${childKey}`, childKey, nextRole)) {
        return false;
      }
    }
    return true;
  };
  // Chat transports may move image parts into one user message immediately after tool results.
  const messages = (body as Record<string, unknown>).messages;
  if (Array.isArray(messages)) {
    let precedingResults: string[] = [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      const path = `$.messages[${index}]`;
      const content = message?.content;
      if (message?.role === 'user' && Array.isArray(content) && content.length
        && content.every((part) => part?.type === 'image_url')) {
        if (Object.keys(message).length !== 2 || !precedingResults.length) return false;
        const refs = records.flatMap(({ item, context }) => item.type === 'function_call_output'
          && precedingResults.includes(item.call_id) ? context.blobs ?? [] : []);
        let nextRef = 0;
        for (const part of content) {
          const image = part.image_url;
          if (Object.keys(part).length !== 2 || !image || typeof image !== 'object' || Array.isArray(image)
            || Object.keys(image).length !== 1 || typeof image.url !== 'string') return false;
          const match = refs.findIndex((ref, refIndex) => refIndex >= nextRef && matchesLogImageDataUrl(ref, image.url));
          if (match < 0) return false;
          nextRef = match + 1;
        }
      } else if (!valid(message, path, 'messages')) return false;
      if (message?.role === 'tool') precedingResults.push(message.tool_call_id);
      else precedingResults = [];
    }
    const { messages: _messages, ...rest } = body as Record<string, unknown>;
    return valid(rest, '$', '');
  }
  return valid(body, '$', '');
}

function structuredArgumentProofs(body: unknown, input: Extract<Item, { type: 'function_call' }>): SerializedValueProof[] {
  let parsed: unknown;
  try { parsed = JSON.parse(input.arguments); } catch { return []; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item);
  const expected = canonical(parsed);
  const proofs: SerializedValueProof[] = [];
  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((entry, index) => visit(entry, `${path}[${index}]`)); return; }
    const item = value as Record<string, unknown>;
    const matches = (candidate: unknown): boolean => !!candidate && typeof candidate === 'object' && !Array.isArray(candidate)
      && canonical(candidate) === expected;
    if (item.type === 'tool_use' && item.id === input.call_id && item.name === input.name && matches(item.input)) {
      proofs.push({ field: `${path}.input`, valueDigest: digestText(expected), inputDigest: digestText(input.arguments) });
    }
    const call = item.functionCall;
    if (call && typeof call === 'object' && !Array.isArray(call)) {
      const fn = call as Record<string, unknown>;
      if (fn.id === input.call_id && fn.name === input.name && matches(fn.args)) {
        proofs.push({ field: `${path}.functionCall.args`, valueDigest: digestText(expected), inputDigest: digestText(input.arguments) });
      }
    }
    for (const [key, child] of Object.entries(item)) visit(child, `${path}.${key}`);
  };
  visit(body, '$');
  return proofs;
}

export function sourceAttachment(
  text: string,
  source: Omit<EvidenceAttachment, 'segment'>,
  start = 0,
  end = text.length,
): EvidenceAttachment {
  return { ...source, segment: { start, end, digest: digestText(text.slice(start, end)) } };
}

export function joinResponseAttempt(responseId: string, attempts: readonly ProviderAttempt[]): ResponseAttemptJoin {
  const matches = attempts.filter(attempt => attempt.responseId === responseId);
  if (matches.length === 0) return { status: 'missing' };
  if (matches.length !== 1) return { status: 'ambiguous' };
  return { status: 'matched', attempt: matches[0] };
}

export function joinAttemptId(attemptId: string, attempts: readonly ProviderAttempt[]): ResponseAttemptJoin {
  const matches = attempts.filter(attempt => attempt.id === attemptId);
  if (matches.length === 0) return { status: 'missing' };
  if (matches.length !== 1) return { status: 'ambiguous' };
  return { status: 'matched', attempt: matches[0] };
}

export function inspectRequestEvidence(
  request: Request,
  records: readonly ContextRecord[],
  body: unknown,
  generationEvidence: readonly GenerationEvidenceEnvelope[] = [],
  verifyDependency?: SourceDependencyVerifier,
  trustedToolDigests?: readonly string[],
  sessionId?: string,
  canonicalizeSource?: (source: SourceExposureRef) => SourceExposureRef | null,
): EvidenceInspection {
  const input = request.input;
  if (!Array.isArray(input) || input.length !== records.length) {
    return {
      mappingState: 'missing', exposedSources: [],
      items: records.map(record => ({ itemId: record.item.id ?? '', disposition: 'unknown-derived-incomplete', mappingState: 'missing', exposedSources: [], spans: [] })),
      serializedBodyDigest: digestText(typeof body === 'string' ? body : JSON.stringify(body ?? null)),
    };
  }
  let parsedBody = body;
  if (typeof body === 'string') {
    try { parsedBody = JSON.parse(body); }
    catch { parsedBody = null; }
  }
  const evidenceById = new Map(generationEvidence.map(envelope => [envelope.id, envelope]));
  const reasoningTextsByIndex = records.map((record, index) => {
    if (record.item.type !== 'reasoning') return undefined;
    const item = input[index];
    if (!item || item.type !== 'reasoning') return undefined;
    const generated = generatedCoverage(record, item, evidenceById);
    if (!generated) return undefined;
    const texts = reasoningTexts(record.item);
    const allowed = new Set([texts.summary, texts.content].filter(text => text.length > 0));
    return allowed.size ? allowed : undefined;
  });
  const syntheticCallIds = new Set(records.flatMap(record => record.item.type === 'function_call' && !record.context.origin
    ? [record.item.call_id] : []));
  const result = inspectEvidence(records, input, collectStringLeaves(parsedBody), true, generationEvidence, verifyDependency,
    digestText(typeof body === 'string' ? body : JSON.stringify(body ?? null)), parsedBody, canonicalizeSource);
  return trustedToolDigests && (!serializedToolSchemasMatch(request, parsedBody, trustedToolDigests)
    || !serializedBodyIsMapped(request, parsedBody, input, sessionId, reasoningTextsByIndex, syntheticCallIds, records))
    ? { ...result, mappingState: combineEvidenceStates(result.mappingState, 'missing') } : result;
}

export function inspectContextEvidence(
  records: readonly ContextRecord[],
  options: {
    ignoreSystem?: boolean;
    ignoreHead?: boolean;
    generationEvidence?: readonly GenerationEvidenceEnvelope[];
    verifyDependency?: SourceDependencyVerifier;
    canonicalizeSource?: (source: SourceExposureRef) => SourceExposureRef | null;
  } = {},
): EvidenceInspection {
  const kept = records.filter(record => !(options.ignoreSystem && record.item.type === 'message' && record.item.role === 'system')
    && !(options.ignoreHead && record.context.head));
  return inspectEvidence(
    kept,
    kept.map(inputItem),
    [],
    false,
    options.generationEvidence ?? [],
    options.verifyDependency,
    undefined,
    undefined,
    options.canonicalizeSource,
  );
}

export function combineEvidenceStates(...states: EvidenceMappingState[]): EvidenceMappingState {
  if (states.includes('ambiguous')) return 'ambiguous';
  if (states.includes('stale')) return 'stale';
  if (states.includes('unverified')) return 'unverified';
  if (states.includes('missing')) return 'missing';
  return 'complete';
}

function inspectEvidence(
  records: readonly ContextRecord[],
  inputs: readonly Item[],
  bodyStrings: readonly { field: string; value: string }[],
  requireBody: boolean,
  generationEvidence: readonly GenerationEvidenceEnvelope[],
  verifyDependency?: SourceDependencyVerifier,
  serializedBodyDigest?: string,
  serializedBody?: unknown,
  canonicalizeSource?: (source: SourceExposureRef) => SourceExposureRef | null,
): EvidenceInspection {
  const states: EvidenceMappingState[] = [];
  const exposed = new Map<string, SourceExposureRef>();
  const tupleDigests = new Map<string, string>();
  const textCounts = new Map<string, number>();
  const evidenceById = new Map(generationEvidence.map(envelope => [envelope.id, envelope]));
  const canonicalCache = canonicalizeSource ? new Map<string, SourceExposureRef | null>() : undefined;
  const items: EvidenceItemCoverage[] = [];
  for (const item of inputs) {
    const text = evidenceText(item);
    if (text.trim()) textCounts.set(text, (textCounts.get(text) ?? 0) + 1);
  }
  const bodyMatches = new Map<string, SerializedTextRange[]>();
  const matchCursor = new Map<string, number>();
  const bodyRangesFor = (text: string): SerializedTextRange[] => {
    const cached = bodyMatches.get(text);
    if (cached) return cached;
    const matches: SerializedTextRange[] = [];
    for (const leaf of bodyStrings) {
      let from = 0;
      while (from <= leaf.value.length) {
        const start = leaf.value.indexOf(text, from);
        if (start < 0) break;
        matches.push({ field: leaf.field, start, end: start + text.length, digest: digestText(text) });
        from = start + Math.max(1, text.length);
      }
    }
    bodyMatches.set(text, matches);
    return matches;
  };

  records.forEach((record, index) => {
    const itemId = record.item.id ?? '';
    const itemStates: EvidenceMappingState[] = [];
    const itemSources = new Map<string, SourceExposureRef>();
    const spanCoverage: EvidenceSpanCoverage[] = [];
    let serializedItemRange: SerializedTextRange | null = null;
    const addState = (state: EvidenceMappingState): void => { states.push(state); itemStates.push(state); };
    const input = inputs[index];
    if (!input || JSON.stringify(inputItem(record)) !== JSON.stringify(input)) {
      addState('missing');
      items.push({ itemId, disposition: 'unknown-derived-incomplete', mappingState: 'missing', exposedSources: [], spans: [] });
      return;
    }

    const text = evidenceText(input);
    const structuredMatches = requireBody && input.type === 'function_call' ? structuredArgumentProofs(serializedBody, input) : [];
    const serializedValue = structuredMatches.length === 1 ? structuredMatches[0] : undefined;
    const generated = generatedCoverage(record, input, evidenceById);
    const proofCoversReasoningBody = input.type === 'reasoning' && generated !== null;
    if (structuredMatches.length > 1) addState('ambiguous');
    if (requireBody && text.trim() && !serializedValue && structuredMatches.length === 0 && !proofCoversReasoningBody) {
      const allMatches = bodyRangesFor(text);
      const expected = textCounts.get(text) ?? 1;
      const exactMatches = allMatches.filter(match => match.start === 0 && bodyStrings.some(leaf =>
        leaf.field === match.field && leaf.value.length === text.length));
      const matches = exactMatches.length === expected ? exactMatches : allMatches;
      if (matches.length !== expected) addState(matches.length > expected ? 'ambiguous' : 'missing');
      else {
        const ordinal = matchCursor.get(text) ?? 0;
        serializedItemRange = matches[ordinal] ?? null;
        matchCursor.set(text, ordinal + 1);
        if (!serializedItemRange) addState('missing');
      }
    }
    const attachments = Array.isArray(record.context.evidence) ? record.context.evidence : [];
    if (record.context.evidence !== undefined && !Array.isArray(record.context.evidence)) addState('unverified');
    const covered = new Uint8Array(text.length);
    const visible = !requireBody || !text.trim() || serializedItemRange !== null || !!serializedValue || proofCoversReasoningBody;
    if (text.trim() && !visible) addState('missing');

    const independentItemValid = input.type === 'function_call' && input.name === 'external_event_frame' && input.arguments === '{}'
      && record.context.sourceIndependentItemDigest === digestText(JSON.stringify(input));
    if (hasUnmappedContent(record, independentItemValid, generated !== null)) addState('missing');
    if (input.type === 'function_call' && input.arguments.trim() && requireBody && !serializedValue && bodyRangesFor(input.arguments).length === 0) addState('missing');

    const independentSpans = record.context.sourceIndependentSpans;
    if (independentSpans !== undefined && !Array.isArray(independentSpans)) addState('unverified');
    for (const span of Array.isArray(independentSpans) ? independentSpans : []) {
      if (span.origin !== 'user-input' && span.origin !== 'core-generated') { addState('unverified'); continue; }
      if (!validSpan(text, span.start, span.end, span.digest)) { addState('unverified'); continue; }
      for (let at = span.start; at < span.end; at++) covered[at] = 1;
      spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'complete', [], serializedItemRange));
    }

    const sourceMapSpans = record.context.sourceMapSpans;
    if (sourceMapSpans !== undefined && !Array.isArray(sourceMapSpans)) addState('unverified');
    for (const span of Array.isArray(sourceMapSpans) ? sourceMapSpans : []) {
      if (!validSpan(text, span.start, span.end, span.digest)) {
        addState('unverified');
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, 'unknown-derived', 'unverified', [], serializedItemRange));
        continue;
      }
      for (let at = span.start; at < span.end; at++) covered[at] = 1;
      if (span.origin === 'unknown-derived') {
        addState('missing');
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'missing', [], serializedItemRange));
        continue;
      }
      if (span.origin === 'unverified-derived') {
        addState('unverified');
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'unverified', [], serializedItemRange));
        continue;
      }
      if (span.origin === 'generation-derived') {
        const proof = span.generationProof;
        const generation = proof && evidenceById.get(proof.evidenceId);
        const sourceInput = proof?.item;
        const sourceText = sourceInput?.type === 'message' && sourceInput.role === 'assistant' ? evidenceText(sourceInput) : '';
        const sourceDigests = generation?.outputMessageDigests ?? [];
        const sourceDigest = sourceInput ? digestText(JSON.stringify(sourceInput)) : '';
        const sameSources = sourceSetKey(span.exposedSources ?? []) === sourceSetKey(generation?.exposedSources ?? []);
        const valid = !!proof && !!generation && generation.requestState === 'sent' && generation.responseJoinState === 'matched'
          && generation.mappingState === 'complete' && generation.actualEvidenceUsed === 'unknown'
          && sourceDigests.filter(digest => digest === sourceDigest).length === 1 && sameSources
          && validSourceRefs(generation.exposedSources) && validSpan(sourceText, proof.startUtf16, proof.endUtf16, span.digest)
          && sourceText.slice(proof.startUtf16, proof.endUtf16) === text.slice(span.start, span.end);
        if (!valid || !generation) {
          addState('unverified');
          spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'unverified', [], serializedItemRange));
        } else {
          const canonicalSources = generation.exposedSources.map(source => addExposure(source, itemSources, exposed, tupleDigests, addState, canonicalizeSource, canonicalCache));
          spanCoverage.push({ ...makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'complete', canonicalSources, serializedItemRange), generationEvidenceId: generation.id });
        }
        continue;
      }
      if (span.origin === 'hindsight-source' || span.origin === 'source-identity' || span.origin === 'artifact-derived') {
        const sources = span.exposedSources ?? [];
        if (sources.length === 0 || !validSourceRefs(sources)) {
          addState('unverified');
          spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'unverified', [], serializedItemRange));
          continue;
        }
        const canonicalSources = sources.map(source => addExposure(source, itemSources, exposed, tupleDigests, addState, canonicalizeSource, canonicalCache));
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'complete', canonicalSources, serializedItemRange, span.sourceProof));
        continue;
      }
      if (span.origin === 'user-config') {
        if (span.exposedSources?.length) {
          addState('unverified');
          spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'unverified', [], serializedItemRange));
          continue;
        }
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'complete', [], serializedItemRange));
        continue;
      }
      if (span.origin === 'user-input' || span.origin === 'core-generated') {
        if (span.exposedSources?.length) {
          addState('unverified');
          spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'unverified', [], serializedItemRange));
          continue;
        }
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, span.origin, 'complete', [], serializedItemRange));
      } else {
        addState('unverified');
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, 'unknown-derived', 'unverified', [], serializedItemRange));
      }
    }

    const dependencySpans = record.context.sourceDependencySpans;
    if (dependencySpans !== undefined && !Array.isArray(dependencySpans)) addState('unverified');
    for (const span of Array.isArray(dependencySpans) ? dependencySpans : []) {
      // A source-free dependency span (the Host's fixed notice or a Host-rendered note part) has
      // nothing to revalidate. Its proof lives only in process memory, so after a restart it is
      // discharged by the exact Host span the same record already carries, never by an unverified
      // body and never for a span that names a source.
      const hostCovered = Array.isArray(span.exposedSources) && span.exposedSources.length === 0
        && (record.context.sourceMapSpans ?? []).some(mapped => mapped.origin === 'core-generated'
          && mapped.start === span.start && mapped.end === span.end && mapped.digest === span.digest);
      const currentSources = hostCovered ? []
        : validSpan(text, span.start, span.end, span.digest)
          && validSourceRefs(span.exposedSources)
          ? verifyDependency?.(span, text.slice(span.start, span.end)) ?? null
          : null;
      if (!currentSources || !validSourceRefs(currentSources)) {
        addState('unverified');
        spanCoverage.push(makeSpanCoverage(span.start, span.end, span.digest, 'generation-derived', 'unverified', [], serializedItemRange));
        continue;
      }
      for (let at = span.start; at < span.end; at++) covered[at] = 1;
      const canonicalSources = (!requireBody || visible)
        ? currentSources.map(source => addExposure(source, itemSources, exposed, tupleDigests, addState, canonicalizeSource, canonicalCache))
        : currentSources;
      const state: EvidenceMappingState = requireBody && !visible ? 'missing' : 'complete';
      if (state !== 'complete') addState(state);
      spanCoverage.push({ ...makeSpanCoverage(span.start, span.end, span.digest, 'generation-derived', state, canonicalSources, serializedItemRange),
        generationEvidenceId: span.proofId });
    }

    if (independentItemValid || generated) {
      for (let at = 0; at < covered.length; at++) covered[at] = 1;
    }
    if (independentItemValid && input.type === 'function_call' && input.arguments.length > 0) {
      spanCoverage.push(makeSpanCoverage(0, text.length, digestText(text), 'core-generated', 'complete', [], serializedItemRange));
    }
    if (generated && visible) {
      const canonicalSources = generated.exposedSources.map(source => addExposure(source, itemSources, exposed, tupleDigests, addState, canonicalizeSource, canonicalCache));
      if (text.length > 0) spanCoverage.push({ ...makeSpanCoverage(0, text.length, digestText(text), 'generation-derived', 'complete', canonicalSources, serializedItemRange), generationEvidenceId: generated.id });
    }

    for (const attachment of attachments) {
      const validity = validateAttachment(attachment, text);
      if (validity.state !== 'complete') { addState(validity.state); continue; }
      if (requireBody && !visible) { addState('missing'); spanCoverage.push(makeSpanCoverage(attachment.segment.start, attachment.segment.end, attachment.segment.digest, 'hindsight-source', 'missing', [], serializedItemRange)); continue; }
      for (let at = attachment.segment.start; at < attachment.segment.end; at++) covered[at] = 1;
      const sourceRef: SourceExposureRef = {
        bankId: attachment.bankId,
        endpoint: attachment.endpoint,
        documentId: attachment.documentId,
        validatedEpoch: attachment.validatedEpoch,
        revisionState: attachment.revisionState,
        validationStatus: attachment.validationStatus,
        validationReceipt: attachment.validationReceipt,
        contentDigest: attachment.contentDigest,
      };
      const canonicalRef = addExposure(sourceRef, itemSources, exposed, tupleDigests, addState, canonicalizeSource, canonicalCache);
      spanCoverage.push(makeSpanCoverage(attachment.segment.start, attachment.segment.end, attachment.segment.digest,
        'hindsight-source', 'complete', [canonicalRef], serializedItemRange, attachment.segment.sourceProof));
    }

    let uncovered = false;
    let gapStart = -1;
    for (let at = 0; at < text.length; at++) {
      const missing = !/\s/u.test(text[at]) && covered[at] !== 1;
      if (missing && gapStart < 0) gapStart = at;
      if (!missing && gapStart >= 0) {
        uncovered = true;
        const end = at;
        spanCoverage.push(makeSpanCoverage(gapStart, end, digestText(text.slice(gapStart, end)), 'unknown-derived', 'missing', [], serializedItemRange));
        gapStart = -1;
      }
    }
    if (gapStart >= 0) {
      uncovered = true;
      spanCoverage.push(makeSpanCoverage(gapStart, text.length, digestText(text.slice(gapStart)), 'unknown-derived', 'missing', [], serializedItemRange));
    }
    if (uncovered) addState('missing');
    if (serializedValue) {
      const whole = spanCoverage.filter(span => span.start === 0 && span.end === text.length);
      if (whole.length === 0 || spanCoverage.some(span => span.exposedSources.length > 0 && (span.start !== 0 || span.end !== text.length))) addState('missing');
      for (const span of whole) span.serializedValues = [serializedValue];
    }
    const mappingState = itemStates.length ? combineEvidenceStates(...itemStates) : 'complete';
    const hasGenerationOrigin = spanCoverage.some(span => span.origin === 'generation-derived');
    const disposition: EvidenceDisposition = mappingState !== 'complete' ? 'unknown-derived-incomplete'
      : itemSources.size > 0 ? 'verified-source-bearing' : hasGenerationOrigin ? 'verified-derived' : 'provably-source-independent';
    items.push({ itemId, disposition, mappingState, exposedSources: [...itemSources.values()], spans: spanCoverage });
  });
  if (records.length !== inputs.length) states.push('missing');
  return { mappingState: states.length ? combineEvidenceStates(...states) : 'complete', exposedSources: [...exposed.values()], items,
    ...(serializedBodyDigest ? { serializedBodyDigest } : {}) };
}

function makeSpanCoverage(
  start: number,
  end: number,
  digest: string,
  origin: SourceMapOrigin,
  mappingState: EvidenceMappingState,
  exposedSources: readonly SourceExposureRef[],
  itemRange: SerializedTextRange | null,
  sourceProof?: SourceSliceProof,
): EvidenceSpanCoverage {
  const relativeStart = itemRange ? start : -1;
  const relativeEnd = itemRange ? end : -1;
  const serializedRanges = itemRange && relativeStart >= 0 && relativeEnd > relativeStart
    ? [{ field: itemRange.field, start: itemRange.start + relativeStart, end: itemRange.start + relativeEnd, digest }]
    : [];
  return { start, end, digest, origin, mappingState, exposedSources: [...exposedSources], serializedRanges,
    ...(sourceProof ? { sourceProof: structuredClone(sourceProof) } : {}) };
}

function sourceRefCacheKey(source: SourceExposureRef): string {
  return JSON.stringify([source.bankId, source.endpoint, source.documentId, source.validatedEpoch,
    source.revisionState, source.validationStatus, source.validationReceipt, source.contentDigest]);
}

function addExposure(
  source: SourceExposureRef,
  itemSources: Map<string, SourceExposureRef>,
  exposed: Map<string, SourceExposureRef>,
  tupleDigests: Map<string, string>,
  addState: (state: EvidenceMappingState) => void,
  canonicalizeSource?: (source: SourceExposureRef) => SourceExposureRef | null,
  canonicalCache?: Map<string, SourceExposureRef | null>,
): SourceExposureRef {
  if (!validSourceRefs([source])) { addState('unverified'); return source; }
  let canonical: SourceExposureRef | null | undefined;
  if (canonicalizeSource) {
    if (canonicalCache) {
      const key = sourceRefCacheKey(source);
      if (canonicalCache.has(key)) {
        canonical = canonicalCache.get(key);
      } else {
        canonical = canonicalizeSource(source);
        canonicalCache.set(key, canonical ?? null);
      }
    } else {
      canonical = canonicalizeSource(source);
    }
  }
  if (canonical && validSourceRefs([canonical]) && canonical.bankId === source.bankId
    && canonical.endpoint === source.endpoint && canonical.documentId === source.documentId
    && canonical.contentDigest === source.contentDigest) source = canonical;
  const tuple = JSON.stringify([source.bankId, source.endpoint, source.documentId]);
  const sourceDigest = JSON.stringify([source.validatedEpoch, source.contentDigest, source.validationReceipt]);
  const previous = tupleDigests.get(tuple);
  if (previous !== undefined && previous !== sourceDigest) { addState('ambiguous'); return source; }
  tupleDigests.set(tuple, sourceDigest);
  itemSources.set(tuple, source);
  exposed.set(tuple, source);
  return source;
}

function sourceSetKey(sources: readonly SourceExposureRef[]): string {
  return JSON.stringify(sources.map(source => JSON.stringify([source.bankId, source.endpoint, source.documentId,
    source.validatedEpoch, source.revisionState, source.validationStatus, source.validationReceipt, source.contentDigest])).sort());
}

export function validSourceRefs(sources: readonly SourceExposureRef[]): boolean {
  return sources.every(source => Boolean(source)
    && [source.bankId, source.endpoint, source.documentId, source.validatedEpoch, source.validationReceipt]
      .every(value => typeof value === 'string' && value.trim().length > 0)
    && source.validationStatus === 'validated' && source.revisionState === 'current'
    && DIGEST.test(source.contentDigest));
}

function validSpan(text: string, start: number, end: number, digest: string): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length || !DIGEST.test(digest)) return false;
  const excerpt = text.slice(start, end);
  for (let at = 0; at < excerpt.length; at++) {
    const code = excerpt.charCodeAt(at);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = excerpt.charCodeAt(++at);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return digestText(excerpt) === digest;
}

function generatedCoverage(
  record: ContextRecord,
  input: Item,
  evidenceById: ReadonlyMap<string, GenerationEvidenceEnvelope>,
): GenerationEvidenceEnvelope | null {
  const id = record.context.generationEvidenceId;
  if (!id || record.context.responseStatus !== 'completed'
    || record.context.generationEvidenceItemDigest !== digestText(JSON.stringify(input))) return null;
  const envelope = evidenceById.get(id);
  if (!envelope || envelope.id !== id || envelope.requestState !== 'sent'
    || envelope.responseJoinState !== 'matched' || envelope.mappingState !== 'complete'
    || envelope.actualEvidenceUsed !== 'unknown' || !record.context.responseId
    || envelope.responseId !== record.context.responseId || !validSourceRefs(envelope.exposedSources)) return null;
  if (input.type === 'function_call') {
    const output = envelope.outputToolCalls.filter(item => item.toolCallId === input.call_id
      && item.responseId === record.context.responseId && item.joinState === 'matched');
    if (output.length !== 1 || output[0].outputDigest !== digestText(JSON.stringify(input))) return null;
  } else if (input.type === 'reasoning') {
    if (record.item.type !== 'reasoning' || !envelope.outputReasoning) return null;
    const digest = digestText(JSON.stringify(input));
    const matches = envelope.outputReasoning.filter(item => item.itemDigest === digest);
    if (matches.length !== 1) return null;
    const texts = reasoningTexts(record.item);
    if (digestText(texts.summary) !== matches[0].summaryDigest
      || digestText(texts.content) !== matches[0].contentDigest) return null;
  } else if (input.type !== 'message' || input.role !== 'assistant'
    || envelope.outputMessageDigests?.filter(digest => digest === digestText(JSON.stringify(input))).length !== 1) return null;
  return envelope;
}

function validateAttachment(value: unknown, text: string): { state: EvidenceMappingState } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { state: 'unverified' };
  const attachment = value as EvidenceAttachment;
  if (attachment.validationStatus !== 'validated' || attachment.revisionState !== 'current') {
    return { state: attachment.validationStatus === 'stale' || attachment.revisionState === 'superseded' ? 'stale' : 'unverified' };
  }
  if (![attachment.bankId, attachment.endpoint, attachment.documentId, attachment.validatedEpoch, attachment.validationReceipt].every(value => typeof value === 'string' && value.trim())
    || !DIGEST.test(attachment.contentDigest)
    || !Number.isInteger(attachment.segment?.start) || !Number.isInteger(attachment.segment?.end)
    || attachment.segment.start < 0 || attachment.segment.end <= attachment.segment.start || attachment.segment.end > text.length
    || !DIGEST.test(attachment.segment.digest)) return { state: 'unverified' };
  return digestText(text.slice(attachment.segment.start, attachment.segment.end)) === attachment.segment.digest
    ? { state: 'complete' }
    : { state: 'unverified' };
}

function hasUnmappedContent(record: ContextRecord, independentItemValid: boolean, generated: boolean): boolean {
  const { item } = record;
  if (item.type === 'function_call') return item.arguments.trim().length > 0 && !independentItemValid && !generated;
  if (item.type === 'message') return Array.isArray(item.content) && item.content.some(part => !('text' in part) && part.type !== 'refusal');
  if (item.type === 'function_call_output') return Array.isArray(item.output) && item.output.some(part => !('text' in part));
  return item.type === 'reasoning' && Boolean(item.encrypted_content) && !generated;
}

function collectStringLeaves(value: unknown, field = '$', out: Array<{ field: string; value: string }> = []): Array<{ field: string; value: string }> {
  if (typeof value === 'string') out.push({ field, value });
  else if (Array.isArray(value)) value.forEach((item, index) => collectStringLeaves(item, `${field}[${index}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) collectStringLeaves(item, `${field}.${key}`, out);
  }
  return out;
}

function evidenceText(item: Item): string {
  return item.type === 'function_call' ? item.arguments : itemText(item);
}

/** Process-local metadata only; no request text or source body is retained. */
export class GenerationEvidenceStore {
  private readonly sessions = new Map<string, GenerationEvidenceEnvelope[]>();

  record(envelope: GenerationEvidenceEnvelope): void {
    const entries = this.sessions.get(envelope.sessionId) ?? [];
    const at = entries.findIndex(entry => entry.id === envelope.id);
    const copy = structuredClone(envelope);
    if (at >= 0) entries[at] = copy;
    else entries.push(copy);
    if (entries.length > 200) entries.splice(0, entries.length - 200);
    if (!this.sessions.has(envelope.sessionId) && this.sessions.size >= 64) {
      const oldest = this.sessions.keys().next().value as string | undefined;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    this.sessions.delete(envelope.sessionId);
    this.sessions.set(envelope.sessionId, entries);
  }

  findByIds(ids: readonly string[]): readonly GenerationEvidenceEnvelope[] {
    const wanted = new Set(ids);
    const found = new Map<string, GenerationEvidenceEnvelope | null>();
    for (const entries of this.sessions.values()) for (const envelope of entries) {
      if (!wanted.has(envelope.id)) continue;
      found.set(envelope.id, found.has(envelope.id) ? null : envelope);
    }
    return [...found.values()].filter((entry): entry is GenerationEvidenceEnvelope => entry !== null).map(entry => structuredClone(entry));
  }

  get(sessionId: string): readonly GenerationEvidenceEnvelope[] {
    const entries = this.sessions.get(sessionId) ?? [];
    if (this.sessions.has(sessionId)) {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, entries);
    }
    return structuredClone(entries);
  }
}
