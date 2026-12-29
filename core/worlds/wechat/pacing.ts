/**
 * WeChat Human-Paced Reply Scheduler, Inbound Batcher & Anti-Awkward Closing Detector (P1.5 / W3-2, W4-3, W6-3):
 * - Urgency classification: urgent (owner task / direct @mention question) vs casual (chit-chat / pat) vs closing
 * - Non-uniform human reply delay calculation (eliminates robotic instant-reply rhythm)
 * - Conversation closing signal detection ("晚安", "先忙了", "好嘞辛苦了") to prevent endless awkward loops
 * - Short-burst inbound message batching (merges fragmented rapid messages into a single coherent turn)
 */
import type { WeChatInboundMessage, WeChatSenderRole } from './policy.ts';
import type { WeChatParsedEvent } from './events.ts';

export type WeChatReplyUrgency = 'urgent' | 'normal' | 'casual' | 'closing';

export interface WeChatPacingConfig {
  /** Enable non-uniform human-like reply delay for non-urgent messages. */
  humanPacingEnabled: boolean;
  /** Minimum delay (ms) for urgent / direct command replies. Default: 0. */
  urgentMinMs: number;
  /** Maximum delay (ms) for urgent / direct command replies. Default: 2500. */
  urgentMaxMs: number;
  /** Minimum delay (ms) for casual chat / pat replies. Default: 8000. */
  casualMinMs: number;
  /** Maximum delay (ms) for casual chat / pat replies. Default: 90000 (1.5 min). */
  casualMaxMs: number;
  /** Inbound burst batching window (ms) for merging rapid short fragments. Default: 3500. */
  inboundBatchWindowMs: number;
  speakerDebounceMs?: number;
}

export const DEFAULT_WECHAT_PACING_CONFIG: WeChatPacingConfig = {
  humanPacingEnabled: true,
  urgentMinMs: 0,
  urgentMaxMs: 2_500,
  casualMinMs: 8_000,
  casualMaxMs: 90_000,
  inboundBatchWindowMs: 2_500,
};

export interface PacingDecision {
  urgency: WeChatReplyUrgency;
  delayMs: number;
  reason: string;
  shouldKeepBriefOrSilent: boolean;
}

const CLOSING_PATTERNS: readonly RegExp[] = [
  /^(?:好嘞|好的|好哒|行|行吧|嗯嗯?|ok|okay|收到|明白|了解|知道了|辛苦了|谢谢|谢啦|多谢|感谢)[\s!！。.~～啦呀嘛哈呵]*$/i,
  /(?:先忙了|去忙了|先去忙|我去忙|先撤了|先睡了|睡啦|晚安|早点睡|拜拜|再见|回头聊|下次聊|明天见|good\s*night|bye|ttyl)[\s!！。.~～啦呀嘛哈呵]*$/i,
  /^(?:哈哈+|呵呵+|嘿嘿+|好的辛苦了|好嘞辛苦了|哈哈行先去忙了)[\s!！。.~～啦呀嘛]*$/i,
];

const URGENT_KEYWORDS = /帮我|赶紧|马上|立刻|现在|急|提醒|日程|笔记|写进|发给我|查一下|看看|生图|画一张|怎么|为什么|多少|几点|[?？]$/;

const IMMINENT_MEDIA_PATTERN =
  /(?:(?:看(?:看|一下)?|瞧瞧?|读(?:一下|出来)?|识别|听(?:听|一下)?|帮我(?:看|听|辨|读))[^\n]{0,12}(?:图|照片|图片|菜单|截图|表情|语音|音频|视频|文件)|(?:发|传|给)(?:你|大家)?(?:一?(?:张|个|份|段|条))?(?:图|照片|图片|菜单|截图|表情|语音|音频)|(?:这|那|下面|刚|待会|马上|等下)(?:一?(?:张|个|份|段|条))?(?:图|照片|图片|菜单|截图|语音))/i;

