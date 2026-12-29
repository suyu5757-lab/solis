import { randomUUID } from 'node:crypto';
import { normalizeVoiceId } from './voices.ts';

/**
 * Solis E12 MLX 朗读器（Qwen3-TTS 127.0.0.1:9882）：
 * 流式、连续 1.08x、单队列、有界无丢句背压、代次取消栅栏与实时健康冷却。
 *
 * 声音由本机 MLX worker 生成并通过 CoreAudio 播放；本模块负责把句子排进 worker，
 * 取消时只取消本实例已提交的任务并等待取消栅栏 ACK，断线后自动进入短冷却而不阻塞文字气泡。
 */
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9882;
export const DEFAULT_MLX_TTS_URL = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;

export interface SkippedSpanTrace {
  start: number;
  end: number;
  kind: string;
  raw?: string;
}

export interface SpeechTraceV1 {
  epoch?: number;
  jobId?: string;
  generationId?: string;
  segmentId?: string;
  textStart?: number;
  textEnd?: number;
  skippedSpans?: SkippedSpanTrace[];
  coalescedFrom?: string[];
  enqueuedAt?: number;
  submittedAt?: number;
  finishedAt?: number;
  audioSeconds?: number;
  firstChunkMs?: number;
  cancelSource?: string;
  captureWav?: string;
  playbackStatus?: string;
  fallbackReason?: string;
  [key: string]: unknown;
}

export interface SpeechStyle {
  voice: string;
  rate: string;
  emotion?: string;
  instruct?: string;
  strongEmotion?: boolean;
  emotionIntensity?: 'expressive' | 'warm' | 'high';
}

export interface WorkerClockCurrent {
  id: string;
  text: string;
  elapsed: number;
  duration: number | null;
  done: boolean;
  generation_done?: boolean;
  cancelled?: boolean;
  generationId?: string;
  segmentId?: string;
  textStart?: number;
  textEnd?: number;
}

export interface WorkerClockSnapshot {
  ok: boolean;
  epoch: number;
  playing: boolean;
  current: WorkerClockCurrent | null;
  queue: Array<{ id: string; text: string; generationId?: string; segmentId?: string }>;
  cps?: number;
  recent_finished?: Array<Record<string, unknown>>;
  last_cancel?: Record<string, unknown> | null;
}

export interface SpeakerHealth {
  healthy: boolean;
  endpoint: string;
  error: string | null;
  checkedAt: number;
  data?: Record<string, unknown>;
}

export interface SpeakerOptions {
  gapMs?: number;
  verbose?: boolean;
  url?: string;
  /** 队列高水位（超过时触发背压信号与句边界无损合并）；默认 16。 */
  maxQueued?: number;
  /** 合并后单段最大字符数（不超过 600）。 */
  maxCoalescedChars?: number;
  /** worker 不可用时的失败冷却毫秒数（默认 15000ms），冷却期不阻塞文字气泡。 */
  cooldownMs?: number;
  /** 健康检查超时毫秒数（默认 3000ms）。 */
  healthTimeoutMs?: number;
}

export interface AuditionResult {
  ok: boolean;
  ms: number;
  synthMs?: number;
  cancelled?: boolean;
  error?: string;
}

export interface SpeakerStats {
  chunks: number;
  spoken: number;
  failed: number;
  omitted: number;
  omittedChars: number;
  firstAudioMs: number | null;
  firstChunkChars: number | null;
  totalMs: number | null;
  maxQueueDepth: number;
  coalescedCount: number;
  backpressureWaits: number;
}

interface QueuedSpeak {
  kind: 'say';
  id: string;
  epoch: number;
  text: string;
  style: SpeechStyle;
  trace?: SpeechTraceV1;
  enqueuedAt: number;
}

interface QueuedAudition {
  kind: 'audition';
  id: string;
  epoch: number;
  text: string;
  style: SpeechStyle;
  resolve: (result: AuditionResult) => void;
}

type QueueEntry = QueuedSpeak | QueuedAudition;

/** `+8%` / `-5%` 换算为 1.08 / 0.95；缺省为 1.08。 */
export function speedOf(rate: string | undefined): number {
  const m = /^([+-]?\d+(?:\.\d+)?)%$/.exec((rate ?? '').trim());
  if (!m) return 1.08;
  const n = 1 + Number(m[1]) / 100;
  return Math.min(1.16, Math.max(0.9, Math.round(n * 1000) / 1000));
}

