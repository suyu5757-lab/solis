/**
 * Xi MLX local voiceover synthesis, BGM library discovery, and slide-synced timeline/SRT builder
 * for Creator Ops narrated graphic videos and Jianying draft exports.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { discoverTools } from '../../../../media/ffmpeg-tools.ts';
import {
  alignParagraphWithLocalWhisper,
  normalizeAlignChar,
  type AlignedExpectedChar,
  type ParagraphWhisperAlignFn,
} from './local-whisper-aligner.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_MACOS_JIANYING_MUSIC_DIRS: readonly string[] = [
  join(homedir(), 'Movies', 'JianyingPro', 'User Data', 'Cache', 'music'),
  join(homedir(), 'Movies', 'JianyingPro', 'User Data', 'Cache', 'AiMusic'),
];

export const DEFAULT_XI_TTS_BASE_URL = 'http://127.0.0.1:9882';
export const DEFAULT_XI_TTS_VOICE = 'n1t2';
export const DEFAULT_XI_TTS_MODEL = 'mlx-e12-8bit';
export const DEFAULT_STORY_VOICE_INSTRUCT = '像熟人面对面聊天一样自然利落讲述，节奏明快、咬字清晰有呼吸感，不拖腔不赶场';
export const DEFAULT_STORY_VOICE_SPEED = 1.08;
export const DEFAULT_VOICEOVER_LEAD_SEC = 0.1;
export const DEFAULT_VOICEOVER_PAD_SEC = 0.45;
export const STORY_VOICEOVER_PAD_SEC = 0.15;
export const STORY_VOICEOVER_INTER_SLIDE_LEAD_SEC = 0.06;
export const STORY_PAUSE_SAME_SCENE_SEC = 0.12;
export const STORY_PAUSE_BEAT_TURN_SEC = 0.26;
export const DEFAULT_VOICEOVER_TAIL_SEC = 0.8;
export const STORY_VOICEOVER_TAIL_SEC = 0.85;
export const MIN_NARRATED_SLIDE_SEC = 2.2;
export const STORY_MIN_NARRATED_SLIDE_SEC = 1.2;
export const DEFAULT_SILENT_SLIDE_SEC = 3.2;

const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.flac', '.aac', '.ogg']);

export interface SubtitleCue {
  text: string;
  startSec: number;
  endSec: number;
  highlightTerms?: string[];
}

export type StoryBeat = 'hook' | 'setup' | 'turn' | 'climax' | 'aftertaste';

export const STORY_BEAT_VOICE_PRESETS: Record<StoryBeat, { instruct: string; speed: number }> = {
  hook: {
    speed: 1.13,
    instruct: '轻快利落带悬念和笑意的熟人开场，重音落在反差词上，前3秒直接抓人',
  },
  setup: {
    speed: 1.08,
    instruct: '像熟人面对面讲故事一样自然明快，咬字清晰利落、有呼吸感，不拖沓',
  },
  turn: {
    speed: 1.10,
    instruct: '转折切入干脆利落，语速略提、语气微扬带出意外感，节奏紧凑不拖泥带水',
  },
  climax: {
    speed: 1.07,
    instruct: '直接引语与高潮金句重音分明，略带一点模仿戏感与轻吐槽张力，干脆有力不拖腔',
  },
  aftertaste: {
    speed: 1.00,
    instruct: '语速自然回落到平实聊天感，声音克制松弛、留出收尾余味，不刻意拖慢',
  },
};

export type SlideTransitionType = 'hard_cut' | 'black_flash' | 'graphic_wipe';
export type SlideMotionTier =
  | 'tier_A_still'
  | 'tier_A_micro_acting'
  | 'tier_B_kenburns'
  | 'tier_B_ambient_cutaway'
  | 'tier_C_graphic_freeze';

export interface VoiceoverSlideInput {
  imagePath: string;
  /** Optional Flow/Veo video clip path for this slide (takes precedence over static `imagePath` during Route C assembly). */
  videoClipPath?: string;
  /** Spoken line for Xi on this slide; omit or leave blank for a music-only pause slide. */
  voiceText?: string;
  /** Optional subtitle text (defaults to cleaned voiceText when omitted). */
  subtitleText?: string;
  /** Optional keywords to highlight in warm gold on burned subtitles. */
  highlightTerms?: string[];
  /** Optional light transition SFX cue (e.g. whoosh, chime, reveal, spark). */
  sfxCue?: string;
  /** Optional minimum slide display duration in seconds (default 2.2s). */
  minDurationSec?: number;
  /** Optional narrative beat for emotion-grouped voice direction in story_video mode. */
  storyBeat?: StoryBeat;
  /** Optional per-slide voice direction override forwarded to MLX TTS. */
  voiceInstruct?: string;
  /** Optional per-slide speech speed override (0.9..1.2) forwarded to MLX TTS. */
  voiceSpeed?: number;
  /** v5.0: When true, this slide's spoken sentence continues seamlessly into the next slide (zero pause, 8ms splice fade). */
  continuesToNextSlide?: boolean;
  /** v5.0: Explicit post-slide breathing pause in seconds (ignored when continuesToNextSlide=true). */
  pauseAfterSec?: number;
  /** v5.0: Per-slide outgoing transition style for narrated-video assembly. */
  transitionType?: SlideTransitionType;
  /** v5.0: Per-slide camera motion tier for narrated-video assembly. */
  motionTier?: SlideMotionTier;
}

export interface SynthesizedVoiceoverSlide {
  index: number;
  slotKey: string;
  imagePath: string;
  videoClipPath?: string;
  voiceText: string;
  subtitleText: string;
  subtitleCues?: SubtitleCue[];
  highlightTerms?: string[];
  sfxCue?: string;
  continuesToNextSlide?: boolean;
  pauseAfterSec?: number;
  transitionType?: SlideTransitionType;
  motionTier?: SlideMotionTier;
  charTimings?: AlignedExpectedChar[];
  audioPath: string | null;
  speechDurationSec: number;
  slideStartSec: number;
  slideDurationSec: number;
  speechStartSec: number;
  speechEndSec: number;
  speechVerifyWarning?: string;
}

export type VoiceoverAlignmentSource = 'word_align' | 'silence_snap';

export interface VoiceoverAudioHealthReport {
  ok: boolean;
  durationSec: number;
  maxSilenceGapSec: number;
  longGapTimestamps: Array<{ startSec: number; endSec: number; durationSec: number }>;
  rmsDb: number | null;
  maxVolumeDb: number | null;
  clippedSamples: number;
  warnings: string[];
}

export interface ContinuousStoryVoiceoverSegmentInput {
  text: string;
  /** Use 'beat_turn' for scene/narrative turns (0.26s) and 'same_scene' for tight continuation (0.12s). */
  pauseAfterKind?: 'same_scene' | 'beat_turn' | 'none';
  pauseAfterSec?: number;
}

export interface ContinuousStoryVoiceoverSegmentTiming {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  pauseAfterSec: number;
  audioPath: string;
}

export interface ContinuousStoryVoiceoverResult {
  ok: true;
  mergedWavPath: string;
  totalDurationSec: number;
  segments: ContinuousStoryVoiceoverSegmentTiming[];
  alignmentSource: VoiceoverAlignmentSource;
  words?: Array<{ word: string; start: number; end: number }>;
  asrCer?: number | null;
  health: VoiceoverAudioHealthReport;
}

export interface VoiceoverParagraphMeta {
  index: number;
  slideIndices: number[];
  storyBeat?: StoryBeat;
  instruct?: string;
  speed?: number;
  alignmentSource: VoiceoverAlignmentSource;
  asrCoverage?: number;
  asrCer?: number;
  retried?: boolean;
}

export interface VoiceoverTimeline {
  slides: SynthesizedVoiceoverSlide[];
  totalDurationSec: number;
  hasVoiceover: boolean;
  srtPath: string;
  timelinePath: string;
  ttsModel: string;
  ttsVoice: string;
  alignmentSource?: VoiceoverAlignmentSource;
  alignmentBackend?: 'whisper_cli' | 'silence_snap';
  asrCoverage?: number;
  synthesisMode?: 'continuous_paragraph' | 'per_slide';
  continuousParagraphCount?: number;
  paragraphs?: VoiceoverParagraphMeta[];
}

export interface ResolvedBgmAsset {
  path: string;
  name: string;
  source: 'explicit' | 'mood_match' | 'library_default' | 'jianying_cache' | 'online_library';
  durationSec: number | null;
}

export interface BgmDiscoveryResult {
  selected: ResolvedBgmAsset | null;
  bgmDir: string;
  availableTracks: string[];
  jianyingCachedTracks: string[];
}

export type VoiceoverSynthesizeFn = (input: {
  text: string;
  outputWavPath: string;
  ttsBaseUrl: string;
  voice: string;
  model: string;
  instruct?: string;
  speed?: number;
  temperature?: number;
  topP?: number;
}) => Promise<{ ok: boolean; durationSec?: number; error?: string }>;

/** Optional P1 forced-alignment hook for a single slide's synthesized audio and cues. */
export type SlideSubtitleAlignFn = (input: {
  audioPath: string;
  subtitleText: string;
  speechStartSec: number;
  speechEndSec: number;
  defaultCues: SubtitleCue[];
  highlightTerms?: readonly string[];
}) => Promise<SubtitleCue[] | null>;

/** Optional P1 ASR / speech verification hook for synthesized audio. */
export type SlideSpeechVerifyFn = (input: {
  audioPath: string;
  expectedText: string;
  slotKey: string;
}) => Promise<{ ok: boolean; warning?: string }>;

export interface BuildVoiceoverTimelineOptions {
  outputDir: string;
  ttsBaseUrl?: string;
  ttsVoice?: string;
  ttsModel?: string;
  /** Optional voice direction forwarded to MLX TTS /v1/audio/speech. */
  instruct?: string;
  /** Optional speech speed (0.9..1.2) forwarded to MLX TTS. */
  speed?: number;
  /** Enables v3/v4 story_video pacing defaults (continuous paragraph synthesis for >=4 spoken slides, safe tail fade, internal silence compression). */
  storyMode?: boolean;
  /** Explicitly enable/disable whole-script / natural-paragraph continuous TTS synthesis + silence-aligned slicing. Defaults to auto-on for storyMode with >=4 spoken slides and >=60 spoken chars. */
  continuousStorySynthesis?: boolean;
  /** Max characters per natural paragraph when continuousStorySynthesis is active (default 110; whole script <= 120 chars synthesizes in 1 call). */
  maxParagraphChars?: number;
  leadSilenceSec?: number;
  /** Inter-slide lead silence before speech on slides 2..N (default 0.15s, or 0.06s in storyMode). */
  interSlideLeadSec?: number;
  padAfterSpeechSec?: number;
  tailSilenceSec?: number;
  minSlideDurationSec?: number;
  silentSlideDurationSec?: number;
  /** Trim leading/trailing pure noise floor (<-55dB) with >=40ms lead, >=100ms tail buffer, and 25ms afade (default true). */
  trimSilence?: boolean;
  /** Compress internal pauses >0.32s down to <=0.22s via FFmpeg (default true when storyMode=true). */
  compressInternalSilences?: boolean;
  /** Snap multi-cue subtitle splits to FFmpeg silencedetect internal pause midpoints (default true). */
  alignWithSilence?: boolean;
  /** Optional P1 hook: plug in external word-level forced alignment (e.g. Whisper/ASR) without changing timeline API. */
  alignSlideImpl?: SlideSubtitleAlignFn;
  /** Optional Phase-3 paragraph-level local Whisper forced-alignment hook (for testing or custom ASR backends). */
  alignParagraphImpl?: ParagraphWhisperAlignFn;
  /** Optional P1 hook: plug in external speech quality/ASR verification after TTS synthesis. */
  verifySpeechImpl?: SlideSpeechVerifyFn;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  synthesizeLineImpl?: VoiceoverSynthesizeFn;
  ffmpegPath?: string;
  ffprobePath?: string;
}