/**
 * Detects natural chat cues where the speaker refers to an image/menu/screenshot/voice
 * that they are about to attach right after their text message (e.g. "@曦 你看这个菜单多少钱？").
 */
export function expectsImminentMedia(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 160) return false;
  return IMMINENT_MEDIA_PATTERN.test(cleaned) || /这张图|看图|刚拍|下面|刚发|发了张|你看这/.test(cleaned);
}

export function isConversationClosing(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 32) return false;
  return CLOSING_PATTERNS.some((re) => re.test(cleaned));
}

export interface AddressedToOtherOptions {
  quotedSender?: string;
  quotedSenderId?: string;
  quotedText?: string;
  isQuotedMe?: boolean;
  selfId?: string;
  selfAliases?: readonly string[];
  /** Sender ID of the current message so the speaker's own display name is excluded from vocative matching. */
  senderId?: string;
  /** Known non-self group participant names/aliases for conservative non-@ vocative detection. */
  otherParticipantNames?: readonly string[];
}

const GENERIC_NON_VOCATIVE_NAMES = new Set([
  '大家', '你们', '所有人', '群里', '群主', '群友', '朋友', '同学', '老师', '老板',
  '兄弟', '姐妹', '小姐姐', '小哥哥', '大小姐', '宝贝', '宝宝', '帅哥', '美女', '家人',
  '大佬', '大神', '群成员', '管理员', '机器人', '电脑', '手机', '微信',
]);

const THIRD_PERSON_PREDICATE_AFTER_NAME_RE = /^(?:的|说|发|买|去|在|也|都|把|跟|和|刚才|刚刚|昨天|今天|前天|之前|上次|那家|那个|这个|已经|好像|应该|估计|可能|确实|真的)/;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isEligibleVocativeName(raw: string, selfNames: ReadonlySet<string>): boolean {
  const name = raw.trim();
  if (!name || name.length > 24) return false;
  if (selfNames.has(name.toLowerCase())) return false;
  if (GENERIC_NON_VOCATIVE_NAMES.has(name)) return false;
  if (/^[\p{P}\p{S}\s\d]+$/u.test(name)) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(name);
  if (hasCjk) return name.length >= 2;
  return /^[a-zA-Z0-9._-]{3,}$/.test(name);
}

/**
 * Conservatively detects non-@ vocative calls aimed at another known group member
 * (e.g. `为什么还不改群名啊许飞扬` or `许飞扬，你看看`) while avoiding false positives
 * on third-person mentions (`昨天许飞扬发的那家店真不错`).
 */
export function matchVocativeOtherMember(
  bodyWithoutQuote: string,
  candidateNames: readonly string[],
  selfNames: ReadonlySet<string> = new Set(['self', 'me', '我', '曦', '小曦', 'xi']),
): string | null {
  const cleaned = bodyWithoutQuote.replace(/^\[自动语音转写\]\s*/i, '').trim();
  if (!cleaned || candidateNames.length === 0) return null;
  const uniqueNames = [...new Set(candidateNames.map((n) => n.trim()).filter((n) => isEligibleVocativeName(n, selfNames)))]
    .sort((a, b) => b.length - a.length);
  for (const name of uniqueNames) {
    const escaped = escapeRegexLiteral(name);
    const flags = /[\u4e00-\u9fff]/.test(name) ? '' : 'i';
    // 1. Sentence-end vocative: "...啊许飞扬" / "...呢 许飞扬？" / "...，许飞扬"
    const endRe = new RegExp(`(?:^|[，,、\\s]|啊|呀|呢|嘛|哈|喂|嘿|哎|诶)${escaped}[！!？?。.~～\\s]*$`, flags);
    if (endRe.test(cleaned)) {
      return name;
    }
    // 2. Sentence-start vocative: "许飞扬，..." / "许飞扬 帮我..." / "许飞扬你怎么..."
    const startRe = new RegExp(`^${escaped}(?:[，,、！!？?：:\\s]+|(?:你|您|快|帮|怎么|为啥|为什么))`, flags);
    const startMatch = cleaned.match(startRe);
    if (startMatch) {
      const tail = cleaned.slice(name.length).replace(/^[，,、\s]+/, '');
      if (!THIRD_PERSON_PREDICATE_AFTER_NAME_RE.test(tail)) {
        return name;
      }
    }
    // 3. Comma-bracketed vocative: "对了，许飞扬，你..."
    const midRe = new RegExp(`[，,]\\s*${escaped}\\s*[，,！!？?]`, flags);
    const midMatch = midRe.exec(cleaned);
    if (midMatch) {
      const after = cleaned.slice(midMatch.index + midMatch[0].length).trim();
      if (!THIRD_PERSON_PREDICATE_AFTER_NAME_RE.test(after)) {
        return name;
      }
    }
  }
  return null;
}

