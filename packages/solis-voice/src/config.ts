/**
 * `worlds.streamvoice` 的配置段与 WebUI 配置组。
 *
 * 这个扩展不读别人家的配置：音色、语速、念哪些内容、切块长短、块间停顿、语音门禁，
 * 全在自己的配置组里，存在自己这段 `worlds.streamvoice` 下。改完立刻生效（都标了 `x-hot`）。
 *
 * `enabled` 是框架的挂载开关：关掉就整个 World 不挂载，接收器也就不存在了。
 */
import type { Language } from 'cortico/core/language.ts';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import {
  DEFAULT_SPEECH_SANITIZER_CONFIG,
  DEFAULT_TRUNCATION_SUFFIX_POOL,
  type SpeechSanitizerConfig,
} from './speech-sanitizer.ts';
import {
  DEFAULT_VOICE,
  RATE_OPTIONS,
  VOICE_OPTIONS_KIND,
} from './voices.ts';

export const STREAMVOICE_ID = 'streamvoice';

/** 太短的一句并到下一句：少于这么多字（不含空白）先不切。 */
export const CHUNK_MIN_DEFAULT = 8;
/** 一块最长的字数；超过就在逗号处再切一刀。 */
export const CHUNK_MAX_DEFAULT = 60;

export const CHUNK_MIN_FLOOR = 1;
export const CHUNK_MIN_CEIL = 120;
export const CHUNK_MAX_FLOOR = 20;
export const CHUNK_MAX_CEIL = 200;

/** 一块说完之后额外停多久；0 表示紧接着说。 */
export const GAP_DEFAULT = 0;
export const GAP_MAX = 3000;

export interface StreamVoiceConfigSection {
  [key: string]: unknown;
  /** 挂载开关，由框架读；关掉即整个扩展不工作。 */
  enabled: boolean;
  /** 本地 MLX 音色 ID（默认 `n1t2`）。 */
  voice: string;
  /** 相对语速，如 `+8%`（对应 1.08x）。 */
  rate: string;
  /** 念 `pet_say` 的台词。 */
  readSay: boolean;
  /** 念 `pet_ask` 的问题。 */
  readAsk: boolean;
  /** 少于这么多字的句子并到下一句一起说。 */
  chunkMinChars: number;
  /** 一块最多这么多字，超过在逗号处再切。 */
  chunkMaxChars: number;
  /** 一块说完之后额外停这么久（毫秒）。 */
  gapMs: number;
  /** 逐块打详细日志。 */
  verbose: boolean;
  /** 允许模型用 `speech_tune` 自己改音色、语速或开关。 */
  allowSelfTuning: boolean;
  /** 系统内存占用过高时自动跳过语音合成与播报，仅保留文字气泡。 */
  pauseOnHighMemory: boolean;
  /** 触发自动暂停语音的系统内存占用率阈值（50–98%，默认 85%）。 */
  highMemoryThresholdPercent: number;
  /** 是否在流式语音切块上游启用本地 LoRA 单源按块改写（默认 true；关闭即一键退回原 v2.2）。 */
  rewriteChunks?: boolean;
  /** 语音模式按块改写的强超时预算（毫秒，默认 2200）。 */
  rewriteTimeoutMs?: number;
  /** 语音播报清洗门禁热配置（worlds.streamvoice.sanitizer）。 */
  sanitizer?: Partial<SpeechSanitizerConfig>;
}

export const HIGH_MEMORY_THRESHOLD_DEFAULT = 90;
export const HIGH_MEMORY_THRESHOLD_MIN = 50;
export const HIGH_MEMORY_THRESHOLD_MAX = 98;

export const REWRITE_TIMEOUT_DEFAULT = 2200;
export const REWRITE_TIMEOUT_MIN = 300;
export const REWRITE_TIMEOUT_MAX = 10_000;

