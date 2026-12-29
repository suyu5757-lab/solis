/**
 * 流式语音门禁状态机（StreamingTtsGuard）、按句切块器（GuardedSentenceChunker）、
 * 剧本标记过滤器（MarkerFilter）与跨句字数熔断预算器（StreamSpokenBudget）。
 *
 * 解决现有 `SentenceChunker` 的两大流式漏网漏洞：
 * 1. 在 `IN_CODE_FENCE` / `IN_TABLE` 状态下，屏蔽 `\n` / `\r` 触发 `HARD_ENDS`，并抑制 `firstImmediate`
 *    提前吐出代码块首行或表格表头；
 * 2. 在 `IN_URL_OR_PATH` 状态下，屏蔽 `:` / `：` 触发 `SOFT_ENDS`，避免 `https://...` 或 macOS 路径被拦腰切碎。
 *
 * 同时提供 `StreamSpokenBudget`，在整条回复流中平滑执行跨句累计字数熔断（废除半路 `hush()` 掐断），
 * 并在 `CallStream.finish()` 处精确判定纯技术回复流尾兜底。
 */
import type { SpeechSanitizerConfig, StrippedCategory } from './speech-sanitizer.ts';
import { DEFAULT_SPEECH_SANITIZER_CONFIG, detectStructuredReportSignal } from './speech-sanitizer.ts';
import {
  TONE_MARKER_MAX,
  isEmotionMood,
  isToneMarkerText,
  parseToneMarker,
} from './voice-emotion.ts';

export type GuardState =
  | 'NORMAL'
  | 'IN_CODE_FENCE'
  | 'IN_TABLE'
  | 'IN_INLINE_CODE'
  | 'IN_URL_OR_PATH';

const PATH_STARTERS = [
  '/Users/', '/Applications/', '/Library/', '/var/', '/tmp/', '/opt/', '/etc/',
  '/System/', '/Volumes/', '/private/', '~/', './', '../',
];

const CJK_PUNCT = /[，。！？、；：（）【】「」『』《》“”‘’]/;
const SENTENCE_END_PUNCT = /[。！？!?；;]/;

export interface BufferGuardMap {
  /** 与 buffer 等长，记录每个字符位置所处的语法状态 */
  states: GuardState[];
  /** 扫描结束后的当前状态（供 chunker 判断是否处于未闭合代码块/表格中） */
  endState: GuardState;
}

/**
 * 无状态/可重扫的流式语法守卫：对给定缓冲区逐字符线性扫描，标记每个位置的语法状态。
 * 供 `GuardedSentenceChunker` 在 `sentenceEnds()`、`softCut()` 与 `findCut()` 处查询。
 */
export class StreamingTtsGuard {
  /** 跨切块保留的围栏代码块开启状态 */
  private persistentFenceOpen = false;

  reset(): void {
    this.persistentFenceOpen = false;
  }

  /** 当 chunker 消费掉前缀 `consumed` 后，同步推进持久化围栏状态。 */
  advanceConsumed(consumed: string): void {
    const { endState } = this.scan(consumed);
    this.persistentFenceOpen = endState === 'IN_CODE_FENCE';
  }

