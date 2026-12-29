import { SERIOUS_OR_SENSITIVE_PATTERN } from './proactive.ts';
import { matchVocativeOtherMember } from './pacing.ts';
/**
 * WeChat Topic Freshness, Stale-Topic 3-Way Lifecycle & Pre-Send Freshness Verification (P1.5):
 * - Hard topic boundary: adjacent time gap > 12-15 min OR sliding past latest 15-20 messages marks older lines stale.
 * - 3-way routing for stale messages:
 *   1. Pure water-chat noise -> dropped (does not consume context or memory)
 *   2. Recent background (15 min - 2 h) -> compressed into 1-2 lines prefixed with
 *      `[已结束旧话题 · 仅作背景理解，禁止主动接茬]`
 *   3. High-value assets -> split into social facts, future commitments (cross-day follow-ups), and sticker candidates
 * - Late-reply exception guidance: directs quote reply or `"刚爬楼看到前面问的…"` transition
 * - Pre-send freshness verification: detects topic shift / burst arrival while waiting in send queue
 */

export interface WeChatContextMessage {
  senderId: string;
  senderName?: string;
  text: string;
  timestamp: number;
  msgId?: string;
  isMentionedMe?: boolean;
  mediaKind?: string;
  quotedSender?: string;
  quotedSenderId?: string;
  quotedText?: string;
  isQuotedMe?: boolean;
}

export interface WeChatConversationThread {
  id: string;
  participantIds: string[];
  participants: string[];
  messageCount: number;
  includesXi: boolean;
  isDyad: boolean;
  isDirectedAwayFromXi: boolean;
  topicHint: string;
  lastTimestamp: number;
  lastSenderId: string;
}

export interface GroupThreadAnalysis {
  threads: WeChatConversationThread[];
  activeThread: WeChatConversationThread | null;
  summaryForPrompt: string | null;
}

export interface WeChatContextWindowConfig {
  timezone: string;
  /** Hard time gap (minutes) that separates a new topic from stale history. Default: 15 (12-15). */
  hardGapMinutes: number;
  /** Maximum active messages kept in the live sliding window. Default: 18 (15-20). */
  maxActiveMessages: number;
  /** Maximum age (minutes) for stale messages eligible for read-only background summary. Default: 120 (2h). */
  recentBackgroundMaxAgeMinutes: number;
}

export const DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG: WeChatContextWindowConfig = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  hardGapMinutes: 15,
  maxActiveMessages: 18,
  recentBackgroundMaxAgeMinutes: 120,
};

export interface ExtractedSocialFact {
  senderId: string;
  senderName?: string;
  text: string;
  timestamp: number;
}

export interface ExtractedFutureCommitment {
  senderId: string;
  senderName?: string;
  topic: string;
  timeCue: string;
  dueAtMs: number;
  sourceText: string;
}

export interface ContextAssetExtraction {
  facts: ExtractedSocialFact[];
  futureCommitments: ExtractedFutureCommitment[];
  stickerCandidates: WeChatContextMessage[];
}

export interface SegmentedWeChatContext {
  activeMessages: WeChatContextMessage[];
  staleMessages: WeChatContextMessage[];
  backgroundSummary: string | null;
  droppedNoiseCount: number;
  extractedAssets: ContextAssetExtraction;
  lateReplyGuidance: string | null;
}

export interface PreSendFreshnessVerdict {
  action: 'send' | 'cancel' | 'quote_or_transition';
  newMessageCount: number;
  reason: string;
  transitionPrefix?: string;
}

export const BACKGROUND_HEADER = '[已结束旧话题 · 仅作背景理解，禁止主动接茬]';

const WATER_CHAT_NOISE_PATTERN = /^(?:哈哈+|呵呵+|嘿嘿+|草|笑死|好耶|确实|对对对|嗯+|哦+|好吧|行吧|可以|收到|ok|okay|666+|\+1|111+|\?+|？+|!+|！+|…+|\.{2,}|\[(?:表情|动画表情|表情包|sticker|emoji)\])[\s!！。.~～]*$/i;

