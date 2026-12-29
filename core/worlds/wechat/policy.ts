/**
 * WeChat Channel Policy Engine (P1 / P1.5):
 * - Private chat & group chat whitelists (default-safe: only `filehelper` allowed until configured)
 * - Owner vs External role classification (`ownerIds` -> owner; everyone else -> external)
 * - Hard block on non-owner local writes / command execution / social posting (W1-4 / W3-3)
 * - Emergency mute switch per chat ("先别回了 / 安静会儿", W4-1)
 * - Group `@mention` gate & self-message suppression
 * - Three-layer token-bucket rate limiting:
 *   Layer 1: per-turn bubble cap (3-4 bubbles, <= 1 sticker)
 *   Layer 2: 1-minute per-chat short window (private <= 10/min, group <= 7/min)
 *   Layer 3: global long-window anti-ban floor (5min <= 22, 1h <= 90)
 * - Dynamic pacing with elapsed-transport-time deduction (target 1.5s-3.5s, 0ms wait if transport took >= target)
 * - Consecutive-failure circuit breaker (2 failures -> 2/min conservative mode + owner alert)
 * - SHA-256 content fingerprinting for idempotency / anti-duplicate dispatch
 */
import { createHash } from 'node:crypto';

export type WeChatSenderRole = 'owner' | 'external';

export interface WeChatPolicyConfig {
  /** Whitelisted private chat IDs (e.g. `['filehelper', 'wxid_...']`). */
  allowedPrivateUsers: string[];
  /** Owner private chat IDs authorized to trigger workspace writes via WeChat (e.g. `['filehelper', 'wxid_owner']`). */
  ownerIds: string[];
  /** Whitelisted group chat IDs (e.g. `['123456@chatroom']`). */
  allowedGroupChats: string[];
  /** When true, group inbound messages must explicitly @mention this account. */
  requireGroupMention: boolean;
  /** When true, unmentioned group messages always route through the natural Reply Gate observation lane even if requireGroupMention is false. */
  groupNaturalReplyEnabled?: boolean;
  /** When false, disables Layer 1/2/3 & circuit-breaker rate limits (whitelist, mute, serial queue & idempotency remain enforced). Default: true. */
  rateLimitsEnabled?: boolean;
  /** Legacy per-minute cap; acts as fallback cap if explicitly set below short-window defaults. */
  maxMessagesPerMinute: number;
  /** Layer 1: Maximum bubbles emitted in a single logical reply turn (default 4, range 1-4; 0 = unlimited). */
  maxBubblesPerTurn?: number;
  /** Layer 1: Maximum stickers allowed in a single logical reply turn (default 1). */
  maxStickersPerTurn?: number;
  /** Layer 2: 1-minute burst ceiling for private chats (default 10; 0 = unlimited). */
  privateShortWindowPerMin?: number;
  /** Layer 2: 1-minute burst ceiling for group chats (default 7; 0 = unlimited). */
  groupShortWindowPerMin?: number;
  /** Layer 3: Global 5-minute anti-ban ceiling across all chats (default 22; 0 = unlimited). */
  longWindow5MinMax?: number;
  /** Layer 3: Global 1-hour anti-ban ceiling across all chats (default 90; 0 = unlimited). */
  longWindow1HourMax?: number;
  /** Minimum delay (ms) target between consecutive outbound bubbles (default 1500). */
  bubbleGapMinMs?: number;
  /** Maximum delay (ms) target between consecutive outbound bubbles (default 3500). */
  bubbleGapMaxMs?: number;
  /** Legacy fixed sendDelayMs (ms); used as ceiling fallback when bubbleGapMinMs/MaxMs are omitted. */
  sendDelayMs: number;
  /** Consecutive transport failures before tripping conservative circuit breaker (default 2). */
  circuitBreakerFailureThreshold?: number;
  /** Conservative global messages/minute while circuit breaker is active (default 2). */
  circuitBreakerConservativePerMin?: number;
  /** Whether sending requires explicit Core UI confirmation (pet bubble). */
  requireSendApproval: boolean;
  /** Default duration (minutes) for an emergency mute command. */
  emergencyMuteMinutes: number;
  /** CAPABILITY-GAP: outbound voice attachments stay disabled until native SILK voice bubbles are supported. */
  outboundVoiceEnabled: boolean;
}