  /** 对当前 buffer 做一次 O(N) 线性扫描，返回每个下标对应的 GuardState。 */
  scan(buf: string): BufferGuardMap {
    const n = buf.length;
    const states: GuardState[] = new Array<GuardState>(n);
    let state: GuardState = this.persistentFenceOpen ? 'IN_CODE_FENCE' : 'NORMAL';
    let i = 0;

    while (i < n) {
      if (state === 'IN_CODE_FENCE') {
        if (buf.startsWith('```', i)) {
          let end = i + 3;
          while (end < n && buf[end] === '`') end++;
          for (let k = i; k < end; k++) states[k] = 'IN_CODE_FENCE';
          i = end;
          state = 'NORMAL';
          continue;
        }
        states[i] = 'IN_CODE_FENCE';
        i++;
        continue;
      }

      if (state === 'IN_INLINE_CODE') {
        states[i] = 'IN_INLINE_CODE';
        if (buf[i] === '`' || buf[i] === '\n') {
          state = 'NORMAL';
        }
        i++;
        continue;
      }

      if (state === 'IN_TABLE') {
        const ch = buf[i]!;
        states[i] = 'IN_TABLE';
        if (ch === '\n') {
          let next = i + 1;
          while (next < n && (buf[next] === ' ' || buf[next] === '\t')) next++;
          if (next >= n) {
            i++;
            continue;
          }
          const nextNl = buf.indexOf('\n', next);
          const nextLine = (nextNl < 0 ? buf.slice(next) : buf.slice(next, nextNl)).trim();
          const stillTable = nextLine.startsWith('|') || /^\|?\s*:?-{2,}:?\s*\|/.test(nextLine);
          if (!stillTable) {
            state = 'NORMAL';
          }
        }
        i++;
        continue;
      }

      if (state === 'IN_URL_OR_PATH') {
        const ch = buf[i]!;
        if (ch === '\n' || ch === '\r' || CJK_PUNCT.test(ch)) {
          state = 'NORMAL';
          states[i] = 'NORMAL';
          i++;
          continue;
        }
        if (ch === ' ') {
          let probe = i + 1;
          while (probe < n && buf[probe] === ' ') probe++;
          let sawSlash = false;
          while (probe < n) {
            const pc = buf[probe]!;
            if (pc === '\n' || pc === '\r' || CJK_PUNCT.test(pc) || /\s/.test(pc)) break;
            if (pc === '/' || pc === '\\') {
              sawSlash = true;
              break;
            }
            probe++;
          }
          if (!sawSlash) {
            state = 'NORMAL';
            states[i] = 'NORMAL';
            i++;
            continue;
          }
        }
        states[i] = 'IN_URL_OR_PATH';
        i++;
        continue;
      }

      // NORMAL state
      if (buf.startsWith('```', i)) {
        let end = i + 3;
        while (end < n && buf[end] === '`') end++;
        for (let k = i; k < end; k++) states[k] = 'IN_CODE_FENCE';
        i = end;
        state = 'IN_CODE_FENCE';
        continue;
      }

      const atLineStart = i === 0 || buf[i - 1] === '\n';
      if (atLineStart) {
        let probe = i;
        while (probe < n && (buf[probe] === ' ' || buf[probe] === '\t')) probe++;
        if (probe < n && buf[probe] === '|') {
          state = 'IN_TABLE';
          states[i] = 'IN_TABLE';
          i++;
          continue;
        }
      }

      if (buf[i] === '`') {
        state = 'IN_INLINE_CODE';
        states[i] = 'IN_INLINE_CODE';
        i++;
        continue;
      }

      if (
        buf.startsWith('http://', i) ||
        buf.startsWith('https://', i) ||
        buf.startsWith('localhost:', i) ||
        PATH_STARTERS.some((p) => buf.startsWith(p, i)) ||
        (i + 2 < n && /[A-Za-z]/.test(buf[i]!) && buf[i + 1] === ':' && buf[i + 2] === '\\')
      ) {
        state = 'IN_URL_OR_PATH';
        states[i] = 'IN_URL_OR_PATH';
        i++;
        continue;
      }

      if (buf[i] === ':' || buf[i] === '：') {
        let probe = i + 1;
        while (probe < n && buf[probe] === ' ') probe++;
        if (
          probe < n &&
          (buf.startsWith('http://', probe) ||
            buf.startsWith('https://', probe) ||
            buf.startsWith('localhost:', probe) ||
            PATH_STARTERS.some((p) => buf.startsWith(p, probe)))
        ) {
          states[i] = 'IN_URL_OR_PATH';
          i++;
          continue;
        }
      }

      states[i] = 'NORMAL';
      i++;
    }

    return { states, endState: state };
  }

  canHardEndAt(map: BufferGuardMap, _buf: string, index: number): boolean {
    const st = map.states[index] ?? 'NORMAL';
    return st === 'NORMAL';
  }

  canSoftEndAt(map: BufferGuardMap, _buf: string, index: number): boolean {
    const st = map.states[index] ?? 'NORMAL';
    return st === 'NORMAL';
  }

  isNonSpeechSegment(map: BufferGuardMap, start: number, end: number): boolean {
    for (let i = start; i < end && i < map.states.length; i++) {
      if (map.states[i] === 'NORMAL') return false;
    }
    return end > start;
  }
}

export interface ReminderCooldownState {
  turnIndex: number;
  lastReminderTurn: number;
  lastReminderAtMs: number;
  lastReminderText: string;
}

export function createReminderCooldownState(): ReminderCooldownState {
  return {
    turnIndex: 0,
    lastReminderTurn: -1,
    lastReminderAtMs: -1,
    lastReminderText: '',
  };
}

export interface BudgetConsumeOptions {
  /** 本块或本轮剥离的技术类别（含 code_block / table / url / file_path 时满足条件 B） */
  strippedCategories?: readonly StrippedCategory[];
  /** 跨轮冷却状态（由 StreamVoiceWorld 持久维护，不随 idle 清零） */
  cooldown?: ReminderCooldownState;
  /** 当前时间戳（ms），默认 Date.now() */
  nowMs?: number;
  /** 距上次发声超过该静默时长（ms）自动重置 TurnSpokenBudget，默认 60000（设 0 关闭） */
  silenceResetMs?: number;
  /** 随机数函数，默认 Math.random */
  rng?: () => number;
  /** 跳过/静默回调 */
  onSkipped?: (reason: string) => void;
}

export interface BudgetDecision {
  allowed: boolean;
  text: string;
  truncated: boolean;
  streamTotal: number;
  /** 本次截断是否实际拼接了口语看屏提醒 */
  reminded: boolean;
  /** 本次是否触发句尾软溢出放行 */
  softOverflowed?: boolean;
}

const TECHNICAL_FALLBACK_CATEGORIES: ReadonlySet<StrippedCategory> = new Set([
  'code_block',
  'table',
  'file_path',
  'url',
]);

function hasSubstantiveTechnicalCategory(categories: ReadonlySet<StrippedCategory>): boolean {
  for (const cat of categories) {
    if (TECHNICAL_FALLBACK_CATEGORIES.has(cat)) return true;
  }
  return false;
}

