/**
 * Unified Creator Sidecar LLM Client (Phase 1 Base Routing).
 *
 * Guarantees:
 * - Zero `reasoning_effort: 'low'` anywhere in the Douyin creator pipeline.
 * - Strictly reads `choices[0].message.content` for JSON extraction (ignores `reasoning_content`).
 * - When a `'max'` profile times out (AbortError) or returns empty `content`, retries ONCE downgraded
 *   to `'high'` (never down to `'low'`).
 */

export type CreatorSidecarProfileName =
  | 'scout_triage'
  | 'editorial_curator'
  | 'script_writer'
  | 'blind_critic'
  | 'storyboard_director'
  | 'vision_qa'
  | 'album_coherence';

export type CreatorReasoningEffort = 'high' | 'max';

export interface CreatorSidecarProfileConfig {
  reasoning_effort: CreatorReasoningEffort;
  max_tokens: number;
  timeoutMs: number;
  temperature: number;
}

export const CREATOR_SIDECAR_PROFILES: Readonly<Record<CreatorSidecarProfileName, CreatorSidecarProfileConfig>> = {
  scout_triage: {
    reasoning_effort: 'high',
    max_tokens: 8192,
    timeoutMs: 90_000,
    temperature: 0.1,
  },
  editorial_curator: {
    reasoning_effort: 'max',
    max_tokens: 16384,
    timeoutMs: 120_000,
    temperature: 0.1,
  },
  script_writer: {
    reasoning_effort: 'max',
    max_tokens: 16384,
    timeoutMs: 150_000,
    temperature: 0.65,
  },
  blind_critic: {
    reasoning_effort: 'max',
    max_tokens: 16384,
    timeoutMs: 150_000,
    temperature: 0.1,
  },
  storyboard_director: {
    reasoning_effort: 'max',
    max_tokens: 24576,
    timeoutMs: 300_000,
    temperature: 0.25,
  },
  vision_qa: {
    reasoning_effort: 'high',
    max_tokens: 8192,
    timeoutMs: 90_000,
    temperature: 0.1,
  },
  album_coherence: {
    reasoning_effort: 'max',
    max_tokens: 16384,
    timeoutMs: 120_000,
    temperature: 0.1,
  },
};

export interface CreatorSidecarEndpoint {
  baseUrl: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export type CreatorSidecarMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } }
    >;

export interface CreatorSidecarMessage {
  role: 'system' | 'user' | 'assistant';
  content: CreatorSidecarMessageContent;
}

export interface CallCreatorSidecarInput {
  profile: CreatorSidecarProfileName;
  endpoint: CreatorSidecarEndpoint;
  messages: CreatorSidecarMessage[];
  /** Request JSON object output when supported by the endpoint (default: true). */
  jsonMode?: boolean;
  /** Optional caller override for temperature (clamped to profile default if omitted). */
  temperature?: number;
  /** Optional caller override for timeoutMs. */
  timeoutMs?: number;
  /** Optional caller override for max_tokens. */
  maxTokens?: number;
  /** Enable SSE streaming (`stream: true`) to prevent reverse-proxy idle timeouts on long reasoning calls (default: true for `storyboard_director`). */
  stream?: boolean;
  /** Optional custom fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
  /** Optional parent AbortSignal. */
  signal?: AbortSignal;
}

export interface CreatorSidecarCallResult {
  ok: boolean;
  content: string;
  error?: string;
  httpStatus?: number;
  profile: CreatorSidecarProfileName;
  reasoningEffortUsed: CreatorReasoningEffort;
  retriedToHigh: boolean;
  latencyMs: number;
  model: string;
  url: string;
}

function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * Extracts strictly `choices[0].message.content` (ignoring `reasoning_content` completely).
 */
export function extractSidecarMessageContent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('')
      .trim();
  }
  return '';
}

/**
 * Strips markdown code fences and extracts the outermost JSON object or array from `content`.
 */
export function extractJsonFromSidecarContent(rawContent: string): string | null {
  const trimmed = rawContent.trim();
  if (!trimmed) return null;
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (
    (unfenced.startsWith('{') && unfenced.endsWith('}'))
    || (unfenced.startsWith('[') && unfenced.endsWith(']'))
  ) {
    return unfenced;
  }
  const firstObj = unfenced.indexOf('{');
  const lastObj = unfenced.lastIndexOf('}');
  const firstArr = unfenced.indexOf('[');
  const lastArr = unfenced.lastIndexOf(']');
  if (firstObj !== -1 && lastObj > firstObj && (firstArr === -1 || firstObj < firstArr)) {
    return unfenced.slice(firstObj, lastObj + 1);
  }
  if (firstArr !== -1 && lastArr > firstArr) {
    return unfenced.slice(firstArr, lastArr + 1);
  }
  return null;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error) {
    return err.name === 'AbortError' || err.name === 'TimeoutError' || /abort|timeout/i.test(err.message);
  }
  return /abort|timeout/i.test(String(err));
}

