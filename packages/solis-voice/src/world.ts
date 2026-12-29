/**
 * 流式语音播报：把宠物的台词，边生成边说。
 *
 * v2.0 门禁管线强顺序：
 * JsonStringField
 *   → MarkerFilter（先提取 mood 并剥离剧本标记）
 *   → SentenceChunker + StreamingTtsGuard（拦截代码块/表格/路径在 \n、: 处的误切）
 *   → extractSpeakable / sanitizeForTts（清洗实体 + 产出 skippedSpans）
 *   → StreamSpokenBudget（废除半路 hush()，改用跨句累计字数平滑熔断 + 流尾兜底）
 *   → speaker.say(said, style, trace{ textStart, textEnd, skippedSpans })
 */
import type {
  OutputTap,
  RunPhase,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { StreamEvent } from 'cortico/protocol/open-responses/index.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { freemem, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { JsonStringField } from './args.ts';
import { SentenceChunker, type ChunkSpan } from './chunker.ts';
import { MarkerFilter, extractSpeakable } from './clean.ts';
import {
  CHUNK_MAX_CEIL,
  CHUNK_MAX_FLOOR,
  CHUNK_MIN_CEIL,
  CHUNK_MIN_FLOOR,
  GAP_MAX,
  chunkLimits,
  gapOf,
  highMemoryThresholdOf,
  numberIn,
  pauseOnHighMemoryOf,
  rewriteChunksOf,
  rewriteTimeoutMsOf,
  sanitizerConfigOf,
  streamVoiceConfigGroups,
  streamVoiceText,
  STREAMVOICE_ID,
  type StreamVoiceConfigSection,
} from './config.ts';
import {
  StreamSpokenBudget,
  TurnSpokenBudget,
  consumeTurnBudgetWithAskGuarantee,
  createReminderCooldownState,
  type ReminderCooldownState,
} from './streaming-tts-guard.ts';
import {
  createVoiceSyncRewriteStream,
  pruneVoiceSyncRewrittenStreams,
  restoreSpokenPunctuation,
  shouldBypassChunkRewrite,
  type VoiceChunkRewriteRequest,
  type VoiceChunkRewriteResponse,
  type VoiceChunkRewriter,
  type VoiceSyncChunkRecord,
  type VoiceSyncRewriteStream,
} from './voice-chunk-rewrite.ts';
export {
  createVoiceSyncRewriteStream,
  pruneVoiceSyncRewrittenStreams,
  restoreSpokenPunctuation,
  shouldBypassChunkRewrite,
  type VoiceChunkRewriteRequest,
  type VoiceChunkRewriteResponse,
  type VoiceChunkRewriter,
  type VoiceSyncChunkRecord,
  type VoiceSyncRewriteStream,
};
import { Speaker, speedOf } from './speaker.ts';
import { guardShortSampling, resolveVoiceEmotion, type BaselineVoiceMood } from './voice-emotion.ts';
import {
  allowSelfTuningOf,
  describeStyle,
  readAskOf,
  readSayOf,
  styleOf,
  verboseOf,
} from './voice.ts';
import type { SpeechStyle } from './speaker.ts';
import { RATE_OPTIONS, VOICE_OPTIONS, voiceLabel, voiceOptionRows } from './voices.ts';
import { nameOf, prosodyValue, resolveVoice, speechToolDefs, voiceListBrief, type SpeechPatch } from './tools.ts';

/** 会念出来的工具：`pet_say` 的 script，`pet_ask` 的 question。 */
const SAY_TOOL = 'pet_say';
const ASK_TOOL = 'pet_ask';
/** 模型要求安静：正在说的停掉，排队的丢掉。 */
const QUIET_TOOL = 'pet_quiet';
/** 外部渠道回复工具（如微信）：调用过则不再对本轮最终纯文本做桌面语音兜底。 */
const EXTERNAL_REPLY_TOOLS = new Set(['wechat_send', 'wechat_send_voice']);

/**
 * 环境提示词的默认模板，随包发；用户在 World 页改过之后，框架优先读
 * `<部署目录>/worlds/streamvoice/ENV_PROMPT.md` 那份覆盖文件。
 */
const ENV_PROMPT = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

/** 回执与日志里用的字段名。 */
const PROSODY_LABEL: Record<'rate', string> = {
  rate: '语速',
};

const CONTENT_LABEL: Record<'readSay' | 'readAsk', string> = {
  readSay: '念台词',
  readAsk: '念问句',
};

/** 流事件按松散形状读：联合类型里每个成员都查一遍不值当。 */
interface StreamLike {
  type: string;
  output_index?: number;
  delta?: string;
  arguments?: string;
  item?: { type?: string; name?: string; arguments?: string } | null;
}

interface PendingSpan {
  span: ChunkSpan;
  mood?: string;
  tone?: string;
}



interface CallStream {
  index: number;
  kind: 'say' | 'ask';
  tool: string;
  generationId: string;
  field: JsonStringField;
  filter: MarkerFilter;
  chunker: SentenceChunker;
  budget: StreamSpokenBudget;
  /** 这一条调用切出了几块。 */
  chunks: number;
  /** 按块改写分配的递增块序号（独立于 v2.2 截断后的 chunks）。 */
  nextRewriteChunkIndex: number;
  /** 改写后语音文本的累计字符偏移，用于重算 trace.textStart/textEnd。 */
  rewrittenTextCursor: number;
  /** 登记在 voiceSync.v1 的同源改写流记录。 */
  rewriteStream?: VoiceSyncRewriteStream;
  /** 第一条增量到达的时刻。 */
  startedAt: number;
  /** 等待前序 output_index 收尾后再按序提交的切块。 */
  pendingSpans: PendingSpan[];
  /** 是否已完成流式输入并执行过 finish()。 */
  finished: boolean;
  /** 收尾时记录的情绪标记，供队首真正出队触发流尾兜底时使用。 */
  finishMood?: string;
  /** 收尾时记录的语气导演标记，供队首真正出队触发流尾兜底时使用。 */
  finishTone?: string;
  /** 是否已在队首出队时完成收尾日志与流尾兜底裁决。 */
  finalized?: boolean;
}

const LONG_TEXT_GATE_MAX_CHARS = Math.max(
  80,
  Number(process.env.COOPANION_TTS_MAX_CHARS || '220') || 220,
);

/**
 * 兼容导出：旧版超长文本评估函数保留签名供外部排查脚本引用；
 * 生产流式主链路已切换为 `sanitizeForTts()` + `StreamSpokenBudget` 平滑熔断，不再触发半路 `hush()`。
 */
export function evaluateLongTextTtsGate(raw: string, maxChars = LONG_TEXT_GATE_MAX_CHARS): string | null {
  if (!raw) return null;
  const plain = raw
    .replace(/【[^】]*】/g, '')
    .replace(/[<＜]\s*(?:tone|语气)\s*[:：][^<>＜＞\n]{1,64}[>＞]/gi, '')
    .replace(/[<＜][^<>＜＞\n]{1,32}[>＞]/g, '')
    .trim();
  const len = plain.length;
  if (len === 0) return null;
  if (len > maxChars) return `too-long(${len}>${maxChars})`;
  if (plain.includes('```')) return 'code-block';
  return null;
}

export interface EarlySpeakChunkEvent {
  generationId: string;
  outputIndex: number;
  tool: 'pet_say';
  segmentOrdinal: number;
  segmentId: string;
  text: string;
  mood?: string;
  textStart: number;
  textEnd: number;
}

export interface StreamVoiceWorldOptions {
  /** 活的 `worlds.streamvoice` 段：嗓音、开关、切块长度都在里面。 */
  cfg: StreamVoiceConfigSection;
  /** 部署目录；只用来看看是不是还有别人也在朗读。 */
  botDir: string;
  /** 把改动深合并进 `worlds.streamvoice` 并落盘；模型改嗓音时用。 */
  persist: (patch: Record<string, unknown>) => void;
  /** 可选：注入按块改写器（单测或自定义挂载使用；默认读取 voiceSync.v1 注册的 chunkRewriter）。 */
  chunkRewriter?: VoiceChunkRewriter;
  /** 可选：注入自定义 Speaker（用于单测断言播报与打断行为）。 */
  speaker?: Speaker;
  /** 可选：原生情感引擎第 2.5 层声线底色提供器。 */
  baselineMood?: () => BaselineVoiceMood | null;
}

export class StreamVoiceWorld implements World {
  readonly id = STREAMVOICE_ID;
  private host: WorldHost | null = null;
  private readonly speaker: Speaker;
  private readonly streams = new Map<number, CallStream>();
  /** 当前回复内按 output_index 升序维护的权威提交队列：只有队首可立即入队朗读，后续调用暂存待队首完结后按序释放。 */
  private readonly orderedStreams: CallStream[] = [];
  /** 这一轮台词从什么时候开始写；日志里的「开写后 N ms」用它。 */
  private batchStart = 0;
  /** 本轮（单次响应内）是否已有 pet_say / pet_ask 被念；没有时用最终助手文本兜底。 */
  private responseHadVoice = false;
  /** 整个对话回合（跨多轮 LLM 响应，直到 idle）内是否调用过 pet_say / pet_ask；一旦为 true 即彻底关闭纯文本兜底（与 desktop-pet 同口径）。 */
  private turnUsedSpeechTool = false;
  /** 整个对话回合内是否调用过微信等外部渠道回复工具；一旦为 true 即禁止桌面语音纯文本兜底串台。 */
  private turnUsedExternalReplyTool = false;
  private lastError = '';
  private genSeq = 0;
  private activeGenerationId: string | null = null;
  private inDeliveringBatch = false;
  private readonly turnBudget: TurnSpokenBudget;
  private readonly reminderCooldown: ReminderCooldownState = createReminderCooldownState();
  private rewriteEpoch = 0;
  private turnAbort: AbortController = new AbortController();
  private rewriteChain: Promise<void> = Promise.resolve();
  private baselineMoodProvider: (() => BaselineVoiceMood | null) | null = null;
  /** 本轮显式情绪轨迹：一旦出现明确正向情绪，后续中性/思考块不再回退到强负向 baseline。 */
  private turnMoodContext: { hasPositive: boolean } = { hasPositive: false };
  /** 当前正在播放的实时触摸微语音 generationId（与主回复流完全隔离）。 */
  private activeMicroGenerationId: string | null = null;

  /** 绑定或替换原生情感引擎第 2.5 层声线底色提供器。 */
  setBaselineMoodProvider(provider: (() => BaselineVoiceMood | null) | null): void {
    this.baselineMoodProvider = provider;
  }
  private ttsChain: Promise<void> = Promise.resolve();
  private memCacheAt = 0;
  private memUsedPercentCache: number | null = null;
  private lastHighMemLogAt = 0;

  constructor(private readonly opts: StreamVoiceWorldOptions) {
    this.speaker = opts.speaker ?? new Speaker((line) => this.log(line), { maxQueued: 8 });
    this.turnBudget = new TurnSpokenBudget(sanitizerConfigOf(opts.cfg));
  }

  /** 读取本机内存占用率（0–100%，15s 缓存）；macOS 优先用 `memory_pressure -Q`，回退至 os.freemem/totalmem。 */
  private readMemoryUsedPercent(now = Date.now()): number | null {
    if (this.memCacheAt > 0 && now - this.memCacheAt < 15_000) {
      return this.memUsedPercentCache;
    }
    let usedPercent: number | null = null;
    if (process.platform === 'darwin') {
      try {
        const out = execFileSync('memory_pressure', ['-Q'], {
          encoding: 'utf8',
          timeout: 1200,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const freeStr = out.match(/System-wide memory free percentage:\s*(\d+)%/i)?.[1];
        if (freeStr !== undefined) {
          const free = Number(freeStr);
          if (Number.isInteger(free) && free >= 0 && free <= 100) {
            usedPercent = 100 - free;
          }
        }
      } catch {
        /* fallback below */
      }
    }
    if (usedPercent === null) {
      try {
        const total = totalmem();
        const free = freemem();
        if (Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0) {
          usedPercent = Math.max(0, Math.min(100, Math.round((1 - free / total) * 100)));
        }
      } catch {
        usedPercent = null;
      }
    }
    this.memCacheAt = now;
    this.memUsedPercentCache = usedPercent;
    return usedPercent;
  }

  private highMemoryState(): { paused: boolean; usedPercent: number | null; threshold: number; enabled: boolean } {
    const enabled = pauseOnHighMemoryOf(this.opts.cfg);
    const threshold = highMemoryThresholdOf(this.opts.cfg);
    const usedPercent = this.readMemoryUsedPercent();
    const paused = enabled && usedPercent !== null && usedPercent >= threshold;
    return { paused, usedPercent, threshold, enabled };
  }

  private noteHighMemorySkip(usedPercent: number | null, threshold: number): void {
    const now = Date.now();
    if (now - this.lastHighMemLogAt < 60_000) return;
    this.lastHighMemLogAt = now;
    this.log(`高内存占用保护生效（当前约 ${usedPercent ?? '?'}% ≥ 阈值 ${threshold}%），本轮自动跳过语音合成与播报`);
  }

  private syncBridge(): {
    activeGenerationId: string | null;
    recentJobs: Array<Record<string, unknown>>;
    skippedSegments: Array<{ key: string; generationId: string; contentOrdinal: number; segmentOrdinal: number; reason: string; ts: number; textStart?: number; wholeCallSilent?: boolean }>;
    markSkipped: (entry: { generationId: string; contentOrdinal: number; segmentOrdinal: number; reason: string; textStart?: number; wholeCallSilent?: boolean }) => void;
    rewrittenStreams: Map<string, VoiceSyncRewriteStream>;
    pruneRewrittenStreams: (now?: number) => void;
    chunkRewriter?: VoiceChunkRewriter;
    isChunkRewriterEnabled?: () => boolean;
    onEarlySpeakChunk?: (ev: EarlySpeakChunkEvent) => void;
    hush?: (reason?: string) => void;
    fetchClock?: () => Promise<unknown>;
  } {
    const key = Symbol.for('coopanion.voiceSync.v1');
    const g = globalThis as Record<symbol, unknown>;
    let bridge = g[key] as {
      activeGenerationId: string | null;
      recentJobs: Array<Record<string, unknown>>;
      skippedSegments?: Array<{ key: string; generationId: string; contentOrdinal: number; segmentOrdinal: number; reason: string; ts: number; textStart?: number; wholeCallSilent?: boolean }>;
      markSkipped?: (entry: { generationId: string; contentOrdinal: number; segmentOrdinal: number; reason: string; textStart?: number; wholeCallSilent?: boolean }) => void;
      rewrittenStreams?: Map<string, VoiceSyncRewriteStream>;
      pruneRewrittenStreams?: (now?: number) => void;
      chunkRewriter?: VoiceChunkRewriter;
      isChunkRewriterEnabled?: () => boolean;
      onEarlySpeakChunk?: (ev: EarlySpeakChunkEvent) => void;
      hush?: (reason?: string) => void;
      fetchClock?: () => Promise<unknown>;
    } | undefined;
    if (!bridge || typeof bridge !== 'object') {
      bridge = { activeGenerationId: null, recentJobs: [] };
      g[key] = bridge;
    }
    if (!Array.isArray(bridge.skippedSegments)) bridge.skippedSegments = [];
    if (typeof bridge.markSkipped !== 'function') {
      bridge.markSkipped = (entry) => {
        const list = bridge!.skippedSegments!;
        const skey = `${entry.generationId}:${entry.contentOrdinal}`;
        list.push({ ...entry, key: skey, ts: Date.now() });
        if (list.length > 64) list.shift();
      };
    }
    if (!(bridge.rewrittenStreams instanceof Map)) {
      bridge.rewrittenStreams = new Map<string, VoiceSyncRewriteStream>();
    }
    if (typeof bridge.pruneRewrittenStreams !== 'function') {
      bridge.pruneRewrittenStreams = (now = Date.now()) => {
        pruneVoiceSyncRewrittenStreams(bridge!.rewrittenStreams!, now);
      };
    }
    return bridge as {
      activeGenerationId: string | null;
      recentJobs: Array<Record<string, unknown>>;
      skippedSegments: Array<{ key: string; generationId: string; contentOrdinal: number; segmentOrdinal: number; reason: string; ts: number; textStart?: number; wholeCallSilent?: boolean }>;
      markSkipped: (entry: { generationId: string; contentOrdinal: number; segmentOrdinal: number; reason: string; textStart?: number; wholeCallSilent?: boolean }) => void;
      rewrittenStreams: Map<string, VoiceSyncRewriteStream>;
      pruneRewrittenStreams: (now?: number) => void;
      chunkRewriter?: VoiceChunkRewriter;
      isChunkRewriterEnabled?: () => boolean;
      onEarlySpeakChunk?: (ev: EarlySpeakChunkEvent) => void;
      hush?: (reason?: string) => void;
      fetchClock?: () => Promise<unknown>;
    };
  }

  private resolveChunkRewriter(): VoiceChunkRewriter | undefined {
    if (this.opts.chunkRewriter) return this.opts.chunkRewriter;
    const bridge = this.syncBridge();
    if (!bridge.chunkRewriter) return undefined;
    if (typeof bridge.isChunkRewriterEnabled === 'function' && !bridge.isChunkRewriterEnabled()) {
      return undefined;
    }
    return bridge.chunkRewriter;
  }

  private getOrCreateRewriteStream(generationId: string, outputIndex: number): VoiceSyncRewriteStream {
    const bridge = this.syncBridge();
    bridge.pruneRewrittenStreams();
    const streamKey = `${generationId}:${outputIndex}`;
    const existing = bridge.rewrittenStreams.get(streamKey);
    if (existing) return existing;
    const record = createVoiceSyncRewriteStream(generationId, outputIndex);
    bridge.rewrittenStreams.set(streamKey, record);
    return record;
  }

  private nextGenerationId(): string {
    return `gen-${Date.now().toString(36)}-${++this.genSeq}`;
  }

  private log(line: string): void {
    this.host?.log.info(line);
  }

  /** 每次开口都现读配置：改了嗓音、语速，下一句就是新的。 */
  private get style(): SpeechStyle {
    return styleOf(this.opts.cfg);
  }

  private get limits(): { min: number; max: number; maxSentences: number; holdFirst: boolean; firstImmediate: boolean; firstMin: number } {
    return { ...chunkLimits(this.opts.cfg), maxSentences: 3, holdFirst: false, firstImmediate: true, firstMin: 8 };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    const style = this.style;
    const limits = this.limits;
    const san = sanitizerConfigOf(this.opts.cfg);
    this.syncSpeaker();
    const bridge = this.syncBridge();
    bridge.hush = (reason?: string) => this.hush(reason || 'external-barge-in');
    bridge.fetchClock = () => this.speaker.fetchClock();
    host.log.info(
      `就绪（MLX 9882）：嗓音 ${style.voice} ${style.rate}，切块 ${limits.min}–${limits.max} 字，`
      + `块间停顿 ${gapOf(this.opts.cfg)}ms，念台词${readSayOf(this.opts.cfg) ? '开' : '关'}，`
      + `念问句${readAskOf(this.opts.cfg) ? '开' : '关'}，`
      + `语音门禁${san.enabled ? '开' : '关'}(单句${san.maxStreamSpokenChars}/单轮${san.maxTurnSpokenChars ?? 800}字)`,
    );
    await this.speaker.warm(style);
  }

  async stop(): Promise<void> {
    this.streams.clear();
    this.orderedStreams.length = 0;
    const bridge = this.syncBridge();
    delete bridge.hush;
    delete bridge.fetchClock;
    await this.speaker.stop();
    this.host = null;
  }

  outputTap(): OutputTap | undefined {
    if (this.opts.cfg.enabled === false || !this.host) return undefined;
    const mem = this.highMemoryState();
    if (mem.paused) {
      this.noteHighMemorySkip(mem.usedPercent, mem.threshold);
      return undefined;
    }
    return {
      externalizes: () => false,
      onEvent: (event) => this.onStreamEvent(event),
      onRoundEnd: () => this.finishAll(),
      onAbort: (reason) => this.hush(`被打断：${reason}`),
    };
  }

  onRunPhase(phase: RunPhase): void {
    this.syncSpeaker();
    const mem = this.highMemoryState();
    if (phase.state === 'idle') {
      this.turnUsedSpeechTool = false;
      this.turnUsedExternalReplyTool = false;
      this.turnBudget.reset(sanitizerConfigOf(this.opts.cfg));
    }
    if (phase.state === 'delivering' && phase.round === undefined) {
      if (!this.inDeliveringBatch) {
        this.inDeliveringBatch = true;
        this.batchStart = Date.now();
        this.turnUsedSpeechTool = false;
        this.turnUsedExternalReplyTool = false;
        this.reminderCooldown.turnIndex++;
        this.turnBudget.reset(sanitizerConfigOf(this.opts.cfg));
      }
      if (!mem.paused) this.speaker.prime(this.style);
      return;
    }
    if (phase.state !== 'delivering') this.inDeliveringBatch = false;
    if (phase.state === 'model' && !mem.paused) this.speaker.prime(this.style);
  }

  tools(): ToolDef[] {
    if (this.opts.cfg.enabled === false) return [];
    return speechToolDefs({
      status: () => this.describeForModel(),
      tune: (patch) => this.tune(patch),
      silence: () => this.silenceForModel(),
      allowTuning: () => allowSelfTuningOf(this.opts.cfg),
    });
  }

  envPromptVars(): Record<string, string> {
    const style = this.style;
    const cfg = this.opts.cfg;
    const limits = this.limits;
    return {
      'streamvoice.state': `${voiceLabel(style.voice)}（${style.voice}），语速 ${style.rate}。`,
      'streamvoice.content': `念什么：台词${onOff(readSayOf(cfg))}、问句${onOff(readAskOf(cfg))}。`,
      'streamvoice.chunks': `切块与节奏：短句并下一句的门槛 ${limits.min} 字，单块上限 ${limits.max} 字，块间停顿 ${gapOf(cfg)}ms。`,
      'streamvoice.switches': `详细日志${onOff(verboseOf(cfg))}、总开关${onOff(cfg.enabled !== false)}。`,
      'streamvoice.canTune': allowSelfTuningOf(cfg)
        ? '主人允许你自己改这些设置（`worlds.streamvoice.allowSelfTuning` 开着），改完下一句就生效。'
        : '主人关掉了「允许模型自己调嗓音」：`speech_tune` 不在你的工具表里，要改得请主人去控制台改。',
      'streamvoice.voices': voiceGroupsBrief(),
      'streamvoice.otherReaders': '',
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const t = streamVoiceText(language);
    const style = this.style;
    const on = this.opts.cfg.enabled !== false;
    const mem = this.highMemoryState();
    const snap = this.speaker.snapshot();
    const errMsg = this.lastError || (snap.healthy === false ? (snap.healthError ?? 'MLX 9882 offline') : '');
    const lamps: WorldLamp[] = [
      {
        label: t.lampSpeech,
        state: !on ? 'offline' : errMsg ? 'error' : mem.paused ? 'offline' : this.speaker.speaking ? 'loading' : 'online',
        hint: !on
          ? t.off
          : errMsg
            ? errMsg
            : mem.paused
              ? t.highMemoryPaused(mem.usedPercent ?? mem.threshold, mem.threshold)
              : this.speaker.speaking ? t.speaking : t.idle,
      },
      { label: t.lampVoice, state: 'online', hint: describeStyle(style) },
    ];
    return {
      label: t.label,
      lamps,
      panels: [{ id: 'stream', title: t.label, getMethods: ['state', 'hush', 'options', 'preview', 'clock'] }],
      promptDocs: [{
        key: `worlds.${STREAMVOICE_ID}.env`,
        title: t.promptTitle,
        description: t.promptDesc,
        path: ENV_PROMPT,
        role: 'envPrompt',
        vars: [
          { name: 'streamvoice.state', description: '当前音色与语速' },
          { name: 'streamvoice.content', description: '念台词／问句的开关' },
          { name: 'streamvoice.chunks', description: '切块门槛、单块上限、块间停顿' },
          { name: 'streamvoice.switches', description: '详细日志与总开关' },
          { name: 'streamvoice.canTune', description: '模型能不能自己改设置（取决于 allowSelfTuning）' },
          { name: 'streamvoice.voices', description: '可用音色清单' },
          { name: 'streamvoice.otherReaders', description: '还有谁也在整段朗读；没有则留空', multiline: true },
        ],
      }],
      config: streamVoiceConfigGroups(language),
      invoke: async (panel, method, args) => {
        if (panel !== 'stream') throw new Error(`unknown ${panel}.${method}`);
        switch (method) {
          case 'state':
            await this.speaker.checkHealth();
            return this.state();
          case 'hush':
            this.hush('面板上按了静音');
            return this.state();
          case 'options':
            return {
              voices: voiceOptionRows(),
              rates: [...RATE_OPTIONS],
            };
          case 'preview':
            return this.preview(args?.[0]);
          case 'clock':
            return (await this.speaker.fetchClock()) ?? { ok: false, playing: false };
          default:
            throw new Error(`unknown ${panel}.${method}`);
        }
      },
    };
  }

  state(): Record<string, unknown> {
    const style = this.style;
    const limits = this.limits;
    const san = sanitizerConfigOf(this.opts.cfg);
    return {
      enabled: this.opts.cfg.enabled !== false,
      voice: style.voice,
      voiceName: voiceLabel(style.voice),
      rate: style.rate,
      readSay: readSayOf(this.opts.cfg),
      readAsk: readAskOf(this.opts.cfg),
      verbose: verboseOf(this.opts.cfg),
      allowSelfTuning: allowSelfTuningOf(this.opts.cfg),
      pauseOnHighMemory: pauseOnHighMemoryOf(this.opts.cfg),
      highMemoryThresholdPercent: highMemoryThresholdOf(this.opts.cfg),
      memoryUsedPercent: this.highMemoryState().usedPercent,
      memoryPaused: this.highMemoryState().paused,
      rewriteChunks: rewriteChunksOf(this.opts.cfg),
      rewriteTimeoutMs: rewriteTimeoutMsOf(this.opts.cfg),
      sanitizerEnabled: san.enabled,
      maxStreamSpokenChars: san.maxStreamSpokenChars,
      structuredReportMaxChars: san.structuredReportMaxChars ?? 120,
      maxTurnSpokenChars: san.maxTurnSpokenChars ?? 800,
      minChars: limits.min,
      maxChars: limits.max,
      gapMs: gapOf(this.opts.cfg),
      voiceCount: VOICE_OPTIONS.length,
      platform: process.platform,
      ...this.speaker.snapshot(),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /* ---------- 工具：模型自己改设置 ---------- */

  private describeForModel(): string {
    const style = this.style;
    const cfg = this.opts.cfg;
    const limits = this.limits;
    const on = cfg.enabled !== false;
    const now = !on ? '本扩展已关闭，不会出声' : this.speaker.speaking ? '此刻正在说' : '此刻待命';
    const queue = this.speaker.queued > 0 ? `，还有 ${this.speaker.queued} 块排队` : '';
    return `嗓音：${voiceLabel(style.voice)}（${style.voice}），语速 ${style.rate}。`
      + `念什么：台词${onOff(readSayOf(cfg))}、问句${onOff(readAskOf(cfg))}。`
      + `切块与节奏：短句并下一句的门槛 ${limits.min} 字，单块上限 ${limits.max} 字，块间停顿 ${gapOf(cfg)}ms。`
      + `高级：详细日志${onOff(verboseOf(cfg))}；总开关${onOff(on)}。`
      + `${now}${queue}。`;
  }

  private tune(patch: SpeechPatch): string | ToolOutcome {
    const cfg = this.opts.cfg;
    if (!allowSelfTuningOf(cfg)) {
      return {
        text: '这台机器把「允许模型自己调嗓音」关着（worlds.streamvoice.allowSelfTuning），我不能自己改。要改得主人去控制台。',
        failed: true,
      };
    }

    const before = this.style;
    const next: Record<string, unknown> = {};
    const changed: string[] = [];

    if (patch.voice !== undefined) {
      const found = resolveVoice(patch.voice);
      if (!found) {
        return {
          text: `没有叫「${patch.voice}」的音色。当前可用音色：${voiceListBrief()}。`,
          failed: true,
        };
      }
      next.voice = found.id;
      if (found.id !== before.voice) changed.push(`音色 ${voiceLabel(before.voice)} → ${nameOf(found)}`);
    }
    for (const key of ['rate'] as const) {
      const raw = patch[key];
      if (raw === undefined) continue;
      const value = prosodyValue('percent', raw);
      next[key] = value;
      if (value !== before[key]) changed.push(`${PROSODY_LABEL[key]} ${before[key]} → ${value}`);
    }

    for (const key of ['readSay', 'readAsk'] as const) {
      const raw = patch[key];
      if (raw === undefined) continue;
      const was = cfg[key] !== false;
      next[key] = raw;
      if (raw !== was) changed.push(`${CONTENT_LABEL[key]} ${onOff(was)} → ${onOff(raw)}`);
    }

    const limits = chunkLimits(cfg);
    let min = limits.min;
    let max = limits.max;
    if (patch.chunkMinChars !== undefined) min = numberIn(patch.chunkMinChars, min, CHUNK_MIN_FLOOR, CHUNK_MIN_CEIL);
    if (patch.chunkMaxChars !== undefined) max = numberIn(patch.chunkMaxChars, max, CHUNK_MAX_FLOOR, CHUNK_MAX_CEIL);
    const bumpedMax = max < min;
    if (bumpedMax) max = min;
    if (min !== limits.min) {
      next.chunkMinChars = min;
      changed.push(`切块门槛 ${limits.min} → ${min} 字`);
    }
    if (max !== limits.max) {
      next.chunkMaxChars = max;
      changed.push(`单块上限 ${limits.max} → ${max} 字${bumpedMax ? '（比门槛小，已抬到门槛）' : ''}`);
    }
    if (patch.gapMs !== undefined) {
      const gap = numberIn(patch.gapMs, gapOf(cfg), 0, GAP_MAX);
      next.gapMs = gap;
      if (gap !== gapOf(cfg)) changed.push(`块间停顿 ${gapOf(cfg)} → ${gap}ms`);
    }

    if (patch.verbose !== undefined) {
      const was = verboseOf(cfg);
      next.verbose = patch.verbose;
      if (patch.verbose !== was) changed.push(`详细日志 ${onOff(was)} → ${onOff(patch.verbose)}`);
    }
    let disabling = false;
    if (patch.enabled !== undefined) {
      const was = cfg.enabled !== false;
      next.enabled = patch.enabled;
      if (patch.enabled !== was) {
        changed.push(`总开关 ${onOff(was)} → ${onOff(patch.enabled)}`);
        disabling = !patch.enabled;
      }
    }

    if (!Object.keys(next).length) {
      return '这次没给任何能改的字段，什么都没改。至少给一项（字段见工具说明），不确定当前值就先调 speech_status。';
    }

    this.opts.persist(next);
    const after = this.style;
    const afterLimits = this.limits;
    if (changed.length) this.log(`模型改了设置：${changed.join('，')}`);

    const head = changed.length ? `改动：${changed.join('，')}。` : '给的数值和原来一样，配置没变。';
    const now = `现在：${voiceLabel(after.voice)}，语速 ${after.rate}；`
      + `念台词${onOff(readSayOf(cfg))}、问句${onOff(readAskOf(cfg))}；`
      + `切块 ${afterLimits.min}–${afterLimits.max} 字，停顿 ${gapOf(cfg)}ms；`
      + `日志${onOff(verboseOf(cfg))}。下一句起生效。`;
    const warn = disabling
      ? '注意：总开关已经关掉，这个扩展从现在起停止工作、不再出声，我也没办法自己再打开——要恢复得请主人在控制台「流式语音播报」页重新打开。'
      : '';
    return `${head}${now}${warn}`;
  }

  private silenceForModel(): string {
    const queued = this.speaker.queued;
    const speaking = this.speaker.speaking;
    if (!speaking && queued === 0) return '现在没在念、队列也是空的，不用停。';
    this.hush('模型要求先停一下');
    return `已停：${speaking ? '正在念的那一块中断了' : '本来没在念'}，队列里的 ${queued} 块丢掉了。后面新说的话照常念。`;
  }

  private syncSpeaker(): void {
    this.speaker.setOptions({
      gapMs: gapOf(this.opts.cfg),
      verbose: verboseOf(this.opts.cfg),
    });
  }

  private async preview(raw: unknown): Promise<Record<string, unknown>> {
    this.syncSpeaker();
    const arg = typeof raw === 'string' ? { text: raw } : ((raw ?? {}) as Record<string, unknown>);
    const current = this.style;
    const text = typeof arg.text === 'string' && arg.text.trim()
      ? arg.text.trim().slice(0, 120)
      : '你好，这是现在的音色和语速——听得清楚吗？';
    const style: SpeechStyle = {
      voice: shortName(arg.voice) ?? current.voice,
      rate: prosody(arg.rate, /^[+-]?\d{1,3}%$/) ?? current.rate,
    };
    const result = await this.speaker.audition(text, style);
    const label = `${style.voice} ${style.rate}`;
    if (result.ok) this.log(`试听 ${label}：可用（合成 ${result.synthMs ?? 0}ms，共 ${result.ms}ms）`);
    else this.log(`试听 ${label}：失败 —— ${result.error ?? '原因不明'}`);
    return {
      ...result,
      ...(result.ok ? {} : { error: explainTtsError(result.error ?? ''), detail: result.error ?? '' }),
      voice: style.voice,
      voiceName: voiceLabel(style.voice),
      rate: style.rate,
      text,
    };
  }

  /* ---------- 流 ---------- */

  private onStreamEvent(event: StreamEvent): void {
    if (this.opts.cfg.enabled === false) return;
    const ev = event as unknown as StreamLike;
    switch (ev.type) {
      case 'response.output_item.added': {
        const item = ev.item;
        if (!item || item.type !== 'function_call') return;
        const name = item.name ?? '';
        if (name === QUIET_TOOL) {
          this.hush('模型要求安静');
          return;
        }
        if (EXTERNAL_REPLY_TOOLS.has(name)) {
          this.turnUsedExternalReplyTool = true;
          return;
        }
        if (name === SAY_TOOL) {
          this.responseHadVoice = true;
          this.turnUsedSpeechTool = true;
          if (readSayOf(this.opts.cfg)) this.open(ev.output_index ?? 0, 'say', name);
          return;
        }
        if (name === ASK_TOOL) {
          this.responseHadVoice = true;
          this.turnUsedSpeechTool = true;
          if (readAskOf(this.opts.cfg)) this.open(ev.output_index ?? 0, 'ask', name);
          return;
        }
        return;
      }
      case 'response.function_call_arguments.delta': {
        const stream = this.streams.get(ev.output_index ?? 0);
        if (!stream || !ev.delta) return;
        const text = stream.field.feed(ev.delta);
        if (text) this.feed(stream, text);
        return;
      }
      case 'response.function_call_arguments.done':
      case 'response.output_item.done': {
        const stream = this.streams.get(ev.output_index ?? 0);
        if (stream) this.finish(stream, ev.arguments ?? ev.item?.arguments);
        return;
      }
      case 'response.completed': {
        this.finishAll();
        if (!this.responseHadVoice && !this.turnUsedSpeechTool && !this.turnUsedExternalReplyTool && readSayOf(this.opts.cfg)) {
          const text = assistantText(ev);
          if (text) {
            const respId = (ev as { response?: { id?: string } }).response?.id;
            const generationId = respId || this.activeGenerationId || this.nextGenerationId();
            const stream: CallStream = {
              index: -1,
              kind: 'say',
              tool: 'assistant',
              generationId,
              field: new JsonStringField('script'),
              filter: new MarkerFilter(),
              chunker: new SentenceChunker(this.limits),
              budget: new StreamSpokenBudget(sanitizerConfigOf(this.opts.cfg)),
              chunks: 0,
              nextRewriteChunkIndex: 0,
              rewrittenTextCursor: 0,
              startedAt: Date.now(),
              pendingSpans: [],
              finished: false,
            };
            this.registerStream(stream);
            this.feed(stream, text);
            this.finish(stream);
          }
        } else if (!this.responseHadVoice && (this.turnUsedSpeechTool || this.turnUsedExternalReplyTool)) {
          const text = assistantText(ev);
          if (text) {
            this.log(this.turnUsedExternalReplyTool
              ? '本回合已调用外部渠道回复工具（wechat_send/wechat_send_voice），跳过桌面纯文本语音播报'
              : '本回合已调用 pet_say/pet_ask，按兜底收口规则跳过纯文本语音播报');
          }
        }
        this.responseHadVoice = false;
        this.activeGenerationId = null;
        return;
      }
      case 'response.failed':
      case 'error':
        this.responseHadVoice = false;
        this.activeGenerationId = null;
        this.syncBridge().activeGenerationId = null;
        this.hush('这一轮出错');
        return;
      case 'response.created': {
        this.responseHadVoice = false;
        this.turnMoodContext = { hasPositive: false };
        const respId = (ev as { response?: { id?: string } }).response?.id;
        this.activeGenerationId = respId || this.nextGenerationId();
        this.syncBridge().activeGenerationId = this.activeGenerationId;
        if (!this.batchStart) this.batchStart = Date.now();
        if (!this.highMemoryState().paused) {
          this.syncSpeaker();
          this.speaker.warmup?.('response.created');
        }
        return;
      }
      default:
        return;
    }
  }

  private registerStream(stream: CallStream): void {
    this.streams.set(stream.index, stream);
    const pos = this.orderedStreams.findIndex((s) => s.index > stream.index);
    if (pos < 0) this.orderedStreams.push(stream);
    else this.orderedStreams.splice(pos, 0, stream);
  }

  private open(index: number, kind: 'say' | 'ask', tool: string): void {
    this.hushMicroReaction('main-stream-opened');
    if (!this.batchStart) this.batchStart = Date.now();
    const generationId = this.activeGenerationId || this.nextGenerationId();
    const stream: CallStream = {
      index,
      kind,
      tool,
      generationId,
      field: new JsonStringField(kind === 'ask' ? 'question' : 'script'),
      filter: new MarkerFilter(),
      chunker: new SentenceChunker(this.limits),
      budget: new StreamSpokenBudget(sanitizerConfigOf(this.opts.cfg)),
      chunks: 0,
      nextRewriteChunkIndex: 0,
      rewrittenTextCursor: 0,
      startedAt: Date.now(),
      pendingSpans: [],
      finished: false,
    };
    this.registerStream(stream);
    this.log(`${tool} 开始生成（第 ${index} 条调用，gen=${generationId}）`);
  }

  /** 增量清过标记、切过句，进入按 output_index 升序的权威提交队列（严禁半路 hush()）。 */
  private feed(stream: CallStream, text: string): void {
    const cleaned = stream.filter.push(text);
    if (!cleaned) return;
    for (const span of stream.chunker.pushSpans(cleaned)) {
      const state = stream.filter.stateForSpan(span.textStart, span.textEnd);
      stream.pendingSpans.push({ span, mood: state.mood, tone: state.tone });
    }
    this.drainOrderedStreams();
  }

  /** 一条调用写完了：把尾巴上不够长的字也按序入队，并交由队首出队时统一裁决流尾兜底。 */
  private finish(stream: CallStream, _rawArgs?: string): void {
    if (stream.finished) return;
    this.streams.delete(stream.index);
    const tail = stream.filter.flush();
    if (tail) {
      for (const span of stream.chunker.pushSpans(tail)) {
        const state = stream.filter.stateForSpan(span.textStart, span.textEnd);
        stream.pendingSpans.push({ span, mood: state.mood, tone: state.tone });
      }
    }
    for (const span of stream.chunker.flushSpans()) {
      const state = stream.filter.stateForSpan(span.textStart, span.textEnd);
      stream.pendingSpans.push({ span, mood: state.mood, tone: state.tone });
    }
    stream.finishMood = stream.filter.mood;
    stream.finishTone = stream.filter.tone;
    stream.finished = true;
    this.drainOrderedStreams();
  }

  /** 严格按 output_index 升序释放切块：队首可实时流式入队，后续调用必须等前序全部完结后才释放与裁决流尾兜底。 */
  private drainOrderedStreams(): void {
    const rewriter = rewriteChunksOf(this.opts.cfg) ? this.resolveChunkRewriter() : undefined;
    while (this.orderedStreams.length > 0) {
      const head = this.orderedStreams[0]!;
      const activeRewriter = (head.tool !== ASK_TOOL && head.kind !== 'ask') ? rewriter : undefined;
      if (!activeRewriter) {
        while (head.pendingSpans.length > 0) {
          const next = head.pendingSpans.shift()!;
          this.speak(head, next.span, next.mood, next.tone);
        }
        if (!head.finished) break;
        if (!head.finalized) {
          head.finalized = true;
          // 纯技术回复流尾兜底：仅当队首所有 pendingSpans 均完成清洗记账且 chunks === 0 时触发
          const fallback = head.budget.finishFallback();
          if (fallback && head.chunks === 0) {
            this.emitFallback(head, fallback, head.finishMood, head.finishTone);
          }
          const ms = Date.now() - head.startedAt;
          this.log(`${head.tool} 写完（${ms}ms，共 ${head.chunks} 块，gen=${head.generationId}）`);
        }
        this.orderedStreams.shift();
        continue;
      }

      const rewriteStream = head.rewriteStream ?? this.getOrCreateRewriteStream(head.generationId, head.index);
      head.rewriteStream = rewriteStream;
      const epoch = this.rewriteEpoch;
      const signal = this.turnAbort.signal;
      const timeoutMs = rewriteTimeoutMsOf(this.opts.cfg);

      while (head.pendingSpans.length > 0) {
        const next = head.pendingSpans.shift()!;
        const chunkIndex = head.nextRewriteChunkIndex++;
        const rawChunk = next.span.text;
        const bypassReason = shouldBypassChunkRewrite(rawChunk);
        const effectiveTimeoutMs = chunkIndex === 0 ? timeoutMs : Math.max(timeoutMs, 3200);
        const chunkRecord: VoiceSyncChunkRecord = {
          chunkIndex,
          rawChunk,
          promise: Promise.resolve(rawChunk),
        };
        // 改写先于 v2.2 截断：即使后续块触发 140 字静默截断，仍为屏幕气泡产出同源改写文本；单并发串行避免压垮本地模型
        const chunkPromise = bypassReason || rewriteStream.frozen
          ? Promise.resolve(rawChunk)
          : new Promise<string>((resolve) => {
              this.rewriteChain = this.rewriteChain
                .then(async () => {
                  if (epoch !== this.rewriteEpoch || signal.aborted || rewriteStream.frozen || rewriteStream.abortController.signal.aborted) {
                    resolve(rawChunk);
                    return;
                  }
                  const combined = new AbortController();
                  const onAbort = () => combined.abort();
                  signal.addEventListener('abort', onAbort, { once: true });
                  rewriteStream.abortController.signal.addEventListener('abort', onAbort, { once: true });
                  try {
                    const res = await activeRewriter({
                      rawChunk,
                      generationId: head.generationId,
                      outputIndex: head.index,
                      chunkIndex,
                      timeoutMs: effectiveTimeoutMs,
                      signal: combined.signal,
                    });
                    resolve(typeof res?.text === 'string' && res.text.trim() ? res.text : rawChunk);
                  } catch {
                    resolve(rawChunk);
                  } finally {
                    signal.removeEventListener('abort', onAbort);
                    rewriteStream.abortController.signal.removeEventListener('abort', onAbort);
                  }
                })
                .catch(() => {
                  resolve(rawChunk);
                });
            });
        chunkRecord.promise = chunkPromise.then((resolved) => {
          chunkRecord.resolvedText = resolved;
          return resolved;
        });
        rewriteStream.chunks.push(chunkRecord);

        this.ttsChain = this.ttsChain
          .then(async () => {
            const rewrittenText = await chunkRecord.promise;
            if (epoch !== this.rewriteEpoch || signal.aborted) return;
            const bubbleText = rewrittenText.trim();
            const bubbleVisibleLen = bubbleText
              .split(/\r?\n+/)
              .map((line) => line.trim())
              .filter(Boolean)
              .join('').length;
            const voiceText = bypassReason ? rewrittenText : restoreSpokenPunctuation(rewrittenText);
            const textStart = head.rewrittenTextCursor;
            const textEnd = textStart + bubbleVisibleLen;
            head.rewrittenTextCursor = textEnd;
            this.speak(head, { text: voiceText, textStart, textEnd }, next.mood, next.tone, bubbleText);
          })
          .catch(() => undefined);
      }
      if (!head.finished) break;
      if (!head.finalized) {
        head.finalized = true;
        rewriteStream.markFinished();
        this.ttsChain = this.ttsChain
          .then(() => {
            if (epoch !== this.rewriteEpoch || signal.aborted) return;
            const fallback = head.budget.finishFallback();
            if (fallback && head.chunks === 0) {
              this.emitFallback(head, fallback, head.finishMood, head.finishTone);
            }
            const ms = Date.now() - head.startedAt;
            this.log(`${head.tool} 写完（${ms}ms，共 ${head.chunks} 块，gen=${head.generationId}）`);
          })
          .catch(() => undefined);
      }
      this.orderedStreams.shift();
    }
  }

  private finishAll(): void {
    const remaining = [...this.streams.values()].sort((a, b) => a.index - b.index);
    for (const stream of remaining) this.finish(stream);
    this.drainOrderedStreams();
  }

  private buildEmotionStyleWithMeta(text: string, mood?: string, tone?: string): { style: SpeechStyle; resolved: ReturnType<typeof resolveVoiceEmotion> } {
    const base = this.style;
    const normalizedMood = (mood ?? '').trim().toLowerCase();
    if (
      normalizedMood === 'happy'
      || normalizedMood === 'excited'
      || normalizedMood === 'love'
      || normalizedMood === 'proud'
      || normalizedMood === 'grateful'
      || normalizedMood === 'smug'
      || normalizedMood === 'wink'
    ) {
      this.turnMoodContext.hasPositive = true;
    }
    let baselineMood = this.baselineMoodProvider?.() ?? this.opts.baselineMood?.() ?? null;
    const isNeutralOrThinking = !normalizedMood || normalizedMood === 'neutral' || normalizedMood === 'thinking' || normalizedMood === 'confused';
    if (this.turnMoodContext.hasPositive && isNeutralOrThinking && baselineMood && ['angry', 'furious', 'wronged', 'hurt', 'disgusted', 'sad', 'afraid', 'lonely', 'jealous', 'upset'].includes(baselineMood.mood)) {
      baselineMood = null;
    }
    const resolved = resolveVoiceEmotion({ tone, mood, text, baselineMood });
    const rate = resolved.speedDelta !== 0 ? applySpeedDelta(base.rate, resolved.speedDelta) : base.rate;
    const style: SpeechStyle = {
      ...base,
      rate,
      ...(mood ? { emotion: mood } : {}),
      ...(resolved.instruct ? { instruct: resolved.instruct } : {}),
      ...(resolved.strongEmotion ? { strongEmotion: true } : {}),
      ...(resolved.samplingProfile === 'warm' || resolved.samplingProfile === 'high'
        ? { emotionIntensity: resolved.samplingProfile }
        : {}),
    };
    return { style, resolved };
  }

  private formatEmotionGateFields(style: SpeechStyle, resolved: ReturnType<typeof resolveVoiceEmotion>, mood?: string): string {
    const instructPreview = resolved.instruct ? resolved.instruct.replace(/\s+/g, ' ').trim().slice(0, 32) : 'none';
    return `emotionSource=${resolved.source} mood=${mood || 'none'} speed=${speedOf(style.rate)} intensity=${resolved.samplingProfile} instruct=${instructPreview}`;
  }

  private emitFallback(stream: CallStream, fallbackText: string, mood?: string, tone?: string): void {
    const mem = this.highMemoryState();
    if (mem.paused) {
      this.noteHighMemorySkip(mem.usedPercent, mem.threshold);
      this.syncBridge().markSkipped({
        generationId: stream.generationId,
        contentOrdinal: stream.index,
        segmentOrdinal: stream.chunks,
        reason: 'high-memory-paused',
        textStart: 0,
        wholeCallSilent: stream.chunks === 0,
      });
      return;
    }
    stream.chunks++;
    const segmentId = `${stream.generationId}#${stream.index}:${stream.chunks}`;
    this.syncSpeaker();
    const { style, resolved } = this.buildEmotionStyleWithMeta(fallbackText, mood, tone);
    this.log(
      `[tts-gate] seg=${segmentId} shouldSpeak=true origLen=0 spokenLen=${fallbackText.length} truncated=false streamTotal=${fallbackText.length} stripped=[pure_technical_fallback] ${this.formatEmotionGateFields(style, resolved, mood)}`,
    );
    const trace: Record<string, unknown> = {
      generationId: stream.generationId,
      contentOrdinal: stream.index,
      segmentOrdinal: stream.chunks,
      segmentId,
      textStart: 0,
      textEnd: 0,
      fallback: true,
    };
    this.speaker.say(fallbackText, style, trace);
  }

  private speak(stream: CallStream, span: ChunkSpan, mood?: string, tone?: string, previewText?: string): void {
    const mem = this.highMemoryState();
    if (mem.paused) {
      this.noteHighMemorySkip(mem.usedPercent, mem.threshold);
      this.syncBridge().markSkipped({
        generationId: stream.generationId,
        contentOrdinal: stream.index,
        segmentOrdinal: stream.chunks,
        reason: 'high-memory-paused',
        textStart: span.textStart,
        wholeCallSilent: stream.chunks === 0,
      });
      return;
    }
    const sanCfg = sanitizerConfigOf(this.opts.cfg);
    stream.budget.observeRawChunk(span.text);
    const extracted = extractSpeakable(span.text, span.textStart, sanCfg);
    stream.budget.recordStripped(extracted.strippedCategories);
    this.turnBudget.recordStripped(extracted.strippedCategories);

    if (!extracted.shouldSpeak || !extracted.spoken) {
      const segPreview = `${stream.generationId}#${stream.index}:${stream.chunks}`;
      this.log(
        `[tts-gate] seg=${segPreview} shouldSpeak=false origLen=${span.text.length} spokenLen=0 truncated=${stream.budget.isTruncated} reminded=false streamTotal=${stream.budget.totalSpokenChars} turnTotal=${this.turnBudget.totalSpokenChars} stripped=[${extracted.strippedCategories.join(',')}]`,
      );
      this.syncBridge().markSkipped({
        generationId: stream.generationId,
        contentOrdinal: stream.index,
        segmentOrdinal: stream.chunks,
        reason: extracted.skipReason || 'sanitizer-skipped',
        textStart: span.textStart,
        wholeCallSilent: stream.chunks === 0,
      });
      return;
    }

    const nowMs = Date.now();
    const isAsk = stream.tool === ASK_TOOL || stream.kind === 'ask';
    const streamDecision = stream.budget.consume(extracted.spoken, {
      strippedCategories: extracted.strippedCategories,
      cooldown: this.reminderCooldown,
      nowMs,
    });
    const { decision, askGuaranteed } = consumeTurnBudgetWithAskGuarantee(
      this.turnBudget,
      streamDecision,
      isAsk,
      {
        strippedCategories: extracted.strippedCategories,
        cooldown: this.reminderCooldown,
        nowMs,
      },
    );
    const reminded = Boolean(decision.reminded || streamDecision.reminded);
    const nextOrdinal = stream.chunks + (decision.allowed ? 1 : 0);
    const segmentId = `${stream.generationId}#${stream.index}:${nextOrdinal}`;

    if (!decision.allowed || !decision.text) {
      this.log(
        `[tts-gate] seg=${segmentId} shouldSpeak=false origLen=${span.text.length} spokenLen=0 truncated=${decision.truncated} reminded=${reminded} streamTotal=${streamDecision.streamTotal} turnTotal=${this.turnBudget.totalSpokenChars}${stream.budget.isStructuredReport ? ' structuredReport=true' : ''}${askGuaranteed ? ' askGuaranteed=true' : ''} stripped=[${extracted.strippedCategories.join(',')}]`,
      );
      this.syncBridge().markSkipped({
        generationId: stream.generationId,
        contentOrdinal: stream.index,
        segmentOrdinal: nextOrdinal,
        reason: this.turnBudget.isTruncated ? 'turn-budget-truncated' : 'budget-truncated',
        textStart: span.textStart,
        wholeCallSilent: stream.chunks === 0,
      });
      return;
    }

    const said = decision.text;
    const activeMood = mood;
    this.syncSpeaker();
    const { style, resolved } = this.buildEmotionStyleWithMeta(said, activeMood, tone);
    this.log(
      `[tts-gate] seg=${segmentId} shouldSpeak=true origLen=${span.text.length} spokenLen=${said.length} truncated=${decision.truncated} reminded=${reminded} streamTotal=${streamDecision.streamTotal} turnTotal=${this.turnBudget.totalSpokenChars}${stream.budget.isStructuredReport ? ' structuredReport=true' : ''}${askGuaranteed ? ' askGuaranteed=true' : ''} stripped=[${extracted.strippedCategories.join(',')}] ${this.formatEmotionGateFields(style, resolved, activeMood)}`,
    );

    stream.chunks++;
    const ms = this.batchStart ? Date.now() - this.batchStart : 0;
    if (stream.chunks === 1) this.log(`切出第 1 块（${said.length} 字，开写后 ${ms}ms，seg=${segmentId}）：${brief(said)}`);
    else if (verboseOf(this.opts.cfg)) this.log(`切出第 ${stream.chunks} 块（${said.length} 字，开写后 ${ms}ms，seg=${segmentId}）`);
    const trace: Record<string, unknown> = {
      generationId: stream.generationId,
      contentOrdinal: stream.index,
      segmentOrdinal: stream.chunks,
      segmentId,
      textStart: span.textStart,
      textEnd: span.textEnd,
      ...(extracted.skippedSpans.length ? { skippedSpans: extracted.skippedSpans } : {}),
      ...(extracted.hasSemanticReplacement ? { hasSemanticReplacement: true } : {}),
    };
    this.speaker.say(said, style, trace);
    const bridge = this.syncBridge();
    if (stream.chunks === 1) {
      const callKey = `${stream.generationId}:${stream.index}`;
      for (let idx = bridge.skippedSegments.length - 1; idx >= 0; idx--) {
        const seg = bridge.skippedSegments[idx];
        if (seg && seg.key === callKey && seg.wholeCallSilent) {
          bridge.skippedSegments.splice(idx, 1);
        }
      }
    }
    if (decision.truncated || streamDecision.truncated) {
      bridge.markSkipped({
        generationId: stream.generationId,
        contentOrdinal: stream.index,
        segmentOrdinal: stream.chunks,
        reason: this.turnBudget.isTruncated ? 'turn-budget-truncated' : 'budget-truncated',
        textStart: span.textEnd,
        wholeCallSilent: false,
      });
    }
    bridge.recentJobs.push({
      generationId: stream.generationId,
      outputIndex: stream.index,
      contentOrdinal: stream.index,
      segmentOrdinal: stream.chunks,
      segmentId,
      jobId: trace.jobId ?? null,
      textStart: span.textStart,
      textEnd: span.textEnd,
      spokenLen: said.length,
      enqueuedAt: Date.now(),
    });
    if (bridge.recentJobs.length > 128) bridge.recentJobs.shift();
    if (stream.tool === SAY_TOOL && stream.chunks === 1 && typeof bridge.onEarlySpeakChunk === 'function') {
      try {
        bridge.onEarlySpeakChunk({
          generationId: stream.generationId,
          outputIndex: stream.index,
          tool: 'pet_say',
          segmentOrdinal: stream.chunks,
          segmentId,
          text: previewText || said,
          ...(activeMood ? { mood: activeMood } : {}),
          textStart: span.textStart,
          textEnd: span.textEnd,
        });
      } catch {
        /* never block TTS delivery */
      }
    }
  }

  /**
   * 实时情绪触摸微语音通道：与主回复流完全隔离（独立 touch-<uuid> generationId），
   * 仅在空闲、未静音且未触发高内存保护时发声；不消耗 turnBudget，不覆盖 activeGenerationId。
   */
  speakMicroReaction(input: {
    text: string;
    mood?: string;
    instruct?: string;
    speedDelta?: number;
    samplingProfile?: 'default' | 'warm' | 'high';
    generationId?: string;
  }): { ok: boolean; generationId: string | null; reason?: string } {
    if (this.opts.cfg.enabled === false || !this.host) {
      return { ok: false, generationId: null, reason: 'disabled' };
    }
    const mem = this.highMemoryState();
    if (mem.paused) {
      this.noteHighMemorySkip(mem.usedPercent, mem.threshold);
      return { ok: false, generationId: null, reason: 'high-memory-paused' };
    }
    if (this.streams.size > 0 || this.orderedStreams.length > 0 || (this.speaker.speaking && !this.activeMicroGenerationId)) {
      return { ok: false, generationId: null, reason: 'busy' };
    }
    const text = input.text.trim();
    if (!text) return { ok: false, generationId: null, reason: 'empty' };

    if (this.activeMicroGenerationId) {
      this.speaker.hush('touch-replaced');
      this.activeMicroGenerationId = null;
    }
    const generationId = input.generationId || `touch-${randomUUID().slice(0, 8)}`;
    this.activeMicroGenerationId = generationId;
    this.syncSpeaker();
    const base = this.style;
    const rate = input.speedDelta ? applySpeedDelta(base.rate, input.speedDelta) : base.rate;
    const safeSampling = guardShortSampling(input.samplingProfile ?? 'default', text);
    const style: SpeechStyle = {
      ...base,
      rate,
      ...(input.mood ? { emotion: input.mood } : {}),
      ...(input.instruct ? { instruct: input.instruct } : {}),
      ...(safeSampling === 'warm' || safeSampling === 'high'
        ? { emotionIntensity: safeSampling }
        : {}),
    };
    const segmentId = `${generationId}#0:1`;
    const trace: Record<string, unknown> = {
      generationId,
      contentOrdinal: 0,
      segmentOrdinal: 1,
      segmentId,
      textStart: 0,
      textEnd: text.length,
      microReaction: true,
      prebufferChunks: 2,
    };
    this.speaker.say(text, style, trace);
    this.log(`[touch-voice] gen=${generationId} mood=${input.mood || 'none'} text=${brief(text)}`);
    return { ok: true, generationId };
  }

  /** 中断正在播报的实时触摸微语音（不影响主回复流）。 */
  hushMicroReaction(reason = 'touch-hush'): void {
    if (!this.activeMicroGenerationId) return;
    this.activeMicroGenerationId = null;
    if (this.streams.size === 0 && this.orderedStreams.length === 0) {
      this.speaker.hush(reason);
    }
  }

  private hush(reason: string): void {
    const hadWork = this.speaker.speaking || this.speaker.queued > 0;
    this.rewriteEpoch++;
    this.turnMoodContext = { hasPositive: false };
    this.activeMicroGenerationId = null;
    this.turnAbort.abort(reason);
    this.turnAbort = new AbortController();
    for (const s of this.streams.values()) s.rewriteStream?.markFinished();
    for (const s of this.orderedStreams) s.rewriteStream?.markFinished();
    this.streams.clear();
    this.orderedStreams.length = 0;
    this.turnBudget.reset(sanitizerConfigOf(this.opts.cfg));
    this.syncBridge().pruneRewrittenStreams();
    this.speaker.hush(reason);
    if (hadWork) this.log(`清空队列（${reason}）`);
  }
}

function applySpeedDelta(baseRate: string, speedDelta: number): string {
  const base = speedOf(baseRate);
  const clamped = Math.min(1.16, Math.max(0.96, Math.round((base + speedDelta) * 1000) / 1000));
  const pct = Math.round((clamped - 1) * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}


function assistantText(event: unknown): string {
  const response = (event as { response?: { output?: Array<{ type?: string; role?: string; content?: Array<{ type?: string; text?: string }> }> } }).response;
  if (!response?.output) return '';
  return response.output
    .filter((item) => item.type === 'message' && item.role === 'assistant')
    .flatMap((item) => (item.content ?? []).filter((part) => part.type === 'output_text' && typeof part.text === 'string').map((part) => part.text as string))
    .join('\n')
    .trim();
}

function explainTtsError(raw: string): string {
  if (!raw) return '合成失败，原因不明';
  if (/ECONNREFUSED|fetch failed|unable to connect/i.test(raw)) {
    return '连不上本地 MLX 语音服务（127.0.0.1:9882），请确认 MLX TTS worker 正在运行。';
  }
  if (/timed out|ETIMEDOUT|ECONNRESET|socket hang up|abort/i.test(raw)) {
    return '本地 MLX 语音服务响应超时，请稍后重试。';
  }
  return raw;
}

function shortName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === 'n1t2' || /^[A-Za-z]{2,3}-[A-Za-z0-9-]{2,40}$/.test(trimmed)) return trimmed;
  return null;
}

function prosody(value: unknown, pattern: RegExp): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return pattern.test(trimmed) ? trimmed : null;
}

function brief(text: string): string {
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function onOff(value: boolean): string {
  return value ? '开' : '关';
}

function voiceGroupsBrief(): string {
  const groups: Array<[string, string]> = [
    ['中文', 'zh-CN'],
    ['粤语', 'zh-HK'],
    ['台湾', 'zh-TW'],
    ['英语', 'en'],
    ['日语', 'ja'],
    ['韩语', 'ko'],
  ];
  const parts = groups.map(([label, prefix]) => {
    const names = VOICE_OPTIONS.filter((v) => v.locale.startsWith(prefix)).map(nameOf);
    return names.length ? `${label}：${names.join('、')}` : '';
  }).filter(Boolean);
  return `${parts.join('；')}。给名字或 ShortName 都行。`;
}