function resolveSuffixPool(cfg: SpeechSanitizerConfig): string[] {
  if (Array.isArray(cfg.truncationSuffixPool)) {
    return cfg.truncationSuffixPool.filter((s) => typeof s === 'string' && s.trim().length > 0);
  }
  if (typeof cfg.truncationSuffix === 'string' && cfg.truncationSuffix.trim().length > 0) {
    return [cfg.truncationSuffix];
  }
  return [];
}

function isReminderInCooldown(
  cooldown: ReminderCooldownState | undefined,
  cfg: SpeechSanitizerConfig,
  nowMs: number,
): boolean {
  if (!cooldown) return false;
  if (cooldown.lastReminderTurn < 0 || cooldown.lastReminderAtMs < 0) return false;
  const minTurns = Math.max(0, cfg.reminderCooldownTurns ?? 3);
  const minMs = Math.max(0, cfg.reminderCooldownMs ?? 180_000);
  const turnsElapsed = cooldown.turnIndex - cooldown.lastReminderTurn;
  const msElapsed = nowMs - cooldown.lastReminderAtMs;
  return turnsElapsed < minTurns || msElapsed < minMs;
}

function pickConversationalSuffix(
  cfg: SpeechSanitizerConfig,
  cooldown: ReminderCooldownState | undefined,
  rng: () => number,
): string {
  const pool = resolveSuffixPool(cfg);
  if (pool.length === 0) return '';
  if (pool.length === 1) return pool[0]!;
  const last = cooldown?.lastReminderText ?? '';
  const candidates = last ? pool.filter((s) => s !== last) : pool;
  const list = candidates.length > 0 ? candidates : pool;
  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : 0;
  return list[Math.floor(clamped * list.length)]!;
}

function resolveTruncationReminder(
  cfg: SpeechSanitizerConfig,
  droppedChars: number,
  strippedCategories: ReadonlySet<StrippedCategory>,
  cooldown: ReminderCooldownState | undefined,
  nowMs: number,
  rng: () => number,
): { suffix: string; reminded: boolean } {
  const minDropped = Math.max(0, cfg.reminderMinDroppedChars ?? 50);
  const condA = droppedChars >= minDropped;
  const condB = hasSubstantiveTechnicalCategory(strippedCategories);
  if (!condA && !condB) return { suffix: '', reminded: false };
  if (isReminderInCooldown(cooldown, cfg, nowMs)) return { suffix: '', reminded: false };
  const suffix = pickConversationalSuffix(cfg, cooldown, rng);
  if (!suffix) return { suffix: '', reminded: false };
  if (cooldown) {
    cooldown.lastReminderTurn = cooldown.turnIndex;
    cooldown.lastReminderAtMs = nowMs;
    cooldown.lastReminderText = suffix;
  }
  return { suffix, reminded: true };
}

function formatKeptWithOptionalSuffix(kept: string, suffix: string): string {
  const cleanKept = kept.replace(/[，,、：:；;]+$/, '');
  const hasTerminal = SENTENCE_END_PUNCT.test(cleanKept[cleanKept.length - 1] ?? '');
  if (suffix) {
    const finalSuffix = hasTerminal && suffix.startsWith('，') ? suffix.slice(1) : suffix;
    return `${cleanKept}${finalSuffix}`;
  }
  return hasTerminal ? cleanKept : `${cleanKept}。`;
}

export class StreamSpokenBudget {
  private spokenChars = 0;
  private emittedChunks = 0;
  private truncated = false;
  private structuredReport = false;
  private observedListItems = 0;
  private observedBoldSpans = 0;
  private readonly strippedCategories = new Set<StrippedCategory>();

  constructor(private readonly cfg: SpeechSanitizerConfig = DEFAULT_SPEECH_SANITIZER_CONFIG) {}

  get totalSpokenChars(): number {
    return this.spokenChars;
  }

  get chunksEmitted(): number {
    return this.emittedChunks;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }

  get isStructuredReport(): boolean {
    return this.structuredReport;
  }