const FUTURE_TIME_CUES: ReadonlyArray<{ pattern: RegExp; days: number; hour: number; label: string; weekday?: number }> = [
  { pattern: /大后天/, days: 3, hour: 10, label: '大后天' },
  { pattern: /后天/, days: 2, hour: 10, label: '后天' },
  { pattern: /明早|明天早上|明天上午/, days: 1, hour: 9, label: '明早' },
  { pattern: /明天下午/, days: 1, hour: 15, label: '明天下午' },
  { pattern: /明天晚上|明晚/, days: 1, hour: 20, label: '明晚' },
  { pattern: /明天/, days: 1, hour: 10, label: '明天' },
  ...['一', '二', '三', '四', '五', '六', '日'].map((day, index) => ({
    pattern: new RegExp(`下周${day}${day === '日' ? '|下周天' : ''}`), days: 0, hour: 10, label: `下周${day}`, weekday: index + 1,
  })),
  { pattern: /下周末/, days: 0, hour: 10, label: '下周末', weekday: 6 },
  { pattern: /下周/, days: 0, hour: 10, label: '下周', weekday: 1 },
  { pattern: /今晚|今天晚上/, days: 0, hour: 20, label: '今晚' },
];

const COMMITMENT_EVENT_PATTERN = /(答辩|面试|考试|复试|体检|看病|手术|出差|出发|飞去|航班|上线|发布|汇报|演讲|比赛|聚餐|约会|搬家|入职|纪念日|生日|领证)/;

const FACT_SIGNAL_PATTERN = /(?:我(?:在|是|住|喜欢|讨厌|刚买了|换了|准备|计划|养了|学了)|公司|学校|专业|项目|过敏|生日|老家|猫咪|狗狗)/;

export function isPureWaterChatNoise(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return true;
  if (WATER_CHAT_NOISE_PATTERN.test(cleaned)) return true;
  // Very short non-question filler (<= 4 chars without digits or question marks)
  if (cleaned.length <= 4 && !/[?？\d]/.test(cleaned)) return true;
  return false;
}

export function extractFutureCommitment(
  msg: WeChatContextMessage,
  nowMs = msg.timestamp,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): ExtractedFutureCommitment | null {
  const text = msg.text.trim();
  if (!text || text.length < 4) return null;
  const eventMatch = text.match(COMMITMENT_EVENT_PATTERN);
  if (!eventMatch) return null;

  for (const cue of FUTURE_TIME_CUES) {
    if (cue.pattern.test(text)) {
      const dueAtMs = computeFollowUpDueMs(nowMs, cue, timezone);
      if (dueAtMs <= nowMs) return null;
      return {
        senderId: msg.senderId,
        ...(msg.senderName ? { senderName: msg.senderName } : {}),
        topic: `${cue.label}${eventMatch[1]}`,
        timeCue: cue.label,
        dueAtMs,
        sourceText: text.slice(0, 160),
      };
    }
  }
  return null;
}

function localCalendarParts(ms: number, timezone: string): number[] {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(ms);
  return ['year', 'month', 'day', 'hour', 'minute', 'second'].map(key => Number(parts.find(p => p.type === key)!.value));
}

function computeFollowUpDueMs(baseMs: number, cue: typeof FUTURE_TIME_CUES[number], timezone: string): number {
  const [year, month, day] = localCalendarParts(baseMs, timezone);
  const calendar = new Date(Date.UTC(year!, month! - 1, day!));
  const weekday = calendar.getUTCDay() || 7;
  calendar.setUTCDate(calendar.getUTCDate() + (cue.weekday ? 7 - weekday + cue.weekday : cue.days));
  calendar.setUTCHours(cue.hour);
  const wallMs = calendar.getTime();
  let result = wallMs;
  for (let i = 0; i < 3; i++) {
    const [y, m, d, h, min, sec] = localCalendarParts(result, timezone);
    const observedWallMs = Date.UTC(y!, m! - 1, d!, h!, min!, sec!);
    result += wallMs - observedWallMs;
  }
  return result;
}

/**
 * Segments a chat's recent messages into an active live window vs stale history,
 * applying the 3-way stale-topic lifecycle (drop noise / read-only background / extract assets).
 */
