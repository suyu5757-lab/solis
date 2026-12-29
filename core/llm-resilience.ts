/**
 * Runtime resilience primitives (P1-D):
 * 1. `LlmRateLimitRouter`: LiteLLM-inspired `fallbacks` + `cooldown_time` router for
 *    upstream HTTP 429 / `rate_limit_error` bursts.
 * 2. `TtfTelemetryTracker`: Separates async browser image generation wait duration from
 *    primary LLM TTFT metrics so long web-image polls do not distort TTFT P50/P90.
 * 3. `HindsightQuotaCircuitBreaker`: 60-minute silent cooldown for `Codex quota exhausted`
 *    / `reflect_tool_call` quota errors to stop background log spam.
 */

export const DEFAULT_429_THRESHOLD = 2;
export const DEFAULT_429_COOLDOWN_MS = 90_000;
export const DEFAULT_HINDSIGHT_QUOTA_COOLDOWN_MS = 60 * 60_000;

export function isRateLimit429Error(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object' && err !== null) {
    const rec = err as { status?: unknown; statusCode?: unknown; message?: unknown; body?: unknown };
    if (rec.status === 429 || rec.statusCode === 429) return true;
    const text = `${String(rec.message ?? '')} ${String(rec.body ?? '')}`;
    if (/\b429\b|rate[_\s-]?limit|too many requests/i.test(text)) return true;
  }
  return /\b429\b|rate[_\s-]?limit|too many requests/i.test(String(err));
}

