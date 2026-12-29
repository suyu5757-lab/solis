/**
 * Local whisper.cpp (`whisper-cli`) forced aligner for Douyin 《人间观察》 continuous paragraphs.
 * Converts 24kHz MLX WAV to 16kHz mono PCM in `tmpdir()`, runs `whisper-cli -ojf -dtw`,
 * and aligns expected script text to ASR character timestamps via monotonic Needleman-Wunsch DP.
 * Degrades safely to `{ ok: false, reason }` when binary/model is missing, times out, or coverage < 0.55.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { discoverTools } from '../../../../media/ffmpeg-tools.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_WHISPER_TIMEOUT_MS = 45_000;
export const MIN_WHISPER_ALIGN_COVERAGE = 0.55;

export interface WhisperCharTiming {
  char: string;
  startSec: number;
  endSec: number;
}

export interface AlignedExpectedChar {
  index: number;
  char: string;
  startSec: number;
  endSec: number;
  matched: boolean;
}

export type WhisperParagraphAlignResult =
  | {
      ok: true;
      backend: 'whisper_cli';
      charTimings: AlignedExpectedChar[];
      asrText: string;
      coverage: number;
      cer: number;
      usedDtw: boolean;
    }
  | {
      ok: false;
      reason: string;
      asrText?: string;
      coverage?: number;
      cer?: number;
    };

export type ParagraphWhisperAlignFn = (
  wavPath: string,
  expectedText: string,
  opts?: {
    audioDurationSec?: number;
    ffmpegPath?: string;
    ffprobePath?: string;
    timeoutMs?: number;
  },
) => Promise<WhisperParagraphAlignResult>;

export interface DiscoveredWhisperAssets {
  whisperCliPath: string | null;
  modelPath: string | null;
  dtwModel: string | null;
}

const ZH_DIGIT_TO_ARABIC: Record<string, string> = {
  '〇': '0',
  '零': '0',
  '一': '1',
  '幺': '1',
  '二': '2',
  '两': '2',
  '三': '3',
  '四': '4',
  '五': '5',
  '六': '6',
  '七': '7',
  '八': '8',
  '九': '9',
};

const STRIP_ALIGN_CHAR_RE = /^[\s\p{P}\p{S}]$/u;

/** Normalizes a single character for monotonic ASR-vs-expected DP alignment. */
export function normalizeAlignChar(raw: string): string {
  if (!raw) return '';
  const nfkc = raw.normalize('NFKC');
  const ch = [...nfkc][0] ?? '';
  if (!ch || STRIP_ALIGN_CHAR_RE.test(ch)) return '';
  if (ZH_DIGIT_TO_ARABIC[ch]) return ZH_DIGIT_TO_ARABIC[ch]!;
  return ch.toLowerCase();
}

/** Derives whisper.cpp `-dtw` model preset name from the ggml model filename. */
export function deriveWhisperDtwModel(modelPath: string): string | null {
  const name = basename(modelPath).toLowerCase();
  if (name.includes('large-v3-turbo')) return 'large.v3.turbo';
  if (name.includes('large-v3')) return 'large.v3';
  if (name.includes('large-v2')) return 'large.v2';
  if (name.includes('medium.en')) return 'medium.en';
  if (name.includes('medium')) return 'medium';
  if (name.includes('small.en')) return 'small.en';
  if (name.includes('small')) return 'small';
  if (name.includes('base.en')) return 'base.en';
  if (name.includes('base')) return 'base';
  if (name.includes('tiny.en')) return 'tiny.en';
  if (name.includes('tiny')) return 'tiny';
  return null;
}

function findInPath(binName: string): string | null {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Auto-discovers local `whisper-cli` binary and ggml model without hardcoding failures. */
export function discoverLocalWhisperAssets(): DiscoveredWhisperAssets {
  const envCli = process.env.SOLIS_WHISPER_CLI?.trim();
  let whisperCliPath: string | null = null;
  if (envCli && existsSync(envCli)) {
    whisperCliPath = envCli;
  } else if (existsSync('/opt/homebrew/bin/whisper-cli')) {
    whisperCliPath = '/opt/homebrew/bin/whisper-cli';
  } else {
    whisperCliPath = findInPath('whisper-cli');
  }

  const envModel = process.env.SOLIS_WHISPER_MODEL?.trim();
  const defaultModel = join(homedir(), '.wechat', 'whisper-models', 'ggml-medium.bin');
  let modelPath: string | null = null;
  if (envModel && existsSync(envModel)) {
    modelPath = envModel;
  } else if (existsSync(defaultModel)) {
    modelPath = defaultModel;
  }

  const dtwModel = modelPath ? deriveWhisperDtwModel(modelPath) : null;
  return { whisperCliPath, modelPath, dtwModel };
}

interface RawWhisperToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  t_dtw?: number;
}

