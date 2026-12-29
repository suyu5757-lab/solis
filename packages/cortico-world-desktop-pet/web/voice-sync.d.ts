export const MATCHED_STALL_S: number;
export const VOICED_NO_AUDIO_GRACE_S: number;
export const TRUNCATED_TAIL_GRACE_S: number;
export const INTER_JOB_GRACE_S: number;
export const BUSY_QUEUE_WAIT_S: number;
export const VOICE_DONE_HOLD_S: number;
export const MIN_SKIPPED_DWELL_S: number;

export interface VoiceClockJob {
  id: string;
  text?: string;
  generationId?: string | null;
  segmentId?: string | null;
  textStart?: number;
  textEnd?: number;
  elapsed?: number;
  duration?: number;
  generation_done?: boolean;
  done?: boolean;
  cancelled?: boolean;
  error?: string | boolean | null;
  ok?: boolean;
  skippedSpans?: Array<{ start: number; end: number }>;
  [key: string]: unknown;
}

export interface VoiceClockSnapshot {
  ok?: boolean;
  clockStatus?: 'ok' | 'timeout' | 'unavailable' | 'error' | string;
  playing?: boolean;
  cps?: number;
  epoch?: number;
  current?: VoiceClockJob | null;
  queue?: VoiceClockJob[];
  recent_finished?: VoiceClockJob[];
  skippedKeys?: string[];
  _ageSec?: number;
  [key: string]: unknown;
}

export interface NormalizedVoiceClockSnapshot extends VoiceClockSnapshot {
  ok: boolean;
  clockStatus: string;
  playing: boolean;
  current: VoiceClockJob | null;
  queue: VoiceClockJob[];
  recent_finished: VoiceClockJob[];
  skippedKeys: string[];
}

export interface VoiceBeatInput {
  bubbleId?: string | null;
  generationId?: string | null;
  outputIndex?: number | null;
  segmentPrefix?: string | null;
  sayEpoch?: number | null;
  scriptStart?: number | null;
  scriptEnd?: number | null;
  silent?: boolean;
  text?: string;
}

export interface VoiceSyncState {
  bubbleId: string | null;
  generationId: string | null;
  outputIndex: number | null;
  segmentPrefix: string | null;
  silentKey: string | null;
  sayEpoch: number | null;
  scriptStart: number | null;
  scriptEnd: number | null;
  text: string;
  clean: string;
  map: number[];
  jobs: Map<string, Record<string, unknown>>;
  matchCursor: number;
  doneCursor: number;
  displayCursor: number;
  lastShown: number;
  matched: boolean;
  active: boolean;
  misaligned: boolean;
  workerEpoch: number | null;
  startedAt: number;
  firstShownAt: number | null;
  lastProgressAt: number;
  lastBusyAt: number | undefined;
  outageSince: number | null;
  syncMode: string;
  fallbackReason: string | null;
  off: boolean;
}

export interface StepVoiceSyncOptions {
  newerGenerationIds?: Set<string> | readonly string[] | null;
  hasNextBeat?: boolean;
  [key: string]: unknown;
}

export interface StepVoiceSyncResult {
  handled: boolean;
  shown: number;
  beatDone: boolean;
  holdSeconds: number;
  cancelled: boolean;
  syncMode: string;
  reason: string | null;
}

export function speechClean(text: string): { clean: string; map: number[] };
export function buildRhythmWeights(clean: string, zeroMask?: readonly boolean[] | null): number[];
export function normalizeClockSnapshot(raw: unknown): NormalizedVoiceClockSnapshot;
export function extrapolateClockSnapshot(raw: unknown, ageSec: number): NormalizedVoiceClockSnapshot;
export function createVoiceSyncState(
  beat: VoiceBeatInput | null | undefined,
  now: number,
  latestClock?: VoiceClockSnapshot | null,
): VoiceSyncState;
export function mergePreviewIntoVoiceSyncState(
  state: VoiceSyncState | null | undefined,
  beat: VoiceBeatInput | null | undefined,
): VoiceSyncState | null | undefined;
export function resolveFormalSayAfterCompletedPreview<TBeat = Record<string, unknown>, TBinding = Record<string, unknown>>(
  previewKey: string | null | undefined,
  completedPreviewKeys: Set<string> | null | undefined,
  beats: readonly TBeat[] | null | undefined,
  bindings?: readonly TBinding[] | null,
): { skippedFirst: boolean; beats: TBeat[]; bindings: TBinding[] | null };
export function stepVoiceSync(
  state: VoiceSyncState | null | undefined,
  rawClock: VoiceClockSnapshot | null | undefined,
  now: number,
  dt: number,
  opts?: StepVoiceSyncOptions | null,
): StepVoiceSyncResult;