const PUBLIC_SHARE_OR_GROUP_QUESTION_RE = /(?:大家|你们|群里|有人吗|谁知道|谁有|推荐一下|推荐个|看看这个|好看吗|吃啥|吃什么|去哪|咋样|怎么样|好不好吃|离谱|笑死)/;

/**
 * Returns true when a message looks like a public group share (photo/meme/open question to everyone)
 * rather than a closed 1-on-1 exchange.
 */
export function isPublicShareOrGroupQuestion(text: string, mediaKind?: string): boolean {
  if (mediaKind === 'image' || mediaKind === 'emoji') return true;
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (/\[图片画面\]|\[图片消息\]/.test(cleaned)) return true;
  return PUBLIC_SHARE_OR_GROUP_QUESTION_RE.test(cleaned);
}

/**
 * Returns true when an unmentioned group message is clearly aimed at another human participant:
 * 1. Explicitly `@`s someone other than Xi (e.g. `@张三 你看看`), OR
 * 2. Explicitly quotes another human's text message (not a public photo/meme share and not asking the whole group), OR
 * 3. Conservatively calls another known group member by name/alias in a vocative position (e.g. voice transcript `为什么还不改群名啊许飞扬`).
 */
export function isAddressedToOtherParticipant(
  text: string,
  isMentionedMe: boolean,
  opts?: AddressedToOtherOptions,
): boolean {
  if (isMentionedMe || opts?.isQuotedMe) return false;
  const cleaned = text.trim();
  const selfNames = new Set(
    ['self', 'me', '我', '曦', '小曦', 'xi', ...(opts?.selfId ? [opts.selfId.trim().toLowerCase()] : []), ...(opts?.selfAliases ?? []).map((a) => a.trim().toLowerCase())],
  );

  // 1. Explicit @someone-else check (ignore quoted prefix `[引用 ...]` so quoted `@W` does not confuse checks unless body itself has `@`)
  const bodyWithoutQuote = cleaned.replace(/^\[引用\s+[^：:\]]+[：:]「[^」]*」\]\s*/, '').trim();
  if (bodyWithoutQuote.includes('@')) {
    const matches = [...bodyWithoutQuote.matchAll(/@([^\s\u2005@]{1,24})/g)].map((m) => (m[1] ?? '').trim());
    if (matches.length > 0 && matches.every((target) => target.length > 0 && !/^(?:曦|小曦|xi|所有人|all)$/i.test(target) && !selfNames.has(target.toLowerCase()))) {
      return true;
    }
  }

  // 2. Explicit quote of another human participant's text turn (Dyad Guard)
  const quotedSender = opts?.quotedSender?.trim();
  const quotedSenderId = opts?.quotedSenderId?.trim();
  if ((quotedSender || quotedSenderId) && !PUBLIC_SHARE_OR_GROUP_QUESTION_RE.test(bodyWithoutQuote)) {
    const quotedIsSelf = (quotedSender && selfNames.has(quotedSender.toLowerCase()))
      || (quotedSenderId && selfNames.has(quotedSenderId.toLowerCase()));
    const quotedIsPublicMedia = Boolean(opts?.quotedText && /^\[(?:图片|表情包)/.test(opts.quotedText.trim()));
    if (!quotedIsSelf && !quotedIsPublicMedia) {
      return true;
    }
  }

  // 3. Conservative non-@ vocative call to another known group participant (handles voice transcripts without `@`)
  if (opts?.otherParticipantNames?.length) {
    if (matchVocativeOtherMember(bodyWithoutQuote, opts.otherParticipantNames, selfNames)) {
      return true;
    }
  }

  return false;
}