  /** 在清洗剥离前观测原始切块，识别结构化报告/多条清单信号（普通长叙事不触发）。 */
  observeRawChunk(rawText: string): boolean {
    if (!rawText || this.structuredReport) return this.structuredReport;
    if (detectStructuredReportSignal(rawText)) {
      this.structuredReport = true;
      return true;
    }
    const listMatches = rawText.match(/(?:^|\n)\s*(?:\d+[.、)]|[-•*+])\s+\S/g);
    if (listMatches) this.observedListItems += listMatches.length;
    const boldMatches = rawText.match(/\*\*[^\n*]{1,40}\*\*/g);
    if (boldMatches) this.observedBoldSpans += boldMatches.length;
    if (this.observedListItems >= 2 || this.observedBoldSpans >= 2) {
      this.structuredReport = true;
    }
    return this.structuredReport;
  }

  private effectiveLimit(): number {
    const base = this.cfg.maxStreamSpokenChars;
    const reportCap = this.cfg.structuredReportMaxChars ?? 120;
    if (this.structuredReport && reportCap > 0) {
      return Math.min(base, Math.max(40, Math.min(400, reportCap)));
    }
    return base;
  }

  recordStripped(categories: readonly StrippedCategory[]): void {
    for (const c of categories) this.strippedCategories.add(c);
  }

  consume(spokenText: string, options?: BudgetConsumeOptions): BudgetDecision {
    if (options?.strippedCategories) {
      this.recordStripped(options.strippedCategories);
    }
    if (!spokenText) {
      return { allowed: false, text: '', truncated: this.truncated, streamTotal: this.spokenChars, reminded: false };
    }
    if (this.truncated) {
      options?.onSkipped?.('stream-budget-exhausted');
      return { allowed: false, text: '', truncated: true, streamTotal: this.spokenChars, reminded: false };
    }

    const limit = this.effectiveLimit();
    const softOverflow = Math.max(0, this.cfg.softOverflowChars ?? 25);
    const nextTotal = this.spokenChars + spokenText.length;

    if (nextTotal <= limit) {
      this.spokenChars = nextTotal;
      this.emittedChunks++;
      return { allowed: true, text: spokenText, truncated: false, streamTotal: this.spokenChars, reminded: false };
    }

    // 句尾软溢出宽容：超出上限不超过 softOverflowChars 时完整播完本块并封顶，不截断也不拼提示语
    if (nextTotal - limit <= softOverflow) {
      this.spokenChars = nextTotal;
      this.emittedChunks++;
      this.truncated = true;
      return {
        allowed: true,
        text: spokenText,
        truncated: true,
        streamTotal: this.spokenChars,
        reminded: false,
        softOverflowed: true,
      };
    }

    const remaining = Math.max(0, limit - this.spokenChars);
    let kept = '';
    if (remaining >= 10) {
      kept = sliceAtSentenceBoundary(spokenText, remaining);
    } else if (this.emittedChunks === 0) {
      kept = sliceAtSentenceBoundary(spokenText, limit);
    }

    this.truncated = true;
    const droppedChars = Math.max(0, spokenText.length - kept.length);
    const nowMs = options?.nowMs ?? Date.now();
    const rng = options?.rng ?? Math.random;
    const { suffix, reminded } = resolveTruncationReminder(
      this.cfg,
      droppedChars,
      this.strippedCategories,
      options?.cooldown,
      nowMs,
      rng,
    );

    if (kept) {
      const finalText = formatKeptWithOptionalSuffix(kept, suffix);
      this.spokenChars += finalText.length;
      this.emittedChunks++;
      return { allowed: true, text: finalText, truncated: true, streamTotal: this.spokenChars, reminded };
    }

    if (reminded && suffix) {
      const standaloneSuffix = suffix.replace(/^[，,、\s]+/, '');
      if (standaloneSuffix) {
        this.spokenChars += standaloneSuffix.length;
        this.emittedChunks++;
        return { allowed: true, text: standaloneSuffix, truncated: true, streamTotal: this.spokenChars, reminded: true };
      }
    }

    options?.onSkipped?.('stream-budget-exhausted');
    return { allowed: false, text: '', truncated: true, streamTotal: this.spokenChars, reminded: false };
  }

  finishFallback(): string | null {
    if (this.emittedChunks > 0) return null;
    if (!this.cfg.pureNonSpeechFallback) return null;
    if (hasSubstantiveTechnicalCategory(this.strippedCategories)) {
      return this.cfg.pureNonSpeechFallback;
    }
    return null;
  }
}

/**
 * 回合级（Turn-Level）聊天播报字数预算器：
 * 跨同一用户对话回合内的多次 `pet_say` / `pet_ask`（各自独立 `generationId`）共享总聊天预算
 * （默认 `maxTurnSpokenChars = 800`，`softOverflowChars = 25`），在完整句尾平滑收束并按条件与冷却期决定是否口语提示看屏。
 */
export const DEFAULT_TURN_SILENCE_RESET_MS = 60_000;
export const DEFAULT_ASK_GUARANTEED_MAX_CHARS = 80;

export class TurnSpokenBudget {
  private spokenChars = 0;
  private emittedChunks = 0;
  private truncated = false;
  private turnSeq = 0;
  private lastSpokenAt = 0;
  private cfg: SpeechSanitizerConfig;
  private readonly strippedCategories = new Set<StrippedCategory>();

  constructor(cfg: SpeechSanitizerConfig = DEFAULT_SPEECH_SANITIZER_CONFIG) {
    this.cfg = cfg;
  }

  get turnId(): number {
    return this.turnSeq;
  }

  get totalSpokenChars(): number {
    return this.spokenChars;
  }

  get chunksEmitted(): number {
    return this.emittedChunks;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }

  recordStripped(categories: readonly StrippedCategory[]): void {
    for (const c of categories) this.strippedCategories.add(c);
  }

  reset(nextCfg?: SpeechSanitizerConfig): void {
    if (nextCfg) this.cfg = nextCfg;
    this.spokenChars = 0;
    this.emittedChunks = 0;
    this.truncated = false;
    this.lastSpokenAt = 0;
    this.strippedCategories.clear();
    this.turnSeq++;
  }