/** Strips markdown, hashtags, and symbol noise so MLX TTS reads natural spoken Chinese. */
export function sanitizeVoiceoverLine(raw: string): string {
  return String(raw ?? '')
    .replace(/#[^\s#]{1,32}/g, ' ')
    .replace(/[*_`~>|[\]()]/g, '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\r?\n+/g, '，')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，,。！？!?;；:：、])/g, '$1')
    .replace(/[，,]{2,}/g, '，')
    .replace(/^[，,、。！？!?\s]+/, '')
    .trim();
}

const TTS_ALL_CAPS_WHITELIST = new Set(['NASA', 'CCTV', 'NATO', 'OECD', 'UNESCO']);
const ZH_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;

function intStringToChineseSpoken(intStr: string): string {
  if (!/^\d+$/.test(intStr)) return intStr;
  if (intStr.length > 1 && intStr.startsWith('0')) {
    return [...intStr].map((d) => ZH_DIGITS[Number(d)] ?? d).join('');
  }
  const n = Number.parseInt(intStr, 10);
  if (!Number.isFinite(n) || n < 0) return intStr;
  if (n < 10) return ZH_DIGITS[n]!;
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return `${tens === 1 ? '' : ZH_DIGITS[tens]}十${ones === 0 ? '' : ZH_DIGITS[ones]}`;
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rem = n % 100;
    if (rem === 0) return `${ZH_DIGITS[hundreds]}百`;
    if (rem < 10) return `${ZH_DIGITS[hundreds]}百零${ZH_DIGITS[rem]}`;
    const tens = Math.floor(rem / 10);
    const ones = rem % 10;
    return `${ZH_DIGITS[hundreds]}百${ZH_DIGITS[tens]}十${ones === 0 ? '' : ZH_DIGITS[ones]}`;
  }
  return [...intStr].map((d) => ZH_DIGITS[Number(d)] ?? d).join('');
}

/**
 * Normalizes text specifically before sending to Chinese MLX TTS (never mutates subtitles):
 * - Converts non-whitelisted ALL-CAPS English words (>=4 letters) to Title Case so TTS won't spell them letter-by-letter.
 * - Converts decimal numbers (e.g. `1.25`, `3.5`, `0.85`) into natural Chinese spoken digits (`一点二五`, `三点五`, `零点八五`).
 */
export function normalizeTextForChineseTts(text: string): string {
  return String(text ?? '')
    .replace(/\b([A-Z]{4,})\b/g, (word) => {
      if (TTS_ALL_CAPS_WHITELIST.has(word)) return word;
      return `${word[0]}${word.slice(1).toLowerCase()}`;
    })
    .replace(/(?<![A-Za-z0-9.])(\d+)\.(\d+)(?![A-Za-z0-9.])/g, (_m, intPart: string, fracPart: string) => {
      const spokenInt = intStringToChineseSpoken(intPart);
      const spokenFrac = [...fracPart].map((d) => ZH_DIGITS[Number(d)] ?? d).join('');
      return `${spokenInt}点${spokenFrac}`;
    });
}

/** Reads PCM WAV duration directly from RIFF header (`fmt ` + `data` chunks) without spawning ffprobe. */
export function parseWavDurationSec(filePath: string): number | null {
  try {
    const buf = readFileSync(filePath);
    if (buf.length < 44) return null;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (id === 'fmt ' && size >= 16 && dataStart + 16 <= buf.length) {
        byteRate = buf.readUInt32LE(dataStart + 8);
      } else if (id === 'data') {
        dataSize = Math.min(size, Math.max(0, buf.length - dataStart));
      }
      offset = dataStart + size + (size % 2);
    }
    if (byteRate > 0 && dataSize > 0) {
      return Number((dataSize / byteRate).toFixed(3));
    }
    return null;
  } catch {
    return null;
  }
}

/** Probes audio duration using fast WAV header inspection first, falling back to ffprobe. */
export async function probeAudioDurationSec(filePath: string, ffprobePath?: string): Promise<number | null> {
  if (!filePath || !existsSync(filePath)) return null;
  if (extname(filePath).toLowerCase() === '.wav') {
    const wavSec = parseWavDurationSec(filePath);
    if (wavSec !== null && wavSec > 0) return wavSec;
  }
  try {
    const ffprobe = ffprobePath || (await discoverTools(undefined, ffprobePath)).ffprobe;
    const { stdout } = await execFileAsync(
      ffprobe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { timeout: 15_000 },
    );
    const val = Number.parseFloat(String(stdout ?? '').trim());
    return Number.isFinite(val) && val > 0 ? Number(val.toFixed(3)) : null;
  } catch {
    return null;
  }
}

/** Formats seconds into `HH:MM:SS,mmm` for SRT subtitles. */
export function formatSrtTimestamp(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

const SUBTITLE_NO_SPLIT_NUMBER_RE = /\d+(?:\.\d+)?\s*(?:亿美元|万美元|亿元|万元|美元|欧元|英镑|人民币|公里|千米|公斤|英尺|英寸|英里|平方|摄氏度|华氏度|世纪|年代|年起|年|月|日|天|小时|分钟|秒|倍|次|%)|\d+(?:\.\d+)?%?|[〇零一二两三四五六七八九十百千万亿]{2,}(?:年|月|日|天|小时|分钟|秒|千米|公里|米|万|亿|倍|次)?/g;
const SUBTITLE_NO_SPLIT_LATIN_PHRASE_RE = /[A-Za-z][A-Za-z0-9._+-]*(?:\s+[A-Za-z][A-Za-z0-9._+-]*){1,3}/g;
const SUBTITLE_NO_SPLIT_LATIN_TOKEN_RE = /(?:[A-Za-z][A-Za-z0-9._+-]{1,24}|\d+(?:\.\d+)?[A-Za-z]{1,8}|\d{2}后)/g;
const SUBTITLE_NO_SPLIT_COMPOUND_RE = /(?:[初高大][一二三四](?:学生|生|年级)?|第[〇零一二两三四五六七八九十百千万\d]+(?:名|个|次|天|年|集|步|种|位)?)/g;
const SUBTITLE_NO_SPLIT_QUOTED_RE = /“[^”]{1,14}”|《[^》]{1,24}》/g;
const SUBTITLE_DANGLING_TAIL_RE = /(?:几乎不|几乎|本来|其实|居然|竟然|就是|只是|偏偏|结果|因为|所以|不|没|别|很|最|太|都|也|就|才|把|被|将|向|朝|往|从|跟|和|与|在|给|对)$/;
const SUBTITLE_MILD_TAIL_RE = /(?:一种|一个)$/;
const SUBTITLE_PARTICLE_HEAD_RE = /^[的了着过吗呢吧啊地得]/;
const SUBTITLE_NATURAL_HEAD_RE = /^(?:但|却|结果|原来|因为|所以|然后|于是|而且|其实|几乎|突然|竟然|最后|后来|终于|反而)/;
const SUBTITLE_TRAILING_PUNCT_RE = /[，,。；;：:、]+$/g;
const SUBTITLE_LEADING_ORPHAN_PUNCT_RE = /^[”’」』》）)】，,。！？!?;；：:、]+/;
const SUBTITLE_TRAILING_OPEN_QUOTE_RE = /[“‘「『《（(【]+$/;
const SUBTITLE_LEADING_CLOSE_QUOTE_RE = /^[”’」』》）)】]+/;
const SUBTITLE_PUNCT_BEFORE_CLOSE_QUOTE_RE = /[，,。；;：:、]+([”’」』》）)】]+)$/;
const SUBTITLE_TERMINAL_EXPRESSIVE_RE = /[！？!?][”’」』》）)】]*$/;
const ZH_WORD_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null;

function cleanSubtitleCueText(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(SUBTITLE_LEADING_ORPHAN_PUNCT_RE, '')
    .replace(SUBTITLE_TRAILING_OPEN_QUOTE_RE, '')
    .replace(SUBTITLE_PUNCT_BEFORE_CLOSE_QUOTE_RE, '$1')
    .replace(SUBTITLE_TRAILING_PUNCT_RE, '')
    .trim();
}

function buildUtf16ToCpMap(clause: string): Map<number, number> {
  const chars = [...clause];
  const utf16ToCp = new Map<number, number>();
  let u16 = 0;
  for (let cp = 0; cp < chars.length; cp++) {
    utf16ToCp.set(u16, cp);
    u16 += chars[cp]!.length;
  }
  utf16ToCp.set(u16, chars.length);
  return utf16ToCp;
}

function findProtectedSpans(clause: string, highlightTerms: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const utf16ToCp = buildUtf16ToCpMap(clause);

  for (const term of highlightTerms) {
    if (!term || [...term].length < 2) continue;
    let from = 0;
    while (from < clause.length) {
      const idx = clause.indexOf(term, from);
      if (idx === -1) break;
      const startCp = utf16ToCp.get(idx);
      const endCp = utf16ToCp.get(idx + term.length);
      if (startCp !== undefined && endCp !== undefined) {
        spans.push([startCp, endCp]);
      }
      from = idx + term.length;
    }
  }
  for (const regex of [
    SUBTITLE_NO_SPLIT_NUMBER_RE,
    SUBTITLE_NO_SPLIT_LATIN_PHRASE_RE,
    SUBTITLE_NO_SPLIT_LATIN_TOKEN_RE,
    SUBTITLE_NO_SPLIT_COMPOUND_RE,
    SUBTITLE_NO_SPLIT_QUOTED_RE,
  ]) {
    for (const m of clause.matchAll(regex)) {
      if (m.index === undefined || !m[0] || [...m[0]].length < 2) continue;
      const startCp = utf16ToCp.get(m.index);
      const endCp = utf16ToCp.get(m.index + m[0].length);
      if (startCp !== undefined && endCp !== undefined) {
        spans.push([startCp, endCp]);
      }
    }
  }
  return spans;
}

function findWordSpans(clause: string): { boundaries: Set<number>; wordSpans: Array<[number, number]> } {
  const boundaries = new Set<number>();
  const wordSpans: Array<[number, number]> = [];
  if (!ZH_WORD_SEGMENTER) return { boundaries, wordSpans };
  const utf16ToCp = buildUtf16ToCpMap(clause);
  for (const seg of ZH_WORD_SEGMENTER.segment(clause)) {
    const startCp = utf16ToCp.get(seg.index);
    const endCp = utf16ToCp.get(seg.index + seg.segment.length);
    if (startCp === undefined || endCp === undefined) continue;
    boundaries.add(startCp);
    boundaries.add(endCp);
    if (seg.isWordLike && endCp - startCp >= 2) {
      wordSpans.push([startCp, endCp]);
    }
  }
  return { boundaries, wordSpans };
}

function splitLongClauseSemantically(
  clause: string,
  maxChars: number,
  highlightTerms: readonly string[],
): string[] {
  const chars = [...clause];
  if (chars.length <= maxChars) return [clause];
  const protectedSpans = findProtectedSpans(clause, highlightTerms);
  const { boundaries: wordBoundaries, wordSpans } = findWordSpans(clause);
  const parts: string[] = [];
  let pos = 0;

  while (pos < chars.length) {
    const remaining = chars.length - pos;
    if (remaining <= maxChars) {
      const tail = chars.slice(pos).join('').trim();
      if (tail) parts.push(tail);
      break;
    }
    const remSegs = Math.ceil(remaining / maxChars);
    const targetLen = Math.ceil(remaining / remSegs);
    const minLen = Math.max(3, targetLen - 6);
    const maxLen = Math.min(maxChars, remaining - 1);

    let bestLen = Math.min(maxChars, targetLen);
    let bestScore = -Infinity;

    for (let len = minLen; len <= maxLen; len++) {
      const cut = pos + len;
      const leftStr = chars.slice(pos, cut).join('');
      const rightStr = chars.slice(cut).join('');
      let score = -Math.abs(len - targetLen) * 3;

      for (const [s, e] of protectedSpans) {
        if (cut > s && cut < e) {
          score -= 1000;
          break;
        }
      }
      if (wordBoundaries.size > 0) {
        let insideWord = false;
        for (const [ws, we] of wordSpans) {
          if (cut > ws && cut < we) {
            insideWord = true;
            break;
          }
        }
        if (insideWord) score -= 120;
        else if (wordBoundaries.has(cut)) score += 28;
      }
      if (SUBTITLE_DANGLING_TAIL_RE.test(leftStr)) score -= 90;
      else if (SUBTITLE_MILD_TAIL_RE.test(leftStr)) score -= 15;
      if (SUBTITLE_PARTICLE_HEAD_RE.test(rightStr)) score -= 60;
      if (SUBTITLE_NATURAL_HEAD_RE.test(rightStr)) score += 35;
      if (remaining - len <= 2) score -= 45;

      if (score > bestScore) {
        bestScore = score;
        bestLen = len;
      }
    }

    const part = chars.slice(pos, pos + bestLen).join('').trim();
    if (part) parts.push(part);
    pos += bestLen;
  }
  return parts;
}

/**
 * Splits a slide's subtitle text into 1:1 breath-paced cues (default 16 chars, elastic 18 for Latin/digits/book titles)
 * aligned proportionally across `[startSec, endSec]` so mobile 9:16 viewers get one natural clause per cue.
 * Strictly prohibits merging across sentence-end punctuation (`。！？!?；;`), preserves expressive `？`/`！`,
 * protects English/numeric/unit tokens & long `《...》` book titles, and avoids orphan closing quotes.
 */
export function splitSubtitleCuesForSlide(
  text: string,
  startSec: number,
  endSec: number,
  opts: { maxCharsPerCue?: number; highlightTerms?: readonly string[] } = {},
): SubtitleCue[] {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const baseMaxChars = Math.max(6, Math.min(24, opts.maxCharsPerCue ?? 16));
  const safeStart = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
  const safeEnd = Math.max(safeStart + 0.35, Number.isFinite(endSec) ? endSec : safeStart + 1.5);
  const terms = (opts.highlightTerms ?? []).map((t) => String(t ?? '').trim()).filter(Boolean);

  // Step 1: Parse clauses while tracking sentence-end vs intra-sentence break kind.
  const rawClauses: Array<{ text: string; breakKind: 'sentence' | 'clause' | 'none' }> = [];
  for (const m of cleaned.matchAll(/[^，,。！？!?;；：:、]+(?:([，,。！？!?;；：:、]+)([”’」』》）)】]*)|([”’」』》）)】]+))?/g)) {
    const fullSeg = m[0].trim();
    if (!fullSeg) continue;
    const punct = m[1] ?? '';
    const breakKind: 'sentence' | 'clause' | 'none' = /[。！？!?;；]/.test(punct)
      ? 'sentence'
      : (punct ? 'clause' : 'none');
    const seg = fullSeg.replace(SUBTITLE_PUNCT_BEFORE_CLOSE_QUOTE_RE, '$1').replace(SUBTITLE_TRAILING_PUNCT_RE, '').trim();
    if (!seg) continue;
    if (/^[”’」』》）)】]+$/.test(seg) && rawClauses.length > 0) {
      rawClauses[rawClauses.length - 1]!.text = `${rawClauses[rawClauses.length - 1]!.text}${seg}`;
      continue;
    }
    rawClauses.push({ text: seg, breakKind });
  }
  for (let i = 0; i < rawClauses.length - 1; i++) {
    const openTail = rawClauses[i]!.text.match(SUBTITLE_TRAILING_OPEN_QUOTE_RE);
    if (openTail) {
      rawClauses[i]!.text = rawClauses[i]!.text.slice(0, -openTail[0].length).trim();
      rawClauses[i + 1]!.text = `${openTail[0]}${rawClauses[i + 1]!.text}`;
    }
  }

  // Step 2 & 3: Merge only intra-sentence short clauses (NEVER across sentence-end `。！？!?；;`),
  // and split clauses exceeding effective limit (16 default, elastic 18 for Latin/digits/book titles).
  const rawChunks: Array<{ text: string; breakKind: 'sentence' | 'clause' | 'none' }> = [];
  for (const item of rawClauses) {
    const clause = item.text;
    if (!clause) continue;
    const chars = [...clause];
    const hasElasticToken = /[A-Za-z0-9]|《[^》]+》/.test(clause);
    const effectiveMax = hasElasticToken ? Math.min(24, baseMaxChars + 2) : baseMaxChars;
    const isSingleProtectedBookTitle = /^《[^》]{1,24}》$/.test(clause);

    if (chars.length <= effectiveMax || isSingleProtectedBookTitle) {
      const prev = rawChunks[rawChunks.length - 1];
      const canMergeWithPrev = Boolean(prev)
        && prev!.breakKind === 'clause'
        && !SUBTITLE_TERMINAL_EXPRESSIVE_RE.test(prev!.text)
        && (chars.length <= 4 || [...prev!.text].length <= 4)
        && ([...prev!.text].length + chars.length + 1) <= effectiveMax;
      if (canMergeWithPrev) {
        const useCjkComma = /[\u4e00-\u9fff]$/.test(prev!.text) || /^[\u4e00-\u9fff]/.test(clause);
        prev!.text = `${prev!.text}${useCjkComma ? '，' : ' '}${clause}`;
        prev!.breakKind = item.breakKind;
      } else {
        rawChunks.push({ text: clause, breakKind: item.breakKind });
      }
      continue;
    }
    const splitParts = splitLongClauseSemantically(clause, effectiveMax, terms);
    for (let k = 0; k < splitParts.length; k++) {
      rawChunks.push({
        text: splitParts[k]!,
        breakKind: k === splitParts.length - 1 ? item.breakKind : 'clause',
      });
    }
  }

  for (let i = 0; i < rawChunks.length; i++) {
    if (i > 0) {
      const closeHead = rawChunks[i]!.text.match(SUBTITLE_LEADING_CLOSE_QUOTE_RE);
      if (closeHead) {
        rawChunks[i - 1]!.text = `${rawChunks[i - 1]!.text}${closeHead[0]}`;
        rawChunks[i]!.text = rawChunks[i]!.text.slice(closeHead[0].length).trim();
      }
    }
    if (i + 1 < rawChunks.length) {
      const openTail = rawChunks[i]!.text.match(SUBTITLE_TRAILING_OPEN_QUOTE_RE);
      if (openTail) {
        rawChunks[i]!.text = rawChunks[i]!.text.slice(0, -openTail[0].length).trim();
        rawChunks[i + 1]!.text = `${openTail[0]}${rawChunks[i + 1]!.text}`;
      }
    }
  }

  const chunks = rawChunks.map((c) => cleanSubtitleCueText(c.text)).filter(Boolean);
  if (!chunks.length) return [];

  const weights = chunks.map((c) => Math.max(1, [...c].length));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  const totalDur = safeEnd - safeStart;
  const cues: SubtitleCue[] = [];
  let cursor = safeStart;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const isLast = i === chunks.length - 1;
    const dur = isLast ? Math.max(0.3, safeEnd - cursor) : Math.max(0.35, (totalDur * weights[i]!) / totalWeight);
    const cueEnd = isLast ? safeEnd : Math.min(safeEnd, cursor + dur);
    const matchedTerms = terms.filter((t) => chunk.includes(t));
    cues.push({
      text: chunk,
      startSec: Number(cursor.toFixed(3)),
      endSec: Number(Math.max(cursor + 0.25, cueEnd).toFixed(3)),
      ...(matchedTerms.length ? { highlightTerms: matchedTerms } : {}),
    });
    cursor = cueEnd;
  }
  return cues;
}

export function buildVoiceoverSrt(slides: readonly SynthesizedVoiceoverSlide[]): string {
  const entries: string[] = [];
  let seq = 1;
  for (const slide of slides) {
    if (slide.subtitleCues && slide.subtitleCues.length > 0) {
      for (const cue of slide.subtitleCues) {
        const caption = cleanSubtitleCueText(cue.text);
        if (!caption) continue;
        entries.push(`${seq}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${caption}\n`);
        seq += 1;
      }
      continue;
    }
    const caption = cleanSubtitleCueText(slide.subtitleText);
    if (!caption) continue;
    const start = slide.audioPath ? slide.speechStartSec : slide.slideStartSec;
    const end = slide.audioPath
      ? Math.max(start + 0.3, slide.speechEndSec)
      : Math.max(start + 0.5, slide.slideStartSec + slide.slideDurationSec - 0.15);
    entries.push(`${seq}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${caption}\n`);
    seq += 1;
  }
  return entries.join('\n');
}

function scoreMoodFilename(filename: string, mood: string): number {
  const lowerName = filename.toLowerCase();
  const cleanMood = mood.trim().toLowerCase();
  if (!cleanMood) return 0;
  if (lowerName.includes(cleanMood)) return 100;
  let score = 0;
  const tokens = cleanMood.split(/[\s,，、/|_-]+/).filter((t) => t.length >= 2);
  for (const token of tokens) {
    if (lowerName.includes(token)) score += 20;
  }
  // Chinese 2-char bigram match for mood phrases such as "深夜治愈钢琴".
  const cjk = cleanMood.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 1 < cjk.length; i++) {
    const bigram = cjk.slice(i, i + 2);
    if (lowerName.includes(bigram)) score += 12;
  }
  return score;
}

function scanAudioDir(dir: string, opts: { maxDepth?: number; minBytes?: number } = {}): string[] {
  const root = resolve(dir);
  const maxDepth = opts.maxDepth ?? 0;
  const minBytes = opts.minBytes ?? 0;
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (current: string, depth: number): void => {
    let entries: string[];
    try {
      entries = readdirSync(current).sort((a, b) => a.localeCompare(b, 'en'));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const full = join(current, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      if (!AUDIO_EXTS.has(extname(entry).toLowerCase())) continue;
      if (minBytes > 0 && st.size < minBytes) continue;
      out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

function readJianyingMusicResourceIndex(dirs: readonly string[]): Map<string, string> {
  const byResourceId = new Map<string, string>();
  for (const dir of dirs) {
    const cfgPath = join(resolve(dir), 'downLoadcfg');
    if (!existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        list?: Array<{ path?: string; resourceId?: string }>;
      };
      for (const item of parsed?.list ?? []) {
        const rel = typeof item?.path === 'string' ? item.path.trim() : '';
        const rid = typeof item?.resourceId === 'string' ? item.resourceId.trim() : '';
        if (!rel || !rid || !AUDIO_EXTS.has(extname(rel).toLowerCase())) continue;
        const abs = join(resolve(dir), rel);
        if (existsSync(abs)) byResourceId.set(rid, abs);
      }
    } catch { /* ignore unreadable cache metadata */ }
  }
  return byResourceId;
}

/**
 * Discovers local BGM tracks under `workspace/creator-ops/assets/bgm/` plus optional Jianying Pro
 * local cached BGM folders (`~/Movies/JianyingPro/User Data/Cache/music`), or validates an explicit track.
 * Never throws when folders are absent or empty; returns `selected: null` so voice-only rendering can proceed.
 */
export async function resolveBgmAsset(opts: {
  bgmDir: string;
  extraBgmDirs?: readonly string[];
  explicitPath?: string;
  mood?: string;
  ffprobePath?: string;
}): Promise<BgmDiscoveryResult> {
  const bgmDir = resolve(opts.bgmDir);
  const availableTracks = scanAudioDir(bgmDir, { maxDepth: 1, minBytes: 0 });
  const extraDirs = (opts.extraBgmDirs ?? []).filter((d) => typeof d === 'string' && d.trim());
  const jianyingCachedTracks: string[] = [];
  const seenExtra = new Set<string>(availableTracks.map((p) => resolve(p)));
  for (const extraDir of extraDirs) {
    for (const trackPath of scanAudioDir(extraDir, { maxDepth: 1, minBytes: 16_384 })) {
      const abs = resolve(trackPath);
      if (seenExtra.has(abs)) continue;
      seenExtra.add(abs);
      jianyingCachedTracks.push(abs);
    }
  }
  const jianyingByResourceId = readJianyingMusicResourceIndex(extraDirs);

  const explicitRaw = opts.explicitPath?.trim();
  if (explicitRaw) {
    const resourceHit = jianyingByResourceId.get(explicitRaw);
    const candidates = [
      ...(resourceHit ? [resourceHit] : []),
      explicitRaw,
      join(bgmDir, explicitRaw),
      ...extraDirs.map((d) => join(resolve(d), explicitRaw)),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate) && AUDIO_EXTS.has(extname(candidate).toLowerCase())) {
        try {
          if (statSync(candidate).isFile()) {
            const full = resolve(candidate);
            const durationSec = await probeAudioDurationSec(full, opts.ffprobePath);
            return {
              selected: { path: full, name: basename(full), source: 'explicit', durationSec },
              bgmDir,
              availableTracks,
              jianyingCachedTracks,
            };
          }
        } catch { /* try next */ }
      }
    }
  }

  if (!availableTracks.length && !jianyingCachedTracks.length) {
    return { selected: null, bgmDir, availableTracks, jianyingCachedTracks };
  }

  const mood = opts.mood?.trim() ?? '';
  const pickBestMood = (tracks: readonly string[]): string | null => {
    if (!mood || !tracks.length) return null;
    let bestPath: string | null = null;
    let bestScore = 0;
    for (const trackPath of tracks) {
      const score = scoreMoodFilename(basename(trackPath, extname(trackPath)), mood);
      if (score > bestScore) {
        bestScore = score;
        bestPath = trackPath;
      }
    }
    return bestScore > 0 ? bestPath : null;
  };

  const localMoodHit = pickBestMood(availableTracks);
  if (localMoodHit) {
    const durationSec = await probeAudioDurationSec(localMoodHit, opts.ffprobePath);
    return {
      selected: { path: localMoodHit, name: basename(localMoodHit), source: 'mood_match', durationSec },
      bgmDir,
      availableTracks,
      jianyingCachedTracks,
    };
  }

  const jianyingMoodHit = pickBestMood(jianyingCachedTracks);
  if (jianyingMoodHit) {
    const durationSec = await probeAudioDurationSec(jianyingMoodHit, opts.ffprobePath);
    return {
      selected: { path: jianyingMoodHit, name: basename(jianyingMoodHit), source: 'jianying_cache', durationSec },
      bgmDir,
      availableTracks,
      jianyingCachedTracks,
    };
  }

  if (availableTracks.length) {
    const fallback = availableTracks[0]!;
    const durationSec = await probeAudioDurationSec(fallback, opts.ffprobePath);
    return {
      selected: { path: fallback, name: basename(fallback), source: 'library_default', durationSec },
      bgmDir,
      availableTracks,
      jianyingCachedTracks,
    };
  }

  // Prefer the largest cached Jianying BGM (usually full-length background music vs. short clips).
  const sortedJianying = [...jianyingCachedTracks].sort((a, b) => {
    const sizeA = (() => { try { return statSync(a).size; } catch { return 0; } })();
    const sizeB = (() => { try { return statSync(b).size; } catch { return 0; } })();
    return sizeB - sizeA;
  });
  const jianyingFallback = sortedJianying[0]!;
  const durationSec = await probeAudioDurationSec(jianyingFallback, opts.ffprobePath);
  return {
    selected: { path: jianyingFallback, name: basename(jianyingFallback), source: 'jianying_cache', durationSec },
    bgmDir,
    availableTracks,
    jianyingCachedTracks,
  };
}

/** Synthesizes one spoken line with Xi's local MLX TTS HTTP endpoint (`127.0.0.1:9882`). */
export async function synthesizeXiVoiceoverLine(
  text: string,
  outputWavPath: string,
  opts: {
    ttsBaseUrl?: string;
    ttsVoice?: string;
    ttsModel?: string;
    instruct?: string;
    speed?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    repetitionPenalty?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    ffprobePath?: string;
  } = {},
): Promise<{ ok: boolean; durationSec?: number; error?: string }> {
  const cleaned = sanitizeVoiceoverLine(text);
  if (!cleaned) return { ok: false, error: 'empty voiceover text after sanitization' };
  const baseUrl = (opts.ttsBaseUrl || DEFAULT_XI_TTS_BASE_URL).replace(/\/+$/, '');
  const voice = (opts.ttsVoice || DEFAULT_XI_TTS_VOICE).trim();
  const model = (opts.ttsModel || DEFAULT_XI_TTS_MODEL).trim();
  const instruct = typeof opts.instruct === 'string' && opts.instruct.trim() ? opts.instruct.trim() : undefined;
  const speed = typeof opts.speed === 'number' && Number.isFinite(opts.speed) ? Number(opts.speed.toFixed(3)) : DEFAULT_STORY_VOICE_SPEED;
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(5_000, Math.min(120_000, opts.timeoutMs ?? 45_000));

  const payload: Record<string, unknown> = {
    model,
    voice,
    input: cleaned,
    response_format: 'wav',
    speed,
    ...(instruct ? { instruct } : {}),
    ...(typeof opts.temperature === 'number' ? { temperature: opts.temperature } : {}),
    ...(typeof opts.topP === 'number' ? { top_p: opts.topP } : {}),
    ...(typeof opts.topK === 'number' ? { top_k: opts.topK } : {}),
    ...(typeof opts.repetitionPenalty === 'number' ? { repetition_penalty: opts.repetitionPenalty } : {}),
  };

  try {
    const resp = await fetchFn(`${baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      return { ok: false, error: `MLX TTS HTTP ${resp.status}: ${body.slice(0, 180)}` };
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 128) {
      return { ok: false, error: 'MLX TTS returned an empty audio buffer' };
    }
    mkdirSync(resolve(outputWavPath, '..'), { recursive: true });
    writeFileSync(outputWavPath, buf);
    const durationSec = await probeAudioDurationSec(outputWavPath, opts.ffprobePath);
    if (!durationSec || durationSec <= 0) {
      return { ok: false, error: 'could not determine synthesized WAV duration' };
    }
    return { ok: true, durationSec };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `MLX TTS request failed: ${msg.slice(0, 220)}` };
  }
}

/**
 * Measures the RMS level (in dBFS) of the trailing `windowMs` (default 20ms) of a 16-bit PCM WAV.
 * Returns `-120` for pure digital silence, or `null` if the file cannot be parsed as 16-bit PCM WAV.
 */
export function measureWavTailRmsDb(wavPath: string, windowMs = 20): number | null {
  try {
    if (!wavPath || !existsSync(wavPath)) return null;
    const buf = readFileSync(wavPath);
    if (buf.length < 44) return null;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataStart = -1;
    let dataSize = 0;
    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const chunkData = offset + 8;
      if (id === 'fmt ' && size >= 16 && chunkData + 16 <= buf.length) {
        audioFormat = buf.readUInt16LE(chunkData);
        channels = buf.readUInt16LE(chunkData + 2);
        sampleRate = buf.readUInt32LE(chunkData + 4);
        bitsPerSample = buf.readUInt16LE(chunkData + 14);
      } else if (id === 'data') {
        dataStart = chunkData;
        dataSize = Math.min(size, Math.max(0, buf.length - chunkData));
      }
      offset = chunkData + size + (size % 2);
    }
    if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate < 1000 || dataStart < 0 || dataSize < 2) {
      return null;
    }
    const bytesPerFrame = channels * 2;
    const totalFrames = Math.floor(dataSize / bytesPerFrame);
    if (totalFrames <= 0) return null;
    const windowFrames = Math.max(1, Math.min(totalFrames, Math.round((sampleRate * Math.max(5, windowMs)) / 1000)));
    const startFrame = totalFrames - windowFrames;
    let sumSq = 0;
    let count = 0;
    for (let f = startFrame; f < totalFrames; f++) {
      for (let ch = 0; ch < channels; ch++) {
        const sample = buf.readInt16LE(dataStart + f * bytesPerFrame + ch * 2) / 32768;
        sumSq += sample * sample;
        count += 1;
      }
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    if (rms <= 1e-6) return -120;
    return Number((20 * Math.log10(rms)).toFixed(2));
  } catch {
    return null;
  }
}