export const STREAMVOICE_DEFAULTS: StreamVoiceConfigSection = {
  enabled: false,
  voice: DEFAULT_VOICE,
  rate: '+8%',
  readSay: true,
  readAsk: true,
  chunkMinChars: CHUNK_MIN_DEFAULT,
  chunkMaxChars: CHUNK_MAX_DEFAULT,
  gapMs: GAP_DEFAULT,
  verbose: false,
  allowSelfTuning: true,
  pauseOnHighMemory: true,
  highMemoryThresholdPercent: HIGH_MEMORY_THRESHOLD_DEFAULT,
  rewriteChunks: true,
  rewriteTimeoutMs: REWRITE_TIMEOUT_DEFAULT,
  sanitizer: {
    ...DEFAULT_SPEECH_SANITIZER_CONFIG,
    englishWhitelist: [...DEFAULT_SPEECH_SANITIZER_CONFIG.englishWhitelist],
    truncationSuffixPool: [...DEFAULT_TRUNCATION_SUFFIX_POOL],
  },
};

/** 读取当前生效的语音播报清洗门禁热配置，缺省字段回落至安全默认值。 */
export function sanitizerConfigOf(cfg: StreamVoiceConfigSection): SpeechSanitizerConfig {
  const raw = (cfg.sanitizer && typeof cfg.sanitizer === 'object')
    ? cfg.sanitizer as Partial<SpeechSanitizerConfig>
    : {};
  return {
    enabled: raw.enabled ?? DEFAULT_SPEECH_SANITIZER_CONFIG.enabled,
    englishWhitelist: Array.isArray(raw.englishWhitelist)
      ? raw.englishWhitelist.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [...DEFAULT_SPEECH_SANITIZER_CONFIG.englishWhitelist],
    minReadableChars: numberIn(raw.minReadableChars, DEFAULT_SPEECH_SANITIZER_CONFIG.minReadableChars, 1, 20),
    maxStreamSpokenChars: numberIn(raw.maxStreamSpokenChars, DEFAULT_SPEECH_SANITIZER_CONFIG.maxStreamSpokenChars, 40, 2000),
    structuredReportMaxChars: (() => {
      const v: unknown = raw.structuredReportMaxChars;
      if (v === undefined || v === null || v === '') return DEFAULT_SPEECH_SANITIZER_CONFIG.structuredReportMaxChars ?? 120;
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) return DEFAULT_SPEECH_SANITIZER_CONFIG.structuredReportMaxChars ?? 120;
      return n <= 0 ? 0 : numberIn(n, DEFAULT_SPEECH_SANITIZER_CONFIG.structuredReportMaxChars ?? 120, 40, 400);
    })(),
    maxTurnSpokenChars: numberIn(raw.maxTurnSpokenChars, DEFAULT_SPEECH_SANITIZER_CONFIG.maxTurnSpokenChars ?? 800, 30, 4000),
    softOverflowChars: numberIn(raw.softOverflowChars, DEFAULT_SPEECH_SANITIZER_CONFIG.softOverflowChars ?? 25, 0, 80),
    reminderMinDroppedChars: numberIn(raw.reminderMinDroppedChars, DEFAULT_SPEECH_SANITIZER_CONFIG.reminderMinDroppedChars ?? 50, 0, 300),
    truncationSuffixPool: Array.isArray(raw.truncationSuffixPool)
      ? raw.truncationSuffixPool.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [...DEFAULT_TRUNCATION_SUFFIX_POOL],
    reminderCooldownTurns: numberIn(raw.reminderCooldownTurns, DEFAULT_SPEECH_SANITIZER_CONFIG.reminderCooldownTurns ?? 3, 0, 20),
    reminderCooldownMs: numberIn(raw.reminderCooldownMs, DEFAULT_SPEECH_SANITIZER_CONFIG.reminderCooldownMs ?? 180_000, 0, 3_600_000),
    pureNonSpeechFallback: typeof raw.pureNonSpeechFallback === 'string'
      ? raw.pureNonSpeechFallback
      : DEFAULT_SPEECH_SANITIZER_CONFIG.pureNonSpeechFallback,
    truncationSuffix: typeof raw.truncationSuffix === 'string'
      ? raw.truncationSuffix
      : DEFAULT_SPEECH_SANITIZER_CONFIG.truncationSuffix,
  };
}