export interface NormalizedWeChatPolicyConfig extends WeChatPolicyConfig {
  rateLimitsEnabled: boolean;
  maxBubblesPerTurn: number;
  maxStickersPerTurn: number;
  privateShortWindowPerMin: number;
  groupShortWindowPerMin: number;
  longWindow5MinMax: number;
  longWindow1HourMax: number;
  bubbleGapMinMs: number;
  bubbleGapMaxMs: number;
  circuitBreakerFailureThreshold: number;
  circuitBreakerConservativePerMin: number;
}

export interface WeChatInboundMessage {
  chatId: string;
  senderId: string;
  senderName?: string;
  isGroup: boolean;
  groupId?: string;
  isMentionedMe: boolean;
  fromSelf: boolean;
  text: string;
  msgId?: string;
  serverId?: string;
  localId?: string;
  mediaMd5?: string;
  pattedTargetId?: string;
  msgType?: string | number;
  fileName?: string;
  quotedText?: string;
  quotedSender?: string;
  quotedSenderId?: string;
  quotedServerId?: string;
  isQuotedMe?: boolean;
  isPattedMe?: boolean;
  recalledMsgId?: string;
  timestamp?: number;
  turnMessages?: WeChatInboundMessage[];
}

export interface OutboundPolicyVerdict {
  allowed: boolean;
  reason?: string;
  retryAfterMs?: number;
  layer?: 'whitelist' | 'mute' | 'circuit-breaker' | 'short-window' | 'long-window-5m' | 'long-window-1h';
}

export interface CircuitBreakerTransition {
  tripped: boolean;
  recovered: boolean;
  consecutiveFailures: number;
  conservativeMode: boolean;
}

export interface RateLimitSnapshot {
  rateLimitsEnabled: boolean;
  conservativeMode: boolean;
  consecutiveFailures: number;
  circuitBreakerActivatedAt: number | null;
  sentLast1MinGlobal: number;
  sentLast5MinGlobal: number;
  sentLast1HourGlobal: number;
  limits: {
    maxBubblesPerTurn: number;
    maxStickersPerTurn: number;
    privateShortWindowPerMin: number;
    groupShortWindowPerMin: number;
    longWindow5MinMax: number;
    longWindow1HourMax: number;
    conservativePerMin: number;
  };
}

export const DEFAULT_WECHAT_POLICY: NormalizedWeChatPolicyConfig = {
  allowedPrivateUsers: ['filehelper'],
  ownerIds: ['filehelper'],
  allowedGroupChats: [],
  requireGroupMention: true,
  rateLimitsEnabled: true,
  maxMessagesPerMinute: 10,
  maxBubblesPerTurn: 4,
  maxStickersPerTurn: 1,
  privateShortWindowPerMin: 10,
  groupShortWindowPerMin: 7,
  longWindow5MinMax: 22,
  longWindow1HourMax: 90,
  bubbleGapMinMs: 1500,
  bubbleGapMaxMs: 3500,
  sendDelayMs: 3500,
  circuitBreakerFailureThreshold: 2,
  circuitBreakerConservativePerMin: 2,
  requireSendApproval: true,
  emergencyMuteMinutes: 30,
  outboundVoiceEnabled: false,
};

const ONE_MIN_MS = 60_000;
const FIVE_MIN_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

const EMERGENCY_MUTE_PATTERNS: readonly RegExp[] = [
  /(?:先别回|别回了|先别说话|别说话了|别说话|先别说|等下再说话|等下再说|待会再说|等会再说|先别吭声|别吭声|安静会|安静一下|闭嘴|别吵了|别插嘴|别插话|别搭话|先消停|消停会|别bb|别哔哔|先停一下|暂停回复|别发了|静音|改好了(?:我)?(?:叫|喊)你|修好(?:了)?(?:我)?(?:叫|喊)你|stop\s+replying|be\s+quiet|mute\s+now|shut\s+up)/i,
];

const RESUME_MUTE_PATTERNS: readonly RegExp[] = [
  /(?:可以回了|可以说话了|可以说了|恢复回复|继续聊|回来聊|解除静音|取消静音|unmute|resume\s+replying|(?:^|[\s，。！？,!?])(?:已经)?(?:改好了|修好了)(?:$|[\s，。！？,!?]|出来|可以|来聊))/i,
];

export function parseWeChatIdList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((item) => String(item ?? '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(/[\s,;，；]+/u).map((item) => item.trim()).filter(Boolean))];
  }
  return [];
}

