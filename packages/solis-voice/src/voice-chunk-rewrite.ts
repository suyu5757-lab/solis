/**
 * Single-source streaming chunk rewrite helpers for Route B (`voiceSync.v1`):
 * - Shared SSOT synced to both `core/tts/voice-chunk-rewrite.ts` and
 *   `cortico-world-streamvoice/src/voice-chunk-rewrite.ts`.
 * - Technical/short chunk pass-through preserves downstream v2.2 Condition B (`strippedCategories`).
 * - Deterministic punctuation recovery restores spoken prosody without adding/deleting/changing any CJK/alphanumeric char.
 * - `voiceSync.v1` stream registry binds chunk rewrite Promises BEFORE v2.2 140-char truncation so
 *   on-screen bubbles stay complete and 100% word-aligned with spoken audio.
 */

export interface VoiceChunkRewriteRequest {
  rawChunk: string;
  generationId: string;
  outputIndex: number;
  chunkIndex: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface VoiceChunkRewriteResponse {
  text: string;
  rewritten: boolean;
  route: 'rewritten' | 'bypass' | 'fallback';
  reason?: string;
  latencyMs?: number;
}

export type VoiceChunkRewriter = (req: VoiceChunkRewriteRequest) => Promise<VoiceChunkRewriteResponse>;

export interface VoiceSyncChunkRecord {
  chunkIndex: number;
  rawChunk: string;
  promise: Promise<string>;
  resolvedText?: string;
}

export interface VoiceSyncRewriteStream {
  generationId: string;
  outputIndex: number;
  createdAt: number;
  finished: boolean;
  readonly abortController: AbortController;
  readonly frozen: boolean;
  chunks: VoiceSyncChunkRecord[];
  markFinished: () => void;
  freezePending: (reason: string) => string[];
  waitAll: () => Promise<string[]>;
}

const BYPASS_URL_RE = /https?:\/\/\S+|www\.\S+/i;
const BYPASS_PATH_RE = /(?:^|[\s(])(?:\/[A-Za-z0-9._-]+){2,}/;
const BYPASS_TABLE_RE = /(?:^|\n)\s*\|.*\|/;
const BYPASS_LIST_RE = /(?:^|\n)\s*(?:\d+[.、)]|[-•*])\s+/;

/**
 * Technical & ultra-short chunk bypass gate upstream of local LoRA rewriting.
 * Any match passes the raw chunk through untouched so `extractSpeakable` captures
 * `strippedCategories` (`code_block`, `url`, `file_path`, `markdown_table`, etc.).
 */
export function shouldBypassChunkRewrite(rawChunk: string): string | null {
  const trimmed = String(rawChunk ?? '').trim();
  if (trimmed.length <= 4) return 'too_short';
  if (
    trimmed.includes('```')
    || BYPASS_URL_RE.test(trimmed)
    || BYPASS_PATH_RE.test(trimmed)
    || BYPASS_TABLE_RE.test(trimmed)
    || BYPASS_LIST_RE.test(trimmed)
  ) {
    return 'technical_content';
  }
  return null;
}

const CLAUSE_OR_END_PUNCT_RE = /[。！？!?，,；;：:…—]$/;
const TERMINAL_PUNCT_RE = /[。！？!?…—]$/;

/**
 * Pure deterministic punctuation recovery for the voice branch right before TTS gate v2.2.
 * - Replaces inline half/full-width spaces strictly between two CJK characters with `，`,
 *   without touching English word spacing (`Hello World`) or digit-CJK spacing (`原价 78 元`).
 * - Maps newlines to `，` (short clauses <= 10 chars) or `。` and ensures terminal punctuation
 *   without adding, deleting, or altering any Chinese or alphanumeric character.
 */
export function restoreSpokenPunctuation(rewritten: string): string {
  const raw = String(rewritten ?? '').trim();
  if (!raw) return '';
  const withCjkCommas = raw.replace(/(?<=[\u4e00-\u9fff])[ \u3000]+(?=[\u4e00-\u9fff])/g, '，');
  const lines = withCjkCommas.split(/\r?\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  let out = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    out += line;
    if (i < lines.length - 1) {
      if (!CLAUSE_OR_END_PUNCT_RE.test(line)) {
        out += line.length <= 10 ? '，' : '。';
      }
    }
  }
  if (!TERMINAL_PUNCT_RE.test(out)) {
    out += '。';
  }
  return out;
}

/** Creates a `voiceSync.v1` stream record with ordered chunk resolution and finish barrier. */
export function createVoiceSyncRewriteStream(
  generationId: string,
  outputIndex: number,
  now = Date.now(),
): VoiceSyncRewriteStream {
  let finished = false;
  let frozen = false;
  let finishWaiters: Array<() => void> = [];
  const abortController = new AbortController();
  const chunks: VoiceSyncChunkRecord[] = [];
  const markFinished = (): void => {
    if (finished) return;
    finished = true;
    const waiters = finishWaiters;
    finishWaiters = [];
    for (const resolve of waiters) resolve();
  };
  return {
    generationId,
    outputIndex,
    createdAt: now,
    get finished() {
      return finished;
    },
    set finished(v: boolean) {
      finished = v;
    },
    get abortController() {
      return abortController;
    },
    get frozen() {
      return frozen;
    },
    chunks,
    markFinished,
    freezePending: (reason: string) => {
      if (!frozen) {
        frozen = true;
        if (!abortController.signal.aborted) {
          abortController.abort(reason);
        }
        markFinished();
      }
      const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
      return ordered.map((c) => c.resolvedText ?? c.rawChunk);
    },
    waitAll: async () => {
      if (!finished) {
        await new Promise<void>((resolve) => finishWaiters.push(resolve));
      }
      const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
      if (frozen) return ordered.map((c) => c.resolvedText ?? c.rawChunk);
      return Promise.all(ordered.map((c) => c.promise));
    },
  };
}

/** Prunes expired (> ttlMs) or overflowing (> maxEntries) entries from `voiceSync.v1` map. */
export function pruneVoiceSyncRewrittenStreams(
  map: Map<string, VoiceSyncRewriteStream>,
  now = Date.now(),
  ttlMs = 120_000,
  maxEntries = 64,
): void {
  const cutoff = now - ttlMs;
  for (const [k, entry] of map.entries()) {
    if (entry.createdAt < cutoff) map.delete(k);
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