  consume(
    spokenText: string,
    optionsOrOnSkipped?: BudgetConsumeOptions | ((reason: string) => void),
  ): BudgetDecision {
    const options: BudgetConsumeOptions | undefined =
      typeof optionsOrOnSkipped === 'function'
        ? { onSkipped: optionsOrOnSkipped }
        : optionsOrOnSkipped;

    const nowMs = options?.nowMs ?? Date.now();
    const silenceResetMs = options?.silenceResetMs ?? DEFAULT_TURN_SILENCE_RESET_MS;
    if (silenceResetMs > 0 && this.lastSpokenAt > 0 && nowMs - this.lastSpokenAt > silenceResetMs) {
      this.reset();
    }

    if (options?.strippedCategories) {
      this.recordStripped(options.strippedCategories);
    }
    if (!spokenText) {
      return { allowed: false, text: '', truncated: this.truncated, streamTotal: this.spokenChars, reminded: false };
    }
    if (this.truncated) {
      options?.onSkipped?.('turn-budget-exhausted');
      return { allowed: false, text: '', truncated: true, streamTotal: this.spokenChars, reminded: false };
    }

    const limit = Math.max(30, this.cfg.maxTurnSpokenChars ?? 800);
    const softOverflow = Math.max(0, this.cfg.softOverflowChars ?? 25);
    const nextTotal = this.spokenChars + spokenText.length;

    if (nextTotal <= limit) {
      this.spokenChars = nextTotal;
      this.emittedChunks++;
      this.lastSpokenAt = nowMs;
      return { allowed: true, text: spokenText, truncated: false, streamTotal: this.spokenChars, reminded: false };
    }

    // 句尾软溢出宽容：超出上限不超过 softOverflowChars 时完整播完本句并封顶，不截断也不拼提示语
    if (nextTotal - limit <= softOverflow) {
      this.spokenChars = nextTotal;
      this.emittedChunks++;
      this.truncated = true;
      this.lastSpokenAt = nowMs;
      return {
        allowed: true,
        text: spokenText,
        truncated: true,
        streamTotal: this.spokenChars,
        reminded: false,
        softOverflowed: true,
      };
    }

    const remaining = Math.max(0, limit - this.spokenChars);
    let kept = '';
    if (remaining >= 10) {
      kept = sliceAtSentenceBoundary(spokenText, remaining);
    } else if (this.emittedChunks === 0) {
      kept = sliceAtSentenceBoundary(spokenText, limit);
    }

    this.truncated = true;
    const droppedChars = Math.max(0, spokenText.length - kept.length);
    const rng = options?.rng ?? Math.random;
    const { suffix, reminded } = resolveTruncationReminder(
      this.cfg,
      droppedChars,
      this.strippedCategories,
      options?.cooldown,
      nowMs,
      rng,
    );

    if (kept) {
      const finalText = formatKeptWithOptionalSuffix(kept, suffix);
      this.spokenChars += finalText.length;
      this.emittedChunks++;
      this.lastSpokenAt = nowMs;
      return { allowed: true, text: finalText, truncated: true, streamTotal: this.spokenChars, reminded };
    }

    if (reminded && suffix) {
      const standaloneSuffix = suffix.replace(/^[，,、\s]+/, '');
      if (standaloneSuffix) {
        this.spokenChars += standaloneSuffix.length;
        this.emittedChunks++;
        this.lastSpokenAt = nowMs;
        return { allowed: true, text: standaloneSuffix, truncated: true, streamTotal: this.spokenChars, reminded: true };
      }
    }

    options?.onSkipped?.('turn-budget-exhausted');
    return { allowed: false, text: '', truncated: true, streamTotal: this.spokenChars, reminded: false };
  }
}

/**
 * 消费回合预算并为 `pet_ask` 提供独立保底发声豁免通道：
 * 前序 `pet_say` 吃满 `turnBudget` 触发静音锁时，`pet_ask` 仍可保底发声（默认 ≤ 80 字）。
 */
export function consumeTurnBudgetWithAskGuarantee(
  turnBudget: TurnSpokenBudget,
  streamDecision: BudgetDecision,
  isAsk: boolean,
  options?: BudgetConsumeOptions & { askGuaranteedMaxChars?: number },
): { decision: BudgetDecision; askGuaranteed: boolean } {
  if (!streamDecision.allowed || !streamDecision.text) {
    return { decision: streamDecision, askGuaranteed: false };
  }
  const maxAskChars = Math.max(20, options?.askGuaranteedMaxChars ?? DEFAULT_ASK_GUARANTEED_MAX_CHARS);
  const buildGuaranteedAsk = (): { decision: BudgetDecision; askGuaranteed: boolean } => {
    const priorAskSpoken = Math.max(0, streamDecision.streamTotal - streamDecision.text.length);
    const askRemaining = Math.max(0, maxAskChars - priorAskSpoken);
    if (askRemaining <= 0) {
      return {
        decision: {
          allowed: false,
          text: '',
          truncated: true,
          streamTotal: streamDecision.streamTotal,
          reminded: false,
        },
        askGuaranteed: false,
      };
    }
    const askText = streamDecision.text.length <= askRemaining
      ? streamDecision.text
      : sliceAtSentenceBoundary(streamDecision.text, askRemaining);
    return {
      decision: {
        allowed: true,
        text: askText,
        truncated: streamDecision.text.length > askRemaining,
        streamTotal: streamDecision.streamTotal,
        reminded: false,
      },
      askGuaranteed: true,
    };
  };

  if (isAsk && turnBudget.isTruncated) {
    return buildGuaranteedAsk();
  }
  const turnDecision = turnBudget.consume(streamDecision.text, options);
  if (isAsk && (!turnDecision.allowed || !turnDecision.text)) {
    return buildGuaranteedAsk();
  }
  return { decision: turnDecision, askGuaranteed: false };
}

function sliceAtSentenceBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const head = text.slice(0, maxLen);
  for (let i = head.length - 1; i >= Math.floor(maxLen * 0.4); i--) {
    if (SENTENCE_END_PUNCT.test(head[i]!)) {
      return head.slice(0, i + 1);
    }
  }
  for (let i = head.length - 1; i >= Math.floor(maxLen * 0.4); i--) {
    if (/[，,、]/.test(head[i]!)) {
      return head.slice(0, i);
    }
  }
  return head;
}

export interface ChunkLimits {
  min: number;
  max: number;
  holdFirst?: boolean;
  maxSentences?: number;
  firstImmediate?: boolean;
  firstMin?: number;
}

export interface ChunkSpan {
  text: string;
  textStart: number;
  textEnd: number;
}

const HARD_ENDS = new Set(['。', '！', '？', '!', '?', '；', ';', '…', '\n', '\r']);
const CLOSERS = new Set(['」', '』', '”', '’', '）', ')', '】', '》', '"', "'"]);
const SOFT_ENDS = new Set(['，', ',', '、', '：', ':']);
const NON_SPEECH_BUFFER_CAP = 4096;

function visibleLength(text: string): number {
  let n = 0;
  for (const ch of text) if (!/\s/.test(ch)) n++;
  return n;
}

