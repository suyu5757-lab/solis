/**
 * Creator Ops Governance (Phase C3 & C4):
 * - Autonomy levels (`L1` / `L2` / `L3`, default `L1`)
 * - Comment sensitivity classifier + active-window & randomized reply pacing (`09:30-22:30`, `15-45s`)
 * - 2-hour Cookie Health Monitor with automatic queue circuit-breaker & WeChat alert payload
 * - 24h / 72h post-mortem review feedback & roleplay/style weight computation
 */
import type { OperationExperienceLog } from '../../../growth/operation-experience.ts';
import type { CreatorPlatform, CreatorPostTask, CreatorTrack } from './post-store.ts';
import type { CreatorPhotoStyleId, CreatorRoleplaySlot } from '../prompt-builder.ts';

export type CreatorAutonomyLevel = 'L1' | 'L2' | 'L3';

export interface CreatorCommentClassification {
  category: 'routine_positive' | 'negative_dispute' | 'commercial_collab' | 'privacy_sensitive';
  requiresOwnerReview: boolean;
  reason: string;
}

const COMMERCIAL_RE = /(?:合作|商务|推广|报价|恰饭|置换|寄拍|团购|vx|v信|微信号|加我|私聊合作|招商|代理)/i;
const PRIVACY_RE = /(?:真人|住哪|地址|电话|手机号|身份证|公司在哪|真名|几岁|结婚|工资|收入)/i;
const NEGATIVE_DISPUTE_RE = /(?:垃圾|骗子|难喝|智商税|举报|抄袭|偷图|侵权|恶心|假货|差评|滚|骂|吵架|黑粉|割韭菜)/i;

/**
 * Classifies an inbound platform comment and determines whether it MUST be escalated
 * to the owner via WeChat regardless of autonomy level.
 */
export function classifyCreatorComment(
  text: string,
  autonomyLevel: CreatorAutonomyLevel = 'L1',
): CreatorCommentClassification {
  const clean = String(text ?? '').trim();
  if (PRIVACY_RE.test(clean)) {
    return { category: 'privacy_sensitive', requiresOwnerReview: true, reason: '涉及个人隐私询问，强制转主人微信审核。' };
  }
  if (COMMERCIAL_RE.test(clean)) {
    return { category: 'commercial_collab', requiresOwnerReview: true, reason: '涉及商务/合作/引流线索，强制转主人微信审核。' };
  }
  if (NEGATIVE_DISPUTE_RE.test(clean)) {
    return { category: 'negative_dispute', requiresOwnerReview: true, reason: '涉及争议或负向情绪评论，强制转主人微信审核。' };
  }
  return {
    category: 'routine_positive',
    requiresOwnerReview: autonomyLevel === 'L1',
    reason: autonomyLevel === 'L1' ? '当前自治级别为 L1，常规评论亦需主人确认。' : `当前自治级别为 ${autonomyLevel}，常规正向评论可自动回复。`,
  };
}

/**
 * Checks whether a publish action requires explicit owner WeChat release command.
 * Hard redline (Phase C0-v2 + Growth x Douyin Step 3):
 * - `douyin-companion` with `douyinAutonomousPublish === true` is granted track-level autonomy.
 * - Global `L3` with `allowUnattendedL3 === true` allows unattended publish.
 * - All other publishes (including `xhs-coffee` regardless of Douyin config) strictly require owner approval.
 */
export function publishRequiresOwnerApproval(
  autonomyLevel: CreatorAutonomyLevel = 'L1',
  opts: { allowUnattendedL3?: boolean; track?: CreatorTrack; douyinAutonomousPublish?: boolean } = {},
): boolean {
  if (opts.track === 'douyin-companion' && opts.douyinAutonomousPublish === true) return false;
  if (autonomyLevel === 'L3' && opts.allowUnattendedL3 === true) return false;
  return true;
}

/** Checks whether current local hour/minute falls within the safe comment window (`09:30–22:30`). */
export function isWithinCommentActiveWindow(date = new Date()): boolean {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return minutes >= 9 * 60 + 30 && minutes <= 22 * 60 + 30;
}

/** Returns a randomized safe comment reply interval in milliseconds (`15s–45s`, scaled smoothly with consecutive count). */
export function sampleCommentReplyDelayMs(rng: () => number = Math.random, consecutiveCount = 0): number {
  const r = Math.max(0, Math.min(1, rng()));
  const fatigue = consecutiveCount > 0 ? Math.min(2.5, 1 + Math.floor(consecutiveCount) * 0.25) : 1;
  return Math.round((15_000 + r * 30_000) * fatigue);
}

export type HumanizedWriteKind = 'like' | 'favorite' | 'follow' | 'comment' | 'reply';

/**
 * Returns a humanized pacing delay in milliseconds for social write actions with
 * smooth fatigue backoff as consecutive writes increase (never a hard mechanical cap).
 */
export function sampleHumanizedWriteDelayMs(
  kind: HumanizedWriteKind,
  rng: () => number = Math.random,
  consecutiveCount = 0,
): number {
  if (kind === 'reply') return sampleCommentReplyDelayMs(rng, consecutiveCount);
  const r = Math.max(0, Math.min(1, rng()));
  const fatigue = consecutiveCount > 0 ? Math.min(2.5, 1 + Math.floor(consecutiveCount) * 0.2) : 1;
  if (kind === 'comment') {
    return Math.round((8_000 + r * 17_000) * fatigue);
  }
  return Math.round((2_500 + r * 5_500) * fatigue);
}