export async function callCreatorSidecar(input: CallCreatorSidecarInput): Promise<CreatorSidecarCallResult> {
  const preset = CREATOR_SIDECAR_PROFILES[input.profile];
  const fetchImpl = input.fetchImpl ?? fetch;
  const url = buildChatCompletionsUrl(input.endpoint.baseUrl);
  const model = input.endpoint.model.trim();
  const temperature = input.temperature ?? preset.temperature;
  const maxTokens = input.maxTokens ?? preset.max_tokens;
  const timeoutMs = input.timeoutMs ?? preset.timeoutMs;
  const jsonMode = input.jsonMode !== false;
  const useStream = input.stream ?? (input.profile === 'storyboard_director');
  const startedAt = Date.now();

  const runAttempt = async (
    effort: CreatorReasoningEffort,
  ): Promise<{ ok: true; content: string; httpStatus: number } | { ok: false; error: string; httpStatus?: number; timedOut: boolean; emptyContent: boolean }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`sidecar_timeout_${timeoutMs}ms`)), timeoutMs);
    const onParentAbort = () => controller.abort(input.signal?.reason ?? new Error('parent_aborted'));
    if (input.signal) {
      if (input.signal.aborted) {
        clearTimeout(timer);
        return { ok: false, error: 'parent_aborted', timedOut: false, emptyContent: false };
      }
      input.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(input.endpoint.headers ?? {}),
      };
      if (input.endpoint.apiKey) {
        headers.authorization = `Bearer ${input.endpoint.apiKey}`;
      }
      const body: Record<string, unknown> = {
        model,
        messages: input.messages,
        temperature,
        max_tokens: maxTokens,
        reasoning_effort: effort,
      };
      if (jsonMode) {
        body.response_format = { type: 'json_object' };
      }
      if (useStream) {
        body.stream = true;
      }

      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          ok: false,
          httpStatus: res.status,
          error: `http_${res.status}:${errText.slice(0, 240)}`,
          timedOut: false,
          emptyContent: false,
        };
      }

      const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      let content = '';
      if (useStream && contentType.includes('text/event-stream') && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const chunk = JSON.parse(dataStr) as { choices?: Array<{ delta?: { content?: unknown } }> };
              const deltaContent = chunk.choices?.[0]?.delta?.content;
              if (typeof deltaContent === 'string') content += deltaContent;
            } catch {
              // Ignore partial or heartbeat SSE comments/frames
            }
          }
        }
        content = content.trim();
      } else {
        const data = await res.json().catch(() => null);
        content = extractSidecarMessageContent(data);
      }
      if (!content) {
        return {
          ok: false,
          httpStatus: res.status,
          error: 'empty_message_content',
          timedOut: false,
          emptyContent: true,
        };
      }

      return { ok: true, content, httpStatus: res.status };
    } catch (err) {
      const timedOut = !input.signal?.aborted && isAbortOrTimeoutError(err);
      return {
        ok: false,
        error: err instanceof Error ? `${err.name}:${err.message}` : String(err),
        timedOut,
        emptyContent: false,
      };
    } finally {
      clearTimeout(timer);
      if (input.signal) input.signal.removeEventListener('abort', onParentAbort);
    }
  };

  const firstEffort: CreatorReasoningEffort = preset.reasoning_effort;
  const first = await runAttempt(firstEffort);
  if (first.ok) {
    return {
      ok: true,
      content: first.content,
      httpStatus: first.httpStatus,
      profile: input.profile,
      reasoningEffortUsed: firstEffort,
      retriedToHigh: false,
      latencyMs: Date.now() - startedAt,
      model,
      url,
    };
  }

  // Only downgrade once from 'max' -> 'high' on AbortError/timeout or empty content. Never downgrade to 'low'.
  if (firstEffort === 'max' && (first.timedOut || first.emptyContent) && !input.signal?.aborted) {
    const second = await runAttempt('high');
    if (second.ok) {
      return {
        ok: true,
        content: second.content,
        httpStatus: second.httpStatus,
        profile: input.profile,
        reasoningEffortUsed: 'high',
        retriedToHigh: true,
        latencyMs: Date.now() - startedAt,
        model,
        url,
      };
    }
    return {
      ok: false,
      content: '',
      error: `max_failed(${first.error});high_retry_failed(${second.error})`,
      ...(second.httpStatus ? { httpStatus: second.httpStatus } : {}),
      profile: input.profile,
      reasoningEffortUsed: 'high',
      retriedToHigh: true,
      latencyMs: Date.now() - startedAt,
      model,
      url,
    };
  }

  return {
    ok: false,
    content: '',
    error: first.error,
    ...(first.httpStatus ? { httpStatus: first.httpStatus } : {}),
    profile: input.profile,
    reasoningEffortUsed: firstEffort,
    retriedToHigh: false,
    latencyMs: Date.now() - startedAt,
    model,
    url,
  };
}