/**
 * Safely trims leading and trailing pure noise floor (<= -55 dB) using FFmpeg `silencedetect` +
 * `atrim` + gentle 25ms `afade=t=in/out` while preserving >=40ms attack lead and >=100ms natural
 * tail decay. Completely avoids destructive reverse-trim clipping and guarantees tail 20ms <= -40 dB.
 */
export async function trimAudioSilence(
  wavPath: string,
  opts: {
    ffmpegPath?: string;
    ffprobePath?: string;
    minKeepSec?: number;
    noiseDb?: number;
    leadBufferSec?: number;
    tailBufferSec?: number;
    fadeMs?: number;
  } = {},
): Promise<{ trimmed: boolean; durationSec: number | null; tailRmsDb: number | null }> {
  if (!wavPath || !existsSync(wavPath)) return { trimmed: false, durationSec: null, tailRmsDb: null };
  const originalDuration = await probeAudioDurationSec(wavPath, opts.ffprobePath);
  const initialTailRmsDb = measureWavTailRmsDb(wavPath, 20);
  if (!originalDuration || originalDuration <= 0) {
    return { trimmed: false, durationSec: originalDuration, tailRmsDb: initialTailRmsDb };
  }
  const minKeepSec = Math.max(0.05, opts.minKeepSec ?? 0.15);
  const noiseDb = opts.noiseDb ?? -55;
  const leadBufferSec = Math.max(0.04, opts.leadBufferSec ?? 0.04);
  const tailBufferSec = Math.max(0.1, opts.tailBufferSec ?? 0.1);
  const fadeSec = Math.max(0.015, Math.min(0.06, (opts.fadeMs ?? 25) / 1000));
  const tmpPath = `${wavPath}.trim.wav`;

  try {
    const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
    const { stderr } = await execFileAsync(
      ffmpeg,
      ['-hide_banner', '-i', wavPath, '-af', `silencedetect=noise=${noiseDb}dB:d=0.04`, '-f', 'null', '-'],
      { timeout: 15_000 },
    );
    const silentSpans: Array<{ start: number; end: number }> = [];
    let openStart: number | null = null;
    for (const line of String(stderr ?? '').split(/\r?\n/)) {
      const mStart = line.match(/silence_start:\s*([0-9.]+)/);
      if (mStart) {
        const s = Number.parseFloat(mStart[1]!);
        if (Number.isFinite(s)) openStart = s;
        continue;
      }
      const mEnd = line.match(/silence_end:\s*([0-9.]+)/);
      if (mEnd && openStart !== null) {
        const e = Number.parseFloat(mEnd[1]!);
        if (Number.isFinite(e) && e >= openStart) {
          silentSpans.push({ start: openStart, end: e });
        }
        openStart = null;
      }
    }
    if (openStart !== null) {
      silentSpans.push({ start: openStart, end: originalDuration });
    }

    let activeStart = 0;
    let activeEnd = originalDuration;
    if (silentSpans.length > 0) {
      const first = silentSpans[0]!;
      if (first.start <= 0.03) {
        activeStart = first.end;
      }
      const last = silentSpans[silentSpans.length - 1]!;
      if (last.end >= originalDuration - 0.03) {
        activeEnd = last.start;
      }
    }

    if (activeEnd - activeStart < minKeepSec) {
      return { trimmed: false, durationSec: originalDuration, tailRmsDb: initialTailRmsDb };
    }

    const trimStart = Math.max(0, activeStart - leadBufferSec);
    const trimEnd = Math.min(originalDuration, activeEnd + tailBufferSec);
    const targetDur = trimEnd - trimStart;
    const hasMeaningfulTrim = trimStart > 0.02 || (originalDuration - trimEnd) > 0.02;
    const needsTailSoftFade = initialTailRmsDb !== null && initialTailRmsDb > -40;

    if (targetDur < minKeepSec) {
      return { trimmed: false, durationSec: originalDuration, tailRmsDb: initialTailRmsDb };
    }
    if (!hasMeaningfulTrim && !needsTailSoftFade) {
      return { trimmed: false, durationSec: originalDuration, tailRmsDb: initialTailRmsDb };
    }

    const appliedFade = Math.min(fadeSec, Math.max(0.01, targetDur * 0.2));
    const fadeOutStart = Math.max(0, targetDur - appliedFade);
    const filter = [
      `atrim=start=${trimStart.toFixed(4)}:end=${trimEnd.toFixed(4)}`,
      'asetpts=PTS-STARTPTS',
      `afade=t=in:st=0:d=${appliedFade.toFixed(4)}:curve=qsin`,
      `afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${appliedFade.toFixed(4)}:curve=qsin`,
      'apad=pad_dur=0.025',
    ].join(',');

    await execFileAsync(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-af', filter, '-acodec', 'pcm_s16le', tmpPath],
      { timeout: 15_000 },
    );
    const trimmedDuration = await probeAudioDurationSec(tmpPath, opts.ffprobePath);
    if (trimmedDuration !== null && trimmedDuration >= minKeepSec) {
      renameSync(tmpPath, wavPath);
      return {
        trimmed: hasMeaningfulTrim || needsTailSoftFade,
        durationSec: trimmedDuration,
        tailRmsDb: measureWavTailRmsDb(wavPath, 20),
      };
    }
    rmSync(tmpPath, { force: true });
    return { trimmed: false, durationSec: originalDuration, tailRmsDb: initialTailRmsDb };
  } catch {
    rmSync(tmpPath, { force: true });
    return { trimmed: false, durationSec: originalDuration, tailRmsDb: initialTailRmsDb };
  }
}