export function classifyReplyUrgency(
  msg: WeChatInboundMessage,
  event: WeChatParsedEvent,
  senderRole: WeChatSenderRole,
): WeChatReplyUrgency {
  if (event.kind === 'recall') return 'urgent';
  if (event.kind === 'pat') return 'urgent';
  if (isConversationClosing(msg.text)) return 'closing';
  if (senderRole === 'owner' && URGENT_KEYWORDS.test(msg.text.trim())) return 'urgent';
  if (msg.isGroup && (msg.isMentionedMe || msg.isQuotedMe || event.kind === 'quote')) return 'urgent';
  if (event.kind === 'voice' || event.kind === 'file' || event.kind === 'quote') return 'normal';
  return msg.text.trim().length <= 16 ? 'casual' : 'normal';
}

export function computePacingDecision(
  msg: WeChatInboundMessage,
  event: WeChatParsedEvent,
  senderRole: WeChatSenderRole,
  config: WeChatPacingConfig = DEFAULT_WECHAT_PACING_CONFIG,
  randomFn: () => number = Math.random,
): PacingDecision {
  const urgency = classifyReplyUrgency(msg, event, senderRole);
  const rand = Math.max(0, Math.min(1, randomFn()));

  if (!config.humanPacingEnabled) {
    return {
      urgency,
      delayMs: 0,
      reason: 'humanPacingEnabled=false (immediate dispatch)',
      shouldKeepBriefOrSilent: urgency === 'closing',
    };
  }

  if (urgency === 'closing') {
    const delayMs = Math.round(2_000 + rand * 4_000);
    return {
      urgency,
      delayMs,
      reason: '检测到对话终结/道别信号，建议极简收尾或直接静默，避免硬抛新话题。',
      shouldKeepBriefOrSilent: true,
    };
  }

  if (urgency === 'urgent') {
    const span = Math.max(0, config.urgentMaxMs - config.urgentMinMs);
    const delayMs = Math.round(config.urgentMinMs + rand * span);
    return {
      urgency,
      delayMs,
      reason: senderRole === 'owner' ? '主人直接指令/提问，走快响应窗口。' : '群内直接 @ 提问或撤回修正，走快响应窗口。',
      shouldKeepBriefOrSilent: false,
    };
  }

  if (urgency === 'casual') {
    // Owner direct private chat: underlying LLM + wechatd already adds natural human latency,
    // so keep artificial wait brisk (1-5s) instead of waiting 8-90s.
    if (senderRole === 'owner' && !msg.isGroup) {
      const ownerMin = Math.min(1_000, Math.max(500, config.casualMinMs));
      const ownerMax = Math.max(ownerMin, Math.min(5_000, config.casualMaxMs));
      const delayMs = Math.round(ownerMin + rand * (ownerMax - ownerMin));
      return {
        urgency,
        delayMs,
        reason: `主人私聊轻松快响应（${Math.round(delayMs / 1000)}s）。`,
        shouldKeepBriefOrSilent: false,
      };
    }
    // Bimodal human rhythm: ~60% quick-casual, ~40% "busy then reply"
    const minMs = Math.max(1_000, config.casualMinMs);
    const maxMs = Math.max(minMs, config.casualMaxMs);
    const midMs = Math.round(minMs + (maxMs - minMs) * 0.25);
    const delayMs = rand < 0.6
      ? Math.round(minMs + (rand / 0.6) * (midMs - minMs))
      : Math.round(midMs + ((rand - 0.6) / 0.4) * (maxMs - midMs));
    return {
      urgency,
      delayMs,
      reason: `闲聊/拍一拍非固定拟人延迟（${Math.round(delayMs / 1000)}s），避免机械秒回感。`,
      shouldKeepBriefOrSilent: false,
    };
  }

  // Normal message: brisk 1-3.5s for owner DM, mild 3-15s jitter for external/group
  if (senderRole === 'owner' && !msg.isGroup) {
    const delayMs = Math.round(1_000 + rand * 2_500);
    return {
      urgency,
      delayMs,
      reason: `主人私聊常规快响应（${Math.round(delayMs / 1000)}s）。`,
      shouldKeepBriefOrSilent: false,
    };
  }
  const delayMs = Math.round(3_000 + rand * 12_000);
  return {
    urgency,
    delayMs,
    reason: `常规对话自然延迟（${Math.round(delayMs / 1000)}s）。`,
    shouldKeepBriefOrSilent: false,
  };
}