function isHardEnd(text: string, i: number): boolean {
  const ch = text[i];
  if (HARD_ENDS.has(ch)) return true;
  if (ch === '.') {
    const prev = text[i - 1] ?? '';
    const next = text[i + 1];
    if (/\d/.test(prev)) return false;
    return next === undefined ? false : /[\s"')）」』】]/.test(next);
  }
  return false;
}

export class GuardedSentenceChunker {
  private buf = '';
  private emitted = 0;
  private offset = 0;
  private readonly guard = new StreamingTtsGuard();

  constructor(private limits: ChunkLimits) {}

  setLimits(limits: ChunkLimits): void {
    this.limits = limits;
  }

  get pending(): number {
    return visibleLength(this.buf);
  }

  push(text: string): string[] {
    return this.pushSpans(text).map((s) => s.text);
  }

  pushSpans(text: string): ChunkSpan[] {
    if (!text) return [];
    this.buf += text;
    return this.drainSpans();
  }

  flush(): string[] {
    return this.flushSpans().map((s) => s.text);
  }

  flushSpans(): ChunkSpan[] {
    const out: ChunkSpan[] = [];
    // Drain any remaining paragraph breaks (\n\n) outside code blocks/tables before final tail emit.
    for (;;) {
      const map = this.guard.scan(this.buf);
      const paraBreak = this.findParagraphBreak(map);
      if (paraBreak <= 0) break;
      const piece = this.buf.slice(0, paraBreak);
      const base = this.offset;
      this.guard.advanceConsumed(piece);
      this.buf = this.buf.slice(paraBreak);
      this.offset += paraBreak;
      const strippedLead = piece.replace(/^[\s，,、：:]+/, '');
      const lead = piece.length - strippedLead.length;
      const trimmed = strippedLead.trimEnd();
      if (trimmed) {
        out.push({ text: trimmed, textStart: base + lead, textEnd: base + lead + trimmed.length });
        this.emitted++;
      }
    }
    const raw = this.buf;
    const base = this.offset;
    this.buf = '';
    this.offset += raw.length;
    this.guard.reset();
    const lead = raw.length - raw.trimStart().length;
    const rest = raw.trim();
    if (rest) {
      out.push({ text: rest, textStart: base + lead, textEnd: base + lead + rest.length });
    }
    return out;
  }

  /** Finds the end index of the first blank-line paragraph break (`\n\n`) in NORMAL text so audio chunks never cross desktop-pet bubble boundaries. */
  private findParagraphBreak(map: BufferGuardMap): number {
    const re = /\r?\n[ \t]*\r?\n+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.buf)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (start <= 0) continue;
      if (map.states[start] !== 'NORMAL') continue;
      if (visibleLength(this.buf.slice(0, start)) === 0) continue;
      return end;
    }
    return -1;
  }

  private drainSpans(): ChunkSpan[] {
    const out: ChunkSpan[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut <= 0) return out;
      const piece = this.buf.slice(0, cut);
      const base = this.offset;
      this.guard.advanceConsumed(piece);
      this.buf = this.buf.slice(cut);
      this.offset += cut;
      const strippedLead = piece.replace(/^[\s，,、：:]+/, '');
      const lead = piece.length - strippedLead.length;
      const trimmed = strippedLead.trimEnd();
      if (trimmed) {
        out.push({ text: trimmed, textStart: base + lead, textEnd: base + lead + trimmed.length });
        this.emitted++;
      }
    }
  }

  private findCut(): number {
    const { min, max } = this.limits;
    const cap = Math.max(1, this.limits.maxSentences ?? Number.POSITIVE_INFINITY);
    const map = this.guard.scan(this.buf);
    const paraBreak = this.findParagraphBreak(map);
    const allEnds = this.sentenceEnds(map);
    const ends = paraBreak > 0 ? allEnds.filter((e) => e.end <= paraBreak) : allEnds;

    if (this.emitted === 0 && this.limits.firstImmediate === true && ends.length) {
      const firstEnd = ends[0]!;
      if (!this.guard.isNonSpeechSegment(map, 0, firstEnd.end)) {
        const firstLen = firstEnd.len;
        if (firstLen >= (this.limits.firstMin ?? 1)) {
          return firstLen > max ? this.softCut(max, map) : firstEnd.end;
        }
      }
    }

    const shortParagraphMinChars = 4;
    if (paraBreak > 0) {
      const paraLen = visibleLength(this.buf.slice(0, paraBreak));
      if (paraLen >= shortParagraphMinChars) {
        if (paraLen > max) {
          for (let n = 0; n < ends.length; n++) {
            const len = ends[n]!.len;
            if (len > max) return this.softCut(max, map);
            if (len >= min || n + 1 >= cap) return ends[n]!.end;
          }
          return this.softCut(max, map);
        }
        return paraBreak;
      }
    }

    const first = this.emitted === 0 && this.limits.holdFirst === true;
    const inNonSpeechBlock = map.endState === 'IN_CODE_FENCE' || map.endState === 'IN_TABLE';

    if (first) {
      if (!ends.length) {
        if (inNonSpeechBlock && this.buf.length < NON_SPEECH_BUFFER_CAP) return 0;
        return visibleLength(this.buf) > max ? this.softCut(max, map) : 0;
      }
      if (ends[0]!.len > max) return this.softCut(max, map);
      if (ends.length < 2) return 0;
      let take = Math.min(2, ends.length);
      if (take === 2 && ends.length >= 3 && ends[1]!.len < min) take = 3;
      take = Math.min(take, cap);
      const end = ends[take - 1]!.end;
      return visibleLength(this.buf.slice(0, end)) > max ? this.softCut(max, map) : end;
    }

    if (!ends.length) {
      if (inNonSpeechBlock && this.buf.length < NON_SPEECH_BUFFER_CAP) return 0;
      if (map.endState === 'IN_URL_OR_PATH' && this.buf.length < max + 240) return 0;
      return visibleLength(this.buf) > max ? this.softCut(max, map) : 0;
    }

    for (let n = 0; n < ends.length; n++) {
      const len = ends[n]!.len;
      if (len > max) {
        if (this.guard.isNonSpeechSegment(map, 0, ends[n]!.end)) return ends[n]!.end;
        return this.softCut(max, map);
      }
      if (len >= min) return ends[n]!.end;
      if (n + 1 >= cap) return ends[n]!.end;
    }
    return 0;
  }

  private sentenceEnds(map: BufferGuardMap): Array<{ end: number; len: number }> {
    const out: Array<{ end: number; len: number }> = [];
    let i = 0;
    while (i < this.buf.length) {
      if (
        isHardEnd(this.buf, i) &&
        this.guard.canHardEndAt(map, this.buf, i) &&
        !(i > 0 && HARD_ENDS.has(this.buf[i - 1]!))
      ) {
        let end = i + 1;
        while (end < this.buf.length && CLOSERS.has(this.buf[end]!)) end++;
        out.push({ end, len: visibleLength(this.buf.slice(0, end)) });
        i = end;
      } else {
        i++;
      }
    }
    return out;
  }

  private softCut(max: number, map: BufferGuardMap): number {
    let seen = 0;
    let lastSoft = -1;
    let hardAt = -1;
    for (let i = 0; i < this.buf.length; i++) {
      const ch = this.buf[i]!;
      if (/\s/.test(ch)) continue;
      seen++;
      if (seen > max) {
        hardAt = i;
        break;
      }
      if (SOFT_ENDS.has(ch) && this.guard.canSoftEndAt(map, this.buf, i)) {
        lastSoft = i + 1;
      }
    }
    if (lastSoft > 0) return lastSoft;
    if (hardAt > 0) {
      let safeHard = hardAt;
      const limit = Math.min(this.buf.length, hardAt + 240);
      while (safeHard < limit && map.states[safeHard] === 'IN_URL_OR_PATH') {
        safeHard++;
      }
      return safeHard;
    }
    return this.buf.length;
  }
}

const MARKER_MAX = 32;
const BLOCK_TRAILING_TONE_RE = /(?:^|[,，、])\s*((?:tone|语气)\s*[:：][\s\S]*)$/i;

/**
 * 增量剧本标记过滤器（提取视觉 `mood` 与声音导演 `tone` 并零字符剥离，必须在清洗门禁之前执行）。
 * - `<tone: ...>` / `＜tone：...＞` / `<语气: ...>` 仅更新 `tone`，绝不覆盖 `mood`；
 * - 纯动作词（`jump`/`nod`/`stand` 等）剥离但不覆盖上一句的 `mood`；
 * - 新 `【表情】` 换泡且携带新情绪时，自动清空上一句遗留的 `tone` 防止串味。
 */
export class MarkerFilter {
  private hold = '';
  private emitted = 0;
  private timeline: Array<{ at: number; mood?: string; tone?: string }> = [];
  mood: string | undefined;
  tone: string | undefined;

