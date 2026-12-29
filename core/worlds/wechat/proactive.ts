import type { WeChatSocialStore, WeChatProactiveState } from './social-graph.ts';
/**
 * WeChat Proactive Communication, SSE Group Heat Model & Engaged Presence Engine (P1.5 / W5-1, W5-2):
 * - Enforces `quietHours` hard silence for all proactive WeChat outreach
 * - Manages owner proactive reach-out cooldowns (heartbeat / pomodoro / alarm / Douyin patrol)
 * - SSE-driven Group Heat Model (Hot / Warm / Cold) decoupled from slow pet heartbeats:
 *   - Hot: >= 6 messages in 3 min (>= 2 speakers) -> evaluate every 8-12 msgs or 2-4 min; chime-in delay 15-90s
 *   - Warm: 1-5 messages in 10 min -> evaluate every 8-15 min
 *   - Cold: silent >= 20 min -> dormant until woken by new SSE messages
 * - `@mention` / quoted reply / pat wakeup resets group cooldown & daily quota and opens a 5-8 min
 *   `Engaged` window allowing 1-2 unmentioned follow-up turns without consuming proactive quota
 * - Exits `Engaged` automatically on closing signals, serious/sensitive topics, or > 5 min silence
 */
import { isWithinQuietHours } from '../../proactive/config.ts';
import { isConversationClosing } from './pacing.ts';

export type WeChatGroupHeat = 'hot' | 'warm' | 'cold';
export type WeChatWakeupTrigger = 'mention' | 'quote' | 'pat';

export interface WeChatProactiveConfig {
  enabled: boolean;
  /** When false, disables cold-group silence / low-activity blocking for whitelisted groups. Default: true. */
  coldGroupGuardEnabled?: boolean;
  /**
   * Natural group-friend mode (Reply Gate + [NO_REPLY]):
   * When true, unmentioned whitelisted group messages bypass the rigid 45min / 3-per-day icebreaker cap
   * and let isolated cognition naturally decide whether to join or stay silent (`[NO_REPLY]`). Default: false.
   */
  groupNaturalReplyEnabled?: boolean;
  /** Minimum seconds between unmentioned natural replies in the same group when not in Engaged state (default 150; 0 = none). */
  groupNaturalReplyCooldownSec?: number;
  /** Maximum unmentioned natural replies per group per rolling hour (default 6; 0 = unlimited). */
  groupNaturalReplyMaxPerHour?: number;
  /** Enable daytime proactive conversation starters in completely silent whitelisted groups. Default: false. */
  silentGroupChatterEnabled?: boolean;
  /** Minutes a whitelisted group must remain silent before a daytime proactive starter can fire (default 210 = 3.5h). */
  silentGroupIdleMinutes?: number;
  /** Local daytime start hour (0-23, inclusive) for silent-group proactive chatter (default 10). */
  silentGroupDayStartHour?: number;
  /** Local daytime end hour (1-24, exclusive) for silent-group proactive chatter (default 22). */
  silentGroupDayEndHour?: number;
  /** Maximum silent-group proactive starters per group per calendar day (default 2). */
  silentGroupMaxPerDay?: number;
  /** Quiet hours start (HH:MM, 24h). Default: "23:00". */
  quietHoursStart: string;
  /** Quiet hours end (HH:MM, 24h). Default: "08:00". */
  quietHoursEnd: string;
  /** Minimum minutes between proactive messages to owner. Default: 30. */
  ownerCooldownMinutes: number;
  /** Minimum minutes between proactive icebreakers in the same group. Default: 45. */
  groupCooldownMinutes: number;
  /** Maximum proactive icebreakers per group per calendar day. Default: 3. */
  maxGroupIcebreakersPerDay: number;
  /** Interest keywords Xi naturally enjoys chiming in on. */
  interestTopics: string[];
  /** SSE Heat Model: hot window length in minutes (default 3). */
  hotWindowMinutes?: number;
  /** SSE Heat Model: minimum messages in hot window to classify Hot (default 6). */
  hotMinMessages?: number;
  /** SSE Heat Model: minimum distinct speakers in hot window (default 2). */
  hotMinSpeakers?: number;
  /** SSE Heat Model: messages between evaluations while Hot (default 10; range 8-12). */
  hotEvalMsgInterval?: number;
  /** SSE Heat Model: minutes between evaluations while Hot (default 3; range 2-4). */
  hotEvalMinMinutes?: number;
  /** SSE Heat Model: warm window length in minutes (default 10). */
  warmWindowMinutes?: number;
  /** SSE Heat Model: minutes between evaluations while Warm (default 10; range 8-15). */
  warmEvalMinMinutes?: number;
  /** SSE Heat Model: idle minutes before group transitions to Cold dormant (default 20). */
  coldIdleMinutes?: number;
  /** Minimum randomized chime-in delay (ms) when Hot topic matches (default 15000). */
  hotChimeDelayMinMs?: number;
  /** Maximum randomized chime-in delay (ms) when Hot topic matches (default 90000). */
  hotChimeDelayMaxMs?: number;
  /** Engaged presence sliding duration in minutes after @mention/quote/pat/reply (default 8). */
  engagedDurationMinutes?: number;
  /** Maximum unmentioned follow-up turns during Engaged state (0 = unlimited continuous dialogue while active; default 0). */
  engagedMaxFollowUpTurns?: number;
  /** Silent timeout in minutes to auto-exit Engaged state when nobody replies (default 6). */
  engagedSilentExitMinutes?: number;
}