export type OutboundBubble =
  | { kind: 'text'; text: string }
  | { kind: 'sticker'; imagePath: string; stickerId?: string };

/**
 * Computes the remaining pacing delay between consecutive bubbles after deducting
 * the actual elapsed duration of the previous underlying transport call.
 */
export function computeDynamicBubbleGapMs(
  elapsedTransportMs: number,
  minMs = 1_500,
  maxMs = 3_500,
  randomFn: () => number = Math.random,
): number {
  const low = Math.max(0, Math.floor(minMs));
  const high = Math.max(low, Math.floor(maxMs));
  const rand = Math.max(0, Math.min(1, randomFn()));
  const targetMs = Math.round(low + rand * (high - low));
  return Math.max(0, targetMs - Math.max(0, Math.floor(elapsedTransportMs)));
}

const STRUCTURED_BLOCK_PATTERN = /```|https?:\/\/|^\s*(?:[-*•]|\d+[.)、])\s+/m;
const PURE_PUNCTUATION_PATTERN = /^[。！？!?…，,、~～\s]+$/;

function splitLongClauseAtPause(sentence: string, targetMax = 25): string[] {
  const trimmed = sentence.trim();
  if (trimmed.length <= targetMax) return [trimmed];
  const parts = trimmed
    .split(/(?<=[，；,;])\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) return [trimmed];

  // Combine consecutive comma clauses into balanced natural chunks (~6-16 chars each)
  const chunks: string[] = [];
  let current = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!current) {
      current = part;
      continue;
    }
    const candidate = `${current}${part}`;
    if (candidate.length <= 16 || current.length < 5) {
      current = candidate;
    } else {
      chunks.push(current.replace(/[，,；;]+$/, '').trim() || current);
      current = part;
    }
  }
  if (current) {
    // Avoid leaving a tiny trailing comma fragment (< 4 chars) alone
    if (chunks.length > 0 && current.length < 4) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}，${current}`;
    } else {
      chunks.push(current);
    }
  }
  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Splits a natural conversational reply into 1-4 short human-like WeChat bubbles
 * while keeping single-line replies (<= 28 chars), code blocks, URLs, and structured lists intact.
 * When `opts.lengthMode === 'clear'`, skips sentence/comma splitting and splits only
 * on explicit model newlines into 1-3 complete paragraphs.
 */