export function isGroupChatId(chatId: string): boolean {
  return chatId.trim().endsWith('@chatroom');
}

export function isWeChatDirectWakeup(msg: WeChatInboundMessage, selfId?: string): boolean {
  if (msg.isMentionedMe || msg.isQuotedMe || msg.isPattedMe) return true;
  if (msg.pattedTargetId && selfId && msg.pattedTargetId === selfId) return true;
  if (msg.quotedSenderId && selfId && msg.quotedSenderId.trim() === selfId.trim()) return true;
  const selfAliases = ['self', 'me', '我', '曦', '小曦', 'Xi', ...(selfId ? [selfId.trim()] : [])];
  if ((msg.quotedText || msg.quotedSenderId) && msg.quotedSender && selfAliases.includes(msg.quotedSender.trim())) return true;
  if (/(?:^|[\s，。！？,!?])@(?:曦|小曦)(?:[\s\u2005，。！？,!?]|$)/i.test(msg.text)) return true;
  return /拍了拍\s*[“"]?(?:我|曦|Xi)[”"]?(?:\s|$|的)/i.test(msg.text);
}

function mentionsXiByName(text: string): boolean {
  return /(?:曦|小曦|(?:^|[\s，。！？,!?@])xi(?:$|[\s\u2005，。！？,!?]))/i.test(text);
}

function isTargetingAnotherGroupMember(msg: WeChatInboundMessage, selfId?: string): boolean {
  if (isWeChatDirectWakeup(msg, selfId)) return false;
  if (msg.quotedText || msg.quotedSender || msg.quotedSenderId) return true;
  // Explicitly @-mentioning another person (e.g. `@老王 闭嘴`) while not mentioning Xi
  if (/(?:^|[\s，。！？,!?])@[^\s\u2005，。！？,!?]{1,24}/.test(msg.text)) return true;
  return false;
}

export function hashWeChatPayload(chatId: string, text: string): string {
  return createHash('sha256').update(`${chatId.trim()}\n${text.trim()}`, 'utf8').digest('hex');
}

export function isEmergencyMuteCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/(?:取消静音|解除静音|恢复回复|可以回了|可以说话了|可以说了|unmute|resume\s+replying)/i.test(trimmed)) {
    return false;
  }
  return EMERGENCY_MUTE_PATTERNS.some((re) => re.test(trimmed));
}

export function isResumeCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/(?:先别|别说话|别回|等下再|等会再|待会再|改好了(?:我)?(?:叫|喊)你|修好(?:了)?(?:我)?(?:叫|喊)你)/i.test(trimmed)) {
    return false;
  }
  return RESUME_MUTE_PATTERNS.some((re) => re.test(trimmed));
}

export class WeChatDispatchCancelled extends Error {}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(new WeChatDispatchCancelled('WeChat dispatch cancelled')); return; }
  const done = () => { signal?.removeEventListener('abort', abort); resolve(); };
  const timer = setTimeout(done, ms);
  const abort = () => { clearTimeout(timer); reject(new WeChatDispatchCancelled('WeChat dispatch cancelled')); };
  signal?.addEventListener('abort', abort, { once: true });
});