function resolveDefaultUrl(): string {
  return (
    process.env.SOLIS_MLX_TTS_URL
    || process.env.COOPANION_MLX_TTS_URL
    || process.env.COOPANION_MLX_URL
    || DEFAULT_MLX_TTS_URL
  ).trim().replace(/\/+$/, '');
}

export class Speaker {
  private url = resolveDefaultUrl();
  private epoch = 0;
  private seq = 0;
  private readonly clientId = randomUUID();
  private readonly queue: QueueEntry[] = [];
  private drainWaiters: Array<() => void> = [];
  private draining = false;
  private active = false;
  private barrier = Promise.resolve();
  private inFlight: AbortController | null = null;
  private inFlightId: string | null = null;
  private cancelSafe = true;
  private maxQueued = 16;
  private maxCoalescedChars = 480;
  private cooldownMs = 15_000;
  private healthTimeoutMs = 3_000;
  private cooldownUntil = 0;
  private healthy: boolean | null = null;
  private healthError: string | null = null;
  private lastHealthAt = 0;
  private readonly startedAt = Date.now();
  private lastTrace: SpeechTraceV1 | null = null;
  private readonly timeline: SpeechTraceV1[] = [];
  private stats: SpeakerStats = {
    chunks: 0,
    spoken: 0,
    failed: 0,
    omitted: 0,
    omittedChars: 0,
    firstAudioMs: null,
    firstChunkChars: null,
    totalMs: null,
    maxQueueDepth: 0,
    coalescedCount: 0,
    backpressureWaits: 0,
  };

  constructor(
    private readonly log: (line: string) => void,
    options: SpeakerOptions = {},
  ) {
    this.setOptions(options);
  }

  get endpoint(): string {
    return this.url;
  }

  setOptions(opts: SpeakerOptions): void {
    if (typeof opts.url === 'string' && opts.url.trim()) {
      this.url = opts.url.trim().replace(/\/+$/, '');
    }
    if (typeof opts.maxQueued === 'number' && Number.isFinite(opts.maxQueued) && opts.maxQueued >= 2) {
      this.maxQueued = Math.floor(opts.maxQueued);
    }
    if (typeof opts.maxCoalescedChars === 'number' && Number.isFinite(opts.maxCoalescedChars) && opts.maxCoalescedChars >= 80) {
      this.maxCoalescedChars = Math.min(600, Math.floor(opts.maxCoalescedChars));
    }
    if (typeof opts.cooldownMs === 'number' && Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0) {
      this.cooldownMs = Math.floor(opts.cooldownMs);
    }
    if (typeof opts.healthTimeoutMs === 'number' && Number.isFinite(opts.healthTimeoutMs) && opts.healthTimeoutMs >= 100) {
      this.healthTimeoutMs = Math.floor(opts.healthTimeoutMs);
    }
  }