export const DEFAULT_WECHAT_PROACTIVE_CONFIG: WeChatProactiveConfig = {
  enabled: true,
  coldGroupGuardEnabled: true,
  groupNaturalReplyEnabled: false,
  groupNaturalReplyCooldownSec: 150,
  groupNaturalReplyMaxPerHour: 6,
  silentGroupChatterEnabled: false,
  silentGroupIdleMinutes: 210,
  silentGroupDayStartHour: 10,
  silentGroupDayEndHour: 22,
  silentGroupMaxPerDay: 2,
  quietHoursStart: '23:00',
  quietHoursEnd: '08:00',
  ownerCooldownMinutes: 30,
  groupCooldownMinutes: 45,
  maxGroupIcebreakersPerDay: 3,
  interestTopics: ['咖啡', '动漫', '二次元', '画图', 'AI', '抖音', '游戏', '猫', '音乐', '美食', '电影', '旅行'],
  hotWindowMinutes: 3,
  hotMinMessages: 6,
  hotMinSpeakers: 2,
  hotEvalMsgInterval: 10,
  hotEvalMinMinutes: 3,
  warmWindowMinutes: 10,
  warmEvalMinMinutes: 10,
  coldIdleMinutes: 20,
  hotChimeDelayMinMs: 15_000,
  hotChimeDelayMaxMs: 90_000,
  engagedDurationMinutes: 5,
  engagedMaxFollowUpTurns: 2,
  engagedSilentExitMinutes: 4,
};

export interface ProactiveDecision {
  allowed: boolean;
  reason: string;
  matchedTopics?: string[];
  cooldownRemainingMs?: number;
  heat?: WeChatGroupHeat;
  chimeInDelayMs?: number;
  heartflow?: { relevance: number; atmosphere: number; opportunity: number; timing: number; energy: number; total: number };
}

export interface GroupContextSample {
  senderId: string;
  senderName?: string;
  text: string;
  timestamp: number;
  msgId?: string;
  mediaKind?: string;
  quotedSender?: string;
  quotedSenderId?: string;
  quotedText?: string;
  isQuotedMe?: boolean;
  isMentionedMe?: boolean;
}

export interface WeChatGroupEngagedState {
  active: boolean;
  activatedAt: number;
  expiresAt: number;
  lastActivityAt: number;
  followUpTurnsUsed: number;
  maxFollowUpTurns: number;
  trigger: WeChatWakeupTrigger;
  engagedSpeakers: string[];
}

export interface EngagedFollowUpDecision {
  engaged: boolean;
  allowFollowUp: boolean;
  reason: string;
  exited?: boolean;
  downgradeToReplyGate?: boolean;
}

interface GroupHeatTracker {
  heat: WeChatGroupHeat;
  messagesSinceEval: number;
  lastEvalAt: number;
  lastMessageAt: number;
}

export const SERIOUS_OR_SENSITIVE_PATTERN = /吵架|分手|去世|生病|住院|车祸|出事|受伤|急诊|抢救|裁员|辞职|破产|报警|起诉|官司|抑郁|崩溃|懵了|慌了|别闹|严肃|正经事|开会中/;

function dayKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export class WeChatProactiveEngine {
  private readonly states = new Map<string, WeChatProactiveState>();
  private readonly groupHeatTrackers = new Map<string, GroupHeatTracker>();
  private readonly groupEngagedStates = new Map<string, WeChatGroupEngagedState>();
  private readonly lastNaturalGroupReplyAt = new Map<string, number>();
  private readonly naturalGroupReplyTimestamps = new Map<string, number[]>();
  private readonly coldIgnorePenaltyByChat = new Map<string, { count: number; untilMs: number }>();

  private readonly getConfig: () => WeChatProactiveConfig;

  constructor(getConfig: () => WeChatProactiveConfig, private readonly store?: WeChatSocialStore | null, private readonly timezone?: () => string, private readonly focusActive?: () => boolean) {
    this.getConfig = getConfig;
  }

  private day(now: Date): string {
    return this.timezone ? now.toLocaleDateString('sv-SE', { timeZone: this.timezone() }) : dayKey(now);
  }

  state(chatId: string): WeChatProactiveState {
    return this.store?.getProactiveState(chatId) ?? this.states.get(chatId)
      ?? { chat_id: chatId, last_proactive_at: 0, daily_day: '', daily_count: 0, consecutive_unanswered: 0, backoff_until: 0, energy_level: 1 };
  }

  private save(state: WeChatProactiveState): void {
    if (this.store) this.store.saveProactiveState(state);
    else this.states.set(state.chat_id, state);
  }

  recordInbound(chatId: string): void {
    const state = this.state(chatId);
    this.save({ ...state, consecutive_unanswered: 0, backoff_until: 0, energy_level: Math.min(1, state.energy_level + 0.2) });
  }

  private backoff(chatId: string, now: Date, highPriority = false): ProactiveDecision | null {
    const state = this.state(chatId);
    if (!highPriority && state.consecutive_unanswered >= 2 && state.daily_day === this.day(now))
      return { allowed: false, reason: 'Two unanswered proactive turns; casual outreach paused for today.' };
    if (state.backoff_until > now.getTime()) return { allowed: false, reason: 'Unanswered outreach backoff.', cooldownRemainingMs: state.backoff_until - now.getTime() };
    return null;
  }

  private recordSubmitted(chatId: string, cooldownMinutes: number, now: Date): void {
    const state = this.state(chatId);
    const unanswered = state.consecutive_unanswered + 1;
    this.save({ ...state, last_proactive_at: now.getTime(), daily_day: this.day(now),
      daily_count: state.daily_day === this.day(now) ? state.daily_count + 1 : 1,
      consecutive_unanswered: unanswered,
      backoff_until: now.getTime() + cooldownMinutes * 60_000 * (unanswered === 1 ? 2 : 4),
      energy_level: Math.max(0, state.energy_level - 0.15) });
  }

  isQuietNow(now = new Date()): boolean {
    const cfg = this.getConfig();
    const local = this.timezone ? new Date(now.toLocaleString('sv-SE', { timeZone: this.timezone() })) : now;
    return isWithinQuietHours(local, cfg.quietHoursStart, cfg.quietHoursEnd);
  }

  canProactivelyMessageOwner(now = new Date(), chatId = '__owner__', highPriority = false): ProactiveDecision {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return { allowed: false, reason: '微信主动沟通开关（proactiveEnabled）未开启。' };
    }
    if (this.isQuietNow(now)) {
      return {
        allowed: false,
        reason: `当前处于免打扰时段（${cfg.quietHoursStart}-${cfg.quietHoursEnd}），禁止主动发起微信私聊。`,
      };
    }
    const blocked = this.backoff(chatId, now, highPriority);
    if (blocked) return blocked;
    const lastAt = this.state(chatId).last_proactive_at;
    const cooldownMs = Math.max(1, cfg.ownerCooldownMinutes) * 60_000;
    const elapsed = now.getTime() - lastAt;
    if (lastAt > 0 && elapsed < cooldownMs) {
      return {
        allowed: false,
        reason: `距离上次主动私聊主人未满冷却时间（剩余 ${Math.ceil((cooldownMs - elapsed) / 60_000)} 分钟）。`,
        cooldownRemainingMs: cooldownMs - elapsed,
      };
    }
    return { allowed: true, reason: '允许主动私聊主人。' };
  }

  recordOwnerProactive(now = new Date(), chatId = '__owner__'): void {
    this.recordSubmitted(chatId, this.getConfig().ownerCooldownMinutes, now);
  }

  /** Classifies a group's live SSE activity into Hot / Warm / Cold. */
  classifyGroupHeat(
    recentMessages: readonly GroupContextSample[],
    now = new Date(),
  ): WeChatGroupHeat {
    const cfg = this.getConfig();
    const nowMs = now.getTime();
    if (recentMessages.length === 0) return 'cold';

    const newestTs = recentMessages.reduce((max, m) => Math.max(max, m.timestamp), 0);
    const coldIdleMs = Math.max(5, cfg.coldIdleMinutes ?? 20) * 60_000;
    if (nowMs - newestTs >= coldIdleMs) return 'cold';

    const hotWindowMs = Math.max(1, cfg.hotWindowMinutes ?? 3) * 60_000;
    const hotMsgs = recentMessages.filter((m) => m.timestamp >= nowMs - hotWindowMs);
    const hotSpeakers = new Set(hotMsgs.map((m) => m.senderId).filter(Boolean));
    if (hotMsgs.length >= (cfg.hotMinMessages ?? 6) && hotSpeakers.size >= (cfg.hotMinSpeakers ?? 2)) {
      return 'hot';
    }

    const warmWindowMs = Math.max(3, cfg.warmWindowMinutes ?? 10) * 60_000;
    const warmMsgs = recentMessages.filter((m) => m.timestamp >= nowMs - warmWindowMs);
    if (warmMsgs.length >= 1) return 'warm';

    return 'cold';
  }

  /**
   * Called whenever Xi is woken in a group by `@mention`, quoted reply, or pat:
   * resets group icebreaker cooldown & daily quota and activates 5-8 min `Engaged` presence.
   */
  recordGroupWakeup(
    chatId: string,
    trigger: WeChatWakeupTrigger,
    now = new Date(),
    speakerId?: string,
  ): WeChatGroupEngagedState {
    const cfg = this.getConfig();
    const nowMs = now.getTime();
    const durationMin = Math.max(3, cfg.engagedDurationMinutes ?? 5);
    // Default 2 unmentioned follow-up turns; explicit 0 still permits unlimited continuous mode in dedicated tests/config
    const maxTurns = cfg.engagedMaxFollowUpTurns !== undefined
      ? Math.max(0, Math.floor(cfg.engagedMaxFollowUpTurns))
      : (DEFAULT_WECHAT_PROACTIVE_CONFIG.engagedMaxFollowUpTurns ?? 2);

    // Reset cooldown & daily proactive quota on direct wakeup
    const persisted = this.state(chatId);
    this.save({ ...persisted, last_proactive_at: 0, daily_count: 0, consecutive_unanswered: 0, backoff_until: 0 });

    const prevSpeakers = this.groupEngagedStates.get(chatId)?.engagedSpeakers ?? [];
    const nextSpeakers = speakerId?.trim()
      ? [...new Set([...prevSpeakers.slice(-3), speakerId.trim()])]
      : prevSpeakers;

    const state: WeChatGroupEngagedState = {
      active: true,
      activatedAt: nowMs,
      expiresAt: nowMs + durationMin * 60_000,
      lastActivityAt: nowMs,
      followUpTurnsUsed: 0,
      maxFollowUpTurns: maxTurns,
      trigger,
      engagedSpeakers: nextSpeakers,
    };
    this.groupEngagedStates.set(chatId, state);
    return state;
  }

  /** Refreshes the sliding Engaged window whenever Xi or a participant continues the live conversation. */
  touchGroupEngaged(chatId: string, now = new Date(), speakerId?: string): void {
    const state = this.groupEngagedStates.get(chatId);
    if (!state) return;
    const cfg = this.getConfig();
    const nowMs = now.getTime();
    const durationMin = Math.max(3, cfg.engagedDurationMinutes ?? 5);
    state.lastActivityAt = nowMs;
    state.expiresAt = Math.max(state.expiresAt, nowMs + durationMin * 60_000);
    if (speakerId?.trim() && !state.engagedSpeakers.includes(speakerId.trim())) {
      state.engagedSpeakers = [...state.engagedSpeakers.slice(-3), speakerId.trim()];
    }
  }

  getGroupEngagedState(chatId: string, now = new Date()): WeChatGroupEngagedState | null {
    const state = this.groupEngagedStates.get(chatId);
    if (!state) return null;
    const cfg = this.getConfig();
    const nowMs = now.getTime();
    const silentLimitMs = Math.max(1, cfg.engagedSilentExitMinutes ?? 4) * 60_000;
    if (nowMs > state.expiresAt || nowMs - state.lastActivityAt > silentLimitMs) {
      this.groupEngagedStates.delete(chatId);
      return null;
    }
    return state;
  }

  exitGroupEngaged(chatId: string): void {
    this.groupEngagedStates.delete(chatId);
  }

  /** Immediately exits Engaged presence and stretches natural-reply cooldown after an in-chat chatter complaint. */
  recordStyleComplaintPenalty(chatId: string, nowMs = Date.now()): void {
    this.groupEngagedStates.delete(chatId);
    this.recordColdIgnorePenalty(chatId, nowMs);
  }

  /**
   * Evaluates whether an unmentioned group message can receive a natural follow-up turn
   * while Xi is in the `Engaged` state (without consuming proactive icebreaker quota).
   * Respects speaker/thread boundaries: if two other members start a separate exchange away from Xi,
   * downgrades to Reply Gate / silence instead of forcing active follow-up.
   */
  checkGroupEngagedFollowUp(
    chatId: string,
    messageText: string,
    now = new Date(),
    opts: { senderId?: string; isDirectedAwayFromXi?: boolean; threadIncludesXi?: boolean } = {},
  ): EngagedFollowUpDecision {
    const state = this.getGroupEngagedState(chatId, now);
    if (!state) {
      return { engaged: false, allowFollowUp: false, reason: '群聊未处于在场对话态（Engaged）。' };
    }
    if (opts.isDirectedAwayFromXi) {
      return {
        engaged: true,
        allowFollowUp: false,
        downgradeToReplyGate: true,
        reason: '检测到群内他人定向互答（非与曦对话），保持在场但克制不抢话。',
      };
    }
    const trimmedSender = opts.senderId?.trim() ?? '';
    const isSameEngagedSpeaker = !trimmedSender
      || state.engagedSpeakers.length === 0
      || state.engagedSpeakers.includes(trimmedSender);
    if (
      trimmedSender
      && state.engagedSpeakers.length > 0
      && !isSameEngagedSpeaker
      && opts.threadIncludesXi === false
    ) {
      return {
        engaged: true,
        allowFollowUp: false,
        downgradeToReplyGate: true,
        reason: '检测到非当前跟聊对象的独立新线程，降级为读空气旁听（Reply Gate）而非强行接话。',
      };
    }
    const lowEnergyClosingRe = /^(?:嗯+|哦+|好吧|行吧|确实|哈哈+|呵呵+|好的|收到|明白|知道了|这样啊|ok|okay)[。！!.~～\s]*$/i;
    const rawQuestionLike = /[?？]\s*$/.test(messageText.trim())
      || /(?:吗|嘛|呢|啥|什么|怎么|怎么样|推荐|对吧|是不是|能不能|可以吗)[?？!！。\s]*$/.test(messageText.trim());
    // Question exemption only applies when the SAME engaged speaker is continuing a thread that includes Xi
    const isDirectedQuestionFollowUp = rawQuestionLike && isSameEngagedSpeaker && opts.threadIncludesXi !== false;
    if (isConversationClosing(messageText) || (!isDirectedQuestionFollowUp && lowEnergyClosingRe.test(messageText.trim()))) {
      this.groupEngagedStates.delete(chatId);
      return {
        engaged: false,
        allowFollowUp: false,
        exited: true,
        reason: '检测到群聊低能量收尾词，自动退出在场对话态（Engaged）。',
      };
    }
    if (SERIOUS_OR_SENSITIVE_PATTERN.test(messageText)) {
      this.groupEngagedStates.delete(chatId);
      return {
        engaged: false,
        allowFollowUp: false,
        exited: true,
        reason: '检测到严肃/敏感话题，退出在场跟聊态保持克制。',
      };
    }
    if (state.maxFollowUpTurns > 0 && state.followUpTurnsUsed >= state.maxFollowUpTurns) {
      this.groupEngagedStates.delete(chatId);
      return {
        engaged: false,
        allowFollowUp: false,
        exited: true,
        downgradeToReplyGate: true,
        reason: `在场跟聊轮次已达上限（${state.maxFollowUpTurns} 轮），自然退回旁观态。`,
      };
    }
    // Engaged presence decay: when configured for unlimited turns (0), after 2 continuous unmentioned follow-up turns
    // without a fresh question from the same engaged speaker, exit Engaged and downgrade softly to Reply Gate.
    if (state.followUpTurnsUsed >= 2 && !isDirectedQuestionFollowUp) {
      this.groupEngagedStates.delete(chatId);
      return {
        engaged: false,
        allowFollowUp: false,
        exited: true,
        downgradeToReplyGate: true,
        reason: '连续跟聊已满 2 轮且同对话对象未继续向曦提问，退回读空气旁听（Reply Gate）。',
      };
    }
    this.touchGroupEngaged(chatId, now, opts.senderId);
    const turnHint = state.maxFollowUpTurns > 0
      ? `${state.followUpTurnsUsed + 1}/${state.maxFollowUpTurns} 轮`
      : `连续对话第 ${state.followUpTurnsUsed + 1} 轮（不限轮次，直至自然收尾或冷场）`;
    return {
      engaged: true,
      allowFollowUp: true,
      reason: `处于在场对话态（${turnHint}，免消耗主动破冰配额）。`,
    };
  }

  consumeEngagedFollowUp(chatId: string, now = new Date()): void {
    const state = this.groupEngagedStates.get(chatId);
    if (!state) return;
    state.followUpTurnsUsed += 1;
    this.touchGroupEngaged(chatId, now);
    if (state.maxFollowUpTurns > 0 && state.followUpTurnsUsed >= state.maxFollowUpTurns) {
      this.groupEngagedStates.delete(chatId);
    }
  }

  /**
   * SSE-driven adaptive evaluation: tracks group Heat (Hot/Warm/Cold) and only runs full
   * icebreaker eligibility when the heat-appropriate cadence threshold is reached.
   */
  evaluateSseGroupActivity(
    chatId: string,
    recentMessages: readonly GroupContextSample[],
    now = new Date(),
    randomFn: () => number = Math.random,
  ): ProactiveDecision {
    const cfg = this.getConfig();
    const nowMs = now.getTime();
    const heat = this.classifyGroupHeat(recentMessages, now);
    const tracker = this.groupHeatTrackers.get(chatId) ?? {
      heat,
      messagesSinceEval: 0,
      lastEvalAt: 0,
      lastMessageAt: nowMs,
    };
    tracker.heat = heat;
    tracker.messagesSinceEval += 1;
    tracker.lastMessageAt = nowMs;
    this.groupHeatTrackers.set(chatId, tracker);

    const coldGuardEnabled = cfg.coldGroupGuardEnabled !== false;
    if (coldGuardEnabled && heat === 'cold') {
      return {
        allowed: false,
        heat: 'cold',
        reason: '群聊处于 Cold 冷场休眠态（20 分钟无人发言），保持完全休眠等待 SSE 新消息唤醒。',
      };
    }

    const elapsedSinceEvalMs = tracker.lastEvalAt > 0 ? nowMs - tracker.lastEvalAt : Number.POSITIVE_INFINITY;
    if (heat === 'hot') {
      const msgThreshold = Math.max(8, Math.min(12, cfg.hotEvalMsgInterval ?? 10));
      const timeThresholdMs = Math.max(2, Math.min(4, cfg.hotEvalMinMinutes ?? 3)) * 60_000;
      const cadenceDue = tracker.messagesSinceEval >= msgThreshold || elapsedSinceEvalMs >= timeThresholdMs;
      if (!cadenceDue) {
        return {
          allowed: false,
          heat: 'hot',
          reason: `群聊处于 Hot 热聊态，尚未到评估节拍（已累积 ${tracker.messagesSinceEval}/${msgThreshold} 条）。`,
        };
      }
    } else {
      // Warm
      const warmThresholdMs = Math.max(8, Math.min(15, cfg.warmEvalMinMinutes ?? 10)) * 60_000;
      if (elapsedSinceEvalMs < warmThresholdMs) {
        return {
          allowed: false,
          heat: 'warm',
          reason: `群聊处于 Warm 温聊态，评估冷却中（剩余 ${Math.ceil((warmThresholdMs - elapsedSinceEvalMs) / 60_000)} 分钟）。`,
        };
      }
    }

    tracker.messagesSinceEval = 0;
    tracker.lastEvalAt = nowMs;
    const verdict = this.evaluateGroupIcebreaker(chatId, recentMessages, now);
    if (!verdict.allowed) {
      return { ...verdict, heat };
    }

    const rand = Math.max(0, Math.min(1, randomFn()));
    const delayMin = heat === 'hot' ? (cfg.hotChimeDelayMinMs ?? 15_000) : 8_000;
    const delayMax = heat === 'hot' ? (cfg.hotChimeDelayMaxMs ?? 90_000) : 30_000;
    const chimeInDelayMs = Math.round(delayMin + rand * Math.max(0, delayMax - delayMin));
    return {
      ...verdict,
      heat,
      chimeInDelayMs,
    };
  }

  evaluateGroupIcebreaker(
    chatId: string,
    recentMessages: readonly GroupContextSample[],
    now = new Date(),
  ): ProactiveDecision {
    const cfg = this.getConfig();
    const coldGuardEnabled = cfg.coldGroupGuardEnabled !== false;
    const permission = this.canProactivelyMessageGroup(chatId, now);
    if (!permission.allowed) return permission;

    // Require recent lively conversation (>= 3 messages within 15 minutes from >= 2 speakers) when coldGroupGuardEnabled
    const activeWindowCutoff = now.getTime() - 15 * 60_000;
    const recent = recentMessages.filter((m) => m.timestamp >= activeWindowCutoff);
    const speakers = new Set(recent.map((m) => m.senderId).filter(Boolean));
    if (coldGuardEnabled && (recent.length < 3 || speakers.size < 2)) {
      return {
        allowed: false,
        reason: '群内当前偏冷场或单人发言（近 15 分钟活跃消息不足），保持克制不强行插话。',
      };
    }

    const combined = recent.map((m) => m.text).join('\n');
    if (combined && SERIOUS_OR_SENSITIVE_PATTERN.test(combined)) {
      return {
        allowed: false,
        reason: '检测到群内正在进行严肃或敏感讨论，克制不打扰。',
      };
    }

    const synonyms = [['美食', '奶茶', '咖啡', '面包', '今天吃'], ['AI', '写代码', '加班', '编程'], ['猫', '喵', '猫猫']];
    const expanded = new Set(cfg.interestTopics);
    for (const words of synonyms) if (words.some(word => expanded.has(word))) words.forEach(word => expanded.add(word));
    const recurring = new Map<string, number>();
    for (const message of recent) for (const word of new Set(message.text.match(/[a-zA-Z]{2,}|[\u4e00-\u9fff]{2,6}/g) ?? []))
      recurring.set(word, (recurring.get(word) ?? 0) + 1);
    for (const [word, count] of recurring) if (count >= 2 && !SERIOUS_OR_SENSITIVE_PATTERN.test(word)) expanded.add(word);
    const matchedTopics = [...expanded].filter(topic => topic.trim() && combined.toLowerCase().includes(topic.toLowerCase()));
    const state = this.state(chatId);
    const local = this.timezone ? new Date(now.toLocaleString('sv-SE', { timeZone: this.timezone() })) : now;
    const minutes = local.getHours() * 60 + local.getMinutes();
    const peak = (minutes >= 720 && minutes <= 810) || (minutes >= 1200 && minutes <= 1350);
    const dimensions = {
      relevance: matchedTopics.length ? Math.min(30, 20 + matchedTopics.length * 5) : 0,
      atmosphere: Math.min(25, 10 + speakers.size * 5),
      opportunity: recent.some(m => m.mediaKind === 'image' || m.mediaKind === 'emoji' || /[?？]|你看|哈哈|哪个好|买了/.test(m.text)) ? 20 : 5,
      timing: this.focusActive?.() ? 0 : peak ? 15 : minutes >= 1320 ? 3 : 8,
      energy: Math.max(0, Math.round(state.energy_level * 10) - state.consecutive_unanswered * 3),
    };
    const total = Object.values(dimensions).reduce((a, b) => a + b, 0);
    const heat = this.classifyGroupHeat(recentMessages, now);
    if (!coldGuardEnabled) {
      return {
        allowed: true,
        heat,
        matchedTopics,
        heartflow: { ...dimensions, total },
        reason: `冷场保护已关闭（coldGroupGuardEnabled=false，Heartflow ${total}/100），允许在白名单群聊发言。`,
      };
    }
    return { allowed: total >= 60, heat, matchedTopics,
      heartflow: { ...dimensions, total }, reason: `Heartflow ${total}/100 (threshold 60).` };
  }

  canProactivelyMessageGroup(chatId: string, now = new Date(), highPriority = false): ProactiveDecision {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return { allowed: false, reason: '微信主动沟通未开启。' };
    }
    if (this.isQuietNow(now)) {
      return {
        allowed: false,
        reason: `处于免打扰时段（${cfg.quietHoursStart}-${cfg.quietHoursEnd}），群内保持静默。`,
      };
    }

    const blocked = this.backoff(chatId, now, highPriority);
    if (blocked) return blocked;
    const persisted = this.state(chatId);
    const cooldownMs = Math.max(5, cfg.groupCooldownMinutes) * 60_000;
    const lastAt = persisted.last_proactive_at;
    const elapsed = now.getTime() - lastAt;
    if (lastAt > 0 && elapsed < cooldownMs) {
      return {
        allowed: false,
        reason: `该群主动发言冷却中（剩余 ${Math.ceil((cooldownMs - elapsed) / 60_000)} 分钟）。`,
        cooldownRemainingMs: cooldownMs - elapsed,
      };
    }

    const today = this.day(now);
    const daily = { day: persisted.daily_day, count: persisted.daily_count };
    const todayCount = daily && daily.day === today ? daily.count : 0;
    if (todayCount >= Math.max(1, cfg.maxGroupIcebreakersPerDay)) {
      return {
        allowed: false,
        reason: `该群今日主动破冰已达上限（${todayCount}/${cfg.maxGroupIcebreakersPerDay}），克制防刷屏。`,
      };
    }

    return { allowed: true, reason: 'Group proactive cooldown and quiet-hours checks passed.' };
  }

  recordGroupIcebreaker(chatId: string, now = new Date()): void {
    this.recordSubmitted(chatId, this.getConfig().groupCooldownMinutes, now);
  }

  /** Records a 10-minute cold-ignore feedback event, stretching that group's natural chime-in cooldown for 2 hours. */
  recordColdIgnorePenalty(chatId: string, nowMs = Date.now()): void {
    const prev = this.coldIgnorePenaltyByChat.get(chatId);
    const activeCount = prev && prev.untilMs > nowMs ? prev.count : 0;
    const nextCount = Math.min(3, activeCount + 1);
    this.coldIgnorePenaltyByChat.set(chatId, {
      count: nextCount,
      untilMs: nowMs + 2 * 60 * 60_000,
    });
  }

  /**
   * Evaluates whether an unmentioned message in a whitelisted group should be passed to
   * isolated cognition's Reply Gate (`[NO_REPLY]` vs natural reply) with cooldown, hourly cap,
   * affect-energy modulation, and cold-ignore backoff.
   */
  evaluateNaturalGroupReply(
    chatId: string,
    latestMessageText: string,
    now = new Date(),
    opts: { energy?: number } = {},
  ): ProactiveDecision {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.groupNaturalReplyEnabled) {
      return { allowed: false, reason: '群聊自然接茬模式未开启。' };
    }
    if (this.isQuietNow(now)) {
      return { allowed: false, reason: `处于免打扰时段（${cfg.quietHoursStart}-${cfg.quietHoursEnd}）。` };
    }
    if (latestMessageText && SERIOUS_OR_SENSITIVE_PATTERN.test(latestMessageText)) {
      return { allowed: false, reason: '检测到群内正在进行严肃或敏感讨论，保持克制不插话。' };
    }
    const state = this.state(chatId);
    if (state.consecutive_unanswered >= 2 && state.daily_day === this.day(now)) {
      return { allowed: false, reason: '连续 2 次主动接话无人回应，保持安静等待群友新话题。' };
    }
    const nowMs = now.getTime();
    const hourlyCap = cfg.groupNaturalReplyMaxPerHour !== undefined
      ? Math.max(0, Math.floor(cfg.groupNaturalReplyMaxPerHour))
      : (DEFAULT_WECHAT_PROACTIVE_CONFIG.groupNaturalReplyMaxPerHour ?? 6);
    if (hourlyCap > 0) {
      const hourAgo = nowMs - 60 * 60_000;
      const recent = (this.naturalGroupReplyTimestamps.get(chatId) ?? []).filter((ts) => ts >= hourAgo);
      this.naturalGroupReplyTimestamps.set(chatId, recent);
      if (recent.length >= hourlyCap) {
        return {
          allowed: false,
          reason: `该群近 1 小时自然插话已达上限（${recent.length}/${hourlyCap}），保持克制。`,
        };
      }
    }
    const baseCooldownSec = Math.max(0, Math.floor(cfg.groupNaturalReplyCooldownSec ?? DEFAULT_WECHAT_PROACTIVE_CONFIG.groupNaturalReplyCooldownSec ?? 150));
    let effectiveCooldownSec = baseCooldownSec;
    if (baseCooldownSec > 0 && typeof opts.energy === 'number' && Number.isFinite(opts.energy)) {
      if (opts.energy >= 0.75) {
        effectiveCooldownSec = Math.round(baseCooldownSec * 0.85);
      } else if (opts.energy <= 0.25) {
        effectiveCooldownSec = Math.round(baseCooldownSec * 1.8);
      } else if (opts.energy <= 0.4) {
        effectiveCooldownSec = Math.round(baseCooldownSec * 1.4);
      }
    }
    const penalty = this.coldIgnorePenaltyByChat.get(chatId);
    if (penalty && penalty.untilMs > nowMs && penalty.count > 0) {
      const multiplier = 1 + penalty.count * 0.5;
      effectiveCooldownSec = Math.max(effectiveCooldownSec + 120 * penalty.count, Math.round(effectiveCooldownSec * multiplier));
    }
    const lastAt = this.lastNaturalGroupReplyAt.get(chatId) ?? 0;
    const elapsedMs = nowMs - lastAt;
    if (effectiveCooldownSec > 0 && lastAt > 0 && elapsedMs < effectiveCooldownSec * 1000) {
      return {
        allowed: false,
        reason: `群聊自然接茬防抢话冷却中（剩余 ${Math.ceil((effectiveCooldownSec * 1000 - elapsedMs) / 1000)} 秒）。`,
        cooldownRemainingMs: effectiveCooldownSec * 1000 - elapsedMs,
      };
    }
    return { allowed: true, reason: '允许进入群聊自然读空气接茬（Reply Gate）。' };
  }

  recordGroupNaturalReply(chatId: string, now = new Date()): void {
    const nowMs = now.getTime();
    this.lastNaturalGroupReplyAt.set(chatId, nowMs);
    const hourAgo = nowMs - 60 * 60_000;
    const recent = (this.naturalGroupReplyTimestamps.get(chatId) ?? []).filter((ts) => ts >= hourAgo);
    recent.push(nowMs);
    this.naturalGroupReplyTimestamps.set(chatId, recent);
    const state = this.state(chatId);
    this.save({
      ...state,
      daily_day: this.day(now),
      consecutive_unanswered: state.consecutive_unanswered + 1,
    });
  }

  /**
   * Evaluates whether a completely quiet whitelisted group is eligible for a daytime
   * proactive conversation starter (e.g. after 3.5+ hours of silence between 10:00 and 22:00).
   */
  evaluateSilentGroupChatter(
    chatId: string,
    lastActivityAt: number,
    now = new Date(),
  ): ProactiveDecision {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.silentGroupChatterEnabled) {
      return { allowed: false, reason: '静默群白天主动冒泡未开启。' };
    }
    if (this.isQuietNow(now)) {
      return { allowed: false, reason: `处于免打扰时段（${cfg.quietHoursStart}-${cfg.quietHoursEnd}）。` };
    }
    const local = this.timezone ? new Date(now.toLocaleString('sv-SE', { timeZone: this.timezone() })) : now;
    const hour = local.getHours();
    const startHour = Math.max(0, Math.min(23, Math.floor(cfg.silentGroupDayStartHour ?? 10)));
    const endHour = Math.max(startHour + 1, Math.min(24, Math.floor(cfg.silentGroupDayEndHour ?? 22)));
    if (hour < startHour || hour >= endHour) {
      return { allowed: false, reason: `非白天冒泡时段（仅 ${startHour}:00-${endHour}:00 开放）。` };
    }
    const blocked = this.backoff(chatId, now, false);
    if (blocked) return blocked;

    const state = this.state(chatId);
    const idleMin = Math.max(30, Math.floor(cfg.silentGroupIdleMinutes ?? 210));
    const idleMs = idleMin * 60_000;
    const referenceAt = Math.max(lastActivityAt, state.last_proactive_at);
    const silentForMs = now.getTime() - referenceAt;
    if (referenceAt > 0 && silentForMs < idleMs) {
      return {
        allowed: false,
        reason: `群聊静默时长不足（已安静 ${Math.floor(silentForMs / 60_000)}/${idleMin} 分钟）。`,
        cooldownRemainingMs: idleMs - silentForMs,
      };
    }

    const today = this.day(now);
    const maxPerDay = Math.max(1, Math.floor(cfg.silentGroupMaxPerDay ?? 2));
    const todayCount = state.daily_day === today ? state.daily_count : 0;
    if (todayCount >= maxPerDay) {
      return {
        allowed: false,
        reason: `该群今日静默主动冒泡已达上限（${todayCount}/${maxPerDay}）。`,
      };
    }

    return { allowed: true, heat: 'cold', reason: `白名单群已安静 ${Math.floor(silentForMs / 60_000)} 分钟，允许白天轻松冒泡起个小话题。` };
  }

  recordSilentGroupChatter(chatId: string, now = new Date()): void {
    const idleMin = Math.max(30, Math.floor(this.getConfig().silentGroupIdleMinutes ?? 210));
    this.recordSubmitted(chatId, idleMin, now);
  }

  snapshot(now = new Date()): Record<string, unknown> {
    const cfg = this.getConfig();
    const engagedChats: Array<{ chatId: string; trigger: WeChatWakeupTrigger; remainingSec: number; turnsUsed: number }> = [];
    for (const chatId of [...this.groupEngagedStates.keys()]) {
      const st = this.getGroupEngagedState(chatId, now);
      if (st) {
        engagedChats.push({
          chatId,
          trigger: st.trigger,
          remainingSec: Math.max(0, Math.round((st.expiresAt - now.getTime()) / 1000)),
          turnsUsed: st.followUpTurnsUsed,
        });
      }
    }
    const groupHeat: Record<string, WeChatGroupHeat> = {};
    for (const [chatId, tracker] of this.groupHeatTrackers.entries()) {
      groupHeat[chatId] = tracker.heat;
    }
    return {
      enabled: cfg.enabled,
      coldGroupGuardEnabled: cfg.coldGroupGuardEnabled !== false,
      groupNaturalReplyEnabled: cfg.groupNaturalReplyEnabled === true,
      silentGroupChatterEnabled: cfg.silentGroupChatterEnabled === true,
      quietNow: this.isQuietNow(now),
      quietHours: `${cfg.quietHoursStart}-${cfg.quietHoursEnd}`,
      proactiveState: this.store?.listProactiveStates() ?? [...this.states.values()],
      groupCooldownMinutes: cfg.groupCooldownMinutes,
      maxGroupIcebreakersPerDay: cfg.maxGroupIcebreakersPerDay,
      groupHeat,
      engagedChats,
    };
  }
}