export function segmentWeChatContext(
  messages: readonly WeChatContextMessage[],
  now = Date.now(),
  config: Partial<WeChatContextWindowConfig> = {},
): SegmentedWeChatContext {
  const cfg: WeChatContextWindowConfig = {
    timezone: config.timezone ?? DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG.timezone,
    hardGapMinutes: Math.max(12, Math.min(15, config.hardGapMinutes ?? DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG.hardGapMinutes)),
    maxActiveMessages: Math.max(15, Math.min(20, config.maxActiveMessages ?? DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG.maxActiveMessages)),
    recentBackgroundMaxAgeMinutes: Math.max(30, config.recentBackgroundMaxAgeMinutes ?? DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG.recentBackgroundMaxAgeMinutes),
  };

  if (messages.length === 0) {
    return {
      activeMessages: [],
      staleMessages: [],
      backgroundSummary: null,
      droppedNoiseCount: 0,
      extractedAssets: { facts: [], futureCommitments: [], stickerCandidates: [] },
      lateReplyGuidance: null,
    };
  }

  const sorted = [...messages].sort((a, b) => a.timestamp - b.timestamp);
  const hardGapMs = cfg.hardGapMinutes * 60_000;
  const recentBgCutoff = now - cfg.recentBackgroundMaxAgeMinutes * 60_000;

  // Walk backwards from the latest message to locate the active contiguous topic segment
  const latest = sorted[sorted.length - 1]!;
  let activeStartIdx = sorted.length;
  if (now - latest.timestamp <= hardGapMs) {
    activeStartIdx = sorted.length - 1;
    let count = 1;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (count >= cfg.maxActiveMessages) break;
      const gap = sorted[i + 1]!.timestamp - sorted[i]!.timestamp;
      if (gap > hardGapMs) break;
      activeStartIdx = i;
      count += 1;
    }
  }

  const activeMessages = sorted.slice(activeStartIdx);
  const staleMessages = sorted.slice(0, activeStartIdx);

  let droppedNoiseCount = 0;
  const bgSnippets: string[] = [];
  const facts: ExtractedSocialFact[] = [];
  const futureCommitments: ExtractedFutureCommitment[] = [];
  const stickerCandidates: WeChatContextMessage[] = [];

  for (const m of staleMessages) {
    if (m.mediaKind === 'emoji' || /^\[(?:动画表情|表情|表情包|sticker|emoji)/i.test(m.text.trim())) {
      stickerCandidates.push(m);
    }

    const commitment = extractFutureCommitment(m, m.timestamp, cfg.timezone);
    if (commitment) {
      futureCommitments.push(commitment);
    }

    if (isPureWaterChatNoise(m.text)) {
      droppedNoiseCount += 1;
      continue;
    }

    if (FACT_SIGNAL_PATTERN.test(m.text) && m.text.trim().length >= 8) {
      facts.push({
        senderId: m.senderId,
        ...(m.senderName ? { senderName: m.senderName } : {}),
        text: m.text.trim().slice(0, 200),
        timestamp: m.timestamp,
      });
    }

    // Only recent stale messages (within 15min - 2h) enter the read-only background summary
    if (m.timestamp >= recentBgCutoff) {
      const who = m.senderName || m.senderId;
      const compact = m.text.replace(/\s+/g, ' ').trim().slice(0, 48);
      if (compact) bgSnippets.push(`${who}提到「${compact}」`);
    }
  }

  let backgroundSummary: string | null = null;
  if (bgSnippets.length > 0) {
    const selected = bgSnippets.slice(-3).join('；');
    backgroundSummary = `${BACKGROUND_HEADER} 前段闲聊曾涉及：${selected}。`;
  }

  const lateReplyGuidance = activeMessages.length === 0 && staleMessages.length > 0
    ? '当前回复针对已超 15 分钟的旧消息，若确需补答请采用引用回复或在句首加“刚爬楼看到前面问的…”自然过渡，否则保持静默。'
    : null;

  return {
    activeMessages,
    staleMessages,
    backgroundSummary,
    droppedNoiseCount,
    extractedAssets: {
      facts,
      futureCommitments,
      stickerCandidates,
    },
    lateReplyGuidance,
  };
}