  async checkHealth(): Promise<SpeakerHealth> {
    const checkedAt = Date.now();
    try {
      const res = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(this.healthTimeoutMs) });
      if (!res.ok) throw new Error(`worker health HTTP ${res.status}`);
      const data = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (data.ok === false) throw new Error(String(data.last_error ?? 'worker not loaded'));
      this.healthy = true;
      this.healthError = null;
      this.lastHealthAt = checkedAt;
      this.cooldownUntil = 0;
      return { healthy: true, endpoint: this.url, error: null, checkedAt, data };
    } catch (err) {
      const message = (err as Error).message || 'worker unreachable';
      this.healthy = false;
      this.healthError = message;
      this.lastHealthAt = checkedAt;
      if (this.cooldownMs > 0) this.cooldownUntil = checkedAt + this.cooldownMs;
      return { healthy: false, endpoint: this.url, error: message, checkedAt };
    }
  }

  /** Best-effort non-blocking hint to lazy-reload the MLX worker from standby before first speech chunk. */
  warmup(source = 'response.created'): void {
    if (this.cooldownUntil > Date.now()) return;
    void fetch(`${this.url}/warmup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source }),
      signal: AbortSignal.timeout(1_500),
    }).catch(() => undefined);
  }

  async fetchClock(): Promise<WorkerClockSnapshot | null> {
    try {
      const res = await fetch(`${this.url}/clock`, { signal: AbortSignal.timeout(this.healthTimeoutMs) });
      if (!res.ok) return null;
      const clock = await res.json() as WorkerClockSnapshot;
      this.syncClockToBridge(clock);
      return clock;
    } catch {
      return null;
    }
  }

  private syncClockToBridge(clock: WorkerClockSnapshot): void {
    const key = Symbol.for('coopanion.voiceSync.v1');
    const g = globalThis as Record<symbol, unknown>;
    const bridge = g[key] as Record<string, unknown> | undefined;
    if (bridge && typeof bridge === 'object') {
      bridge.workerClock = clock;
      bridge.workerClockAt = Date.now();
    }
  }

  async warm(_style: SpeechStyle): Promise<void> {
    const res = await this.checkHealth();
    if (res.healthy) this.log(`曦的 E12 MLX worker 已就绪（${this.url}）`);
    else this.log(`E12 MLX worker 暂不可用（不影响文字）：${res.error}`);
  }

  prime(_style: SpeechStyle): void {}

  get speaking(): boolean {
    return this.active;
  }

  get queued(): number {
    return this.queue.filter((e) => e.kind === 'say').length;
  }

  get backpressured(): boolean {
    return this.queued >= this.maxQueued;
  }

  /** 当队列低于低水位时唤醒上游消费者，实现真正的异步背压而不丢句。 */
  whenDrainable(lowWater = Math.max(1, Math.floor(this.maxQueued / 2))): Promise<void> {
    if (this.queued <= lowWater) return Promise.resolve();
    this.stats.backpressureWaits++;
    return new Promise((resolve) => {
      this.drainWaiters.push(() => {
        if (this.queued <= lowWater) resolve();
        else this.drainWaiters.push(resolve);
      });
    });
  }

  /** 支持上游异步等待背压的朗读入口；始终无损不丢句。 */
  async sayAsync(text: string, style: SpeechStyle, trace?: SpeechTraceV1): Promise<boolean> {
    if (this.backpressured) await this.whenDrainable();
    return this.say(text, style, trace);
  }

  snapshot(): SpeakerStats & {
    backend: 'mlx-qwen3';
    endpoint: string;
    healthy: boolean | null;
    healthError: string | null;
    lastHealthAt: number;
    queued: number;
    speaking: boolean;
    backpressured: boolean;
    maxQueued: number;
    capability: null;
    lastTrace: SpeechTraceV1 | null;
    recentTimeline: SpeechTraceV1[];
  } {
    return {
      ...this.stats,
      backend: 'mlx-qwen3',
      endpoint: this.url,
      healthy: this.healthy,
      healthError: this.healthError,
      lastHealthAt: this.lastHealthAt,
      queued: this.queued,
      speaking: this.speaking,
      backpressured: this.backpressured,
      maxQueued: this.maxQueued,
      capability: null,
      lastTrace: this.lastTrace,
      recentTimeline: this.timeline.slice(-64),
    };
  }

  capability(): null {
    return null;
  }

  refreshCapability(_force = false): void {}

  private notifyDrainWaiters(): void {
    if (!this.drainWaiters.length) return;
    const waiters = this.drainWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  private recordTimeline(entry: SpeechTraceV1): void {
    this.lastTrace = entry;
    this.timeline.push({ ...entry });
    if (this.timeline.length > 64) this.timeline.shift();
  }

  private tryCoalesce(said: string, style: SpeechStyle, epoch: number, trace?: SpeechTraceV1): boolean {
    if (this.queued < this.maxQueued) return false;
    const tail = this.queue[this.queue.length - 1];
    if (!tail || tail.kind !== 'say' || tail.epoch !== epoch) return false;
    if (tail.style.voice !== style.voice || tail.style.rate !== style.rate || tail.style.instruct !== style.instruct) return false;
    const sameGen = (tail.trace?.generationId ?? null) === (trace?.generationId ?? null);
    if (!sameGen) return false;
    const combined = `${tail.text} ${said}`;
    if (combined.length > this.maxCoalescedChars) return false;
    tail.text = combined;
    this.stats.coalescedCount++;
    if (tail.trace) {
      const prevIds = tail.trace.coalescedFrom ?? (tail.trace.segmentId ? [tail.trace.segmentId] : [tail.id]);
      const nextId = trace?.segmentId ?? `seg-${this.seq + 1}`;
      tail.trace.coalescedFrom = [...prevIds, nextId];
      if (typeof trace?.textEnd === 'number') tail.trace.textEnd = trace.textEnd;
      if (trace?.skippedSpans?.length) {
        tail.trace.skippedSpans = [...(tail.trace.skippedSpans ?? []), ...trace.skippedSpans];
      }
    }
    if (trace) {
      Object.assign(trace, {
        epoch,
        jobId: tail.id,
        playbackStatus: 'coalesced',
        coalescedInto: tail.id,
      });
    }
    return true;
  }

  say(text: string, style: SpeechStyle, trace?: SpeechTraceV1): boolean {
    const said = text.trim();
    if (!said) return false;
    const now = Date.now();
    if (this.cooldownUntil > now) {
      this.stats.omitted++;
      this.stats.omittedChars += said.length;
      if (trace) {
        Object.assign(trace, {
          epoch: this.epoch,
          playbackStatus: 'cancelled',
          fallbackReason: 'service-cooldown',
          finishedAt: now,
        });
      }
      return false;
    }
    const normalizedStyle: SpeechStyle = { ...style, voice: normalizeVoiceId(style.voice) };
    const epoch = this.epoch;
    this.stats.chunks++;
    if (this.tryCoalesce(said, normalizedStyle, epoch, trace)) {
      this.scheduleDrain();
      return true;
    }
    const id = `sv-${this.clientId}-${epoch}-${++this.seq}`;
    if (trace) {
      Object.assign(trace, {
        epoch,
        jobId: id,
        enqueuedAt: now,
        playbackStatus: 'queued',
      });
    }
    this.queue.push({ kind: 'say', id, epoch, text: said, style: normalizedStyle, trace, enqueuedAt: now });
    const depth = this.queued;
    if (depth > this.stats.maxQueueDepth) this.stats.maxQueueDepth = depth;
    this.scheduleDrain();
    return true;
  }

  /** 试听进入同一队列，不抢占正在播放的正式回答。 */
  audition(text: string, style: SpeechStyle): Promise<AuditionResult> {
    const epoch = this.epoch;
    const id = `try-${this.clientId}-${epoch}-${++this.seq}`;
    const normalizedStyle: SpeechStyle = { ...style, voice: normalizeVoiceId(style.voice) };
    return new Promise<AuditionResult>((resolve) => {
      this.queue.push({ kind: 'audition', id, epoch, text, style: normalizedStyle, resolve });
      this.scheduleDrain();
    });
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    void this.drainLoop();
  }

  private async verifyCancelSafe(): Promise<void> {
    if (this.cancelSafe) return;
    let state: WorkerClockSnapshot | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const clock = await fetch(`${this.url}/clock`, { signal: AbortSignal.timeout(5_000) });
        if (!clock.ok) throw new Error(`worker clock HTTP ${clock.status}`);
        state = await clock.json() as WorkerClockSnapshot;
        this.syncClockToBridge(state);
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!state) throw lastErr instanceof Error ? lastErr : new Error('worker clock unavailable');
    if (state.playing || state.current || (state.queue?.length ?? 0) > 0) {
      try {
        const retry = await fetch(`${this.url}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ source: 'speaker.verifyCancelSafe' }),
          signal: AbortSignal.timeout(5_000),
        });
        if (retry.ok) {
          this.cancelSafe = true;
          return;
        }
      } catch { /* fall through to fail closed */ }
      throw new Error('previous cancel unacknowledged; worker still busy');
    }
    this.cancelSafe = true;
  }

  private async drainLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        await this.barrier;
        const entry = this.queue.shift();
        this.notifyDrainWaiters();
        if (!entry) break;
        if (entry.kind === 'say') await this.runSay(entry);
        else await this.runAudition(entry);
      }
    } finally {
      this.draining = false;
      this.notifyDrainWaiters();
      if (this.queue.length > 0) this.scheduleDrain();
    }
  }

  private async runSay(entry: QueuedSpeak): Promise<void> {
    const { id, epoch, text: said, style, trace } = entry;
    if (epoch !== this.epoch) {
      if (trace) trace.playbackStatus = 'cancelled';
      return;
    }
    if (this.cooldownUntil > Date.now()) {
      this.stats.omitted++;
      this.stats.omittedChars += said.length;
      if (trace) {
        Object.assign(trace, {
          playbackStatus: 'cancelled',
          fallbackReason: 'service-cooldown',
          finishedAt: Date.now(),
        });
      }
      return;
    }
    this.active = true;
    const controller = new AbortController();
    this.inFlight = controller;
    this.inFlightId = id;
    const submittedAt = Date.now();
    if (trace) Object.assign(trace, { submittedAt, playbackStatus: 'submitted' });
    const payload: Record<string, unknown> = {
      id,
      text: said,
      speed: speedOf(style.rate),
      voice: style.voice,
      wait: true,
    };
    if (trace?.generationId !== undefined) payload.generationId = trace.generationId;
    if (trace?.segmentId !== undefined) payload.segmentId = trace.segmentId;
    if (trace?.textStart !== undefined) payload.textStart = trace.textStart;
    if (trace?.textEnd !== undefined) payload.textEnd = trace.textEnd;
    if (trace?.skippedSpans?.length) payload.skippedSpans = trace.skippedSpans;
    if (trace?.captureWav) payload.captureWav = trace.captureWav;
    if (typeof trace?.prebufferChunks === 'number' && Number.isFinite(trace.prebufferChunks)) {
      payload.prebufferChunks = Math.max(1, Math.min(6, Math.round(trace.prebufferChunks)));
    }
    if (style.instruct) payload.instruct = style.instruct;
    if (style.emotionIntensity) payload.emotionIntensity = style.emotionIntensity;
    else if (style.strongEmotion) payload.emotionIntensity = 'expressive';

    try {
      await this.verifyCancelSafe();
      const res = await fetch(`${this.url}/speak`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(310_000)]),
      });
      const job = await res.json() as {
        id?: string;
        ok?: boolean;
        skipped?: boolean;
        reason?: string;
        cancelled?: boolean;
        cancelSource?: string;
        error?: string;
        audio_seconds?: number;
        first_chunk_s?: number;
      };
      if (epoch !== this.epoch) {
        if (trace) Object.assign(trace, { playbackStatus: 'cancelled', finishedAt: Date.now() });
        return;
      }
      if (job.skipped && job.ok) {
        this.healthy = true;
        this.healthError = null;
        this.stats.omitted++;
        this.stats.omittedChars += said.length;
        if (trace) {
          Object.assign(trace, {
            playbackStatus: 'cancelled',
            fallbackReason: job.reason ?? 'worker-skipped',
            finishedAt: Date.now(),
          });
        }
        return;
      }
      if (job.cancelled) {
        throw new Error(`E12 unexpected worker cancellation: ${id}${job.cancelSource ? ` (${job.cancelSource})` : ''}`);
      }
      if (res.status !== 200 || job.id !== id || !job.ok || !(Number(job.audio_seconds) > 0)) {
        throw new Error(job.error || `E12 playback result invalid (HTTP ${res.status})`);
      }
      this.healthy = true;
      this.healthError = null;
      this.cooldownUntil = 0;
      const finishedAt = Date.now();
      const firstChunkMs = typeof job.first_chunk_s === 'number' ? Math.round(job.first_chunk_s * 1000) : undefined;
      if (this.stats.firstAudioMs === null && firstChunkMs !== undefined) {
        this.stats.firstAudioMs = firstChunkMs;
        this.stats.firstChunkChars = said.length;
      }
      this.stats.spoken++;
      this.stats.totalMs = finishedAt - this.startedAt;
      const summary: SpeechTraceV1 = {
        ...(trace ?? {}),
        epoch,
        jobId: id,
        submittedAt,
        finishedAt,
        audioSeconds: Number(job.audio_seconds),
        ...(firstChunkMs !== undefined ? { firstChunkMs } : {}),
        playbackStatus: 'finished',
      };
      if (trace) Object.assign(trace, summary);
      this.recordTimeline(summary);
    } catch (error) {
      if (epoch !== this.epoch) {
        if (trace) Object.assign(trace, { playbackStatus: 'cancelled', finishedAt: Date.now() });
        return;
      }
      this.stats.failed++;
      const detail = (error as Error).message;
      this.healthy = false;
      this.healthError = detail;
      if (this.cooldownMs > 0) this.cooldownUntil = Date.now() + this.cooldownMs;
      const summary: SpeechTraceV1 = {
        ...(trace ?? {}),
        epoch,
        jobId: id,
        submittedAt,
        finishedAt: Date.now(),
        playbackStatus: 'failed',
        fallbackReason: detail,
      };
      if (trace) Object.assign(trace, summary);
      this.recordTimeline(summary);
      this.log(`E12 朗读失败：${detail}`);
    } finally {
      if (this.inFlight === controller) {
        this.inFlight = null;
        this.inFlightId = null;
      }
      this.active = false;
    }
  }

  private async runAudition(entry: QueuedAudition): Promise<void> {
    const { id, epoch, text, style, resolve } = entry;
    const started = Date.now();
    if (epoch !== this.epoch) {
      resolve({ ok: false, ms: 0, cancelled: true, error: '试听被取消' });
      return;
    }
    const controller = new AbortController();
    this.inFlight = controller;
    this.inFlightId = id;
    this.active = true;
    try {
      await this.verifyCancelSafe();
      const auditionPayload: Record<string, unknown> = {
        id,
        text,
        speed: speedOf(style.rate),
        voice: style.voice,
        wait: true,
      };
      if (style.instruct) auditionPayload.instruct = style.instruct;
      if (style.emotionIntensity) auditionPayload.emotionIntensity = style.emotionIntensity;
      else if (style.strongEmotion) auditionPayload.emotionIntensity = 'expressive';
      const res = await fetch(`${this.url}/speak`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(auditionPayload),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      });
      const body = await res.json() as { id?: string; ok?: boolean; cancelled?: boolean; error?: string; first_chunk_s?: number };
      if (epoch !== this.epoch) {
        resolve({ ok: false, ms: Date.now() - started, cancelled: true, error: '试听被取消' });
        return;
      }
      if (body.cancelled) {
        resolve({ ok: false, ms: Date.now() - started, error: 'worker 异常取消试听' });
        return;
      }
      if (!res.ok || body.id !== id || !body.ok) {
        this.healthy = false;
        this.healthError = body.error ?? `worker HTTP ${res.status}`;
        resolve({ ok: false, ms: Date.now() - started, error: this.healthError });
        return;
      }
      this.healthy = true;
      this.healthError = null;
      this.cooldownUntil = 0;
      resolve({ ok: true, ms: Date.now() - started, synthMs: Math.round((body.first_chunk_s ?? 0) * 1000) });
    } catch (err) {
      if (epoch !== this.epoch) {
        resolve({ ok: false, ms: Date.now() - started, cancelled: true, error: '试听被取消' });
        return;
      }
      const message = (err as Error).message;
      this.healthy = false;
      this.healthError = message;
      resolve({ ok: false, ms: Date.now() - started, error: message });
    } finally {
      if (this.inFlight === controller) {
        this.inFlight = null;
        this.inFlightId = null;
      }
      this.active = false;
    }
  }

  /** 先停止上一轮，再等待 Worker 对 cancel 的 ACK；新轮不能越过取消栅栏。 */
  hush(source = 'speaker.hush'): void {
    const hadActive = this.active;
    const activeId = this.inFlightId;
    this.epoch++;
    const dropped = this.queue.splice(0);
    for (const entry of dropped) {
      if (entry.kind === 'say' && entry.trace) {
        Object.assign(entry.trace, { playbackStatus: 'cancelled', cancelSource: source, finishedAt: Date.now() });
      } else if (entry.kind === 'audition') {
        entry.resolve({ ok: false, ms: 0, cancelled: true, error: '试听被取消' });
      }
    }
    this.notifyDrainWaiters();
    this.inFlight?.abort();
    if (hadActive) this.cancelSafe = false;
    const cancel = hadActive
      ? fetch(`${this.url}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(activeId ? { id: activeId, source } : { source }),
          signal: AbortSignal.timeout(8_000),
        })
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            this.cancelSafe = true;
          })
          .catch((error: unknown) => {
            this.log(`E12 取消 ACK 失败，后续语音将核对 Worker 是否空闲：${(error as Error).message}`);
          })
      : Promise.resolve();
    this.barrier = Promise.all([this.barrier.catch(() => undefined), cancel]).then(() => undefined);
  }

  async stop(): Promise<void> {
    this.hush('speaker.stop');
    await this.barrier;
  }
}