export interface PlatformCookieStatus {
  platform: CreatorPlatform;
  healthy: boolean;
  lastCheckedAt: string;
  consecutiveFailures: number;
  circuitOpen: boolean;
  reason?: string;
}

/**
 * 2-hour Cookie health monitor with immediate circuit-breaker fuse on session expiry,
 * slider captcha, or consecutive failures.
 */
export class CookieHealthMonitor {
  private readonly states = new Map<CreatorPlatform, PlatformCookieStatus>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  recordCheck(input: {
    platform: CreatorPlatform;
    healthy: boolean;
    captchaDetected?: boolean;
    reason?: string;
  }): { status: PlatformCookieStatus; shouldAlertWeChat: boolean; alertText?: string } {
    const prev = this.states.get(input.platform);
    const ts = this.now().toISOString();
    const failed = !input.healthy || input.captchaDetected === true;
    const consecutiveFailures = failed ? (prev?.consecutiveFailures ?? 0) + 1 : 0;
    const circuitOpen = failed && (input.captchaDetected === true || !input.healthy || consecutiveFailures >= 2);
    const status: PlatformCookieStatus = {
      platform: input.platform,
      healthy: !failed,
      lastCheckedAt: ts,
      consecutiveFailures,
      circuitOpen,
      ...(input.reason ? { reason: input.reason } : {}),
    };
    this.states.set(input.platform, status);

    const newlyTripped = circuitOpen && !prev?.circuitOpen;
    const platformLabel = input.platform === 'xiaohongshu' ? '小红书' : '抖音';
    const alertText = newlyTripped
      ? `【创作者运营熔断告警】${platformLabel} 登录态巡检异常（${input.captchaDetected ? '触发滑块/验证码' : (input.reason || 'Cookie 已失效')}），已自动暂停全部定时队列，请主人重新扫码登录后恢复。`
      : undefined;

    return { status, shouldAlertWeChat: newlyTripped, ...(alertText ? { alertText } : {}) };
  }

  isCircuitOpen(platform: CreatorPlatform): boolean {
    return this.states.get(platform)?.circuitOpen === true;
  }

  resetCircuit(platform: CreatorPlatform): void {
    const prev = this.states.get(platform);
    if (!prev) return;
    this.states.set(platform, {
      ...prev,
      healthy: true,
      consecutiveFailures: 0,
      circuitOpen: false,
      lastCheckedAt: this.now().toISOString(),
    });
  }

  snapshot(): PlatformCookieStatus[] {
    return [...this.states.values()];
  }
}

export interface RoleplayStyleWeight {
  roleplay: CreatorRoleplaySlot | 'unspecified';
  styleId: CreatorPhotoStyleId | 'unspecified';
  postCount: number;
  avgEngagementScore: number;
  recommendedWeight: number;
}

/**
 * Computes comparative engagement performance across `(roleplay, styleId)` combinations
 * from published tasks with 24h/72h metrics snapshots to feed back into next-round planning.
 */
export function computeRoleplayStyleWeights(tasks: readonly CreatorPostTask[]): RoleplayStyleWeight[] {
  const groups = new Map<string, { roleplay: CreatorRoleplaySlot | 'unspecified'; styleId: CreatorPhotoStyleId | 'unspecified'; scores: number[] }>();
  for (const task of tasks) {
    if (task.status !== 'PUBLISHED' || !task.metricsSnapshots.length) continue;
    const latest = task.metricsSnapshots.at(-1)!;
    // Weighted engagement emphasizing saves (collections) + comments + shares + likes
    const engagement = latest.collections * 3 + latest.comments * 2.5 + latest.shares * 2 + latest.likes;
    const roleplay = task.roleplay ?? 'unspecified';
    const styleId = task.styleId ?? 'unspecified';
    const key = `${roleplay}::${styleId}`;
    const entry = groups.get(key) ?? { roleplay, styleId, scores: [] };
    entry.scores.push(engagement);
    groups.set(key, entry);
  }
  const results = [...groups.values()].map((g) => {
    const avg = g.scores.reduce((a, b) => a + b, 0) / g.scores.length;
    return { roleplay: g.roleplay, styleId: g.styleId, postCount: g.scores.length, avgEngagementScore: Number(avg.toFixed(2)), recommendedWeight: 1 };
  });
  const maxAvg = Math.max(1, ...results.map((r) => r.avgEngagementScore));
  return results
    .map((r) => ({ ...r, recommendedWeight: Number((0.5 + 1.5 * (r.avgEngagementScore / maxAvg)).toFixed(2)) }))
    .sort((a, b) => b.avgEngagementScore - a.avgEngagementScore);
}

/**
 * Records a 24h or 72h post-mortem review lesson into `OperationExperienceLog`.
 */
export function recordCreatorPostReview(params: {
  task: CreatorPostTask;
  window: '24h' | '72h';
  summary: string;
  lesson: string;
  experienceLog: OperationExperienceLog;
}): void {
  const isXhs = params.task.platform === 'xiaohongshu';
  params.experienceLog.record({
    category: isXhs ? 'xhs_review' : 'douyin_review',
    provider: isXhs ? 'xiaohongshu' : 'douyin',
    domain: 'self-growth',
    taskSlug: params.task.taskId,
    tags: [
      params.task.track,
      params.window,
      ...(params.task.roleplay ? [params.task.roleplay] : []),
      ...(params.task.styleId ? [params.task.styleId] : []),
      ...params.task.tags,
    ],
    summary: params.summary,
    lesson: params.lesson,
    outcome: 'verified',
    ...(params.task.postUrl ? { url: params.task.postUrl } : {}),
  });
}