export function splitOutboundBubbles(
  text: string,
  maxBubbles = 4,
  opts?: { lengthMode?: 'short' | 'clear' },
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const cap = Math.max(1, Math.min(4, Math.floor(maxBubbles)));
  if (cap === 1 || STRUCTURED_BLOCK_PATTERN.test(trimmed)) {
    return [trimmed];
  }

  if (opts?.lengthMode === 'clear') {
    const clearCap = Math.min(cap, 3);
    const paragraphs = trimmed.split(/\n+/).map((line) => line.trim()).filter(Boolean);
    if (paragraphs.length <= 1) return [trimmed];
    if (paragraphs.length <= clearCap) return paragraphs;
    const head = paragraphs.slice(0, clearCap - 1);
    const tail = paragraphs.slice(clearCap - 1).join('\n');
    return [...head, tail];
  }

  const hasExplicitNewline = trimmed.includes('\n');
  if (!hasExplicitNewline && trimmed.length <= 28) {
    return [trimmed];
  }

  // First respect explicit line breaks written by the model, then split only overly long lines (> 28 chars)
  const rawLines = hasExplicitNewline
    ? trimmed.split(/\n+/).map((line) => line.trim()).filter(Boolean)
    : [trimmed];

  const segments: string[] = [];
  for (const line of rawLines) {
    if (line.length <= 28) {
      segments.push(line);
      continue;
    }
    const sentences = line
      .split(/(?<=[。！？!?…]+)\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    const expanded = sentences.length > 1 ? sentences : [line];
    for (const sentence of expanded) {
      if (sentence.length > 36) {
        segments.push(...splitLongClauseAtPause(sentence, 36));
      } else {
        segments.push(sentence);
      }
    }
  }

  if (segments.length <= 1) return [trimmed];

  // Keep short 2+ char bubbles independent; only merge colon introducers, pure punctuation, or 1-char scraps
  const merged: string[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && /[：:]$/.test(prev)) {
      merged[merged.length - 1] = `${prev}\n${seg}`;
    } else if (prev && (PURE_PUNCTUATION_PATTERN.test(seg) || seg.length < 2 || prev.length < 2)) {
      const sep = /[。！？!?…]$/.test(prev) || PURE_PUNCTUATION_PATTERN.test(seg) ? '' : ' ';
      merged[merged.length - 1] = `${prev}${sep}${seg}`.trim();
    } else {
      merged.push(seg);
    }
  }

  if (merged.length <= cap) return merged;

  // Compress excess segments into the final bubble without dropping content;
  // join short conversational tails with a space instead of an awkward hard newline inside one bubble
  const head = merged.slice(0, cap - 1);
  const tailParts = merged.slice(cap - 1);
  const combinedTailLen = tailParts.reduce((sum, s) => sum + s.length, 0);
  const sep = combinedTailLen <= 36 && tailParts.every((s) => !/[：:]$/.test(s)) ? ' ' : '\n';
  const tail = tailParts.join(sep);
  return [...head, tail];
}

/**
 * Enforces Layer 1 of the 3-layer rate limiter: at most `maxBubbles` total bubbles (3-4)
 * and at most `maxStickers` sticker bubbles (1) per logical reply turn.
 */
export function enforceTurnBubbleBudget(
  bubbles: readonly OutboundBubble[],
  maxBubbles = 3,
  maxStickers = 1,
): OutboundBubble[] {
  const bubbleCap = Math.max(1, Math.min(4, Math.floor(maxBubbles)));
  const stickerCap = Math.max(0, Math.min(1, Math.floor(maxStickers)));

  const keptStickers: Array<Extract<OutboundBubble, { kind: 'sticker' }>> = [];
  const textBubbles: Array<Extract<OutboundBubble, { kind: 'text' }>> = [];

  for (const bubble of bubbles) {
    if (bubble.kind === 'sticker') {
      if (keptStickers.length < stickerCap && bubble.imagePath.trim()) {
        keptStickers.push(bubble);
      }
    } else if (bubble.text.trim()) {
      textBubbles.push({ kind: 'text', text: bubble.text.trim() });
    }
  }

  const maxTextBubbles = Math.max(0, bubbleCap - keptStickers.length);
  let finalTexts: Array<Extract<OutboundBubble, { kind: 'text' }>> = [];
  if (maxTextBubbles === 0) {
    finalTexts = [];
  } else if (textBubbles.length <= maxTextBubbles) {
    finalTexts = textBubbles;
  } else {
    const head = textBubbles.slice(0, maxTextBubbles - 1);
    const tailText = textBubbles.slice(maxTextBubbles - 1).map((b) => b.text).join('\n');
    finalTexts = [...head, { kind: 'text', text: tailText }];
  }

  return [...finalTexts, ...keptStickers];
}