function extractTopicTokens(text: string): Set<string> {
  const cleaned = text
    .replace(/<\?xml[\s\S]*?\?>/gi, ' ')
    .replace(/<msg\b[\s\S]*<\/msg>/gi, ' ')
    .replace(/\[引用\s+[^：:\]]+[：:]「[^」]*」\]/g, ' ')
    .replace(/\[图片自动识别文字\]:[\s\S]*$/g, ' ')
    .toLowerCase();
  const matches = cleaned.match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2,4}/g) ?? [];
  const stop = new Set(['哈哈', '哈哈哈', '确实', '可以', '好的', '行吧', '这个', '那个', '怎么', '什么', '不是', '就是', '一下', '一个', '真的', '觉得', '今天', '现在', '图片', '消息', '表情']);
  const tokens = new Set<string>();
  for (const m of matches) {
    if (stop.has(m)) continue;
    tokens.add(m);
    if (/^[\u4e00-\u9fff]{3,4}$/.test(m)) {
      for (let i = 0; i < m.length - 1; i += 1) {
        const bi = m.slice(i, i + 2);
        if (!stop.has(bi)) tokens.add(bi);
      }
    }
  }
  return tokens;
}

function hasTokenOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const tok of a) {
    if (b.has(tok)) return true;
  }
  return false;
}

/**
 * Lightweight deterministic multi-party thread disentanglement:
 * Groups active chat messages into 1-3 concurrent threads by quote links, `@` targets,
 * rapid A↔B alternation, and topic token overlap so Xi knows *who* is talking to *whom* about *what*.
 */