  private recordState(at: number): void {
    const last = this.timeline[this.timeline.length - 1];
    if (last && last.at === at) {
      last.mood = this.mood;
      last.tone = this.tone;
      return;
    }
    this.timeline.push({ at, mood: this.mood, tone: this.tone });
  }

  /**
   * 按去标记坐标 `[textStart, textEnd)` 查询该句生效的 `mood` / `tone`，
   * 避免单次 chunk 跨越句界或一次喂入多句时后一句的情感反冲覆盖前一句。
   */
  stateForSpan(textStart: number, textEnd: number): { mood?: string; tone?: string } {
    let atOrBeforeStart: { mood?: string; tone?: string } | undefined;
    let firstInsideSpan: { mood?: string; tone?: string } | undefined;
    for (const entry of this.timeline) {
      if (entry.at <= textStart) {
        atOrBeforeStart = entry;
      } else if (textEnd > textStart && entry.at < textEnd) {
        if (!firstInsideSpan) firstInsideSpan = entry;
      } else {
        break;
      }
    }
    const matched = atOrBeforeStart ?? firstInsideSpan;
    return matched ? { mood: matched.mood, tone: matched.tone } : {};
  }

  private noteBlock(marker: string, at: number): void {
    const value = marker.trim();
    if (!value) return;
    if (isToneMarkerText(value)) {
      const parsed = parseToneMarker(value);
      if (parsed) {
        this.tone = parsed;
        this.recordState(at);
      }
      return;
    }
    const toneMatch = BLOCK_TRAILING_TONE_RE.exec(value);
    let embeddedTone: string | null = null;
    let actionPart = value;
    if (toneMatch) {
      embeddedTone = parseToneMarker(toneMatch[1]!);
      actionPart = value.slice(0, toneMatch.index).replace(/^[\s,，、]+|[\s,，、]+$/g, '').trim();
    }
    if (actionPart && isEmotionMood(actionPart)) {
      this.mood = actionPart;
      this.tone = embeddedTone ?? undefined;
      this.recordState(at);
    } else if (embeddedTone) {
      this.tone = embeddedTone;
      this.recordState(at);
    }
  }

  private noteInline(marker: string, at: number): void {
    const value = marker.trim();
    if (!value) return;
    if (isToneMarkerText(value)) {
      const parsed = parseToneMarker(value);
      if (parsed) {
        this.tone = parsed;
        this.recordState(at);
      }
      return;
    }
    if (isEmotionMood(value)) {
      this.mood = value;
      this.recordState(at);
    }
  }

  private scan(text: string, final: boolean): string {
    this.hold += text;
    let out = '';
    let i = 0;
    while (i < this.hold.length) {
      const ch = this.hold[i]!;
      if (ch === '【') {
        const end = this.hold.indexOf('】', i + 1);
        const nextOpen = this.hold.indexOf('【', i + 1);
        const halfClose = this.hold.indexOf(']', i + 1);
        if (
          halfClose > i &&
          (end < 0 || halfClose < end) &&
          (nextOpen < 0 || halfClose < nextOpen)
        ) {
          const inner = this.hold.slice(i + 1, halfClose);
          if (
            !inner.includes('\n') &&
            (isToneMarkerText(inner) ? inner.length <= TONE_MARKER_MAX : inner.length <= MARKER_MAX)
          ) {
            this.noteBlock(inner, this.emitted + out.length);
            i = halfClose + 1;
            continue;
          }
        }
        if (nextOpen > i && (end < 0 || nextOpen < end)) {
          out += ch;
          i++;
          continue;
        }
        if (end < 0) {
          const rest = this.hold.slice(i);
          if (final || rest.includes('\n') || rest.length - 1 > TONE_MARKER_MAX) {
            out += ch;
            i++;
            continue;
          }
          break;
        }
        this.noteBlock(this.hold.slice(i + 1, end), this.emitted + out.length);
        i = end + 1;
        continue;
      }
      if (ch === '<' || ch === '＜') {
        const close = ch === '<' ? '>' : '＞';
        const end = this.hold.indexOf(close, i + 1);
        if (end < 0) {
          const rest = this.hold.slice(i);
          const innerCandidate = rest.slice(1);
          if (
            final ||
            rest.includes('\n') ||
            innerCandidate.length > TONE_MARKER_MAX ||
            (innerCandidate.length > MARKER_MAX && !isToneMarkerText(innerCandidate))
          ) {
            out += ch;
            i++;
            continue;
          }
          break;
        }
        const inner = this.hold.slice(i + 1, end);
        if (!inner.includes('\n')) {
          if (isToneMarkerText(inner) && inner.length <= TONE_MARKER_MAX) {
            this.noteInline(inner, this.emitted + out.length);
            i = end + 1;
            continue;
          }
          if (!isToneMarkerText(inner) && inner.length <= MARKER_MAX) {
            this.noteInline(inner, this.emitted + out.length);
            i = end + 1;
            continue;
          }
        }
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
    }
    this.hold = this.hold.slice(i);
    this.emitted += out.length;
    return out;
  }

  push(text: string): string {
    return this.scan(text, false);
  }

  flush(): string {
    return this.scan('', true);
  }
}