interface PendingBatch {
  messages: WeChatInboundMessage[];
  timer: ReturnType<typeof setTimeout>;
  firstEnqueuedAt: number;
  windowMs: number;
}

/**
 * Buffers rapid fragmented inbound messages from the same (chatId, senderId) within a short window
 * and flushes them as a single merged message to avoid choppy turn-by-turn replies (W3-2).
 * Enforces an anti-starvation `maxWaitMs` ceiling so sustained rapid bursts still flush promptly.
 */
export class InboundMessageBatcher {
  private readonly batches = new Map<string, PendingBatch>();

  private readonly getWindowMs: (msg?: WeChatInboundMessage) => number;
  private readonly onFlush: (merged: WeChatInboundMessage, rawCount: number) => void;
  private readonly getMaxWaitMs?: () => number;

  constructor(
    getWindowMs: (msg?: WeChatInboundMessage) => number,
    onFlush: (merged: WeChatInboundMessage, rawCount: number) => void,
    getMaxWaitMs?: () => number,
  ) {
    this.getWindowMs = getWindowMs;
    this.onFlush = onFlush;
    this.getMaxWaitMs = getMaxWaitMs;
  }

  private resolveMaxWaitMs(baseWindowMs: number, effectiveWindowMs: number): number {
    if (this.getMaxWaitMs) {
      return Math.max(1, Math.min(12_000, Math.floor(this.getMaxWaitMs())));
    }
    if (baseWindowMs >= 1_000) {
      return 12_000;
    }
    return Math.max(effectiveWindowMs, baseWindowMs * 4);
  }

  enqueue(
    msg: WeChatInboundMessage,
    immediate = false,
    customWindowMs?: number,
    mergeWithPending = false,
  ): void {
    const key = `${msg.chatId}::${msg.senderId || msg.chatId}`;
    const baseWindowMs = Math.max(0, Math.min(15_000, Math.floor(this.getWindowMs(msg))));
    const requestedWindowMs = customWindowMs !== undefined && baseWindowMs > 0
      ? Math.max(baseWindowMs, Math.min(15_000, Math.floor(customWindowMs)))
      : baseWindowMs;

    const pending = this.batches.get(key);
    const hasMedia = ([3, 34, 47].includes(Number(msg.msgType)) || ['image', 'emoji', 'voice'].includes(String(msg.msgType))) || /<(?:img|emoji|voicemsg)\b/i.test(msg.text) || expectsImminentMedia(msg.text);
    const mediaWindowMs = baseWindowMs >= 1_000 ? (msg.isGroup ? 5_000 : 4_500) : baseWindowMs * 2;
    const windowMs = Math.max(requestedWindowMs, pending?.windowMs ?? 0, hasMedia ? mediaWindowMs : 0);
    if (immediate || windowMs === 0) {
      const existing = this.batches.get(key);
      if (mergeWithPending && existing) {
        existing.messages.push(msg);
        this.flushKey(key);
        return;
      }
      this.flushKey(key);
      this.onFlush(msg, 1);
      return;
    }

    const now = Date.now();
    const maxWaitMs = this.resolveMaxWaitMs(baseWindowMs, windowMs);
    const existing = this.batches.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.messages.push(msg);
      existing.windowMs = windowMs;
      const elapsed = now - existing.firstEnqueuedAt;
      if (elapsed >= maxWaitMs) {
        this.flushKey(key);
        return;
      }
      const nextDelay = Math.min(windowMs, Math.max(10, maxWaitMs - elapsed));
      existing.timer = setTimeout(() => this.flushKey(key), nextDelay);
      existing.timer.unref();
      return;
    }