/**
 * Detects internal speech pause midpoints via FFmpeg `silencedetect` (`noise=-35dB:d=0.14`)
 * so multi-cue subtitle splits snap onto real acoustic pauses instead of blind character ratios.
 */
export async function detectInternalSilenceMidpoints(
  wavPath: string,
  opts: { ffmpegPath?: string; ffprobePath?: string; durationSec?: number; noiseDb?: number; minSilenceSec?: number } = {},
): Promise<number[]> {
  if (!wavPath || !existsSync(wavPath)) return [];
  const durationSec = opts.durationSec ?? (await probeAudioDurationSec(wavPath, opts.ffprobePath)) ?? 0;
  if (!Number.isFinite(durationSec) || durationSec <= 0.4) return [];
  const noiseDb = opts.noiseDb ?? -35;
  const minSilenceSec = opts.minSilenceSec ?? 0.14;
  try {
    const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
    const { stderr } = await execFileAsync(
      ffmpeg,
      ['-hide_banner', '-i', wavPath, '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`, '-f', 'null', '-'],
      { timeout: 15_000 },
    );
    const text = String(stderr ?? '');
    const starts: number[] = [];
    const midpoints: number[] = [];
    for (const line of text.split(/\r?\n/)) {
      const mStart = line.match(/silence_start:\s*([0-9.]+)/);
      if (mStart) {
        const s = Number.parseFloat(mStart[1]!);
        if (Number.isFinite(s)) starts.push(s);
        continue;
      }
      const mEnd = line.match(/silence_end:\s*([0-9.]+)/);
      if (mEnd && starts.length > 0) {
        const e = Number.parseFloat(mEnd[1]!);
        const s = starts.shift()!;
        if (Number.isFinite(e) && e > s && s > 0.08 && e < durationSec - 0.08) {
          midpoints.push(Number(((s + e) / 2).toFixed(3)));
        }
      }
    }
    return midpoints.sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/**
 * Snaps internal multi-cue subtitle boundaries onto nearby detected speech pause midpoints
 * while strictly preserving cue ordering and minimum cue visibility (>= 0.25s).
 */
export function alignCuesWithSilenceMidpoints(
  cues: readonly SubtitleCue[],
  speechStartSec: number,
  speechEndSec: number,
  silenceMidpoints: readonly number[],
): SubtitleCue[] {
  if (cues.length <= 1 || silenceMidpoints.length === 0) return cues.map((c) => ({ ...c }));
  const out = cues.map((c) => ({ ...c }));
  const absMidpoints = silenceMidpoints
    .map((m) => Number((speechStartSec + m).toFixed(3)))
    .filter((t) => t > speechStartSec + 0.15 && t < speechEndSec - 0.15)
    .sort((a, b) => a - b);
  if (!absMidpoints.length) return out;

  const used = new Set<number>();
  for (let i = 0; i < out.length - 1; i++) {
    const left = out[i]!;
    const right = out[i + 1]!;
    const propBoundary = left.endSec;
    const minAllowed = left.startSec + 0.25;
    const maxAllowed = right.endSec - 0.25;
    if (minAllowed >= maxAllowed) continue;
    const maxShift = Math.min(0.65, Math.max(0.35, (right.endSec - left.startSec) * 0.35));

    let bestIdx = -1;
    let bestDist = Infinity;
    for (let j = 0; j < absMidpoints.length; j++) {
      if (used.has(j)) continue;
      const cand = absMidpoints[j]!;
      if (cand < minAllowed || cand > maxAllowed) continue;
      const dist = Math.abs(cand - propBoundary);
      if (dist <= maxShift && dist < bestDist) {
        bestDist = dist;
        bestIdx = j;
      }
    }
    if (bestIdx !== -1) {
      used.add(bestIdx);
      const snapped = absMidpoints[bestIdx]!;
      left.endSec = snapped;
      right.startSec = snapped;
    }
  }
  return out;
}

/**
 * Synthesizes per-slide Xi voiceovers and computes exact slide/speech timestamps + SRT.
 * Slide duration always accommodates the spoken line plus breathing room so speech is never clipped.
 */
/**
 * Compresses abnormally long internal pauses (> triggerSec, default 0.32s) in a synthesized WAV
 * down to maxPauseSec (default 0.22s) with 15ms acrossfade joins to avoid audible clicks.
 */
export async function compressInternalSilences(
  wavPath: string,
  opts: {
    maxPauseSec?: number;
    triggerSec?: number;
    noiseDb?: number;
    crossfadeMs?: number;
    ffmpegPath?: string;
    ffprobePath?: string;
  } = {},
): Promise<{ compressed: boolean; compressedCount: number; durationSec: number | null }> {
  if (!wavPath || !existsSync(wavPath)) return { compressed: false, compressedCount: 0, durationSec: null };
  const durationSec = await probeAudioDurationSec(wavPath, opts.ffprobePath);
  if (!durationSec || durationSec <= 0.5) return { compressed: false, compressedCount: 0, durationSec };
  const triggerSec = Math.max(0.2, opts.triggerSec ?? 0.90);
  const maxPauseSec = Math.max(0.12, Math.min(triggerSec - 0.04, opts.maxPauseSec ?? 0.65));
  const noiseDb = opts.noiseDb ?? -38;
  const crossfadeSec = Math.max(0.005, Math.min(0.03, (opts.crossfadeMs ?? 15) / 1000));

  try {
    const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
    const { stderr } = await execFileAsync(
      ffmpeg,
      ['-hide_banner', '-i', wavPath, '-af', `silencedetect=noise=${noiseDb}dB:d=${triggerSec}`, '-f', 'null', '-'],
      { timeout: 15_000 },
    );
    const starts: number[] = [];
    const longGaps: Array<{ start: number; end: number }> = [];
    for (const line of String(stderr ?? '').split(/\r?\n/)) {
      const mStart = line.match(/silence_start:\s*([0-9.]+)/);
      if (mStart) {
        const s = Number.parseFloat(mStart[1]!);
        if (Number.isFinite(s)) starts.push(s);
        continue;
      }
      const mEnd = line.match(/silence_end:\s*([0-9.]+)/);
      if (mEnd && starts.length > 0) {
        const e = Number.parseFloat(mEnd[1]!);
        const s = starts.shift()!;
        if (Number.isFinite(e) && e - s >= triggerSec && s > 0.06 && e < durationSec - 0.06) {
          longGaps.push({ start: s, end: e });
        }
      }
    }
    if (!longGaps.length) return { compressed: false, compressedCount: 0, durationSec };

    const keepHalf = maxPauseSec / 2;
    const slices: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const gap of longGaps) {
      const leftEnd = Math.min(gap.end, gap.start + keepHalf);
      if (leftEnd > cursor + 0.04) {
        slices.push({ start: cursor, end: leftEnd });
      }
      cursor = Math.max(leftEnd, gap.end - keepHalf);
    }
    if (durationSec > cursor + 0.04) {
      slices.push({ start: cursor, end: durationSec });
    }
    if (slices.length <= 1) return { compressed: false, compressedCount: 0, durationSec };

    const filterParts: string[] = [];
    for (let i = 0; i < slices.length; i++) {
      const sl = slices[i]!;
      filterParts.push(`[0:a]atrim=start=${sl.start.toFixed(4)}:end=${sl.end.toFixed(4)},asetpts=PTS-STARTPTS[s${i}]`);
    }
    let prevLabel = 's0';
    for (let i = 1; i < slices.length; i++) {
      const outLabel = i === slices.length - 1 ? 'aout' : `m${i}`;
      filterParts.push(`[${prevLabel}][s${i}]acrossfade=d=${crossfadeSec.toFixed(4)}:c1=tri:c2=tri[${outLabel}]`);
      prevLabel = outLabel;
    }

    const tmpPath = `${wavPath}.compress.wav`;
    await execFileAsync(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-filter_complex', filterParts.join(';'), '-map', '[aout]', '-acodec', 'pcm_s16le', tmpPath],
      { timeout: 30_000 },
    );
    const newDur = await probeAudioDurationSec(tmpPath, opts.ffprobePath);
    if (newDur && newDur >= 0.15) {
      renameSync(tmpPath, wavPath);
      return { compressed: true, compressedCount: longGaps.length, durationSec: newDur };
    }
    rmSync(tmpPath, { force: true });
    return { compressed: false, compressedCount: 0, durationSec };
  } catch {
    rmSync(`${wavPath}.compress.wav`, { force: true });
    return { compressed: false, compressedCount: 0, durationSec };
  }
}

/**
 * Scans a merged voiceover WAV via FFmpeg silencedetect + volumedetect and reports
 * internal dead-air gaps (>0.38s, excluding trailing end-of-track fade), loudness, and clipping.
 */
export async function inspectVoiceoverAudioHealth(
  mergedWavPath: string,
  opts: {
    maxAllowedGapSec?: number;
    noiseDb?: number;
    tailIgnoreSec?: number;
    ffmpegPath?: string;
    ffprobePath?: string;
  } = {},
): Promise<VoiceoverAudioHealthReport> {
  const maxAllowedGapSec = opts.maxAllowedGapSec ?? 0.38;
  const noiseDb = opts.noiseDb ?? -38;
  const tailIgnoreSec = opts.tailIgnoreSec ?? 0.9;
  const durationSec = (await probeAudioDurationSec(mergedWavPath, opts.ffprobePath)) ?? 0;
  if (!mergedWavPath || !existsSync(mergedWavPath) || durationSec <= 0) {
    return {
      ok: false,
      durationSec: 0,
      maxSilenceGapSec: 0,
      longGapTimestamps: [],
      rmsDb: null,
      maxVolumeDb: null,
      clippedSamples: 0,
      warnings: ['merged voiceover WAV missing or unreadable'],
    };
  }
  try {
    const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
    const { stderr } = await execFileAsync(
      ffmpeg,
      ['-hide_banner', '-i', mergedWavPath, '-af', `silencedetect=noise=${noiseDb}dB:d=0.12,volumedetect`, '-f', 'null', '-'],
      { timeout: 20_000 },
    );
    const text = String(stderr ?? '');
    const starts: number[] = [];
    const internalGaps: Array<{ startSec: number; endSec: number; durationSec: number }> = [];
    for (const line of text.split(/\r?\n/)) {
      const mStart = line.match(/silence_start:\s*([0-9.]+)/);
      if (mStart) {
        const s = Number.parseFloat(mStart[1]!);
        if (Number.isFinite(s)) starts.push(s);
        continue;
      }
      const mEnd = line.match(/silence_end:\s*([0-9.]+)(?:\s*\|\s*silence_duration:\s*([0-9.]+))?/);
      if (mEnd && starts.length > 0) {
        const e = Number.parseFloat(mEnd[1]!);
        const s = starts.shift()!;
        const d = mEnd[2] ? Number.parseFloat(mEnd[2]) : e - s;
        if (Number.isFinite(e) && Number.isFinite(d) && s > 0.05 && e < Math.max(0.2, durationSec - tailIgnoreSec)) {
          internalGaps.push({
            startSec: Number(s.toFixed(3)),
            endSec: Number(e.toFixed(3)),
            durationSec: Number(d.toFixed(3)),
          });
        }
      }
    }
    const meanMatch = text.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
    const maxMatch = text.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
    const clipMatch = text.match(/histogram_0db:\s*([0-9]+)/);
    const rmsDb = meanMatch ? Number.parseFloat(meanMatch[1]!) : null;
    const maxVolumeDb = maxMatch ? Number.parseFloat(maxMatch[1]!) : null;
    const clippedSamples = clipMatch ? Number.parseInt(clipMatch[1]!, 10) : 0;
    const maxSilenceGapSec = internalGaps.reduce((acc, g) => Math.max(acc, g.durationSec), 0);
    const longGapTimestamps = internalGaps.filter((g) => g.durationSec > maxAllowedGapSec);
    const warnings: string[] = [];
    if (longGapTimestamps.length > 0) {
      warnings.push(
        `found ${longGapTimestamps.length} internal silence gap(s) > ${maxAllowedGapSec}s (max=${maxSilenceGapSec.toFixed(3)}s)`,
      );
    }
    if (clippedSamples > 50) {
      warnings.push(`detected ${clippedSamples} 0dB clipped audio samples`);
    }
    return {
      ok: longGapTimestamps.length === 0,
      durationSec: Number(durationSec.toFixed(3)),
      maxSilenceGapSec: Number(maxSilenceGapSec.toFixed(3)),
      longGapTimestamps,
      rmsDb,
      maxVolumeDb,
      clippedSamples,
      warnings,
    };
  } catch (err) {
    return {
      ok: false,
      durationSec: Number(durationSec.toFixed(3)),
      maxSilenceGapSec: 0,
      longGapTimestamps: [],
      rmsDb: null,
      maxVolumeDb: null,
      clippedSamples: 0,
      warnings: [`audio health inspection failed: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

/**
 * Invokes optional `scripts/local-audio-align.py` for word-level timestamps & CER verification.
 * Degrades cleanly to `silence_snap` when no local Python aligner is installed (exit code 42).
 */
export async function runLocalAudioAlign(
  wavPath: string,
  expectedText: string,
  opts: { scriptPath?: string; pythonBin?: string; timeoutMs?: number } = {},
): Promise<{
  ok: boolean;
  alignmentSource: VoiceoverAlignmentSource;
  backend?: string;
  words?: Array<{ word: string; start: number; end: number }>;
  transcript?: string;
  cer?: number | null;
}> {
  const scriptPath = opts.scriptPath || resolve(process.cwd(), 'scripts', 'local-audio-align.py');
  if (!existsSync(scriptPath) || !existsSync(wavPath)) {
    return { ok: false, alignmentSource: 'silence_snap' };
  }
  try {
    const { stdout } = await execFileAsync(
      opts.pythonBin || 'python3',
      [scriptPath, '--audio', wavPath, '--text', expectedText],
      { timeout: opts.timeoutMs ?? 30_000 },
    );
    const parsed = JSON.parse(String(stdout ?? '{}')) as {
      ok?: boolean;
      backend?: string;
      words?: Array<{ word: string; start: number; end: number }>;
      transcript?: string;
      cer?: number | null;
    };
    if (parsed.ok && Array.isArray(parsed.words) && parsed.words.length > 0) {
      return {
        ok: true,
        alignmentSource: 'word_align',
        backend: parsed.backend,
        words: parsed.words,
        transcript: parsed.transcript,
        cer: parsed.cer ?? null,
      };
    }
    return { ok: false, alignmentSource: 'silence_snap' };
  } catch {
    return { ok: false, alignmentSource: 'silence_snap' };
  }
}

/**
 * Audio-First continuous story voiceover builder: synthesizes semantic acts (2-3 sentences each),
 * trims edges and compresses internal stutters >0.32s, then stitches acts with dynamic pause budgets
 * (0.12s same-scene, 0.26s beat turn) before running alignment and audio health inspection.
 */
export async function buildContinuousStoryVoiceover(
  segments: readonly ContinuousStoryVoiceoverSegmentInput[],
  opts: {
    outputDir: string;
    ttsBaseUrl?: string;
    ttsVoice?: string;
    ttsModel?: string;
    instruct?: string;
    speed?: number;
    tailSilenceSec?: number;
    tryLocalWordAlign?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    synthesizeLineImpl?: VoiceoverSynthesizeFn;
    ffmpegPath?: string;
    ffprobePath?: string;
  },
): Promise<ContinuousStoryVoiceoverResult | { ok: false; error: string }> {
  if (!segments.length) return { ok: false, error: 'at least one voiceover segment is required' };
  const outputDir = resolve(opts.outputDir);
  mkdirSync(outputDir, { recursive: true });

  const ttsBaseUrl = (opts.ttsBaseUrl || DEFAULT_XI_TTS_BASE_URL).replace(/\/+$/, '');
  const ttsVoice = (opts.ttsVoice || DEFAULT_XI_TTS_VOICE).trim();
  const ttsModel = (opts.ttsModel || DEFAULT_XI_TTS_MODEL).trim();
  const instruct = opts.instruct ?? DEFAULT_STORY_VOICE_INSTRUCT;
  const speed = opts.speed ?? DEFAULT_STORY_VOICE_SPEED;
  const tailSilenceSec = Math.max(0, Math.min(2, opts.tailSilenceSec ?? 0.35));

  const synthFn: VoiceoverSynthesizeFn = opts.synthesizeLineImpl
    ?? (({ text, outputWavPath, ttsBaseUrl: base, voice, model, instruct: inst, speed: spd }) =>
      synthesizeXiVoiceoverLine(text, outputWavPath, {
        ttsBaseUrl: base,
        ttsVoice: voice,
        ttsModel: model,
        instruct: inst,
        speed: spd,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        ffprobePath: opts.ffprobePath,
      }));

  const timings: ContinuousStoryVoiceoverSegmentTiming[] = [];
  let cursorSec = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const cleaned = sanitizeVoiceoverLine(seg.text);
    if (!cleaned) continue;
    const wavPath = join(outputDir, `act_${String(i + 1).padStart(2, '0')}.wav`);
    const res = await synthFn({
      text: cleaned,
      outputWavPath: wavPath,
      ttsBaseUrl,
      voice: ttsVoice,
      model: ttsModel,
      instruct,
      speed,
    });
    if (!res.ok) {
      return { ok: false, error: `act ${i + 1} voiceover synthesis failed: ${res.error || 'unknown'}` };
    }
    await trimAudioSilence(wavPath, { ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath });
    await compressInternalSilences(wavPath, { ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath });
    const dur = await probeAudioDurationSec(wavPath, opts.ffprobePath);
    if (!dur || dur <= 0) {
      return { ok: false, error: `act ${i + 1} synthesized WAV has invalid duration` };
    }
    const isLast = i === segments.length - 1;
    let pauseAfterSec = 0;
    if (typeof seg.pauseAfterSec === 'number' && Number.isFinite(seg.pauseAfterSec)) {
      pauseAfterSec = Math.max(0, Math.min(0.6, seg.pauseAfterSec));
    } else if (isLast) {
      pauseAfterSec = tailSilenceSec;
    } else if (seg.pauseAfterKind === 'beat_turn') {
      pauseAfterSec = STORY_PAUSE_BEAT_TURN_SEC;
    } else if (seg.pauseAfterKind === 'none') {
      pauseAfterSec = 0;
    } else {
      pauseAfterSec = STORY_PAUSE_SAME_SCENE_SEC;
    }
    const startSec = Number(cursorSec.toFixed(3));
    const endSec = Number((cursorSec + dur).toFixed(3));
    timings.push({
      index: timings.length + 1,
      text: cleaned,
      startSec,
      endSec,
      durationSec: Number(dur.toFixed(3)),
      pauseAfterSec: Number(pauseAfterSec.toFixed(3)),
      audioPath: wavPath,
    });
    cursorSec = endSec + pauseAfterSec;
  }

  if (!timings.length) return { ok: false, error: 'no speakable segments after sanitization' };
  const mergedWavPath = join(outputDir, 'voiceover_continuous.wav');
  const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
  const inputs: string[] = [];
  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  for (let i = 0; i < timings.length; i++) {
    const t = timings[i]!;
    inputs.push('-i', t.audioPath);
    const padPart = t.pauseAfterSec > 0 ? `,apad=pad_dur=${t.pauseAfterSec.toFixed(3)}` : '';
    filterParts.push(`[${i}:a]aformat=sample_fmts=s16:sample_rates=24000:channel_layouts=mono${padPart}[a${i}]`);
    concatInputs.push(`[a${i}]`);
  }
  filterParts.push(`${concatInputs.join('')}concat=n=${timings.length}:v=0:a=1[aout]`);
  await execFileAsync(
    ffmpeg,
    ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', filterParts.join(';'), '-map', '[aout]', '-acodec', 'pcm_s16le', mergedWavPath],
    { timeout: 45_000 },
  );

  const totalDurationSec = (await probeAudioDurationSec(mergedWavPath, opts.ffprobePath)) ?? Number(cursorSec.toFixed(3));
  let alignmentSource: VoiceoverAlignmentSource = 'silence_snap';
  let words: Array<{ word: string; start: number; end: number }> | undefined;
  let asrCer: number | null | undefined;
  if (opts.tryLocalWordAlign) {
    const aligned = await runLocalAudioAlign(mergedWavPath, timings.map((t) => t.text).join(''));
    alignmentSource = aligned.alignmentSource;
    if (aligned.ok) {
      words = aligned.words;
      asrCer = aligned.cer;
    }
  }
  const health = await inspectVoiceoverAudioHealth(mergedWavPath, {
    ffmpegPath: opts.ffmpegPath,
    ffprobePath: opts.ffprobePath,
  });
  return {
    ok: true,
    mergedWavPath,
    totalDurationSec: Number(totalDurationSec.toFixed(3)),
    segments: timings,
    alignmentSource,
    ...(words ? { words } : {}),
    ...(asrCer !== undefined ? { asrCer } : {}),
    health,
  };
}

export interface SpokenSlideRef {
  slideIndex: number;
  cleanedVoice: string;
  storyBeat?: StoryBeat;
  voiceInstruct?: string;
  voiceSpeed?: number;
  continuesToNextSlide?: boolean;
  pauseAfterSec?: number;
}

type EmotionBucket = 'hook' | 'setup' | 'dramatic' | 'aftertaste';

function emotionBucketForBeat(beat: StoryBeat | undefined, fallback: EmotionBucket): EmotionBucket {
  if (beat === 'hook') return 'hook';
  if (beat === 'setup') return 'setup';
  if (beat === 'turn' || beat === 'climax') return 'dramatic';
  if (beat === 'aftertaste') return 'aftertaste';
  return fallback;
}

export function groupContinuousSpokenParagraphs(
  spokenSlides: readonly SpokenSlideRef[],
  maxParagraphChars: number,
  opts: { storyMode?: boolean } = {},
): SpokenSlideRef[][] {
  if (!spokenSlides.length) return [];
  const hasStoryBeats = opts.storyMode === true && spokenSlides.some((s) => Boolean(s.storyBeat));

  if (hasStoryBeats) {
    const paragraphs: SpokenSlideRef[][] = [];
    let current: SpokenSlideRef[] = [];
    let currentBucket: EmotionBucket | null = null;
    let currentChars = 0;

    for (const item of spokenSlides) {
      const len = [...item.cleanedVoice].length;
      const bucket = emotionBucketForBeat(item.storyBeat, 'setup');
      const prevContinues = current.length > 0 && current[current.length - 1]!.continuesToNextSlide === true;

      const mustSplit = current.length > 0 && !prevContinues && (
        bucket !== currentBucket
        || currentChars + len > maxParagraphChars
      );
      if (mustSplit) {
        paragraphs.push(current);
        current = [item];
        currentBucket = bucket;
        currentChars = len;
      } else {
        current.push(item);
        if (!prevContinues) currentBucket = bucket;
        currentChars += len;
      }
    }
    if (current.length > 0) {
      paragraphs.push(current);
    }
    return paragraphs;
  }

  const totalChars = spokenSlides.reduce((sum, item) => sum + [...item.cleanedVoice].length, 0);
  if (totalChars <= Math.max(120, maxParagraphChars + 15)) {
    return [[...spokenSlides]];
  }
  const paragraphs: SpokenSlideRef[][] = [];
  let current: SpokenSlideRef[] = [];
  let currentChars = 0;
  for (const item of spokenSlides) {
    const len = [...item.cleanedVoice].length;
    const prevContinues = current.length > 0 && current[current.length - 1]!.continuesToNextSlide === true;
    if (current.length > 0 && !prevContinues && currentChars + len > maxParagraphChars && currentChars >= 55) {
      paragraphs.push(current);
      current = [item];
      currentChars = len;
    } else {
      current.push(item);
      currentChars += len;
    }
  }
  if (current.length > 0) {
    if (paragraphs.length > 0 && currentChars < 35) {
      paragraphs[paragraphs.length - 1]!.push(...current);
    } else {
      paragraphs.push(current);
    }
  }
  return paragraphs;
}

function resolveParagraphVoicePreset(
  group: readonly SpokenSlideRef[],
  defaultInstruct: string | undefined,
  defaultSpeed: number | undefined,
): { storyBeat?: StoryBeat; instruct?: string; speed?: number } {
  const explicitInstruct = group.find((g) => typeof g.voiceInstruct === 'string' && g.voiceInstruct.trim())?.voiceInstruct?.trim();
  const explicitSpeed = group.find((g) => typeof g.voiceSpeed === 'number' && Number.isFinite(g.voiceSpeed))?.voiceSpeed;
  const climaxBeat = group.find((g) => g.storyBeat === 'climax')?.storyBeat;
  const turnBeat = group.find((g) => g.storyBeat === 'turn')?.storyBeat;
  const firstBeat = group.find((g) => Boolean(g.storyBeat))?.storyBeat;
  const storyBeat = climaxBeat ?? turnBeat ?? firstBeat;
  const preset = storyBeat ? STORY_BEAT_VOICE_PRESETS[storyBeat] : undefined;
  return {
    ...(storyBeat ? { storyBeat } : {}),
    instruct: explicitInstruct ?? preset?.instruct ?? defaultInstruct,
    speed: explicitSpeed ?? preset?.speed ?? defaultSpeed,
  };
}

export function joinParagraphVoicesWithSpans(
  items: readonly SpokenSlideRef[],
): { text: string; spans: Array<{ startChar: number; endChar: number }> } {
  const parts: string[] = [];
  const spans: Array<{ startChar: number; endChar: number }> = [];
  let cursor = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const isContinued = item.continuesToNextSlide === true && i < items.length - 1;
    let line: string;
    if (isContinued) {
      line = item.cleanedVoice.trim();
    } else {
      const raw = item.cleanedVoice.replace(/[，,、；;：:]+$/g, '').trim();
      line = raw ? (/[。！？!?]$/.test(raw) ? raw : `${raw}。`) : '';
    }
    const len = [...line].length;
    spans.push({ startChar: cursor, endChar: cursor + len });
    parts.push(line);
    cursor += len;
  }
  return { text: parts.join(''), spans };
}

async function normalizeParagraphWavLoudness(
  wavPath: string,
  opts: { ffmpegPath?: string; ffprobePath?: string } = {},
): Promise<boolean> {
  if (!wavPath || !existsSync(wavPath)) return false;
  const tmpPath = `${wavPath}.loudnorm.wav`;
  try {
    const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
    await execFileAsync(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-af', 'loudnorm=I=-16:TP=-2.0:LRA=9,aresample=24000', '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', tmpPath],
      { timeout: 25_000 },
    );
    const dur = await probeAudioDurationSec(tmpPath, opts.ffprobePath);
    if (dur && dur >= 0.15) {
      renameSync(tmpPath, wavPath);
      return true;
    }
    rmSync(tmpPath, { force: true });
    return false;
  } catch {
    rmSync(tmpPath, { force: true });
    return false;
  }
}

export function computeWordAlignedParagraphSliceWindows(
  items: readonly SpokenSlideRef[],
  spans: ReadonlyArray<{ startChar: number; endChar: number }>,
  charTimings: readonly AlignedExpectedChar[],
  totalDurationSec: number,
  silenceMidpoints: readonly number[],
): Array<{ startSec: number; endSec: number }> {
  if (items.length <= 1) {
    return [{ startSec: 0, endSec: Number(totalDurationSec.toFixed(3)) }];
  }
  const safeDur = Math.max(0.2, totalDurationSec);
  const boundaries: number[] = [0];
  const sortedMids = [...silenceMidpoints]
    .filter((t) => Number.isFinite(t) && t > 0.15 && t < safeDur - 0.15)
    .sort((a, b) => a - b);

  for (let i = 0; i < items.length - 1; i++) {
    const curSpan = spans[i]!;
    const nextSpan = spans[i + 1]!;
    const curEndIdx = Math.max(0, Math.min(charTimings.length - 1, curSpan.endChar - 1));
    const nextStartIdx = Math.max(0, Math.min(charTimings.length - 1, nextSpan.startChar));
    const curEndTime = charTimings[curEndIdx]?.endSec ?? ((safeDur * (i + 1)) / items.length);
    const nextStartTime = charTimings[nextStartIdx]?.startSec ?? curEndTime;
    let boundary = (curEndTime + nextStartTime) / 2;

    // Snap within +/- 0.12s to nearest real acoustic pause midpoint when available.
    let bestMid: number | null = null;
    let bestDist = 0.121;
    for (const mid of sortedMids) {
      const dist = Math.abs(mid - boundary);
      if (dist <= 0.12 && dist < bestDist) {
        bestDist = dist;
        bestMid = mid;
      }
    }
    if (bestMid !== null) {
      boundary = bestMid;
    }

    const prevBound = boundaries[boundaries.length - 1]!;
    const remainingSlices = items.length - 1 - i;
    const minAllowed = prevBound + 0.25;
    const maxAllowed = safeDur - remainingSlices * 0.25;
    const clamped = maxAllowed > minAllowed
      ? Math.max(minAllowed, Math.min(maxAllowed, boundary))
      : Math.max(prevBound + 0.15, Math.min(safeDur - 0.15, boundary));
    boundaries.push(Number(clamped.toFixed(3)));
  }
  boundaries.push(Number(safeDur.toFixed(3)));

  const windows: Array<{ startSec: number; endSec: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const startSec = boundaries[i]!;
    const endSec = Math.max(startSec + 0.15, boundaries[i + 1]!);
    windows.push({ startSec: Number(startSec.toFixed(3)), endSec: Number(endSec.toFixed(3)) });
  }
  return windows;
}

/**
 * Aligns subtitle cues within a single slide to character-level Whisper timestamps (relative to 0..speechDur),
 * guaranteeing monotonic non-overlapping cues clamped within `[speechStartSec, speechEndSec]`.
 */
export function alignCuesWithCharTimings(
  cues: readonly SubtitleCue[],
  slideCharTimings: readonly AlignedExpectedChar[],
  speechStartSec: number,
  speechEndSec: number,
): SubtitleCue[] {
  if (!cues.length || !slideCharTimings.length) return cues.map((c) => ({ ...c }));
  const normChars: Array<{ key: string; startSec: number; endSec: number }> = [];
  for (const ct of slideCharTimings) {
    const key = normalizeAlignChar(ct.char);
    if (key) normChars.push({ key, startSec: ct.startSec, endSec: ct.endSec });
  }
  if (!normChars.length) return cues.map((c) => ({ ...c }));

  const out = cues.map((c) => ({ ...c }));
  let cursor = 0;

  for (let i = 0; i < out.length; i++) {
    const cue = out[i]!;
    const cueNormKeys = [...cue.text].map((ch) => normalizeAlignChar(ch)).filter(Boolean);
    if (!cueNormKeys.length) continue;

    let firstMatchIdx = -1;
    let lastMatchIdx = -1;
    let scan = cursor;
    for (const key of cueNormKeys) {
      let found = -1;
      const limit = Math.min(normChars.length, scan + 8);
      for (let j = scan; j < limit; j++) {
        if (normChars[j]!.key === key) {
          found = j;
          break;
        }
      }
      if (found !== -1) {
        if (firstMatchIdx === -1) firstMatchIdx = found;
        lastMatchIdx = found;
        scan = found + 1;
      }
    }

    if (firstMatchIdx !== -1 && lastMatchIdx !== -1) {
      cursor = lastMatchIdx + 1;
      const absStart = Math.max(speechStartSec, Math.min(speechEndSec, speechStartSec + normChars[firstMatchIdx]!.startSec));
      const absEnd = Math.max(absStart + 0.2, Math.min(speechEndSec, speechStartSec + normChars[lastMatchIdx]!.endSec));
      cue.startSec = Number(absStart.toFixed(3));
      cue.endSec = Number(absEnd.toFixed(3));
    }
  }

  // Enforce strictly monotonic cue windows within [speechStartSec, speechEndSec]:
  // - Gaps <= 0.18s snap seamlessly to midpoint so fast clauses never flicker.
  // - Gaps > 0.18s extend cur by <=0.10s and pull next earlier by <=0.04s, preserving natural breath room.
  out[0]!.startSec = Number(Math.max(speechStartSec, out[0]!.startSec - speechStartSec <= 0.18 ? speechStartSec : out[0]!.startSec - 0.04).toFixed(3));
  for (let i = 0; i < out.length - 1; i++) {
    const cur = out[i]!;
    const next = out[i + 1]!;
    const minEnd = cur.startSec + 0.25;
    const maxEnd = speechEndSec - (out.length - 1 - i) * 0.25;
    const gap = next.startSec - cur.endSec;

    if (gap <= 0.18) {
      const mid = (cur.endSec + next.startSec) / 2;
      const safeBoundary = maxEnd > minEnd
        ? Math.max(minEnd, Math.min(maxEnd, mid))
        : Math.min(speechEndSec, Math.max(cur.startSec + 0.15, mid));
      cur.endSec = Number(safeBoundary.toFixed(3));
      next.startSec = cur.endSec;
    } else {
      const extendedEnd = cur.endSec + Math.min(0.10, gap * 0.45);
      const pulledStart = next.startSec - Math.min(0.04, gap * 0.25);
      const safeCurEnd = maxEnd > minEnd
        ? Math.max(minEnd, Math.min(maxEnd, Math.min(extendedEnd, pulledStart)))
        : Math.min(speechEndSec, Math.max(cur.startSec + 0.15, extendedEnd));
      const safeNextStart = Math.max(safeCurEnd, Math.min(speechEndSec - 0.25, pulledStart));
      cur.endSec = Number(safeCurEnd.toFixed(3));
      next.startSec = Number(safeNextStart.toFixed(3));
    }
  }
  const last = out[out.length - 1]!;
  const tailGap = speechEndSec - last.endSec;
  const finalEnd = tailGap <= 0.18
    ? Math.max(last.startSec + 0.25, speechEndSec)
    : Math.min(speechEndSec, Math.max(last.startSec + 0.25, last.endSec + Math.min(0.10, tailGap * 0.45)));
  last.endSec = Number(finalEnd.toFixed(3));
  return out;
}

function computeAlignedParagraphSliceWindows(
  items: readonly SpokenSlideRef[],
  totalDurationSec: number,
  silenceMidpoints: readonly number[],
): Array<{ startSec: number; endSec: number }> {
  if (items.length <= 1) {
    return [{ startSec: 0, endSec: Number(totalDurationSec.toFixed(3)) }];
  }
  const weights = items.map((item) => Math.max(1, [...item.cleanedVoice.replace(/[，,。！？!?;；:：、\s]/g, '')].length));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const boundaries: number[] = [0];
  let accum = 0;
  for (let i = 0; i < items.length - 1; i++) {
    accum += weights[i]!;
    boundaries.push(Number(((totalDurationSec * accum) / totalWeight).toFixed(3)));
  }
  boundaries.push(Number(totalDurationSec.toFixed(3)));

  if (silenceMidpoints.length > 0) {
    const sortedMids = [...silenceMidpoints]
      .filter((t) => Number.isFinite(t) && t > 0.25 && t < totalDurationSec - 0.25)
      .sort((a, b) => a - b);
    const used = new Set<number>();
    const minSliceSec = 0.35;
    for (let i = 1; i < boundaries.length - 1; i++) {
      const target = boundaries[i]!;
      const leftBound = boundaries[i - 1]! + minSliceSec;
      const rightBound = boundaries[i + 1]! - minSliceSec;
      if (leftBound >= rightBound) continue;
      const span = Math.max(0.4, boundaries[i + 1]! - boundaries[i - 1]!);
      const maxShift = Math.min(1.2, span * 0.35);
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let j = 0; j < sortedMids.length; j++) {
        if (used.has(j)) continue;
        const cand = sortedMids[j]!;
        if (cand < leftBound || cand > rightBound) continue;
        const dist = Math.abs(cand - target);
        if (dist <= maxShift && dist < bestDist) {
          bestDist = dist;
          bestIdx = j;
        }
      }
      if (bestIdx !== -1) {
        used.add(bestIdx);
        boundaries[i] = Number(sortedMids[bestIdx]!.toFixed(3));
      }
    }
  }

  const windows: Array<{ startSec: number; endSec: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const startSec = boundaries[i]!;
    const endSec = Math.max(startSec + 0.15, boundaries[i + 1]!);
    windows.push({ startSec: Number(startSec.toFixed(3)), endSec: Number(endSec.toFixed(3)) });
  }
  return windows;
}

async function sliceParagraphWavToSlide(
  sourceWavPath: string,
  outputWavPath: string,
  startSec: number,
  endSec: number,
  opts: {
    ffmpegPath?: string;
    ffprobePath?: string;
    isParagraphTail?: boolean;
    continuesToNextSlide?: boolean;
    continuesFromPrevSlide?: boolean;
  } = {},
): Promise<{ ok: boolean; durationSec: number | null }> {
  const dur = Math.max(0.15, endSec - startSec);
  const fadeInSec = opts.continuesFromPrevSlide === true ? Math.min(0.008, dur * 0.1) : Math.min(0.02, dur * 0.2);
  const fadeOutSec = opts.continuesToNextSlide === true ? Math.min(0.008, dur * 0.1) : Math.min(0.02, dur * 0.2);
  const fadeOutStart = Math.max(0, dur - fadeOutSec);
  const filter = [
    `atrim=start=${startSec.toFixed(4)}:end=${endSec.toFixed(4)}`,
    'asetpts=PTS-STARTPTS',
    `afade=t=in:st=0:d=${fadeInSec.toFixed(4)}:curve=qsin`,
    `afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${fadeOutSec.toFixed(4)}:curve=qsin`,
    ...(opts.isParagraphTail === true && opts.continuesToNextSlide !== true ? ['apad=pad_dur=0.025'] : []),
  ].join(',');
  try {
    const ffmpeg = opts.ffmpegPath || (await discoverTools(opts.ffmpegPath, opts.ffprobePath)).ffmpeg;
    await execFileAsync(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', sourceWavPath, '-af', filter, '-acodec', 'pcm_s16le', outputWavPath],
      { timeout: 20_000 },
    );
    const slicedDur = await probeAudioDurationSec(outputWavPath, opts.ffprobePath);
    if (slicedDur && slicedDur >= 0.1) {
      return { ok: true, durationSec: Number(slicedDur.toFixed(3)) };
    }
    return { ok: false, durationSec: null };
  } catch {
    return { ok: false, durationSec: null };
  }
}

export async function buildVoiceoverTimeline(
  slides: readonly VoiceoverSlideInput[],
  opts: BuildVoiceoverTimelineOptions,
): Promise<{ ok: true; timeline: VoiceoverTimeline } | { ok: false; error: string }> {
  if (!slides.length) return { ok: false, error: 'at least one slide is required' };
  const outputDir = resolve(opts.outputDir);
  mkdirSync(outputDir, { recursive: true });

  const ttsBaseUrl = (opts.ttsBaseUrl || DEFAULT_XI_TTS_BASE_URL).replace(/\/+$/, '');
  const ttsVoice = (opts.ttsVoice || DEFAULT_XI_TTS_VOICE).trim();
  const ttsModel = (opts.ttsModel || DEFAULT_XI_TTS_MODEL).trim();
  const storyMode = opts.storyMode === true;
  const instruct = opts.instruct ?? (storyMode ? DEFAULT_STORY_VOICE_INSTRUCT : undefined);
  const speed = opts.speed ?? (storyMode ? DEFAULT_STORY_VOICE_SPEED : undefined);
  const leadSilenceSec = Math.max(0, Math.min(2, opts.leadSilenceSec ?? DEFAULT_VOICEOVER_LEAD_SEC));
  const interSlideLeadSec = Math.max(0, Math.min(1, opts.interSlideLeadSec ?? (storyMode ? STORY_VOICEOVER_INTER_SLIDE_LEAD_SEC : 0.15)));
  const padAfterSpeechSec = Math.max(0.05, Math.min(3, opts.padAfterSpeechSec ?? (storyMode ? STORY_VOICEOVER_PAD_SEC : DEFAULT_VOICEOVER_PAD_SEC)));
  const tailSilenceSec = Math.max(0, Math.min(3, opts.tailSilenceSec ?? (storyMode ? STORY_VOICEOVER_TAIL_SEC : DEFAULT_VOICEOVER_TAIL_SEC)));
  const minSlideSec = Math.max(1, Math.min(15, opts.minSlideDurationSec ?? (storyMode ? STORY_MIN_NARRATED_SLIDE_SEC : MIN_NARRATED_SLIDE_SEC)));
  const silentSlideSec = Math.max(1, Math.min(15, opts.silentSlideDurationSec ?? DEFAULT_SILENT_SLIDE_SEC));
  const shouldTrimSilence = opts.trimSilence !== false;
  const shouldCompressSilences = opts.compressInternalSilences ?? storyMode;
  const shouldAlignWithSilence = opts.alignWithSilence !== false;

  const synthFn: VoiceoverSynthesizeFn = opts.synthesizeLineImpl
    ?? (({ text, outputWavPath, ttsBaseUrl: base, voice, model, instruct: inst, speed: spd, temperature, topP }) =>
      synthesizeXiVoiceoverLine(text, outputWavPath, {
        ttsBaseUrl: base,
        ttsVoice: voice,
        ttsModel: model,
        instruct: inst,
        speed: spd,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(topP !== undefined ? { topP } : {}),
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        ffprobePath: opts.ffprobePath,
      }));

  // Validate slide media inputs upfront before invoking TTS.
  const preparedInputs: Array<{
    imagePath: string;
    videoClipPath?: string;
    cleanedVoice: string;
    subtitleText: string;
  }> = [];
  const spokenRefs: SpokenSlideRef[] = [];
  let totalSpokenChars = 0;

  for (let i = 0; i < slides.length; i++) {
    const input = slides[i]!;
    const videoClipPath = typeof input.videoClipPath === 'string' && input.videoClipPath.trim()
      ? resolve(input.videoClipPath.trim())
      : undefined;
    if (videoClipPath && !existsSync(videoClipPath)) {
      return { ok: false, error: `slide ${i + 1} videoClipPath not found: ${videoClipPath}` };
    }
    const imagePath = input.imagePath ? resolve(input.imagePath) : (videoClipPath ?? '');
    if (!videoClipPath && (!imagePath || !existsSync(imagePath))) {
      return { ok: false, error: `slide ${i + 1} image not found: ${imagePath}` };
    }
    const cleanedVoice = sanitizeVoiceoverLine(input.voiceText ?? '');
    const subtitleText = (input.subtitleText?.trim() || cleanedVoice).trim();
    preparedInputs.push({ imagePath, videoClipPath, cleanedVoice, subtitleText });
    if (cleanedVoice) {
      spokenRefs.push({
        slideIndex: i,
        cleanedVoice,
        ...(input.storyBeat ? { storyBeat: input.storyBeat } : {}),
        ...(input.voiceInstruct ? { voiceInstruct: input.voiceInstruct } : {}),
        ...(typeof input.voiceSpeed === 'number' ? { voiceSpeed: input.voiceSpeed } : {}),
        ...(input.continuesToNextSlide === true ? { continuesToNextSlide: true } : {}),
        ...(typeof input.pauseAfterSec === 'number' && Number.isFinite(input.pauseAfterSec) ? { pauseAfterSec: input.pauseAfterSec } : {}),
      });
      totalSpokenChars += [...cleanedVoice].length;
    }
  }

  // Phase 3 / 4: Emotion-beat continuous paragraph TTS synthesis + local Whisper dual-layer forced alignment.
  const shouldUseContinuous = opts.continuousStorySynthesis === true
    || (storyMode && opts.continuousStorySynthesis !== false && spokenRefs.length >= 4 && totalSpokenChars >= 60);
  const shouldRunParagraphWhisper = storyMode && (!opts.synthesizeLineImpl || Boolean(opts.alignParagraphImpl));
  const paragraphAlignFn: ParagraphWhisperAlignFn = opts.alignParagraphImpl ?? alignParagraphWithLocalWhisper;

  const preSynthesizedBySlide = new Map<number, {
    wavPath: string;
    durationSec: number;
    paragraphIndex: number;
    isParagraphStart: boolean;
    isParagraphEnd: boolean;
    charTimings?: AlignedExpectedChar[];
  }>();
  const paragraphMetas: VoiceoverParagraphMeta[] = [];
  let usedContinuousParagraph = false;
  let continuousParagraphCount = 0;
  let wordAlignedParagraphCount = 0;
  const asrCoverages: number[] = [];

  if (shouldUseContinuous && spokenRefs.length >= 2) {
    const maxParagraphChars = Math.max(60, Math.min(240, opts.maxParagraphChars ?? (storyMode ? 120 : 110)));
    const paragraphs = groupContinuousSpokenParagraphs(spokenRefs, maxParagraphChars, { storyMode });
    let continuousOk = true;
    for (let p = 0; p < paragraphs.length; p++) {
      const group = paragraphs[p]!;
      const { text: paragraphText, spans } = joinParagraphVoicesWithSpans(group);
      const ttsParagraphText = normalizeTextForChineseTts(paragraphText);
      const preset = resolveParagraphVoicePreset(group, instruct, speed);
      const paragraphWavPath = join(outputDir, `paragraph_${String(p + 1).padStart(2, '0')}.wav`);
      const res = await synthFn({
        text: ttsParagraphText,
        outputWavPath: paragraphWavPath,
        ttsBaseUrl,
        voice: ttsVoice,
        model: ttsModel,
        ...(preset.instruct ? { instruct: preset.instruct } : {}),
        ...(preset.speed !== undefined ? { speed: preset.speed } : {}),
      });
      if (!res.ok || !existsSync(paragraphWavPath)) {
        continuousOk = false;
        break;
      }
      if (shouldTrimSilence) {
        await trimAudioSilence(paragraphWavPath, {
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
        });
      }
      if (shouldCompressSilences) {
        await compressInternalSilences(paragraphWavPath, {
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
        });
      }
      if (storyMode) {
        await normalizeParagraphWavLoudness(paragraphWavPath, {
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
        });
      }
      let paragraphDur = await probeAudioDurationSec(paragraphWavPath, opts.ffprobePath);
      if (!paragraphDur || paragraphDur <= 0) {
        continuousOk = false;
        break;
      }

      let alignRes: Awaited<ReturnType<ParagraphWhisperAlignFn>> | null = null;
      let retried = false;
      if (shouldRunParagraphWhisper) {
        alignRes = await paragraphAlignFn(paragraphWavPath, paragraphText, {
          audioDurationSec: paragraphDur,
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
        });
        const hasAsrMetrics = alignRes.asrText !== undefined || alignRes.coverage !== undefined;
        const needsAsrRetry = hasAsrMetrics && ((alignRes.cer ?? 0) > 0.12 || (alignRes.coverage ?? 1) < 0.85);
        if (needsAsrRetry) {
          const retryWavPath = `${paragraphWavPath}.retry.wav`;
          const retrySynth = await synthFn({
            text: ttsParagraphText,
            outputWavPath: retryWavPath,
            ttsBaseUrl,
            voice: ttsVoice,
            model: ttsModel,
            ...(preset.instruct ? { instruct: preset.instruct } : {}),
            ...(preset.speed !== undefined ? { speed: preset.speed } : {}),
            temperature: 0.58,
            topP: 0.82,
          });
          if (retrySynth.ok && existsSync(retryWavPath)) {
            if (shouldTrimSilence) {
              await trimAudioSilence(retryWavPath, { ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath });
            }
            if (shouldCompressSilences) {
              await compressInternalSilences(retryWavPath, { ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath });
            }
            if (storyMode) {
              await normalizeParagraphWavLoudness(retryWavPath, { ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath });
            }
            const retryDur = await probeAudioDurationSec(retryWavPath, opts.ffprobePath);
            if (retryDur && retryDur > 0) {
              const retryAlign = await paragraphAlignFn(retryWavPath, paragraphText, {
                audioDurationSec: retryDur,
                ffmpegPath: opts.ffmpegPath,
                ffprobePath: opts.ffprobePath,
              });
              const prevCov = alignRes.coverage ?? -1;
              const nextCov = retryAlign.coverage ?? -1;
              if (nextCov > prevCov) {
                renameSync(retryWavPath, paragraphWavPath);
                paragraphDur = retryDur;
                alignRes = retryAlign;
                retried = true;
              } else {
                rmSync(retryWavPath, { force: true });
              }
            } else {
              rmSync(retryWavPath, { force: true });
            }
          } else {
            rmSync(retryWavPath, { force: true });
          }
        }
      }

      const midpoints = shouldAlignWithSilence
        ? await detectInternalSilenceMidpoints(paragraphWavPath, {
            ffmpegPath: opts.ffmpegPath,
            ffprobePath: opts.ffprobePath,
            durationSec: paragraphDur,
            noiseDb: -38,
            minSilenceSec: 0.12,
          })
        : [];

      const usedWordAlign = Boolean(alignRes && alignRes.ok && alignRes.charTimings.length > 0);
      if (usedWordAlign) {
        wordAlignedParagraphCount += 1;
      }
      if (typeof alignRes?.coverage === 'number' && Number.isFinite(alignRes.coverage)) {
        asrCoverages.push(alignRes.coverage);
      }
      paragraphMetas.push({
        index: p + 1,
        slideIndices: group.map((g) => g.slideIndex),
        ...(preset.storyBeat ? { storyBeat: preset.storyBeat } : {}),
        ...(preset.instruct ? { instruct: preset.instruct } : {}),
        ...(preset.speed !== undefined ? { speed: preset.speed } : {}),
        alignmentSource: usedWordAlign ? 'word_align' : 'silence_snap',
        ...(typeof alignRes?.coverage === 'number' ? { asrCoverage: alignRes.coverage } : {}),
        ...(typeof alignRes?.cer === 'number' ? { asrCer: alignRes.cer } : {}),
        ...(retried ? { retried: true } : {}),
      });

      const windows = usedWordAlign && alignRes && alignRes.ok
        ? computeWordAlignedParagraphSliceWindows(group, spans, alignRes.charTimings, paragraphDur, midpoints)
        : computeAlignedParagraphSliceWindows(group, paragraphDur, midpoints);

      for (let j = 0; j < group.length; j++) {
        const item = group[j]!;
        const win = windows[j]!;
        const span = spans[j]!;
        const slideWavPath = join(outputDir, `voice_${String(item.slideIndex + 1).padStart(2, '0')}.wav`);
        const sliced = await sliceParagraphWavToSlide(paragraphWavPath, slideWavPath, win.startSec, win.endSec, {
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
          isParagraphTail: j === group.length - 1,
          continuesToNextSlide: item.continuesToNextSlide === true,
          continuesFromPrevSlide: j > 0 && group[j - 1]?.continuesToNextSlide === true,
        });
        if (!sliced.ok || !sliced.durationSec) {
          continuousOk = false;
          break;
        }
        let slideCharTimings: AlignedExpectedChar[] | undefined;
        if (usedWordAlign && alignRes && alignRes.ok) {
          slideCharTimings = alignRes.charTimings
            .slice(span.startChar, span.endChar)
            .map((ct, localIdx) => ({
              index: localIdx,
              char: ct.char,
              startSec: Number(Math.max(0, Math.min(sliced.durationSec!, ct.startSec - win.startSec)).toFixed(3)),
              endSec: Number(Math.max(0, Math.min(sliced.durationSec!, ct.endSec - win.startSec)).toFixed(3)),
              matched: ct.matched,
            }));
        }
        preSynthesizedBySlide.set(item.slideIndex, {
          wavPath: slideWavPath,
          durationSec: sliced.durationSec,
          paragraphIndex: p,
          isParagraphStart: j === 0,
          isParagraphEnd: j === group.length - 1,
          ...(slideCharTimings?.length ? { charTimings: slideCharTimings } : {}),
        });
      }
      if (!continuousOk) break;
    }
    if (continuousOk && preSynthesizedBySlide.size === spokenRefs.length) {
      usedContinuousParagraph = true;
      continuousParagraphCount = paragraphs.length;
    } else {
      preSynthesizedBySlide.clear();
      paragraphMetas.length = 0;
      wordAlignedParagraphCount = 0;
      asrCoverages.length = 0;
    }
  }

  const resolvedSlides: SynthesizedVoiceoverSlide[] = [];
  let cursorSec = 0;
  let hasVoiceover = false;
  let usedCustomWordAlign = false;

  for (let i = 0; i < slides.length; i++) {
    const input = slides[i]!;
    const prep = preparedInputs[i]!;
    const { imagePath, videoClipPath, cleanedVoice, subtitleText } = prep;
    const slotKey = `slot_${String(i + 1).padStart(2, '0')}`;
    const slideMin = Math.max(minSlideSec, Number(input.minDurationSec) || 0);
    const isFirst = i === 0;
    const isLast = i === slides.length - 1;
    const lead = isFirst ? leadSilenceSec : interSlideLeadSec;
    const tail = isLast ? tailSilenceSec : 0;

    if (cleanedVoice) {
      const preSynth = preSynthesizedBySlide.get(i);
      const wavPath = preSynth ? preSynth.wavPath : join(outputDir, `voice_${String(i + 1).padStart(2, '0')}.wav`);
      let speechDurationSec: number;

      if (preSynth) {
        speechDurationSec = preSynth.durationSec;
      } else {
        const slidePreset = input.storyBeat ? STORY_BEAT_VOICE_PRESETS[input.storyBeat] : undefined;
        const slideInstruct = input.voiceInstruct ?? slidePreset?.instruct ?? instruct;
        const slideSpeed = input.voiceSpeed ?? slidePreset?.speed ?? speed;
        const res = await synthFn({
          text: normalizeTextForChineseTts(cleanedVoice),
          outputWavPath: wavPath,
          ttsBaseUrl,
          voice: ttsVoice,
          model: ttsModel,
          ...(slideInstruct ? { instruct: slideInstruct } : {}),
          ...(slideSpeed !== undefined ? { speed: slideSpeed } : {}),
        });
        if (!res.ok) {
          return { ok: false, error: `slide ${i + 1} voiceover synthesis failed: ${res.error || 'unknown'}` };
        }
        speechDurationSec = Number((res.durationSec ?? (await probeAudioDurationSec(wavPath, opts.ffprobePath)) ?? 0).toFixed(3));
        if (shouldTrimSilence && existsSync(wavPath)) {
          const trimmed = await trimAudioSilence(wavPath, {
            ffmpegPath: opts.ffmpegPath,
            ffprobePath: opts.ffprobePath,
          });
          if (trimmed.trimmed && trimmed.durationSec !== null && trimmed.durationSec > 0) {
            speechDurationSec = Number(trimmed.durationSec.toFixed(3));
          }
        }
        if (shouldCompressSilences && existsSync(wavPath)) {
          const compressed = await compressInternalSilences(wavPath, {
            ffmpegPath: opts.ffmpegPath,
            ffprobePath: opts.ffprobePath,
          });
          if (compressed.compressed && compressed.durationSec !== null && compressed.durationSec > 0) {
            speechDurationSec = Number(compressed.durationSec.toFixed(3));
          }
        }
      }
      if (!Number.isFinite(speechDurationSec) || speechDurationSec <= 0) {
        return { ok: false, error: `slide ${i + 1} synthesized audio has invalid duration` };
      }
      let speechVerifyWarning: string | undefined;
      if (opts.verifySpeechImpl && existsSync(wavPath)) {
        const verified = await opts.verifySpeechImpl({
          audioPath: wavPath,
          expectedText: cleanedVoice,
          slotKey,
        });
        if (!verified.ok && verified.warning) {
          speechVerifyWarning = verified.warning;
        }
      }
      hasVoiceover = true;
      const prevInput = i > 0 ? slides[i - 1] : undefined;
      const prevContinuesHere = prevInput?.continuesToNextSlide === true;
      const continuesNext = input.continuesToNextSlide === true && !isLast;
      const prevPreSynth = i > 0 ? preSynthesizedBySlide.get(i - 1) : undefined;
      const nextPreSynth = i + 1 < slides.length ? preSynthesizedBySlide.get(i + 1) : undefined;
      const sameParagraphAsPrev = Boolean(preSynth && prevPreSynth && prevPreSynth.paragraphIndex === preSynth.paragraphIndex);
      const sameParagraphAsNext = Boolean(preSynth && nextPreSynth && nextPreSynth.paragraphIndex === preSynth.paragraphIndex);
      const effectiveLead = isFirst
        ? leadSilenceSec
        : (prevContinuesHere || sameParagraphAsPrev ? 0 : (preSynth ? 0.08 : lead));
      let effectivePadAfter: number;
      if (continuesNext) {
        effectivePadAfter = 0;
      } else if (typeof input.pauseAfterSec === 'number' && Number.isFinite(input.pauseAfterSec)) {
        effectivePadAfter = Math.max(0, Math.min(1.5, Number(input.pauseAfterSec.toFixed(3))));
      } else if (sameParagraphAsNext) {
        effectivePadAfter = 0;
      } else if (storyMode && !isLast && input.storyBeat === 'hook') {
        effectivePadAfter = 0.35;
      } else if (storyMode && !isLast && (input.storyBeat === 'turn' || input.storyBeat === 'climax')) {
        effectivePadAfter = 0.42;
      } else {
        effectivePadAfter = preSynth ? Math.min(padAfterSpeechSec, 0.14) : padAfterSpeechSec;
      }
      const effectiveTail = isLast && typeof input.pauseAfterSec === 'number' && Number.isFinite(input.pauseAfterSec)
        ? 0
        : tail;
      const rawDur = effectiveLead + speechDurationSec + effectivePadAfter + effectiveTail;
      const slideDurationSec = (preSynth && !isLast) || continuesNext
        ? Number(rawDur.toFixed(3))
        : Number(Math.max(slideMin, rawDur).toFixed(3));
      const speechStartSec = Number((cursorSec + effectiveLead).toFixed(3));
      const speechEndSec = Number((speechStartSec + speechDurationSec).toFixed(3));
      const highlightTerms = input.highlightTerms?.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim());
      const sfxCue = typeof input.sfxCue === 'string' && input.sfxCue.trim() ? input.sfxCue.trim() : undefined;
      let subtitleCues = subtitleText
        ? splitSubtitleCuesForSlide(subtitleText, speechStartSec, speechEndSec, { highlightTerms })
        : [];
      if (preSynth?.charTimings?.length && subtitleCues.length > 0) {
        subtitleCues = alignCuesWithCharTimings(subtitleCues, preSynth.charTimings, speechStartSec, speechEndSec);
      } else if (shouldAlignWithSilence && subtitleCues.length > 1 && existsSync(wavPath)) {
        const midpoints = await detectInternalSilenceMidpoints(wavPath, {
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
          durationSec: speechDurationSec,
        });
        if (midpoints.length > 0) {
          subtitleCues = alignCuesWithSilenceMidpoints(subtitleCues, speechStartSec, speechEndSec, midpoints);
        }
      }
      if (opts.alignSlideImpl && subtitleText && existsSync(wavPath)) {
        const customCues = await opts.alignSlideImpl({
          audioPath: wavPath,
          subtitleText,
          speechStartSec,
          speechEndSec,
          defaultCues: subtitleCues,
          highlightTerms,
        });
        if (Array.isArray(customCues) && customCues.length > 0) {
          subtitleCues = customCues;
          usedCustomWordAlign = true;
        }
      }
      resolvedSlides.push({
        index: i + 1,
        slotKey,
        imagePath,
        ...(videoClipPath ? { videoClipPath } : {}),
        voiceText: cleanedVoice,
        subtitleText,
        ...(subtitleCues.length ? { subtitleCues } : {}),
        ...(highlightTerms?.length ? { highlightTerms } : {}),
        ...(sfxCue ? { sfxCue } : {}),
        ...(continuesNext ? { continuesToNextSlide: true } : {}),
        ...(typeof input.pauseAfterSec === 'number' && Number.isFinite(input.pauseAfterSec) ? { pauseAfterSec: Number(input.pauseAfterSec.toFixed(3)) } : {}),
        ...(input.transitionType ? { transitionType: input.transitionType } : {}),
        ...(input.motionTier ? { motionTier: input.motionTier } : {}),
        ...(preSynth?.charTimings?.length ? { charTimings: preSynth.charTimings } : {}),
        audioPath: wavPath,
        speechDurationSec,
        slideStartSec: Number(cursorSec.toFixed(3)),
        slideDurationSec,
        speechStartSec,
        speechEndSec,
        ...(speechVerifyWarning ? { speechVerifyWarning } : {}),
      });
      cursorSec += slideDurationSec;
    } else {
      const slideDurationSec = Number(Math.max(slideMin, silentSlideSec + tail).toFixed(3));
      const highlightTerms = input.highlightTerms?.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim());
      const sfxCue = typeof input.sfxCue === 'string' && input.sfxCue.trim() ? input.sfxCue.trim() : undefined;
      const subtitleCues = subtitleText
        ? splitSubtitleCuesForSlide(subtitleText, cursorSec, cursorSec + slideDurationSec - 0.15, { highlightTerms })
        : [];
      resolvedSlides.push({
        index: i + 1,
        slotKey,
        imagePath,
        ...(videoClipPath ? { videoClipPath } : {}),
        voiceText: '',
        subtitleText,
        ...(subtitleCues.length ? { subtitleCues } : {}),
        ...(highlightTerms?.length ? { highlightTerms } : {}),
        ...(sfxCue ? { sfxCue } : {}),
        audioPath: null,
        speechDurationSec: 0,
        slideStartSec: Number(cursorSec.toFixed(3)),
        slideDurationSec,
        speechStartSec: Number(cursorSec.toFixed(3)),
        speechEndSec: Number(cursorSec.toFixed(3)),
      });
      cursorSec += slideDurationSec;
    }
  }

  const totalDurationSec = Number(cursorSec.toFixed(3));
  const srtPath = join(outputDir, 'voiceover.srt');
  const timelinePath = join(outputDir, 'timeline.json');
  writeFileSync(srtPath, buildVoiceoverSrt(resolvedSlides), 'utf8');
  const usedWhisperAlign = wordAlignedParagraphCount > 0;
  const meanAsrCoverage = asrCoverages.length > 0
    ? Number((asrCoverages.reduce((a, b) => a + b, 0) / asrCoverages.length).toFixed(4))
    : undefined;
  const timeline: VoiceoverTimeline = {
    slides: resolvedSlides,
    totalDurationSec,
    hasVoiceover,
    srtPath,
    timelinePath,
    ttsModel,
    ttsVoice,
    alignmentSource: (usedWhisperAlign || usedCustomWordAlign) ? 'word_align' : 'silence_snap',
    alignmentBackend: usedWhisperAlign ? 'whisper_cli' : 'silence_snap',
    ...(meanAsrCoverage !== undefined ? { asrCoverage: meanAsrCoverage } : {}),
    synthesisMode: usedContinuousParagraph ? 'continuous_paragraph' : 'per_slide',
    ...(usedContinuousParagraph ? { continuousParagraphCount, paragraphs: paragraphMetas } : {}),
  };
  writeFileSync(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`, 'utf8');
  return { ok: true, timeline };
}