function clampRange(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function clampRangeOrZero(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (Math.floor(n) === 0) return 0;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export class WeChatPolicyEngine {
  private readonly globalSentTimestamps: number[] = [];
  private readonly chatSentTimestamps = new Map<string, number[]>();
  private readonly mutedUntil = new Map<string, number>();
  private readonly revisions = new Map<string, number>();
  private readonly chatControllers = new Map<string, AbortController>();
  private readonly chatTurnLocks = new Map<string, Promise<unknown>>();
  private tail: Promise<unknown> = Promise.resolve();
  private lastDispatchStartAt = 0;
  private lastDispatchDurationMs = 0;
  private consecutiveFailures = 0;
  private circuitBreakerActive = false;
  private circuitBreakerActivatedAt: number | null = null;
  private selfAccountId: string | undefined;
  private readonly turnBudgets = new Map<string, { bubbles: number; stickers: number; at: number }>();

  private readonly getConfig: () => WeChatPolicyConfig;
  private readonly randomFn: () => number;

  constructor(getConfig: () => WeChatPolicyConfig, randomFn: () => number = Math.random) {
    this.getConfig = getConfig;
    this.randomFn = randomFn;
  }

  setSelfAccount(id: string | null | undefined): void { this.selfAccountId = id?.trim() || undefined; }

  getSelfAccount(): string | undefined { return this.selfAccountId; }

  isDirectWakeup(msg: WeChatInboundMessage): boolean { return isWeChatDirectWakeup(msg, this.selfAccountId); }

  consumeTurnBubble(turnId: string | undefined, sticker: boolean, now = Date.now()): void {
    if (!turnId) return;
    const cfg = this.snapshot();
    if (!cfg.rateLimitsEnabled) return;
    for (const [id, budget] of this.turnBudgets) if (now - budget.at > 24 * ONE_HOUR_MS) this.turnBudgets.delete(id);
    const budget = this.turnBudgets.get(turnId) ?? { bubbles: 0, stickers: 0, at: now };
    const bubbleExceeded = cfg.maxBubblesPerTurn > 0 && budget.bubbles >= cfg.maxBubblesPerTurn;
    const stickerExceeded = sticker && budget.stickers >= cfg.maxStickersPerTurn;
    if (bubbleExceeded || stickerExceeded) {
      throw new WeChatDispatchCancelled('WeChat logical reply turn bubble/sticker budget exceeded');
    }
    budget.bubbles += 1;
    if (sticker) budget.stickers += 1;
    this.turnBudgets.set(turnId, budget);
  }

  snapshot(): NormalizedWeChatPolicyConfig {
    const raw = this.getConfig();
    const allowedPrivateUsers = parseWeChatIdList(raw.allowedPrivateUsers);
    const ownerIds = parseWeChatIdList(raw.ownerIds);
    const rateLimitsEnabled = raw.rateLimitsEnabled !== false;
    const legacyPerMin = clampRange(raw.maxMessagesPerMinute, 1, 20, DEFAULT_WECHAT_POLICY.maxMessagesPerMinute);
    const privateShortWindowPerMin = raw.privateShortWindowPerMin !== undefined
      ? clampRangeOrZero(raw.privateShortWindowPerMin, 1, 20, DEFAULT_WECHAT_POLICY.privateShortWindowPerMin)
      : Math.min(DEFAULT_WECHAT_POLICY.privateShortWindowPerMin, legacyPerMin);
    const groupShortWindowPerMin = raw.groupShortWindowPerMin !== undefined
      ? clampRangeOrZero(raw.groupShortWindowPerMin, 1, 15, DEFAULT_WECHAT_POLICY.groupShortWindowPerMin)
      : Math.min(DEFAULT_WECHAT_POLICY.groupShortWindowPerMin, legacyPerMin);
    const bubbleGapMinMs = clampRange(raw.bubbleGapMinMs, 0, 15_000, DEFAULT_WECHAT_POLICY.bubbleGapMinMs);
    const bubbleGapMaxMs = Math.max(
      bubbleGapMinMs,
      clampRange(raw.bubbleGapMaxMs ?? raw.sendDelayMs, 0, 15_000, DEFAULT_WECHAT_POLICY.bubbleGapMaxMs),
    );
    const sendDelayMs = clampRange(raw.sendDelayMs, 0, 15_000, DEFAULT_WECHAT_POLICY.sendDelayMs);

    return {
      allowedPrivateUsers,
      ownerIds,
      allowedGroupChats: parseWeChatIdList(raw.allowedGroupChats),
      requireGroupMention: raw.requireGroupMention !== false,
      groupNaturalReplyEnabled: raw.groupNaturalReplyEnabled === true,
      rateLimitsEnabled,
      maxMessagesPerMinute: legacyPerMin,
      maxBubblesPerTurn: clampRangeOrZero(raw.maxBubblesPerTurn, 1, 4, DEFAULT_WECHAT_POLICY.maxBubblesPerTurn),
      maxStickersPerTurn: clampRange(raw.maxStickersPerTurn, 0, 1, DEFAULT_WECHAT_POLICY.maxStickersPerTurn),
      privateShortWindowPerMin,
      groupShortWindowPerMin,
      longWindow5MinMax: clampRangeOrZero(raw.longWindow5MinMax, 5, 50, DEFAULT_WECHAT_POLICY.longWindow5MinMax),
      longWindow1HourMax: clampRangeOrZero(raw.longWindow1HourMax, 10, 200, DEFAULT_WECHAT_POLICY.longWindow1HourMax),
      bubbleGapMinMs,
      bubbleGapMaxMs,
      sendDelayMs,
      circuitBreakerFailureThreshold: clampRange(
        raw.circuitBreakerFailureThreshold,
        1,
        10,
        DEFAULT_WECHAT_POLICY.circuitBreakerFailureThreshold,
      ),
      circuitBreakerConservativePerMin: clampRange(
        raw.circuitBreakerConservativePerMin,
        1,
        5,
        DEFAULT_WECHAT_POLICY.circuitBreakerConservativePerMin,
      ),
      requireSendApproval: raw.requireSendApproval !== false,
      emergencyMuteMinutes: clampRange(raw.emergencyMuteMinutes, 1, 1440, DEFAULT_WECHAT_POLICY.emergencyMuteMinutes),
      outboundVoiceEnabled: raw.outboundVoiceEnabled === true,
    };
  }

  /** Classifies a sender as `owner` (only in owner private chats or matching ownerIds) vs `external`. */
  resolveSenderRole(senderId: string, chatId?: string): WeChatSenderRole {
    const cfg = this.snapshot();
    const s = senderId.trim();
    const c = (chatId ?? '').trim();
    if (c && isGroupChatId(c)) {
      return cfg.ownerIds.includes(s) ? 'owner' : 'external';
    }
    if (s && (!c || c === s) && cfg.ownerIds.includes(s) && cfg.allowedPrivateUsers.includes(s)) return 'owner';
    return 'external';
  }

  /**
   * Strict privilege boundary (W1-4 / W3-3):
   * Only the owner in a direct whitelisted private chat may trigger local workspace writes,
   * command execution, or social media publishing via WeChat. Group chats and external contacts
   * are permanently denied.
   */
  canTriggerLocalWrite(msg: Pick<WeChatInboundMessage, 'chatId' | 'senderId' | 'isGroup'>): boolean {
    if (msg.isGroup || isGroupChatId(msg.chatId)) return false;
    return this.resolveSenderRole(msg.senderId, msg.chatId) === 'owner'
      && this.snapshot().allowedPrivateUsers.includes(msg.chatId);
  }

  muteChat(chatId: string, minutes?: number, now = Date.now()): number {
    const normalized = chatId.trim();
    const durationMin = minutes ?? this.snapshot().emergencyMuteMinutes;
    const until = now + Math.max(1, durationMin) * ONE_MIN_MS;
    this.mutedUntil.set(normalized, until);
    this.invalidateChat(normalized);
    return until;
  }

  chatRevision(chatId: string): number {
    return this.revisions.get(chatId.trim()) ?? 0;
  }

  invalidateChat(chatId: string): void {
    const key = chatId.trim();
    this.revisions.set(key, this.chatRevision(key) + 1);
    this.chatControllers.get(key)?.abort();
    this.chatControllers.delete(key);
  }

  unmuteChat(chatId: string): boolean {
    return this.mutedUntil.delete(chatId.trim());
  }

  isChatMuted(chatId: string, now = Date.now()): boolean {
    const normalized = chatId.trim();
    const until = this.mutedUntil.get(normalized);
    if (!until) return false;
    if (now >= until) {
      this.mutedUntil.delete(normalized);
      return false;
    }
    return true;
  }

  listMutedChats(now = Date.now()): Array<{ chatId: string; mutedUntil: string }> {
    const active: Array<{ chatId: string; mutedUntil: string }> = [];
    for (const [chatId, until] of this.mutedUntil.entries()) {
      if (now >= until) {
        this.mutedUntil.delete(chatId);
      } else {
        active.push({ chatId, mutedUntil: new Date(until).toISOString() });
      }
    }
    return active;
  }

  recordSendOutcome(ok: boolean, now = Date.now()): CircuitBreakerTransition {
    const cfg = this.snapshot();
    if (ok) {
      const recovered = this.circuitBreakerActive;
      this.consecutiveFailures = 0;
      this.circuitBreakerActive = false;
      this.circuitBreakerActivatedAt = null;
      return {
        tripped: false,
        recovered,
        consecutiveFailures: 0,
        conservativeMode: false,
      };
    }

    this.consecutiveFailures += 1;
    let tripped = false;
    if (!this.circuitBreakerActive && this.consecutiveFailures >= cfg.circuitBreakerFailureThreshold) {
      this.circuitBreakerActive = true;
      this.circuitBreakerActivatedAt = now;
      tripped = true;
    }
    return {
      tripped,
      recovered: false,
      consecutiveFailures: this.consecutiveFailures,
      conservativeMode: this.circuitBreakerActive,
    };
  }

  isCircuitBreakerActive(): boolean {
    return this.circuitBreakerActive;
  }

  resetCircuitBreaker(): void {
    this.consecutiveFailures = 0;
    this.circuitBreakerActive = false;
    this.circuitBreakerActivatedAt = null;
  }

  lastTransportDurationMs(): number {
    return this.lastDispatchDurationMs;
  }

  rateLimitSnapshot(now = Date.now()): RateLimitSnapshot {
    this.pruneWindows(now);
    const cfg = this.snapshot();
    const minCutoff = now - ONE_MIN_MS;
    const fiveMinCutoff = now - FIVE_MIN_MS;
    return {
      rateLimitsEnabled: cfg.rateLimitsEnabled,
      conservativeMode: this.circuitBreakerActive,
      consecutiveFailures: this.consecutiveFailures,
      circuitBreakerActivatedAt: this.circuitBreakerActivatedAt,
      sentLast1MinGlobal: this.globalSentTimestamps.filter((ts) => ts >= minCutoff).length,
      sentLast5MinGlobal: this.globalSentTimestamps.filter((ts) => ts >= fiveMinCutoff).length,
      sentLast1HourGlobal: this.globalSentTimestamps.length,
      limits: {
        maxBubblesPerTurn: cfg.maxBubblesPerTurn,
        maxStickersPerTurn: cfg.maxStickersPerTurn,
        privateShortWindowPerMin: cfg.privateShortWindowPerMin,
        groupShortWindowPerMin: cfg.groupShortWindowPerMin,
        longWindow5MinMax: cfg.longWindow5MinMax,
        longWindow1HourMax: cfg.longWindow1HourMax,
        conservativePerMin: cfg.circuitBreakerConservativePerMin,
      },
    };
  }

  shouldProcessInbound(msg: WeChatInboundMessage, now = Date.now()): boolean {
    if (msg.fromSelf) return false;
    const cfg = this.snapshot();
    const chatId = msg.chatId.trim();

    if (msg.isGroup || isGroupChatId(chatId)) {
      const groupId = (msg.groupId || chatId).trim();
      if (!cfg.allowedGroupChats.includes(groupId)) return false;

      const isOwner = this.resolveSenderRole(msg.senderId, groupId) === 'owner';
      const directTarget = this.isDirectWakeup(msg);
      const namedXi = mentionsXiByName(msg.text);
      const targetingOther = isTargetingAnotherGroupMember(msg, this.selfAccountId);
      // Emergency mute in groups: owner OR any whitelisted group member telling Xi to be quiet
      // (ignores messages explicitly @-mentioning or quoting another group member like `@老王 闭嘴`).
      if ((directTarget || isOwner || !targetingOther) && isEmergencyMuteCommand(msg.text)) {
        this.muteChat(groupId, undefined, now);
        return false;
      }
      // Resume in groups: owner, explicit @/quote to Xi, or a member calling Xi by name (`小曦可以说话了`)
      if ((directTarget || isOwner || namedXi) && isResumeCommand(msg.text) && this.isChatMuted(groupId, now)) {
        this.unmuteChat(groupId);
        return true;
      }
      if (this.isChatMuted(groupId, now)) return false;
      if ((cfg.requireGroupMention || cfg.groupNaturalReplyEnabled) && !this.isDirectWakeup(msg)) return false;
      return true;
    }

    const whitelisted = cfg.allowedPrivateUsers.includes(chatId) && msg.senderId.trim() === chatId;
    if (!whitelisted) return false;

    if (isEmergencyMuteCommand(msg.text)) {
      this.muteChat(chatId, undefined, now);
      return false;
    }
    if (isResumeCommand(msg.text) && this.isChatMuted(chatId, now)) {
      this.unmuteChat(chatId);
      return true;
    }
    if (this.isChatMuted(chatId, now)) return false;
    return true;
  }

  checkOutbound(chatId: string, now = Date.now(), includeRate = true): OutboundPolicyVerdict {
    const normalized = chatId.trim();
    if (!normalized) {
      return {
        allowed: false,
        layer: 'whitelist',
        reason: 'chatId 不能为空，请先用 wechat_sessions 或 wechat_contacts 获取精确会话 ID。',
      };
    }
    if (this.isChatMuted(normalized, now)) {
      return {
        allowed: false,
        layer: 'mute',
        reason: `会话 ${normalized} 当前处于急停静默状态，已拦截发送。如需恢复请调用 wechat_mute(action="unmute") 或等待静默结束。`,
      };
    }
    const cfg = this.snapshot();
    const isGroup = isGroupChatId(normalized);
    if (isGroup) {
      if (!cfg.allowedGroupChats.includes(normalized)) {
        return {
          allowed: false,
          layer: 'whitelist',
          reason: `群聊 ${normalized} 不在微信白名单（worlds.wechat.allowedGroupChats）中，已拦截发送。`,
        };
      }
    } else if (!cfg.allowedPrivateUsers.includes(normalized)) {
      return {
        allowed: false,
        layer: 'whitelist',
        reason: `私聊对象 ${normalized} 不在微信白名单（worlds.wechat.allowedPrivateUsers）中，已拦截发送。`,
      };
    }

    if (!includeRate) return { allowed: true };
    return this.checkRateLayers(normalized, now);
  }

  checkRateLayers(chatId: string, now = Date.now()): OutboundPolicyVerdict {
    this.pruneWindows(now);
    const cfg = this.snapshot();
    if (!cfg.rateLimitsEnabled) {
      return { allowed: true };
    }
    const normalized = chatId.trim();
    const isGroup = isGroupChatId(normalized);

    // Circuit breaker conservative ceiling (global 2/min by default)
    if (this.circuitBreakerActive) {
      const global1Min = this.globalSentTimestamps.filter((ts) => ts >= now - ONE_MIN_MS);
      if (global1Min.length >= cfg.circuitBreakerConservativePerMin) {
        const retryAfterMs = Math.max(1, global1Min[0]! + ONE_MIN_MS + 1 - now);
        return {
          allowed: false,
          layer: 'circuit-breaker',
          retryAfterMs,
          reason: `连续发送失败已触发熔断保守模式（全局限频 ${cfg.circuitBreakerConservativePerMin} 条/分钟），请稍后再试。`,
        };
      }
    }

    // Layer 2: per-chat 1-minute short burst window (0 = unlimited)
    const shortLimit = isGroup ? cfg.groupShortWindowPerMin : cfg.privateShortWindowPerMin;
    const chatList = this.chatSentTimestamps.get(normalized) ?? [];
    if (shortLimit > 0 && chatList.length >= shortLimit) {
      const retryAfterMs = Math.max(1, chatList[0]! + ONE_MIN_MS + 1 - now);
      return {
        allowed: false,
        layer: 'short-window',
        retryAfterMs,
        reason: `已触发${isGroup ? '群聊' : '私聊'} 1 分钟突发限频（上限 ${shortLimit} 条/分钟），请稍后再试。`,
      };
    }

    // Layer 3a: global 5-minute medium window (0 = unlimited)
    const global5Min = this.globalSentTimestamps.filter((ts) => ts >= now - FIVE_MIN_MS);
    if (cfg.longWindow5MinMax > 0 && global5Min.length >= cfg.longWindow5MinMax) {
      const retryAfterMs = Math.max(1, global5Min[0]! + FIVE_MIN_MS + 1 - now);
      return {
        allowed: false,
        layer: 'long-window-5m',
        retryAfterMs,
        reason: `已触发全局 5 分钟防封限频（上限 ${cfg.longWindow5MinMax} 条/5分钟），请稍后再试。`,
      };
    }

    // Layer 3b: global 1-hour anti-ban floor (0 = unlimited)
    if (cfg.longWindow1HourMax > 0 && this.globalSentTimestamps.length >= cfg.longWindow1HourMax) {
      const retryAfterMs = Math.max(1, this.globalSentTimestamps[0]! + ONE_HOUR_MS + 1 - now);
      return {
        allowed: false,
        layer: 'long-window-1h',
        retryAfterMs,
        reason: `已触发全局 1 小时防封底线（上限 ${cfg.longWindow1HourMax} 条/小时），请稍后再试。`,
      };
    }

    return { allowed: true };
  }

  /**
   * Serializes an entire multi-bubble logical turn (text bubbles + optional paired sticker)
   * per chatId so concurrent streams (e.g. main-session `wechat_send` vs isolated `deliverSocial`)
   * never interleave bubbles (`A1 -> B1 -> A2 -> B2`).
   */
  async withChatTurnLock<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const key = chatId.trim() || '__global__';
    const prev = this.chatTurnLocks.get(key) ?? Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    const settled = run.then(() => undefined, () => undefined);
    this.chatTurnLocks.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.chatTurnLocks.get(key) === settled) {
        this.chatTurnLocks.delete(key);
      }
    }
  }

  /**
   * Serializes outbound dispatches with dynamic pacing (deducting elapsed transport duration)
   * and enforces all three token-bucket layers plus the conservative circuit breaker.
   */
  async enqueueOutbound<T>(
    task: () => Promise<T>,
    extraDelayMs = 0,
    scope?: { chatId: string; signal?: AbortSignal; current?: () => boolean; bypassRateLimits?: boolean },
  ): Promise<T> {
    const revision = scope ? this.chatRevision(scope.chatId) : 0;
    let signal = scope?.signal;
    if (scope) {
      let controller = this.chatControllers.get(scope.chatId);
      if (!controller) { controller = new AbortController(); this.chatControllers.set(scope.chatId, controller); }
      signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    }
    const assertCurrent = () => {
      if (scope && (signal?.aborted || this.chatRevision(scope.chatId) !== revision
        || scope.current?.() === false || this.isChatMuted(scope.chatId))) {
        throw new WeChatDispatchCancelled('WeChat queued reply was cancelled');
      }
    };
    const run = async (): Promise<T> => {
      const cfg = this.snapshot();
      const rand = Math.max(0, Math.min(1, this.randomFn()));
      const targetGapMs = Math.round(cfg.bubbleGapMinMs + rand * Math.max(0, cfg.bubbleGapMaxMs - cfg.bubbleGapMinMs));
      // Subtract elapsed time since previous dispatch started (so an ~8s transport send yields 0ms extra wait)
      const spacingWait = this.lastDispatchStartAt > 0
        ? Math.max(0, this.lastDispatchStartAt + targetGapMs - Date.now())
        : 0;
      const waitMs = Math.max(spacingWait, Math.max(0, Math.min(120_000, Math.floor(extraDelayMs))));
      assertCurrent();
      if (waitMs > 0) await sleep(waitMs, signal);
      assertCurrent();

      if (scope) {
        if (!scope.bypassRateLimits) {
          let rateVerdict = this.checkRateLayers(scope.chatId, Date.now());
          while (!rateVerdict.allowed) {
            await sleep(Math.max(1, rateVerdict.retryAfterMs ?? 1000), signal);
            assertCurrent();
            rateVerdict = this.checkRateLayers(scope.chatId, Date.now());
          }
        } else if (this.circuitBreakerActive) {
          // Even during continuous human replies, still respect conservative circuit-breaker protection if transport is actively failing
          let rateVerdict = this.checkRateLayers(scope.chatId, Date.now());
          while (!rateVerdict.allowed && rateVerdict.layer === 'circuit-breaker') {
            await sleep(Math.max(1, rateVerdict.retryAfterMs ?? 1000), signal);
            assertCurrent();
            rateVerdict = this.checkRateLayers(scope.chatId, Date.now());
          }
        }
        const verdict = this.checkOutbound(scope.chatId, Date.now(), false);
        if (!verdict.allowed) throw new WeChatDispatchCancelled(verdict.reason);
      }

      const startedAt = Date.now();
      this.lastDispatchStartAt = startedAt;
      this.recordDispatchTimestamp(scope?.chatId ?? '', startedAt);
      try {
        return await task();
      } finally {
        this.lastDispatchDurationMs = Math.max(0, Date.now() - startedAt);
      }
    };
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private recordDispatchTimestamp(chatId: string, ts: number): void {
    this.pruneWindows(ts);
    this.globalSentTimestamps.push(ts);
    const normalized = chatId.trim();
    if (normalized) {
      const list = this.chatSentTimestamps.get(normalized) ?? [];
      list.push(ts);
      this.chatSentTimestamps.set(normalized, list);
    }
  }

  private pruneWindows(now: number): void {
    const hourCutoff = now - ONE_HOUR_MS;
    while (this.globalSentTimestamps.length > 0 && this.globalSentTimestamps[0]! < hourCutoff) {
      this.globalSentTimestamps.shift();
    }
    const minCutoff = now - ONE_MIN_MS;
    for (const [chatId, list] of this.chatSentTimestamps.entries()) {
      while (list.length > 0 && list[0]! < minCutoff) {
        list.shift();
      }
      if (list.length === 0) {
        this.chatSentTimestamps.delete(chatId);
      }
    }
  }
}