export function analyzeGroupThreads(
  messages: readonly WeChatContextMessage[],
  opts: {
    selfId?: string;
    aliasResolver?: (name: string) => string | null;
    knownMemberNames?: readonly string[];
  } = {},
): GroupThreadAnalysis {
  if (messages.length === 0) {
    return { threads: [], activeThread: null, summaryForPrompt: null };
  }
  const sorted = [...messages].sort((a, b) => a.timestamp - b.timestamp).slice(-18);
  const selfNames = new Set(['__xi_self__', '曦', '小曦', 'xi', ...(opts.selfId ? [opts.selfId.trim().toLowerCase()] : [])]);
  const isSelf = (id?: string, name?: string) =>
    Boolean((id && selfNames.has(id.trim().toLowerCase())) || (name && selfNames.has(name.trim().toLowerCase())));

  interface InternalThread {
    id: string;
    participantMap: Map<string, string>;
    messages: WeChatContextMessage[];
    tokens: Set<string>;
    includesXi: boolean;
    explicitDirectedAway: boolean;
    lastTimestamp: number;
    lastSenderId: string;
  }

  const threads: InternalThread[] = [];
  const PUBLIC_OPEN_RE = /(?:大家|你们|群里|有人吗|谁知道|推荐|看看这个|\[图片画面\]|\[图片消息\])/;
  const knownNameToId = new Map<string, string>();
  const allCandidateNames = new Set<string>(opts.knownMemberNames ?? []);
  for (const m of sorted) {
    if (m.senderName?.trim() && m.senderId?.trim()) {
      knownNameToId.set(m.senderName.trim().toLowerCase(), m.senderId.trim());
      if (!isSelf(m.senderId, m.senderName)) allCandidateNames.add(m.senderName.trim());
    }
  }
  const knownVocativeNames = [...allCandidateNames];

  for (const msg of sorted) {
    const msgTokens = extractTopicTokens(msg.text);
    const bodyWithoutQuote = msg.text.replace(/^\[引用\s+[^：:\]]+[：:]「[^」]*」\]\s*/, '').trim();

    // Detect explicit target from quote metadata, `[引用 名字：「…」]`, `@target`, or conservative non-@ vocative name
    let targetName = msg.quotedSender?.trim() || '';
    let targetId = msg.quotedSenderId?.trim() || '';
    let quotedSnippet = msg.quotedText?.trim() || '';
    if (!targetName) {
      const qm = msg.text.match(/^\[引用\s+([^：:\]]+)[：:]「([^」]*)」\]/);
      if (qm) {
        targetName = qm[1]!.trim();
        quotedSnippet = qm[2]!.trim();
      }
    }
    const atMatches = [...bodyWithoutQuote.matchAll(/@([^\s\u2005@]{1,24})/g)].map((m) => (m[1] ?? '').trim()).filter(Boolean);
    const atOther = atMatches.find((t) => !isSelf(t, t) && !/^(?:所有人|all)$/i.test(t));
    if (!targetName && atOther) targetName = atOther;
    if (!targetName && !msg.isMentionedMe && !msg.isQuotedMe && !isSelf(msg.senderId, msg.senderName) && knownVocativeNames.length > 0) {
      const senderLower = msg.senderName?.trim().toLowerCase() ?? '';
      const otherNames = knownVocativeNames.filter((n) => n.toLowerCase() !== senderLower);
      const vocativeHit = matchVocativeOtherMember(bodyWithoutQuote, otherNames, selfNames);
      if (vocativeHit) targetName = vocativeHit;
    }
    if (!targetId && targetName) {
      targetId = opts.aliasResolver?.(targetName) ?? knownNameToId.get(targetName.toLowerCase()) ?? '';
    }

    const msgIsSelf = isSelf(msg.senderId, msg.senderName);
    const targetIsSelf = Boolean(msg.isMentionedMe || msg.isQuotedMe || isSelf(targetId, targetName));
    const quotedIsPublicMedia = /^\[(?:图片|表情包)/.test(quotedSnippet);
    const explicitlyDirectedAtOther = !msgIsSelf && !targetIsSelf
      && Boolean((targetName || targetId) && (!quotedSnippet || !quotedIsPublicMedia))
      && !PUBLIC_OPEN_RE.test(bodyWithoutQuote);

    // Order candidate threads by recency (most recently active first)
    const recentThreads = [...threads].sort((a, b) => b.lastTimestamp - a.lastTimestamp);

    // Find best matching existing thread (within 5 minutes)
    let matched: InternalThread | null = null;
    for (const t of recentThreads) {
      if (msg.timestamp - t.lastTimestamp > 5 * 60_000) continue;
      // 1. Direct target match (quote or @ someone in this thread)
      if (targetId && t.participantMap.has(targetId)) { matched = t; break; }
      if (targetName && [...t.participantMap.values()].some((n) => n.toLowerCase() === targetName.toLowerCase())) {
        matched = t;
        break;
      }
    }
    if (!matched && !explicitlyDirectedAtOther) {
      // 2. Topic token overlap with a recent thread
      for (const t of recentThreads) {
        if (msg.timestamp - t.lastTimestamp > 4 * 60_000) continue;
        if (hasTokenOverlap(msgTokens, t.tokens)) { matched = t; break; }
      }
    }
    if (!matched && !explicitlyDirectedAtOther) {
      // 3. Same-sender continuation or rapid recent flow (<= 90s) into the most recently active compatible thread
      for (const candidate of recentThreads) {
        if (msg.timestamp - candidate.lastTimestamp > 90_000) break;
        const candidateNonXi = [...candidate.participantMap.keys()].filter((id) => !isSelf(id, candidate.participantMap.get(id)));
        const alreadyIn = candidate.participantMap.has(msg.senderId);
        if (alreadyIn || !candidate.explicitDirectedAway || candidateNonXi.length !== 2) {
          matched = candidate;
          break;
        }
      }
    }

    if (!matched) {
      matched = {
        id: `t${threads.length + 1}`,
        participantMap: new Map<string, string>(),
        messages: [],
        tokens: new Set<string>(),
        includesXi: false,
        explicitDirectedAway: false,
        lastTimestamp: msg.timestamp,
        lastSenderId: msg.senderId,
      };
      threads.push(matched);
    }

    matched.messages.push(msg);
    matched.participantMap.set(msg.senderId, msg.senderName || msg.senderId);
    if (targetName && !targetIsSelf && targetName !== '消息') {
      const resolvedTargetId = targetId || knownNameToId.get(targetName.toLowerCase()) || `alias:${targetName}`;
      if (!matched.participantMap.has(resolvedTargetId)) {
        matched.participantMap.set(resolvedTargetId, targetName);
      }
    }
    if (msgIsSelf || targetIsSelf) matched.includesXi = true;
    if (explicitlyDirectedAtOther) matched.explicitDirectedAway = true;
    for (const tok of msgTokens) matched.tokens.add(tok);
    matched.lastTimestamp = msg.timestamp;
    matched.lastSenderId = msg.senderId;
  }

  const orderedThreads = [...threads].sort((a, b) => a.lastTimestamp - b.lastTimestamp);
  const normalized: WeChatConversationThread[] = orderedThreads.slice(-3).map((t) => {
    const participantIds = [...t.participantMap.keys()];
    const participants = [...t.participantMap.values()];
    const nonXiIds = participantIds.filter((id) => !isSelf(id, t.participantMap.get(id)));
    const distinctSpeakers = new Set(t.messages.map((m) => m.senderId));
    // Count speaker alternations inside this thread
    let alternations = 0;
    for (let i = 1; i < t.messages.length; i += 1) {
      if (t.messages[i]!.senderId !== t.messages[i - 1]!.senderId) alternations += 1;
    }
    const isDyad = !t.includesXi && nonXiIds.length === 2 && (alternations >= 1 || t.explicitDirectedAway);
    const establishedDyad = isDyad && alternations >= 2 && distinctSpeakers.size === 2;
    const latestMsg = t.messages[t.messages.length - 1]!;
    // Once two participants are in an established 1-on-1 dyad (alternations >= 2), sending an image or sticker
    // inside that exchange does NOT convert it into an open group share.
    const latestIsPublic = PUBLIC_OPEN_RE.test(latestMsg.text)
      || (!establishedDyad && (latestMsg.mediaKind === 'image' || latestMsg.mediaKind === 'emoji'));
    // Multi-party drift guard: even if Xi spoke earlier in a busy thread, when the last 4 messages are an
    // active back-and-forth among >= 2 other humans with zero Xi participation or mention/quote, Xi should step back.
    const recentTail = t.messages.slice(-4);
    const recentTailHasXi = recentTail.some(
      (m) => isSelf(m.senderId, m.senderName) || Boolean(m.isMentionedMe || m.isQuotedMe),
    );
    const recentTailSpeakers = new Set(recentTail.map((m) => m.senderId));
    let recentTailAlternations = 0;
    for (let i = 1; i < recentTail.length; i += 1) {
      if (recentTail[i]!.senderId !== recentTail[i - 1]!.senderId) recentTailAlternations += 1;
    }
    const driftedAwayFromXi = recentTail.length >= 4
      && !recentTailHasXi
      && recentTailSpeakers.size >= 2
      && recentTailAlternations >= 2
      && !latestIsPublic;
    const isDirectedAwayFromXi = (!t.includesXi && !latestIsPublic && (
      t.explicitDirectedAway
      || establishedDyad
    )) || driftedAwayFromXi;
    const hintParts = t.messages
      .slice(-2)
      .map((m) => m.text.replace(/^\[引用\s+[^：:\]]+[：:]「[^」]*」\]\s*/, '').replace(/\[图片自动识别文字\]:[\s\S]*$/g, '').replace(/\s+/g, ' ').trim().slice(0, 26))
      .filter(Boolean);
    return {
      id: t.id,
      participantIds,
      participants,
      messageCount: t.messages.length,
      includesXi: t.includesXi,
      isDyad,
      isDirectedAwayFromXi,
      topicHint: hintParts.join(' / ') || '闲聊',
      lastTimestamp: t.lastTimestamp,
      lastSenderId: t.lastSenderId,
    };
  });

  const activeThread = normalized[normalized.length - 1] ?? null;
  const summaryLines = normalized.map((t, idx) => {
    const tag = t.isDirectedAwayFromXi
      ? '双人定向互答·曦未参与(除非直接喊曦或公共话题否则勿插嘴)'
      : t.isDyad
        ? '双人对话·曦未参与'
        : t.includesXi
          ? '曦参与中'
          : '群公共闲聊';
    const arrow = t.participants.length === 2 ? t.participants.join(' ↔ ') : t.participants.join('、');
    return `线程${idx + 1}[${tag}]: ${arrow}（${t.messageCount}条，内容：${t.topicHint}）`;
  });

  return {
    threads: normalized,
    activeThread,
    summaryForPrompt: summaryLines.length > 0 ? `[当前群聊对话结构]\n${summaryLines.join('\n')}` : null,
  };
}