/** 是否开启高内存自动暂停语音；默认开启。 */
export function pauseOnHighMemoryOf(cfg: StreamVoiceConfigSection): boolean {
  return cfg.pauseOnHighMemory !== false;
}

/** 高内存暂停阈值（百分比，50–98，默认 85）。 */
export function highMemoryThresholdOf(cfg: StreamVoiceConfigSection): number {
  return numberIn(
    cfg.highMemoryThresholdPercent,
    HIGH_MEMORY_THRESHOLD_DEFAULT,
    HIGH_MEMORY_THRESHOLD_MIN,
    HIGH_MEMORY_THRESHOLD_MAX,
  );
}

/** 是否开启流式语音单源按块改写；默认开启（热开关关闭即一键退回原 v2.2）。 */
export function rewriteChunksOf(cfg: StreamVoiceConfigSection): boolean {
  return cfg.rewriteChunks !== false;
}

/** 语音模式按块改写强超时预算（毫秒，300–10000，默认 2200）。 */
export function rewriteTimeoutMsOf(cfg: StreamVoiceConfigSection): number {
  return numberIn(
    cfg.rewriteTimeoutMs,
    REWRITE_TIMEOUT_DEFAULT,
    REWRITE_TIMEOUT_MIN,
    REWRITE_TIMEOUT_MAX,
  );
}