interface RawWhisperSegment {
  text?: string;
  offsets?: { from?: number; to?: number };
  tokens?: RawWhisperToken[];
}

interface RawWhisperJson {
  transcription?: RawWhisperSegment[];
}

/**
 * Parses whisper.cpp `-ojf` JSON output into character-level timings, preferring `t_dtw` when valid
 * and falling back to `offsets.from/to`, while evenly distributing multi-char tokens.
 */
export function parseWhisperJsonTokens(
  rawJson: unknown,
  audioDurationSec: number,
): { asrChars: WhisperCharTiming[]; asrText: string } {
  const safeDur = Math.max(0.1, Number.isFinite(audioDurationSec) ? audioDurationSec : 1);
  const parsed = rawJson as RawWhisperJson | null;
  const segments = Array.isArray(parsed?.transcription) ? parsed!.transcription! : [];
  const rawTokens: Array<{ text: string; startSec: number; endSec: number }> = [];

  for (const seg of segments) {
    const segFrom = typeof seg?.offsets?.from === 'number' ? seg.offsets.from / 1000 : 0;
    const segTo = typeof seg?.offsets?.to === 'number' ? seg.offsets.to / 1000 : safeDur;
    const tokens = Array.isArray(seg?.tokens) ? seg.tokens! : [];

    for (const tok of tokens) {
      const text = typeof tok?.text === 'string' ? tok.text : '';
      const trimmed = text.trim();
      if (!trimmed) continue;
      // Skip whisper control tokens such as [_BEG_], [_TT_123], [_EOT_], [BLANK_AUDIO]
      if (/^\[[^\]]+\]$/.test(trimmed)) continue;

      const hasOffsets = typeof tok?.offsets?.from === 'number' && typeof tok?.offsets?.to === 'number';
      const fromSec = hasOffsets ? Math.max(0, tok.offsets!.from! / 1000) : Math.max(0, segFrom);
      const toSec = hasOffsets ? Math.max(fromSec, tok.offsets!.to! / 1000) : Math.max(fromSec, segTo);

      let startSec = fromSec;
      let endSec = Math.max(fromSec, toSec);

      if (typeof tok?.t_dtw === 'number' && Number.isFinite(tok.t_dtw) && tok.t_dtw > 0) {
        // whisper.cpp may emit t_dtw in ms or centiseconds (10ms) depending on version; pick the scale consistent with offsets/duration.
        const asMs = tok.t_dtw / 1000;
        const asCs = tok.t_dtw / 100;
        const mid = (fromSec + toSec) / 2;
        const distMs = Math.abs(asMs - mid);
        const distCs = Math.abs(asCs - mid);
        const chosen = asCs <= safeDur + 0.25 && distCs < distMs ? asCs : asMs;
        if (chosen >= 0 && chosen <= safeDur + 0.25 && Math.abs(chosen - mid) <= 1.0) {
          startSec = Math.max(0, Math.min(safeDur, chosen));
          endSec = Math.max(startSec + 0.02, Math.min(safeDur, Math.max(toSec, startSec + 0.05)));
        }
      }

      rawTokens.push({ text, startSec, endSec });
    }
  }

  // Smooth consecutive token boundaries when DTW gives point timestamps.
  const asrChars: WhisperCharTiming[] = [];
  const textParts: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    const nextTok = rawTokens[i + 1];
    let startSec = Math.max(0, Math.min(safeDur, tok.startSec));
    let endSec = Math.max(startSec, Math.min(safeDur, tok.endSec));
    if (nextTok && nextTok.startSec > startSec && nextTok.startSec < endSec) {
      endSec = nextTok.startSec;
    }
    if (endSec <= startSec) {
      endSec = Math.min(safeDur, startSec + 0.04);
    }

    const chars = [...tok.text];
    if (!chars.length) continue;
    textParts.push(tok.text);
    const step = (endSec - startSec) / chars.length;
    for (let c = 0; c < chars.length; c++) {
      const cStart = Number(Math.min(safeDur, startSec + c * step).toFixed(3));
      const cEnd = Number(Math.min(safeDur, Math.max(cStart, startSec + (c + 1) * step)).toFixed(3));
      asrChars.push({ char: chars[c]!, startSec: cStart, endSec: cEnd });
    }
  }

  return {
    asrChars,
    asrText: textParts.join('').trim(),
  };
}