/**
 * Pre-send context freshness verification (calibrated for lively multi-bubble group chats):
 * - Collapses rapid same-sender multi-bubble bursts (<=15s) into 1 logical turn and ignores pure filler noise.
 * - Checks topic shift via token overlap against baseline messages so lively same-topic reactions don't falsely cancel replies.
 */
export function checkPreSendFreshness(
  snapshotLastTs: number,
  currentBuffer: readonly WeChatContextMessage[],
  opts: { isProactive: boolean; isDirectMentionOrQuestion?: boolean; hardGapMinutes?: number; now?: number },
): PreSendFreshnessVerdict {
  const now = opts.now ?? Date.now();
  const hardGapMs = (opts.hardGapMinutes ?? 12) * 60_000;
  const newer = currentBuffer.filter((m) => m.timestamp > snapshotLastTs);
  const newMessageCount = newer.length;

  // Check if a hard silence/topic gap occurred since the reply was drafted
  if (snapshotLastTs > 0 && now - snapshotLastTs > hardGapMs && opts.isProactive) {
    return {
      action: 'cancel',
      newMessageCount,
      reason: '排队期间已超过话题新鲜度窗口，放弃过时的主动插话。',
    };
  }

  // Collapse rapid same-sender bursts (<=15s) and skip pure water-chat filler when counting meaningful turns
  const meaningfulNewer: WeChatContextMessage[] = [];
  let meaningfulTurns = 0;
  let lastMeaningfulSender = '';
  let lastMeaningfulTs = 0;
  for (const m of newer) {
    if (isPureWaterChatNoise(m.text)) continue;
    meaningfulNewer.push(m);
    const sameBurst = m.senderId === lastMeaningfulSender && m.timestamp - lastMeaningfulTs <= 15_000;
    if (!sameBurst) {
      meaningfulTurns += 1;
      lastMeaningfulSender = m.senderId;
    }
    lastMeaningfulTs = m.timestamp;
  }

  // Detect genuine topic shift relative to the recent snapshot baseline
  const baseline = currentBuffer.filter((m) => m.timestamp <= snapshotLastTs).slice(-4);
  const baselineTokens = new Set<string>();
  for (const b of baseline) {
    for (const tok of extractTopicTokens(b.text)) baselineTokens.add(tok);
  }
  const newerTokens = new Set<string>();
  for (const m of meaningfulNewer) {
    for (const tok of extractTopicTokens(m.text)) newerTokens.add(tok);
  }
  const hasClosingAfterSnapshot = newer.some((m) => /(?:先忙了|去忙了|先撤了|晚安|拜拜|先睡了|回聊|回头聊)/.test(m.text.trim()));
  if (hasClosingAfterSnapshot && newMessageCount >= 2) {
    return {
      action: 'cancel',
      newMessageCount,
      reason: '排队期间群聊已出现明显收尾/道别消息，取消滞后发送。',
    };
  }
  const topicShifted = meaningfulTurns >= 2 && baselineTokens.size > 0 && newerTokens.size > 0 && !hasTokenOverlap(baselineTokens, newerTokens);

  if (opts.isDirectMentionOrQuestion) {
    if (meaningfulTurns >= 3) {
      return {
        action: 'quote_or_transition',
        newMessageCount,
        transitionPrefix: '刚爬楼看到前面问的，',
        reason: `排队期间群内新增 ${meaningfulTurns} 轮有效发言，为直接提问自动添加爬楼过渡。`,
      };
    }
    return {
      action: 'send',
      newMessageCount,
      reason: '上下文仍保持新鲜，可正常发出。',
    };
  }

  if (opts.isProactive) {
    if ((meaningfulTurns >= 3 && topicShifted) || meaningfulTurns >= 5) {
      return {
        action: 'cancel',
        newMessageCount,
        reason: `排队期间群内新增 ${meaningfulTurns} 轮实质消息${topicShifted ? '且话题已切换' : ''}，取消本次主动插话。`,
      };
    }
    return {
      action: 'send',
      newMessageCount,
      reason: '同话题热闹跟聊中，上下文仍新鲜，可正常发出。',
    };
  }

  // Non-proactive natural reply / Engaged follow-up: allow lively same-topic banter; only cancel on clear topic flip or >=6 turns
  if (meaningfulTurns >= 6 || (meaningfulTurns >= 4 && topicShifted) || (snapshotLastTs > 0 && now - snapshotLastTs >= 180_000 && meaningfulTurns >= 3)) {
    return {
      action: 'cancel',
      newMessageCount,
      reason: `排队期间群内已刷过 ${meaningfulTurns} 轮实质消息${topicShifted ? '且话题已翻篇' : ''}，取消过时插话。`,
    };
  }

  return {
    action: 'send',
    newMessageCount,
    reason: '上下文仍保持新鲜，可正常发出。',
  };
}