    const timer = setTimeout(() => this.flushKey(key), Math.min(windowMs, maxWaitMs));
    timer.unref();
    this.batches.set(key, { messages: [msg], timer, firstEnqueuedAt: now, windowMs });
  }

  /** Returns true when `chatId` currently has at least one buffered inbound turn waiting to flush. */
  hasPending(chatId: string, senderId?: string): boolean {
    const prefix = `${chatId}::`;
    for (const key of this.batches.keys()) {
      if (senderId ? key === `${chatId}::${senderId}` : key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * Resets the flush timer for any pending inbound batches in `chatId` so a trailing media
   * message (e.g. a photo/voice sent right after `@mention` text) can land before the turn fires,
   * while remaining bounded by anti-starvation maxWaitMs.
   */
  deferChat(chatId: string, delayMs?: number, senderId?: string): boolean {
    const prefix = `${chatId}::`;
    const baseWindowMs = Math.max(0, Math.min(15_000, Math.floor(this.getWindowMs())));
    const waitMs = delayMs !== undefined
      ? Math.max(20, Math.min(15_000, Math.floor(delayMs)))
      : Math.max(250, baseWindowMs);
    const hardCapMs = this.resolveMaxWaitMs(baseWindowMs, Math.max(baseWindowMs, waitMs));
    const now = Date.now();
    let deferred = false;
    for (const [key, batch] of this.batches.entries()) {
      if (senderId ? key !== `${chatId}::${senderId}` : !key.startsWith(prefix)) continue;
      const elapsed = now - batch.firstEnqueuedAt;
      if (elapsed >= hardCapMs) continue;
      clearTimeout(batch.timer);
      batch.windowMs = Math.max(batch.windowMs, waitMs);
      const nextDelay = Math.min(batch.windowMs, Math.max(1, hardCapMs - elapsed));
      batch.timer = setTimeout(() => this.flushKey(key), nextDelay);
      batch.timer.unref();
      deferred = true;
    }
    return deferred;
  }

  /** Drops any pending buffered messages for a chat (e.g. upon emergency mute). */
  clearChat(chatId: string): number {
    let dropped = 0;
    for (const [key, batch] of this.batches.entries()) {
      if (key === chatId || key.startsWith(`${chatId}::`)) {
        clearTimeout(batch.timer);
        dropped += batch.messages.length;
        this.batches.delete(key);
      }
    }
    return dropped;
  }

  clearAll(): void {
    for (const batch of this.batches.values()) {
      clearTimeout(batch.timer);
    }
    this.batches.clear();
  }

  private flushKey(key: string): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.batches.delete(key);
    if (batch.messages.length === 0) return;

    if (batch.messages.length === 1) {
      this.onFlush(batch.messages[0]!, 1);
      return;
    }

    const last = batch.messages[batch.messages.length - 1]!;
    const mergedText = batch.messages.map((m) => m.text.trim()).filter(Boolean).join('\n');
    const quotedMsg = [...batch.messages].reverse().find((m) => Boolean(m.quotedText || m.quotedSender || m.quotedSenderId || m.quotedServerId || m.isQuotedMe));
    const pattedMsg = [...batch.messages].reverse().find((m) => Boolean(m.isPattedMe || m.pattedTargetId));
    const merged: WeChatInboundMessage = {
      ...last,
      isMentionedMe: batch.messages.some((m) => m.isMentionedMe),
      ...(batch.messages.some((m) => m.isQuotedMe) ? { isQuotedMe: true } : {}),
      ...(quotedMsg?.quotedText ? { quotedText: quotedMsg.quotedText } : {}),
      ...(quotedMsg?.quotedSender ? { quotedSender: quotedMsg.quotedSender } : {}),
      ...(quotedMsg?.quotedSenderId ? { quotedSenderId: quotedMsg.quotedSenderId } : {}),
      ...(quotedMsg?.quotedServerId ? { quotedServerId: quotedMsg.quotedServerId } : {}),
      ...(batch.messages.some((m) => m.isPattedMe) ? { isPattedMe: true } : {}),
      ...(pattedMsg?.pattedTargetId ? { pattedTargetId: pattedMsg.pattedTargetId } : {}),
      text: mergedText,
      turnMessages: batch.messages.flatMap(m => m.turnMessages ?? [m]),
    };
    this.onFlush(merged, batch.messages.length);
  }
}