/** 一个数字配置项：越界或不是数字时退回默认值。 */
export function numberIn(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 当前生效的切块参数；`max` 永远不小于 `min`。 */
export function chunkLimits(cfg: StreamVoiceConfigSection): { min: number; max: number } {
  const min = numberIn(cfg.chunkMinChars, CHUNK_MIN_DEFAULT, CHUNK_MIN_FLOOR, CHUNK_MIN_CEIL);
  const max = numberIn(cfg.chunkMaxChars, CHUNK_MAX_DEFAULT, CHUNK_MAX_FLOOR, CHUNK_MAX_CEIL);
  return { min, max: Math.max(max, min) };
}

/** 块间停顿；缺省 0。 */
export function gapOf(cfg: StreamVoiceConfigSection): number {
  return numberIn(cfg.gapMs, GAP_DEFAULT, 0, GAP_MAX);
}

interface StreamVoiceText {
  label: string;
  voiceGroup: string;
  voiceGroupDesc: string;
  voice: string;
  voiceHint: string;
  rate: string;
  rateHint: string;
  contentGroup: string;
  contentGroupDesc: string;
  readSay: string;
  readSayHint: string;
  readAsk: string;
  readAskHint: string;
  chunkGroup: string;
  chunkGroupDesc: string;
  min: string;
  minHint: (floor: number, ceil: number) => string;
  max: string;
  maxHint: string;
  gap: string;
  gapHint: string;
  sanitizerGroup: string;
  sanitizerGroupDesc: string;
  sanitizerEnabled: string;
  sanitizerEnabledHint: string;
  sanitizerMinChars: string;
  sanitizerMinCharsHint: string;
  sanitizerMaxStreamChars: string;
  sanitizerMaxStreamCharsHint: string;
  sanitizerStructuredReportMaxChars: string;
  sanitizerStructuredReportMaxCharsHint: string;
  sanitizerMaxTurnChars: string;
  sanitizerMaxTurnCharsHint: string;
  sanitizerSoftOverflow: string;
  sanitizerSoftOverflowHint: string;
  sanitizerReminderMinDropped: string;
  sanitizerReminderMinDroppedHint: string;
  sanitizerSuffixPool: string;
  sanitizerSuffixPoolHint: string;
  sanitizerCooldownTurns: string;
  sanitizerCooldownTurnsHint: string;
  sanitizerCooldownMs: string;
  sanitizerCooldownMsHint: string;
  sanitizerFallback: string;
  sanitizerFallbackHint: string;
  sanitizerSuffix: string;
  sanitizerSuffixHint: string;
  advGroup: string;
  advGroupDesc: string;
  verbose: string;
  verboseHint: string;
  selfTuning: string;
  selfTuningHint: string;
  pauseOnHighMemory: string;
  pauseOnHighMemoryHint: string;
  highMemoryThreshold: string;
  highMemoryThresholdHint: string;
  highMemoryPaused: (used: number, threshold: number) => string;
  rewriteChunks: string;
  rewriteChunksHint: string;
  rewriteTimeoutMs: string;
  rewriteTimeoutMsHint: string;
  promptTitle: string;
  promptDesc: string;
  lampSpeech: string;
  lampVoice: string;
  speaking: string;
  idle: string;
  off: string;
}

const zh: StreamVoiceText = {
  label: '流式语音播报',
  voiceGroup: '嗓音',
  voiceGroupDesc: '这些参数只属于本扩展，不读别的扩展的设置；改完下一句就生效。面板上可以逐个试听。',
  voice: '音色',
  voiceHint: '本地 Qwen3-TTS E12 MLX 音色（默认 n1t2，端口 127.0.0.1:9882）。旧配置中的废弃音色会自动映射回退到 n1t2。',
  rate: '语速',
  rateHint: '相对原速的百分比，5% 一档：-50% 约半速，+50% 约倍半速。',
  contentGroup: '念什么',
  contentGroupDesc: '决定哪些内容会被念出来。',
  readSay: '念台词',
  readSayHint: '念 `pet_say` 说的话。关掉就只剩问句有声音。',
  readAsk: '念问句',
  readAskHint: '念 `pet_ask` 提的问题。',
  chunkGroup: '切块与节奏',
  chunkGroupDesc: '边生成边切：一句话说完就进场合成，不等整段。',
  min: '切块最小字数',
  minHint: (floor, ceil) => `短于这么多字的一句不单独说，并到下一句一起（${floor}–${ceil}）。想让它第一声更快，就调小。`,
  max: '切块最大字数',
  maxHint: '一块最多这么多字；超过的在逗号处再切一刀，避免一整段音频太长、断不干净。',
  gap: '块间停顿',
  gapHint: '一块说完之后额外等这么久再念下一块。0 表示紧接着说；嫌它说得太赶可以加几十毫秒。',
  sanitizerGroup: '语音清洗门禁',
  sanitizerGroupDesc: '只影响送往 TTS 的语音文本，绝不修改屏幕气泡原文；支持热修改立即生效。',
  sanitizerEnabled: '启用语音清洗门禁',
  sanitizerEnabledHint: '自动剥离代码块、表格、URL、文件路径、文件名与技术 ID，防止生硬念出路径和代码。',
  sanitizerMinChars: '最少有效可读字数',
  sanitizerMinCharsHint: '单块清洗后不足该字数则静默跳过（默认 2）。',
  sanitizerMaxStreamChars: '单条回复最大播报字数',
  sanitizerMaxStreamCharsHint: '跨句累计超过该字数时在完整句尾平滑收束，不再半路掐断（默认 400）。',
  sanitizerStructuredReportMaxChars: '结构化报告最大播报字数',
  sanitizerStructuredReportMaxCharsHint: '检测到标题/多条清单/表格等长报告时，单条只念前这么多字即收口看屏（40–400，设 0 关闭，默认 120）。',
  sanitizerMaxTurnChars: '单回合聊天最大播报字数',
  sanitizerMaxTurnCharsHint: '整轮对话跨多次 pet_say 共享的聊天播报上限，超出后长文本自动静默落屏（默认 800）。',
  sanitizerSoftOverflow: '句尾软溢出宽容字数',
  sanitizerSoftOverflowHint: '当前句超出上限不超过该字数时自然念完并封顶，不硬切也不拼提示语（0–80，默认 25）。',
  sanitizerReminderMinDropped: '看屏提醒最少丢弃字数',
  sanitizerReminderMinDroppedHint: '硬截断时被丢弃可读文本达到该字数（或剥离了代码块/表格/链接/路径）才允许口语提示看屏（默认 50）。',
  sanitizerSuffixPool: '口语看屏提示池',
  sanitizerSuffixPoolHint: '满足条件且不在冷却期时随机抽取一句，连续两次不重复；留空数组 [] 可彻底静音。',
  sanitizerCooldownTurns: '提醒冷却轮数',
  sanitizerCooldownTurnsHint: '至少间隔多少轮对话才允许再次口语提示看屏（默认 3 轮）。',
  sanitizerCooldownMs: '提醒冷却时间',
  sanitizerCooldownMsHint: '至少间隔多少毫秒才允许再次口语提示看屏（默认 180000ms，即 3 分钟）。',
  sanitizerFallback: '纯技术回复流尾兜底语',
  sanitizerFallbackHint: '整条回复仅含代码/表格/路径时在流尾播报的一句话；留空则保持静音。',
  sanitizerSuffix: '长文本收束引导语',
  sanitizerSuffixHint: '触发跨句字数熔断时追加在句尾的提示语。',
  advGroup: '高级',
  advGroupDesc: '影响链路行为和日志量，一般不用动。',
  verbose: '详细日志',
  verboseHint: '把每一块的合成耗时都写进 core.log；关掉只留第一块那行。',
  selfTuning: '允许模型自己调嗓音',
  selfTuningHint:
    '开着时模型可以按你的话改音色、语速或开关（改的是这份配置，下一句生效）；'
    + '关掉后它只剩「查看当前嗓音」和「立刻停止朗读」两件事可做。',
  pauseOnHighMemory: '高内存占用时自动暂停语音',
  pauseOnHighMemoryHint: '开启后，当本机内存占用率达到下方阈值时自动跳过语音合成与播报，仅显示文字气泡；内存降回阈值以下自动恢复。',
  highMemoryThreshold: '高内存暂停阈值',
  highMemoryThresholdHint: '系统内存占用率达到或超过该百分比时自动暂停语音（50–98%，默认 90%）。',
  highMemoryPaused: (used, threshold) => `高内存自动静音（当前 ${used}% ≥ 阈值 ${threshold}%）`,
  rewriteChunks: '单源流式按块口语改写',
  rewriteChunksHint: '在 TTS 门禁上游按块调用本地 LoRA 改写并同步给屏幕气泡（保证音字一致）；关闭可即时退回原 v2.2 行为。',
  rewriteTimeoutMs: '按块改写超时预算',
  rewriteTimeoutMsHint: '单块语音改写的强超时上限（300–10000ms，默认 2200ms），超时立即毫秒级降级并播报。',
  promptTitle: '环境提示词',
  promptDesc: '发给模型的环境说明：现在是什么嗓音、念哪些内容、能调哪些参数、有哪些工具。改这里就能改它对语音的理解，清空则回落到包内的默认模板。',
  lampSpeech: '流式朗读',
  lampVoice: '嗓音',
  speaking: '正在说',
  idle: '待命',
  off: '已关',
};

const en: StreamVoiceText = {
  label: 'Streaming speech',
  voiceGroup: 'Voice',
  voiceGroupDesc: 'These settings belong to this extension alone; nothing is read from other extensions. Changes apply to the next sentence, and the panel can audition each voice.',
  voice: 'Voice',
  voiceHint: 'Local Qwen3-TTS E12 MLX speaker (default n1t2 on 127.0.0.1:9882). Legacy deprecated voice IDs automatically fall back to n1t2.',
  rate: 'Rate',
  rateHint: 'Relative to the normal speaking rate, in 5% steps.',
  contentGroup: 'What is read',
  contentGroupDesc: 'Which parts of a reply get a voice.',
  readSay: 'Read the line',
  readSayHint: 'Read what `pet_say` says. Switch it off to keep only questions voiced.',
  readAsk: 'Read the question',
  readAskHint: 'Read the question asked by `pet_ask`.',
  chunkGroup: 'Chunking and pacing',
  chunkGroupDesc: 'Cut while the text is still being written: a finished sentence goes to synthesis right away.',
  min: 'Shortest chunk',
  minHint: (floor, ceil) => `A sentence shorter than this waits and is said with the next one (${floor}–${ceil}). Lower it for a faster first sound.`,
  max: 'Longest chunk',
  maxHint: 'A chunk is cut at a comma before it grows past this many characters.',
  gap: 'Pause between chunks',
  gapHint: 'Extra pause after each chunk before the next one starts. 0 means back to back.',
  sanitizerGroup: 'Speech Sanitizer Gate',
  sanitizerGroupDesc: 'Sanitizes TTS input only without touching on-screen chat text; hot-reloaded immediately.',
  sanitizerEnabled: 'Enable speech sanitizer',
  sanitizerEnabledHint: 'Strip code blocks, tables, URLs, file paths, filenames, and technical IDs before synthesis.',
  sanitizerMinChars: 'Minimum readable characters',
  sanitizerMinCharsHint: 'Skip a sanitized chunk if fewer readable characters remain (default 2).',
  sanitizerMaxStreamChars: 'Max spoken characters per stream',
  sanitizerMaxStreamCharsHint: 'Smoothly cap long replies at a sentence boundary without mid-sentence hush() (default 400).',
  sanitizerStructuredReportMaxChars: 'Max spoken chars for structured reports',
  sanitizerStructuredReportMaxCharsHint: 'When headings, lists, or tables are detected, cap spoken audio to this many chars and let the rest stay on screen (40–400, 0 disables, default 120).',
  sanitizerMaxTurnChars: 'Max spoken characters per turn',
  sanitizerMaxTurnCharsHint: 'Shared chat-first spoken budget across multiple pet_say calls in one turn (default 800).',
  sanitizerSoftOverflow: 'Soft overflow tolerance',
  sanitizerSoftOverflowHint: 'Allow a chunk exceeding the limit by up to this many chars to finish naturally without reminder (0–80, default 25).',
  sanitizerReminderMinDropped: 'Min dropped chars for reminder',
  sanitizerReminderMinDroppedHint: 'Minimum dropped readable chars (or stripped code/table/url/path) required before speaking a screen reminder (default 50).',
  sanitizerSuffixPool: 'Conversational reminder pool',
  sanitizerSuffixPoolHint: 'Randomly sampled non-repeating reminder lines; set to [] to mute reminders completely.',
  sanitizerCooldownTurns: 'Reminder cooldown (turns)',
  sanitizerCooldownTurnsHint: 'Minimum dialogue turns between screen reminders (default 3).',
  sanitizerCooldownMs: 'Reminder cooldown (ms)',
  sanitizerCooldownMsHint: 'Minimum milliseconds between screen reminders (default 180000).',
  sanitizerFallback: 'Pure-technical fallback line',
  sanitizerFallbackHint: 'Optional single-line cue spoken at stream end when the entire reply was technical; empty keeps silent.',
  sanitizerSuffix: 'Truncation suffix',
  sanitizerSuffixHint: 'Trailing cue appended when the stream spoken budget is reached.',
  advGroup: 'Advanced',
  advGroupDesc: 'Pipeline behaviour and log volume; normally leave these alone.',
  verbose: 'Verbose log',
  verboseHint: 'Log the timing of every chunk to core.log; off keeps only the first-chunk line.',
  selfTuning: 'Let the model tune the voice',
  selfTuningHint:
    'When on, the model may change voice, rate, or switches on request; it edits this config and the next sentence follows. '
    + 'When off, it can still inspect the voice and stop the current line.',
  pauseOnHighMemory: 'Auto-mute on high memory usage',
  pauseOnHighMemoryHint: 'Skip TTS synthesis and playback when system memory usage reaches the threshold below (text bubbles stay active).',
  highMemoryThreshold: 'High-memory mute threshold',
  highMemoryThresholdHint: 'Pause voice generation and playback at or above this memory usage percentage (50–98%, default 90%).',
  highMemoryPaused: (used, threshold) => `Auto-muted on high memory (${used}% ≥ ${threshold}%)`,
  rewriteChunks: 'Single-source chunk style rewrite',
  rewriteChunksHint: 'Rewrite chunks via local LoRA upstream of TTS gate v2.2 and share with screen bubbles; turn off to revert immediately to v2.2.',
  rewriteTimeoutMs: 'Chunk rewrite timeout budget',
  rewriteTimeoutMsHint: 'Hard timeout per voice chunk rewrite in milliseconds (300–10000ms, default 2200ms) before instant fallback.',
  promptTitle: 'Environment prompt',
  promptDesc: 'The environment note sent to the model: current voice, what is read, which settings it may tune, which tools it has. Edit it to change how speech is framed; clearing it falls back to the bundled template.',
  lampSpeech: 'streaming speech',
  lampVoice: 'voice',
  speaking: 'speaking',
  idle: 'ready',
  off: 'off',
};

const TEXT: Record<string, StreamVoiceText> = { zh, en };

export function streamVoiceText(language: Language = 'zh'): StreamVoiceText {
  return TEXT[language] ?? en;
}

/** 本 World 的配置组；键是 `worlds.streamvoice` 里的路径。 */
export function streamVoiceConfigGroups(language: Language = 'zh'): ConfigGroup[] {
  const t = streamVoiceText(language);
  const at = (key: string): string => `worlds.${STREAMVOICE_ID}.${key}`;
  const owner = `world:${STREAMVOICE_ID}`;
  return [
    {
      id: `${owner}.voice`,
      owner,
      schema: {
        type: 'object',
        title: t.voiceGroup,
        description: t.voiceGroupDesc,
        properties: {
          [at('voice')]: {
            type: 'string',
            title: t.voice,
            description: t.voiceHint,
            'x-options': VOICE_OPTIONS_KIND,
            'x-hot': true,
          },
          [at('rate')]: {
            type: 'string',
            title: t.rate,
            description: t.rateHint,
            enum: [...RATE_OPTIONS],
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `${owner}.content`,
      owner,
      schema: {
        type: 'object',
        title: t.contentGroup,
        description: t.contentGroupDesc,
        properties: {
          [at('readSay')]: { type: 'boolean', title: t.readSay, description: t.readSayHint, 'x-hot': true },
          [at('readAsk')]: { type: 'boolean', title: t.readAsk, description: t.readAskHint, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}.chunks`,
      owner,
      schema: {
        type: 'object',
        title: t.chunkGroup,
        description: t.chunkGroupDesc,
        properties: {
          [at('chunkMinChars')]: {
            type: 'integer',
            title: t.min,
            description: t.minHint(CHUNK_MIN_FLOOR, CHUNK_MIN_CEIL),
            minimum: CHUNK_MIN_FLOOR,
            maximum: CHUNK_MIN_CEIL,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('chunkMaxChars')]: {
            type: 'integer',
            title: t.max,
            description: t.maxHint,
            minimum: CHUNK_MAX_FLOOR,
            maximum: CHUNK_MAX_CEIL,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('gapMs')]: {
            type: 'integer',
            title: t.gap,
            description: t.gapHint,
            minimum: 0,
            maximum: GAP_MAX,
            'x-suffix': 'ms',
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `${owner}.sanitizer`,
      owner,
      schema: {
        type: 'object',
        title: t.sanitizerGroup,
        description: t.sanitizerGroupDesc,
        properties: {
          [at('sanitizer.enabled')]: {
            type: 'boolean',
            title: t.sanitizerEnabled,
            description: t.sanitizerEnabledHint,
            'x-hot': true,
          },
          [at('sanitizer.minReadableChars')]: {
            type: 'integer',
            title: t.sanitizerMinChars,
            description: t.sanitizerMinCharsHint,
            minimum: 1,
            maximum: 20,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('sanitizer.maxStreamSpokenChars')]: {
            type: 'integer',
            title: t.sanitizerMaxStreamChars,
            description: t.sanitizerMaxStreamCharsHint,
            minimum: 40,
            maximum: 2000,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('sanitizer.structuredReportMaxChars')]: {
            type: 'integer',
            title: t.sanitizerStructuredReportMaxChars,
            description: t.sanitizerStructuredReportMaxCharsHint,
            minimum: 0,
            maximum: 400,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('sanitizer.maxTurnSpokenChars')]: {
            type: 'integer',
            title: t.sanitizerMaxTurnChars,
            description: t.sanitizerMaxTurnCharsHint,
            minimum: 30,
            maximum: 4000,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('sanitizer.softOverflowChars')]: {
            type: 'integer',
            title: t.sanitizerSoftOverflow,
            description: t.sanitizerSoftOverflowHint,
            minimum: 0,
            maximum: 80,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('sanitizer.reminderMinDroppedChars')]: {
            type: 'integer',
            title: t.sanitizerReminderMinDropped,
            description: t.sanitizerReminderMinDroppedHint,
            minimum: 0,
            maximum: 300,
            'x-suffix': '字',
            'x-hot': true,
          },
          [at('sanitizer.truncationSuffixPool')]: {
            type: 'array',
            items: { type: 'string' },
            title: t.sanitizerSuffixPool,
            description: t.sanitizerSuffixPoolHint,
            'x-hot': true,
          } as unknown as ConfigGroup['schema']['properties'][string],
          [at('sanitizer.reminderCooldownTurns')]: {
            type: 'integer',
            title: t.sanitizerCooldownTurns,
            description: t.sanitizerCooldownTurnsHint,
            minimum: 0,
            maximum: 20,
            'x-suffix': '轮',
            'x-hot': true,
          },
          [at('sanitizer.reminderCooldownMs')]: {
            type: 'integer',
            title: t.sanitizerCooldownMs,
            description: t.sanitizerCooldownMsHint,
            minimum: 0,
            maximum: 3_600_000,
            'x-suffix': 'ms',
            'x-hot': true,
          },
          [at('sanitizer.pureNonSpeechFallback')]: {
            type: 'string',
            title: t.sanitizerFallback,
            description: t.sanitizerFallbackHint,
            'x-hot': true,
          },
          [at('sanitizer.truncationSuffix')]: {
            type: 'string',
            title: t.sanitizerSuffix,
            description: t.sanitizerSuffixHint,
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `${owner}.advanced`,
      owner,
      schema: {
        type: 'object',
        title: t.advGroup,
        description: t.advGroupDesc,
        properties: {
          [at('verbose')]: { type: 'boolean', title: t.verbose, description: t.verboseHint, 'x-hot': true },
          [at('allowSelfTuning')]: {
            type: 'boolean',
            title: t.selfTuning,
            description: t.selfTuningHint,
            'x-hot': true,
          },
          [at('pauseOnHighMemory')]: {
            type: 'boolean',
            title: t.pauseOnHighMemory,
            description: t.pauseOnHighMemoryHint,
            'x-hot': true,
          },
          [at('highMemoryThresholdPercent')]: {
            type: 'integer',
            title: t.highMemoryThreshold,
            description: t.highMemoryThresholdHint,
            minimum: HIGH_MEMORY_THRESHOLD_MIN,
            maximum: HIGH_MEMORY_THRESHOLD_MAX,
            'x-suffix': '%',
            'x-hot': true,
          },
          [at('rewriteChunks')]: {
            type: 'boolean',
            title: t.rewriteChunks,
            description: t.rewriteChunksHint,
            'x-hot': true,
          },
          [at('rewriteTimeoutMs')]: {
            type: 'integer',
            title: t.rewriteTimeoutMs,
            description: t.rewriteTimeoutMsHint,
            minimum: REWRITE_TIMEOUT_MIN,
            maximum: REWRITE_TIMEOUT_MAX,
            'x-suffix': 'ms',
            'x-hot': true,
          },
        },
      },
    },
  ];
}