export function isHindsightQuotaExhaustedError(err: unknown): boolean {
  const text = err instanceof Error
    ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}`
    : String(err ?? '');
  return /codex\s+quota\s+exhausted|quota\s+exhausted|insufficient_quota|reflect_tool_call.*quota/i.test(text);
}

export interface ProviderCooldownState {
  consecutive429s: number;
  cooldownUntil: number;
  lastErrorAt: number;
}

export class LlmRateLimitRouter {
  private readonly states = new Map<string, ProviderCooldownState>();
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(opts: { threshold?: number; cooldownMs?: number } = {}) {
    this.threshold = Math.max(1, opts.threshold ?? DEFAULT_429_THRESHOLD);
    this.cooldownMs = Math.max(5_000, opts.cooldownMs ?? DEFAULT_429_COOLDOWN_MS);
  }

  recordSuccess(providerId: string): void {
    if (!providerId) return;
    this.states.delete(providerId);
  }

  record429(providerId: string, nowMs = Date.now()): { cooledDown: boolean; consecutive429s: number; cooldownUntil: number } {
    const prev = this.states.get(providerId) ?? { consecutive429s: 0, cooldownUntil: 0, lastErrorAt: 0 };
    // Reset streak if previous 429 was > 3 minutes ago
    const baseCount = nowMs - prev.lastErrorAt > 180_000 ? 0 : prev.consecutive429s;
    const consecutive429s = baseCount + 1;
    const cooledDown = consecutive429s >= this.threshold;
    const cooldownUntil = cooledDown ? nowMs + this.cooldownMs : prev.cooldownUntil;
    this.states.set(providerId, { consecutive429s, cooldownUntil, lastErrorAt: nowMs });
    return { cooledDown, consecutive429s, cooldownUntil };
  }

  isInCooldown(providerId: string, nowMs = Date.now()): boolean {
    const state = this.states.get(providerId);
    return Boolean(state && state.cooldownUntil > nowMs);
  }

  /**
   * Returns the preferred healthy provider ID:
   * - Uses `primaryId` when not in cooldown.
   * - Otherwise picks the first healthy candidate in `fallbackIds`.
   * - If all providers are in cooldown, picks the one whose cooldown expires soonest.
   */
  pickProvider(primaryId: string, fallbackIds: readonly string[], nowMs = Date.now()): {
    providerId: string;
    switched: boolean;
    reason: 'primary_healthy' | 'fallback_active' | 'all_cooling_earliest';
  } {
    if (!this.isInCooldown(primaryId, nowMs)) {
      return { providerId: primaryId, switched: false, reason: 'primary_healthy' };
    }
    const candidates = fallbackIds.filter((id) => id && id !== primaryId);
    for (const id of candidates) {
      if (!this.isInCooldown(id, nowMs)) {
        return { providerId: id, switched: true, reason: 'fallback_active' };
      }
    }
    const all = [primaryId, ...candidates];
    let best = primaryId;
    let earliest = this.states.get(primaryId)?.cooldownUntil ?? Number.POSITIVE_INFINITY;
    for (const id of all) {
      const until = this.states.get(id)?.cooldownUntil ?? 0;
      if (until < earliest) {
        earliest = until;
        best = id;
      }
    }
    return { providerId: best, switched: best !== primaryId, reason: 'all_cooling_earliest' };
  }

  snapshot(nowMs = Date.now()): Record<string, { consecutive429s: number; cooling: boolean; remainingMs: number }> {
    const out: Record<string, { consecutive429s: number; cooling: boolean; remainingMs: number }> = {};
    for (const [id, st] of this.states) {
      const remainingMs = Math.max(0, st.cooldownUntil - nowMs);
      out[id] = { consecutive429s: st.consecutive429s, cooling: remainingMs > 0, remainingMs };
    }
    return out;
  }
}

export interface TtfSample {
  at: number;
  kind: 'llm_ttft' | 'async_image_gen_wait';
  durationMs: number;
  providerId?: string;
}

/**
 * Separates main-model TTFT samples from long-running async browser image generation waits
 * so percentile telemetry reflects true LLM responsiveness.
 */
export class TtfTelemetryTracker {
  private readonly maxSamples: number;
  private readonly llmSamples: number[] = [];
  private readonly imageGenWaitSamples: number[] = [];

  constructor(maxSamples = 200) {
    this.maxSamples = Math.max(10, maxSamples);
  }

  recordLlmTtft(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.llmSamples.push(Math.round(durationMs));
    if (this.llmSamples.length > this.maxSamples) this.llmSamples.shift();
  }

  recordAsyncImageGenWait(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.imageGenWaitSamples.push(Math.round(durationMs));
    if (this.imageGenWaitSamples.length > this.maxSamples) this.imageGenWaitSamples.shift();
  }

  private static summarize(values: readonly number[]): { count: number; p50Ms: number; p90Ms: number; maxMs: number } {
    if (!values.length) return { count: 0, p50Ms: 0, p90Ms: 0, maxMs: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!;
    return {
      count: sorted.length,
      p50Ms: pct(0.5),
      p90Ms: pct(0.9),
      maxMs: sorted[sorted.length - 1]!,
    };
  }

  snapshot(): {
    llmTtft: { count: number; p50Ms: number; p90Ms: number; maxMs: number };
    asyncImageGenWait: { count: number; p50Ms: number; p90Ms: number; maxMs: number };
  } {
    return {
      llmTtft: TtfTelemetryTracker.summarize(this.llmSamples),
      asyncImageGenWait: TtfTelemetryTracker.summarize(this.imageGenWaitSamples),
    };
  }
}

/**
 * 60-minute silent circuit breaker for Hindsight background quota exhaustion
 * (e.g., `Codex quota exhausted (..., scope=reflect_tool_call)`).
 */
export class HindsightQuotaCircuitBreaker {
  private openUntil = 0;
  private suppressedCount = 0;
  private lastReason = '';
  private readonly cooldownMs: number;

  constructor(cooldownMs = DEFAULT_HINDSIGHT_QUOTA_COOLDOWN_MS) {
    this.cooldownMs = Math.max(60_000, cooldownMs);
  }

  isOpen(nowMs = Date.now()): boolean {
    if (this.openUntil <= nowMs) {
      if (this.openUntil > 0) {
        this.openUntil = 0;
        this.suppressedCount = 0;
      }
      return false;
    }
    this.suppressedCount += 1;
    return true;
  }

  /**
   * Inspects an error; if it matches quota exhaustion, opens the silent cooldown circuit.
   * Returns `tripped: true` ONLY on the first transition from closed -> open so callers log once.
   */
  recordError(err: unknown, nowMs = Date.now()): { quotaExhausted: boolean; tripped: boolean; openUntil: number } {
    if (!isHindsightQuotaExhaustedError(err)) {
      return { quotaExhausted: false, tripped: false, openUntil: this.openUntil };
    }
    const wasOpen = this.openUntil > nowMs;
    this.openUntil = nowMs + this.cooldownMs;
    this.lastReason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    return { quotaExhausted: true, tripped: !wasOpen, openUntil: this.openUntil };
  }

  reset(): void {
    this.openUntil = 0;
    this.suppressedCount = 0;
    this.lastReason = '';
  }

  snapshot(nowMs = Date.now()): { open: boolean; remainingMs: number; suppressedCount: number; lastReason: string } {
    const remainingMs = Math.max(0, this.openUntil - nowMs);
    return {
      open: remainingMs > 0,
      remainingMs,
      suppressedCount: this.suppressedCount,
      lastReason: this.lastReason,
    };
  }
}