export type WeChatIntentMode = 'serious' | 'question' | 'share' | 'chitchat';
export type WeChatContentDensity = 'normal' | 'high';

const HIGH_DENSITY_MARKER_RE = /\[左侧\/对方\]|\[右侧\/发图人\]|聊天记录截图|核心重点[：:]|\[合并转发聊天记录|\[分享链接|\[小程序|关键价格与优惠条件[：:]/;

/**
 * Determines whether the current turn carries high information density (long text >= 80 chars,
 * >= 2 media attachments, chat screenshots, merged forward logs, or shared links/cards) so
 * Stage 1 can switch from crisp single-line banter (`short`) to clear explanation (`clear`).
 */
export function classifyWeChatContentDensity(opts: {
  turnText: string;
  mediaCount?: number;
  historyTexts?: readonly string[];
}): WeChatContentDensity {
  const mediaCount = Math.max(0, Math.floor(opts.mediaCount ?? 0));
  if (mediaCount >= 2) return 'high';
  const rawTurn = String(opts.turnText ?? '').trim();
  if (HIGH_DENSITY_MARKER_RE.test(rawTurn)) return 'high';
  const plainTurn = rawTurn
    .replace(/^\[引用\s+[^：:\]]+[：:]「[^」]*」\]\s*/g, '')
    .replace(/\[图片画面\]:[\s\S]*$/g, '')
    .replace(/\[图片自动识别文字\]:[\s\S]*$/g, '')
    .replace(/@[^\s@]+/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (plainTurn.length >= 80) return 'high';
  for (const h of (opts.historyTexts ?? []).slice(-4)) {
    if (HIGH_DENSITY_MARKER_RE.test(h)) return 'high';
  }
  return 'normal';
}

export function classifyWeChatIntent(text: string, hasMedia = false): WeChatIntentMode {
  // Strip raw WeChat XML (`<?xml version="1.0"?><msg>...`) before intent checks so XML `?` never misclassifies images as questions
  const cleaned = text
    .replace(/<\?xml[\s\S]*?\?>/gi, ' ')
    .replace(/<msg\b[\s\S]*<\/msg>/gi, ' ')
    .trim();
  if (SERIOUS_OR_SENSITIVE_PATTERN.test(cleaned)) return 'serious';
  if (/吗|呢|几|多少|怎么|哪个|什么|啥|如何|为何|为什么|咋|推荐|帮我|是不是|[?？]/.test(cleaned)) return 'question';
  if (hasMedia || /买了|去了|拍了|今天吃|你看|好看|刚做/.test(cleaned)) return 'share';
  return 'chitchat';
}

export const WECHAT_INTENT_GUIDANCE: Record<WeChatIntentMode, string> = {
  serious: '用平实稳重的大白话回应，不玩梗、不发表情包。',
  question: '先直接说结论，再补一两句大白话，每条尽量 4-15 字（多句用换行分开），不要用 Markdown，看不到原图细节就直说。',
  share: '用日常大白话自然接一两句短话（每条 4-15 字），别逐条念图里的字（Do not recite OCR），别硬加反问句。',
  chitchat: '像真人微信随口聊天一样发 1-2 条短句（每条 4-15 字），不用网文/测评热词；对方收尾道别就简短结束，不抛新问题。',
};