/**
 * Deterministically aligns `expectedText` to ASR character timings via monotonic Needleman-Wunsch
 * (edit-distance) DP, linearly interpolating unmatched characters between nearest matched anchors
 * so all output timings are strictly monotonic in `[0, audioDurationSec]`.
 */
export function alignExpectedTextToAsrChars(
  expectedText: string,
  asrChars: readonly WhisperCharTiming[],
  audioDurationSec: number,
): {
  charTimings: AlignedExpectedChar[];
  coverage: number;
  cer: number;
  matchedCount: number;
  expectedNormCount: number;
} {
  const safeDur = Math.max(0.1, Number.isFinite(audioDurationSec) ? audioDurationSec : 1);
  const expChars = [...expectedText];
  if (expChars.length === 0) {
    return { charTimings: [], coverage: 0, cer: 1, matchedCount: 0, expectedNormCount: 0 };
  }

  const expNorm: Array<{ expIdx: number; key: string }> = [];
  for (let i = 0; i < expChars.length; i++) {
    const key = normalizeAlignChar(expChars[i]!);
    if (key) expNorm.push({ expIdx: i, key });
  }

  const asrNorm: Array<{ asrIdx: number; key: string; startSec: number; endSec: number }> = [];
  for (let j = 0; j < asrChars.length; j++) {
    const item = asrChars[j]!;
    const key = normalizeAlignChar(item.char);
    if (key) {
      asrNorm.push({
        asrIdx: j,
        key,
        startSec: Math.max(0, Math.min(safeDur, item.startSec)),
        endSec: Math.max(0, Math.min(safeDur, Math.max(item.startSec, item.endSec))),
      });
    }
  }

  const n = expNorm.length;
  const m = asrNorm.length;
  if (n === 0) {
    const step = safeDur / expChars.length;
    return {
      charTimings: expChars.map((ch, i) => ({
        index: i,
        char: ch,
        startSec: Number((i * step).toFixed(3)),
        endSec: Number(((i + 1) * step).toFixed(3)),
        matched: false,
      })),
      coverage: 0,
      cer: 0,
      matchedCount: 0,
      expectedNormCount: 0,
    };
  }

  if (m === 0) {
    const step = safeDur / expChars.length;
    return {
      charTimings: expChars.map((ch, i) => ({
        index: i,
        char: ch,
        startSec: Number((i * step).toFixed(3)),
        endSec: Number(((i + 1) * step).toFixed(3)),
        matched: false,
      })),
      coverage: 0,
      cer: 1,
      matchedCount: 0,
      expectedNormCount: n,
    };
  }

  // Levenshtein / Needleman-Wunsch DP (0 = match, 1 = sub/del/ins)
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);
  const trace = new Uint8Array((n + 1) * cols); // 1=diag, 2=up(del exp), 3=left(ins asr)

  for (let i = 1; i <= n; i++) {
    dp[i * cols] = i;
    trace[i * cols] = 2;
  }
  for (let j = 1; j <= m; j++) {
    dp[j] = j;
    trace[j] = 3;
  }

  for (let i = 1; i <= n; i++) {
    const eKey = expNorm[i - 1]!.key;
    const rowOff = i * cols;
    const prevOff = (i - 1) * cols;
    for (let j = 1; j <= m; j++) {
      const isMatch = eKey === asrNorm[j - 1]!.key;
      const diagCost = dp[prevOff + (j - 1)]! + (isMatch ? 0 : 1);
      const upCost = dp[prevOff + j]! + 1;
      const leftCost = dp[rowOff + (j - 1)]! + 1;

      if (diagCost <= upCost && diagCost <= leftCost) {
        dp[rowOff + j] = diagCost;
        trace[rowOff + j] = 1;
      } else if (upCost <= leftCost) {
        dp[rowOff + j] = upCost;
        trace[rowOff + j] = 2;
      } else {
        dp[rowOff + j] = leftCost;
        trace[rowOff + j] = 3;
      }
    }
  }

  const editDistance = dp[n * cols + m]!;
  const matchedByExpIdx = new Map<number, { startSec: number; endSec: number }>();
  let ci = n;
  let cj = m;
  let matchedCount = 0;

  while (ci > 0 || cj > 0) {
    const dir = trace[ci * cols + cj]!;
    if (dir === 1 && ci > 0 && cj > 0) {
      if (expNorm[ci - 1]!.key === asrNorm[cj - 1]!.key) {
        matchedByExpIdx.set(expNorm[ci - 1]!.expIdx, {
          startSec: asrNorm[cj - 1]!.startSec,
          endSec: asrNorm[cj - 1]!.endSec,
        });
        matchedCount += 1;
      }
      ci -= 1;
      cj -= 1;
    } else if (dir === 2 && ci > 0) {
      ci -= 1;
    } else if (cj > 0) {
      cj -= 1;
    } else {
      break;
    }
  }

  // Build full character array with linear interpolation between nearest matched anchors.
  const anchors: Array<{ idx: number; startSec: number; endSec: number }> = [];
  for (let i = 0; i < expChars.length; i++) {
    const hit = matchedByExpIdx.get(i);
    if (hit) {
      anchors.push({ idx: i, startSec: hit.startSec, endSec: hit.endSec });
    }
  }

  const rawTimings: AlignedExpectedChar[] = new Array(expChars.length);
  for (let i = 0; i < expChars.length; i++) {
    const hit = matchedByExpIdx.get(i);
    if (hit) {
      rawTimings[i] = {
        index: i,
        char: expChars[i]!,
        startSec: hit.startSec,
        endSec: hit.endSec,
        matched: true,
      };
    }
  }

  // Interpolate gaps before first anchor, between anchors, and after last anchor.
  const fillRange = (fromIdx: number, toIdxExclusive: number, tStart: number, tEnd: number): void => {
    const count = toIdxExclusive - fromIdx;
    if (count <= 0) return;
    const clampedStart = Math.max(0, Math.min(safeDur, tStart));
    const clampedEnd = Math.max(clampedStart, Math.min(safeDur, tEnd));
    const step = (clampedEnd - clampedStart) / count;
    for (let k = 0; k < count; k++) {
      const idx = fromIdx + k;
      rawTimings[idx] = {
        index: idx,
        char: expChars[idx]!,
        startSec: clampedStart + k * step,
        endSec: clampedStart + (k + 1) * step,
        matched: false,
      };
    }
  };

  if (anchors.length === 0) {
    fillRange(0, expChars.length, 0, safeDur);
  } else {
    fillRange(0, anchors[0]!.idx, 0, anchors[0]!.startSec);
    for (let a = 0; a < anchors.length - 1; a++) {
      const left = anchors[a]!;
      const right = anchors[a + 1]!;
      if (right.idx > left.idx + 1) {
        fillRange(left.idx + 1, right.idx, left.endSec, right.startSec);
      }
    }
    const lastAnchor = anchors[anchors.length - 1]!;
    if (lastAnchor.idx + 1 < expChars.length) {
      fillRange(lastAnchor.idx + 1, expChars.length, lastAnchor.endSec, safeDur);
    }
  }

  // Enforce strict monotonicity in [0, safeDur].
  let prevStart = 0;
  let prevEnd = 0;
  const charTimings: AlignedExpectedChar[] = rawTimings.map((item) => {
    const s = Math.max(prevStart, Math.min(safeDur, item.startSec));
    const e = Math.max(s, Math.min(safeDur, Math.max(prevEnd, item.endSec)));
    prevStart = s;
    prevEnd = e;
    return {
      index: item.index,
      char: item.char,
      startSec: Number(s.toFixed(3)),
      endSec: Number(e.toFixed(3)),
      matched: item.matched,
    };
  });

  const coverage = Number((matchedCount / Math.max(1, n)).toFixed(4));
  const cer = Number((editDistance / Math.max(1, n)).toFixed(4));
  return { charTimings, coverage, cer, matchedCount, expectedNormCount: n };
}

/**
 * Runs local `whisper-cli` forced alignment on a synthesized paragraph WAV file.
 * Always cleans up temp files in `tmpdir()` and degrades safely if unavailable or low coverage.
 */
export async function alignParagraphWithLocalWhisper(
  wavPath: string,
  expectedText: string,
  opts: {
    audioDurationSec?: number;
    ffmpegPath?: string;
    ffprobePath?: string;
    timeoutMs?: number;
  } = {},
): Promise<WhisperParagraphAlignResult> {
  if (!wavPath || !existsSync(wavPath)) {
    return { ok: false, reason: 'wav_file_missing' };
  }
  const cleanedExpected = String(expectedText ?? '').trim();
  if (!cleanedExpected) {
    return { ok: false, reason: 'empty_expected_text' };
  }

  const assets = discoverLocalWhisperAssets();
  if (!assets.whisperCliPath || !assets.modelPath) {
    return {
      ok: false,
      reason: !assets.whisperCliPath ? 'whisper_cli_not_found' : 'whisper_model_not_found',
    };
  }

  let ffmpegBin = opts.ffmpegPath;
  let ffprobeBin = opts.ffprobePath;
  try {
    if (!ffmpegBin || !ffprobeBin) {
      const tools = await discoverTools(ffmpegBin, ffprobeBin);
      ffmpegBin = ffmpegBin || tools.ffmpeg;
      ffprobeBin = ffprobeBin || tools.ffprobe;
    }
  } catch {
    return { ok: false, reason: 'ffmpeg_unavailable' };
  }

  let durationSec = opts.audioDurationSec;
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
    try {
      const { stdout } = await execFileAsync(
        ffprobeBin,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', wavPath],
        { timeout: 10_000 },
      );
      const val = Number.parseFloat(String(stdout ?? '').trim());
      if (Number.isFinite(val) && val > 0) durationSec = val;
    } catch { /* fallback below */ }
  }
  if (!durationSec || durationSec <= 0) {
    return { ok: false, reason: 'invalid_audio_duration' };
  }

  const timeoutMs = Math.max(5_000, Math.min(120_000, opts.timeoutMs ?? DEFAULT_WHISPER_TIMEOUT_MS));
  const workDir = mkdtempSync(join(tmpdir(), 'solis-whisper-'));
  const wav16kPath = join(workDir, 'input_16k.wav');
  const outPrefix = join(workDir, 'whisper_out');
  const outJsonPath = `${outPrefix}.json`;

  try {
    await execFileAsync(
      ffmpegBin,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav16kPath],
      { timeout: 15_000 },
    );

    const runCli = async (useDtw: boolean, noGpu: boolean): Promise<void> => {
      const cliArgs = [
        '-m', assets.modelPath!,
        '-f', wav16kPath,
        '-l', 'zh',
        '--prompt', '以下是普通话的句子，使用简体中文。',
        '-ojf',
        '-of', outPrefix,
        ...(useDtw && assets.dtwModel ? ['-dtw', assets.dtwModel] : []),
        ...(noGpu ? ['-ng'] : []),
        '-t', '4',
        '-np',
      ];
      await execFileAsync(assets.whisperCliPath!, cliArgs, {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      });
    };

    const attempts: Array<{ useDtw: boolean; noGpu: boolean }> = assets.dtwModel
      ? [
          { useDtw: true, noGpu: false },
          { useDtw: true, noGpu: true },
          { useDtw: false, noGpu: true },
        ]
      : [
          { useDtw: false, noGpu: false },
          { useDtw: false, noGpu: true },
        ];
    let usedDtw = false;
    let lastErr: unknown = null;
    let succeeded = false;
    for (const attempt of attempts) {
      try {
        await runCli(attempt.useDtw, attempt.noGpu);
        usedDtw = attempt.useDtw;
        succeeded = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!succeeded) {
      throw lastErr;
    }

    if (!existsSync(outJsonPath)) {
      return { ok: false, reason: 'whisper_json_missing' };
    }

    const rawJson = JSON.parse(readFileSync(outJsonPath, 'utf8')) as unknown;
    const { asrChars, asrText } = parseWhisperJsonTokens(rawJson, durationSec);
    if (!asrChars.length) {
      return { ok: false, reason: 'whisper_empty_tokens', asrText, coverage: 0, cer: 1 };
    }

    const aligned = alignExpectedTextToAsrChars(cleanedExpected, asrChars, durationSec);
    if (aligned.coverage < MIN_WHISPER_ALIGN_COVERAGE) {
      return {
        ok: false,
        reason: `low_asr_coverage_${aligned.coverage.toFixed(2)}`,
        asrText,
        coverage: aligned.coverage,
        cer: aligned.cer,
      };
    }

    return {
      ok: true,
      backend: 'whisper_cli',
      charTimings: aligned.charTimings,
      asrText,
      coverage: aligned.coverage,
      cer: aligned.cer,
      usedDtw,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /ETIMEDOUT|killed|timed out/i.test(msg);
    return {
      ok: false,
      reason: isTimeout ? 'whisper_timeout' : `whisper_error: ${msg.slice(0, 160)}`,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
