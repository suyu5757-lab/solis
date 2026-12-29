/**
 * Autonomous Douyin scheduler & story-video resume trigger (Step 2.3).
 */
/**
 * Bundled Creator Ops World (`creator`):
 * Upgraded in Phase C0-v3:
 * - Multi-extension scene asset scanning (`.png/.jpg/.jpeg/.webp`) + `xiCasualBody` discovery.
 * - `creator_prompt` returns deterministic `referenceRouting`, `recommendedMode`, `promptDigest`,
 *   `slotsSnapshot`, supports `mode="rewrite"` slot patching, and rejects duplicate failed prompts.
 * - `creator_qa` runs 7-dimension deterministic defect-catalog QA, normalizes `imageKey` to canonical
 *   `slotKey` (`slot_01..slot_NN`) to enforce the 2-round retry cap, records `slotHistory`, and returns
 *   structured `correctionPlan`.
 * - `creator_status(includePreflight=true)` and `creator_publish` run live egress probing when no
 *   custom `resolveRoute` stub is injected.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptVars, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { ModelLanguage } from '../../../../language.ts';
import type { ActionGate } from '../../../../action-gate.ts';
import type { DouyinMetricsSnapshot } from '../../../../browser/douyin-ops.ts';
import type {
  CreativeCanvasRenderRequest,
  CreativeCanvasRenderResult,
  VerifiedCreatorDouyinPublishRequest,
  VerifiedCreatorDouyinPublishResult,
} from '../../../../browser/world.ts';
import type { DouyinGrowthTopicBriefs, DouyinPerformanceFeedbackResult, StorySourcePack } from '../../../../growth/continuous-engine.ts';
import { OperationExperienceLog } from '../../../../growth/operation-experience.ts';
import type { WeChatVisionEndpoint } from '../../../wechat/vision.ts';
import { DouyinMcpAdapter, XhsMcpAdapter } from '../../adapters.ts';
import { savePromptRecipe } from '../../shared/prompt-recipes.ts';
import { CREATOR_TEMPLATE_CATALOG, defaultTemplateForSlotKind } from '../../card-templates.ts';
import { buildContactSheet } from '../../contact-sheet.ts';
import { auditCreatorCopy, type CreatorCopyAuditResult } from '../../copy-guard.ts';
import {
  rewriteCreatorCopy,
  type CreatorCopyRewriteResult,
  type CreatorLocalStyleModel,
} from '../../copy-rewriter.ts';
import { renderCreatorCover, renderCreatorTemplate } from '../../cover-renderer.ts';
import {
  CREATOR_VISUAL_THEMES,
  buildThemeCssVariables,
  type CreatorCardData,
  type CreatorSlotKind,
  type CreatorSlotRenderSpec,
  type CreatorTemplateId,
  type CreatorVisualThemeId,
} from '../../design-tokens.ts';
import { checkCreatorNetworkPreflight, type ProxyRouteResolver } from '../../egress-check.ts';
import {
  CookieHealthMonitor,
  classifyCreatorComment,
  computeRoleplayStyleWeights,
  isWithinCommentActiveWindow,
  publishRequiresOwnerApproval,
  recordCreatorPostReview,
  sampleCommentReplyDelayMs,
  type CreatorAutonomyLevel,
} from '../../governance.ts';
import {
  CreatorPostStore,
  MAX_QA_EDIT_ROUNDS_PER_IMAGE,
  cleanupStaleFinalSlotFiles,
  computeFileSha256,
  computePostContentHash,
  normalizeCreatorSlotKey,
  platformForTrack,
  resolveFinalImageQaReport,
  type CreatorPlatform,
  type CreatorPostStatus,
  type CreatorPostTask,
  type CreatorTrack,
} from '../../post-store.ts';
import {
  applyPromptSlotPatch,
  buildCrossDimensionPrompt,
  buildSoloXiAnchorPrompt,
  buildStoryScenePrompt,
  buildTwoStepCompositePrompts,
  computePromptDigest,
  extractIdentityAnchorBlock,
  planCreatorReferences,
  type CoverTextMode,
  type CreatorCastMode,
  type CreatorFraming,
  type CreatorPhotoStyleId,
  type CreatorRoleplaySlot,
  type CreatorStoryboardId,
  type CrossDimensionPromptInput,
  type PromptSlotName,
  type XiFormMode,
  type XiScaleMode,
} from '../../prompt-builder.ts';
import {
  CreatorPublishGrantLedger,
  formatWeChatReviewPackage,
  generateReviewPackHtml,
  parseWeChatCreatorReviewCommand,
} from '../../review-protocol.ts';
import {
  DOUYIN_STORYBOARD_DIRECTOR_SYSTEM_PROMPT,
  DOUYIN_STORY_VIDEO_DIRECTOR_SYSTEM_PROMPT,
  loadStoryboardContract,
  parseStoryboardContract,
  persistStoryboardContract,
  validateStoryboardContract,
  type StoryAssetLedgerCharacter,
  type StoryboardContract,
  type XiStoryRole,
} from '../../storyboard-planner.ts';
import { CREATOR_TOOL_DECLS } from '../../tools.ts';
import { readImageDimensions, upscaleImageWithUpscayl, type UpscaleImageKind, type UpscaleImageOptions, type UpscaleImageResult, type UpscaleProfile } from '../../upscaler.ts';
import { buildProgrammaticCardPassQa, evaluateCreatorAlbumCoherence, evaluateCreatorImageQuality, evaluateStorySceneQuality, importManualBlindQaJson } from '../../vision-qa.ts';
import {
  DEFAULT_MACOS_JIANYING_MUSIC_DIRS,
  DEFAULT_XI_TTS_BASE_URL,
  DEFAULT_XI_TTS_MODEL,
  DEFAULT_XI_TTS_VOICE,
  buildVoiceoverTimeline,
  resolveBgmAsset,
  type VoiceoverSynthesizeFn,
  type VoiceoverTimeline,
} from '../../voiceover-engine.ts';
import {
  isActiveSfxCue,
  normalizeMixConfig,
  renderNarratedVideo,
  type NarratedVideoMotionMode,
} from '../../narrated-video.ts';
import {
  DEFAULT_MACOS_JIANYING_DRAFT_ROOT,
  exportJianyingDraft,
} from '../../jianying-draft.ts';
import { fetchAndCacheOnlineBgm } from '../../online-bgm.ts';
import { fetchAndCacheOnlineSfx, listAvailableSfxOptions } from '../../online-sfx.ts';

export const CREATOR_WORLD_ID = 'creator';

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('../../ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('../../ENV_PROMPT.en.md', import.meta.url)),
};

import type { CreatorWorldConfig, CreatorWorldRuntime } from "../../shared/world-base.ts";

export interface DouyinPublishScheduleWindow {
  isSunday: boolean;
  dayLabel: string;
  targetTimeText: string;
  targetMinutes: number;
  prepStartMinutes: number;
  prepCutoffMinutes: number;
  releaseEndMinutes: number;
  nowMinutes: number;
  isPrepWindow: boolean;
  isReleaseWindow: boolean;
  minutesUntilRelease: number;
}

export type DouyinAutonomousStoryTrigger = {
  kind: 'publish_ready_scheduled' | 'resume_story_draft' | 'new_story_video';
  taskId?: string;
  prompt: string;
};

function parseTimeMinutes(hhmm: string | undefined, fallback: string): { text: string; minutes: number } {
  const raw = typeof hhmm === 'string' && hhmm.trim() ? hhmm.trim() : fallback;
  const m = raw.match(/^(\d{1,2}):(\d{2})$/);
  const [fbH, fbM] = fallback.split(':').map(Number);
  if (!m) {
    const h = fbH ?? 20;
    const min = fbM ?? 0;
    return { text: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`, minutes: h * 60 + min };
  }
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    const fh = fbH ?? 20;
    const fmin = fbM ?? 0;
    return { text: `${String(fh).padStart(2, '0')}:${String(fmin).padStart(2, '0')}`, minutes: fh * 60 + fmin };
  }
  return { text: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`, minutes: h * 60 + min };
}

/**
 * Resolves the local-time Douyin daily publish schedule window:
 * - Mon–Sat: default 20:00 release, daytime prep 09:30–19:30
 * - Sunday:  default 18:00 release, daytime prep 09:30–17:30
 */
export function resolveDouyinTargetPublishWindow(
  now = new Date(),
  cfg?: Pick<CreatorWorldConfig, 'douyinPublishTimeMonSat' | 'douyinPublishTimeSun'>,
): DouyinPublishScheduleWindow {
  const isSunday = now.getDay() === 0;
  const parsed = isSunday
    ? parseTimeMinutes(cfg?.douyinPublishTimeSun, '18:00')
    : parseTimeMinutes(cfg?.douyinPublishTimeMonSat, '20:00');
  const prepStartMinutes = 9 * 60 + 30;
  const prepCutoffMinutes = Math.max(prepStartMinutes + 30, Math.min(18 * 60 + 30, parsed.minutes - 60));
  const releaseEndMinutes = 23 * 60 + 30;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return {
    isSunday,
    dayLabel: isSunday ? '周日' : '周一至周六',
    targetTimeText: parsed.text,
    targetMinutes: parsed.minutes,
    prepStartMinutes,
    prepCutoffMinutes,
    releaseEndMinutes,
    nowMinutes,
    isPrepWindow: nowMinutes >= prepStartMinutes && nowMinutes <= prepCutoffMinutes,
    isReleaseWindow: nowMinutes >= parsed.minutes && nowMinutes <= releaseEndMinutes,
    minutesUntilRelease: Math.max(0, parsed.minutes - nowMinutes),
  };
}

export function localDateKey(date = new Date()): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

export function countTodayDouyinActiveOrPublished(
  ctx: CreatorWorldRuntime,
  now = new Date(),
  excludeTaskId?: string,
): number {
    const today = localDateKey(now);
    return ctx.store.listTasks('douyin-companion').filter((t) => {
      if (excludeTaskId && t.taskId === excludeTaskId) return false;
      if (t.status !== 'PUBLISHED' && t.status !== 'UNDER_REVIEW' && t.status !== 'PUBLISHING') return false;
      const ts = t.publishedAt || t.updatedAt;
      if (!ts) return false;
      const parsed = new Date(ts);
      if (Number.isNaN(parsed.getTime())) return false;
      return localDateKey(parsed) === today;
    }).length;
  }

export const DOUYIN_READY_BUFFER_TARGET = 2;
export const DOUYIN_READY_BUFFER_MAX = 3;
export const DOUYIN_READY_MAX_AGE_MS = 72 * 3_600_000;
export const NPC_TURNAROUND_MIN_SHOTS = 4;

export interface NpcTurnaroundPlanItem {
  charId: string;
  name: string;
  appearanceEn: string;
  shotCount: number;
  outputPath: string;
  existsOnDisk: boolean;
  prompt: string;
  /** Valid promptRefId issued via savePromptRecipe so flow.ts hard gate accepts NPC pre-generation. */
  promptRefId?: string;
}

export interface NpcTurnaroundPregenResult {
  planned: NpcTurnaroundPlanItem[];
  generated: NpcTurnaroundPlanItem[];
  skipped: NpcTurnaroundPlanItem[];
  failed: Array<{ item: NpcTurnaroundPlanItem; error: string }>;
}

function sanitizeNpcAssetId(charId: string): string {
  const cleaned = String(charId ?? '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'npc';
}

/**
 * Builds a Direction A flat cel-shaded pure-white-background full-body character turnaround sheet prompt
 * with explicit outfit negative constraints (e.g. `NO white lab coat`) so recurring NPCs stay visually locked.
 */
export function buildNpcTurnaroundPrompt(character: StoryAssetLedgerCharacter): string {
  const appearance = character.appearanceEn.trim();
  const lower = appearance.toLowerCase();
  const negativeOutfits: string[] = [];
  if (!/\blab\s*coat\b/.test(lower)) negativeOutfits.push('NO white lab coat');
  if (!/\bdoctor\b|\bmedical\b|\bscrubs\b/.test(lower)) negativeOutfits.push('NO doctor coat or hospital scrubs');
  if (!/\barmor\b|\bknight\b/.test(lower)) negativeOutfits.push('NO fantasy armor');
  const negativeBlock = [
    ...negativeOutfits,
    'NO background props or scenery',
    'NO text, labels, or watermarks',
  ].join(', ');
  return [
    'Direction A hyper-stylized modern Japanese graphic anime character turnaround reference sheet (front, 3/4, and side full-body views) on a pure solid white background (#FFFFFF).',
    `Character (${character.name}): ${appearance}.`,
    'Solid flat matte vector-like color blocking, razor-sharp geometric hard-edged cast shadows, crisp bold-and-thin black ink outlines, consistent proportions and exact outfit details across all views, full body head-to-toe.',
    `Clean exclusions: ${negativeBlock}.`,
  ].join(' ');
}

/**
 * Issues a valid `promptRefId` via `savePromptRecipe` for an NPC turnaround pre-generation item
 * so `core/browser/handlers/flow.ts` hard gate accepts it cleanly (castMode=story_scene, storyFrameKind=story_world_illustration, t2i).
 */
export function issueNpcTurnaroundPromptRecipe(
  workspaceDir: string,
  taskId: string,
  item: NpcTurnaroundPlanItem,
): string {
  const safeId = sanitizeNpcAssetId(item.charId);
  const saved = savePromptRecipe(workspaceDir, {
    track: 'douyin-companion',
    taskId,
    slotKey: `npc_${safeId}`,
    castMode: 'story_scene',
    storyFrameKind: 'story_world_illustration',
    effectiveMode: 'story_single_step',
    aspectRatio: '3:4',
    promptDigest: computePromptDigest(item.prompt),
    steps: {
      single: {
        step: 'single',
        prompt: item.prompt,
        referenceImages: [],
        aspectRatio: '3:4',
        mode: 't2i',
      },
    },
  });
  return saved.promptRefId;
}

/**
 * Plans lightweight NPC turnaround reference sheet pre-generation for `assetLedger.storyCharacters`
 * appearing in >= `minShots` (default 4) slides. Output path: `<postDir>/assets/npc_<charId>.png`.
 * Checks disk existence + non-zero size for idempotency.
 */
export function planNpcTurnaroundPregen(
  postDir: string,
  contract: StoryboardContract,
  minShots = NPC_TURNAROUND_MIN_SHOTS,
  recipeCtx?: { workspaceDir: string; taskId: string },
): NpcTurnaroundPlanItem[] {
  const chars = contract.assetLedger?.storyCharacters ?? [];
  if (chars.length === 0) return [];
  const shotCounts = new Map<string, number>();
  for (const slide of contract.slides) {
    const ids = new Set(slide.presentCharacterIds ?? []);
    for (const id of ids) {
      shotCounts.set(id, (shotCounts.get(id) ?? 0) + 1);
    }
  }
  const assetsDir = join(postDir, 'assets');
  const items: NpcTurnaroundPlanItem[] = [];
  for (const ch of chars) {
    const count = shotCounts.get(ch.id) ?? 0;
    if (count < minShots) continue;
    const safeId = sanitizeNpcAssetId(ch.id);
    const outputPath = join(assetsDir, `npc_${safeId}.png`);
    let existsOnDisk = false;
    if (existsSync(outputPath)) {
      try {
        existsOnDisk = statSync(outputPath).size > 0;
      } catch {
        existsOnDisk = false;
      }
    }
    const baseItem: NpcTurnaroundPlanItem = {
      charId: ch.id,
      name: ch.name,
      appearanceEn: ch.appearanceEn,
      shotCount: count,
      outputPath,
      existsOnDisk,
      prompt: buildNpcTurnaroundPrompt(ch),
    };
    if (recipeCtx?.workspaceDir && recipeCtx?.taskId) {
      baseItem.promptRefId = issueNpcTurnaroundPromptRecipe(recipeCtx.workspaceDir, recipeCtx.taskId, baseItem);
    }
    items.push(baseItem);
  }
  return items;
}

/**
 * Ensures lightweight NPC turnaround reference sheets exist on disk after `produce_storyboard`
 * and before batch frame generation. Strictly disk-idempotent: existing non-empty PNGs are skipped.
 */
export async function ensureNpcTurnaroundSheets(opts: {
  postDir: string;
  contract: StoryboardContract;
  minShots?: number;
  workspaceDir?: string;
  taskId?: string;
  generateImage: (item: NpcTurnaroundPlanItem) => Promise<{ ok: boolean; error?: string }>;
}): Promise<NpcTurnaroundPregenResult> {
  const recipeCtx = opts.workspaceDir && opts.taskId
    ? { workspaceDir: opts.workspaceDir, taskId: opts.taskId }
    : undefined;
  const planned = planNpcTurnaroundPregen(
    opts.postDir,
    opts.contract,
    opts.minShots ?? NPC_TURNAROUND_MIN_SHOTS,
    recipeCtx,
  );
  const generated: NpcTurnaroundPlanItem[] = [];
  const skipped: NpcTurnaroundPlanItem[] = [];
  const failed: Array<{ item: NpcTurnaroundPlanItem; error: string }> = [];
  if (planned.length === 0) {
    return { planned, generated, skipped, failed };
  }
  mkdirSync(join(opts.postDir, 'assets'), { recursive: true });
  for (const item of planned) {
    if (item.existsOnDisk) {
      skipped.push(item);
      continue;
    }
    try {
      const res = await opts.generateImage(item);
      if (res.ok) {
        generated.push({ ...item, existsOnDisk: existsSync(item.outputPath) });
      } else {
        failed.push({ item, error: res.error || 'npc turnaround generation failed' });
      }
    } catch (err) {
      failed.push({ item, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { planned, generated, skipped, failed };
}

/**
 * Lightweight read-only opportunity hint for `proactiveTick` when Douyin autonomous mode is enabled.
 * Returns `null` during late-night quiet hours (02:00-09:00), when circuit is open, when daily limit
 * is reached, when another Douyin task is in GENERATING/QA, or when the READY buffer pool already has
 * >= DOUYIN_READY_BUFFER_TARGET fresh tasks outside the scheduled release window.
 */
export function getAutonomousDouyinOpportunity(
  ctx: CreatorWorldRuntime,
  now = new Date(),
): string | null {
    const cfg = ctx.opts.readConfig();
    if (cfg.douyinAutonomousPublish !== true) return null;
    const hour = now.getHours();
    if (hour >= 2 && hour < 9) return null;
    if (ctx.cookieMonitor.isCircuitOpen('douyin')) return null;
    const maxPerDay = Math.max(1, Math.min(5, Math.floor(cfg.douyinMaxPostsPerDay ?? 1)));
    const todayCount = countTodayDouyinActiveOrPublished(ctx, now);
    if (todayCount >= maxPerDay) return null;
    const win = resolveDouyinTargetPublishWindow(now, cfg);
    const hasInProgress = ctx.store.listTasks('douyin-companion').some((t) => t.status === 'GENERATING' || t.status === 'QA');
    if (hasInProgress) return null;
    const nowMs = now.getTime();
    const readyCount = ctx.store.listTasks('douyin-companion').filter((t) => {
      if (t.status !== 'READY') return false;
      const tsMs = t.updatedAt ? Date.parse(t.updatedAt) : NaN;
      return Number.isFinite(tsMs) && nowMs - tsMs <= DOUYIN_READY_MAX_AGE_MS;
    }).length;
    if (readyCount >= DOUYIN_READY_BUFFER_TARGET && !win.isReleaseWindow) return null;
    const briefs = ctx.opts.getDouyinGrowthBriefs?.({ limit: 3 }) ?? null;
    const freshCount = briefs?.candidates?.length ?? 0;
    const growthNote = freshCount > 0 ? `，故事池有 ${freshCount} 条新灵感` : '';
    const timingNote = win.isReleaseWindow
      ? `当前已进入今日定时发布窗口（${win.targetTimeText}）`
      : `当前 READY 蓄水池 ${readyCount}/${DOUYIN_READY_BUFFER_TARGET}，白天可先提前备稿并停在 READY，等今晚 ${win.targetTimeText} 到点再发`;
    return `抖音自主创作窗口已就绪（今日已发 ${todayCount}/${maxPerDay}${growthNote}；${timingNote}，发布必带「内容由AI生成」声明）；如果你此刻有分享欲，可调用 creator_storyboard(action="get_prompt", track="douyin-companion", contentFormat="story_video") 走 v4 流程提前备稿；若想继续陪聊或暂时不想做，完全可以忽略。`;
  }

/**
 * Independent autonomous Douyin story-video scheduler (Phase 1 v4 READY Buffer Pool):
 * - Priority 0 (`publish_ready_scheduled`): At/after daily release time (Mon–Sat 20:00, Sun 18:00),
 *   publish the oldest 72h-fresh READY task immediately when `allowAutoPublish` is enabled.
 *   Outside release window or in calibration mode, DO NOT return null if `readyCount < DOUYIN_READY_BUFFER_TARGET`;
 *   fall through to Priority 1/2 to replenish the 2–3 video READY buffer pool.
 * - Priority 1 (`resume_story_draft`): Resume unfinished DRAFT/GENERATING/QA drafts (<= 24h old & <= 3/day).
 * - Priority 2 (`new_story_video`): Start a new v4 story_video in the daytime prep window when
 *   `readyCount < DOUYIN_READY_BUFFER_TARGET` (cap < DOUYIN_READY_BUFFER_MAX, <= 3 triggers/day, 45m cooldown).
 */
export function getAutonomousDouyinStoryTrigger(
  ctx: CreatorWorldRuntime,
  now = new Date(),
  signal?: { idleSeconds?: number; pomodoroActive?: boolean },
): DouyinAutonomousStoryTrigger | null {
    const cfg = ctx.opts.readConfig();
    const opts = signal ?? {};
    if (cfg.douyinAutonomousPublish !== true) return null;
    if (opts.pomodoroActive === true) return null;
    if (ctx.cookieMonitor.isCircuitOpen('douyin')) return null;
    const todayKey = localDateKey(now);
    if (ctx.storyTriggerDayKey !== todayKey) {
      ctx.storyTriggerDayKey = todayKey;
      ctx.storyTriggersToday = 0;
      ctx.storyResumeTriggersToday = 0;
    }
    const nowMs = now.getTime();
    const idleSeconds = typeof opts.idleSeconds === 'number' && Number.isFinite(opts.idleSeconds) ? opts.idleSeconds : 0;
    const maxPerDay = Math.max(1, Math.min(5, Math.floor(cfg.douyinMaxPostsPerDay ?? 1)));
    const todayCount = countTodayDouyinActiveOrPublished(ctx, now);
    if (todayCount >= maxPerDay) return null;

    const win = resolveDouyinTargetPublishWindow(now, cfg);
    const maxDraftAgeMs = 24 * 3_600_000;
    const isFreshStoryTask = (t: CreatorPostTask): boolean => {
      const tsRaw = t.updatedAt;
      const tsMs = tsRaw ? Date.parse(tsRaw) : NaN;
      const maxAgeMs = t.status === 'READY' ? DOUYIN_READY_MAX_AGE_MS : maxDraftAgeMs;
      if (!Number.isFinite(tsMs) || nowMs - tsMs > maxAgeMs) return false;
      const sb = loadStoryboardContract(ctx.store.taskDir(t.track, t.taskId));
      return sb?.contentFormat === 'story_video' || t.publishMediaMode === 'video';
    };

    const allDouyinTasks = ctx.store.listTasks('douyin-companion');
    const freshReadyTasks = allDouyinTasks
      .filter((t) => t.status === 'READY' && isFreshStoryTask(t))
      .sort((a, b) => (Date.parse(a.updatedAt || '') || 0) - (Date.parse(b.updatedAt || '') || 0));
    const readyCount = freshReadyTasks.length;

    // Priority 0: Scheduled evening release for the oldest staged 72h-fresh READY story video (Mon–Sat 20:00 / Sun 18:00).
    // Calibration Mode Safety Gate: auto-publish stays disabled until `douyinAllowAutoPublishAfterCalibration === true`.
    const allowAutoPublish = cfg.douyinAllowAutoPublishAfterCalibration === true;
    const oldestReady = freshReadyTasks[0];
    if (oldestReady && allowAutoPublish && win.isReleaseWindow) {
      if (ctx.lastStoryTriggerAt > 0 && nowMs - ctx.lastStoryTriggerAt < 15 * 60_000) return null;
      ctx.lastStoryTriggerAt = nowMs;
      const hasVideo = Boolean(oldestReady.finalVideoPath && existsSync(oldestReady.finalVideoPath));
      const mediaMode = hasVideo ? 'video' : 'images';
      return {
        kind: 'publish_ready_scheduled',
        taskId: oldestReady.taskId,
        prompt: `[system][autonomous-douyin-story:scheduled-publish] 已到达今日定时发布时间（${win.dayLabel} ${win.targetTimeText}），蓄水池中最早备好的抖音成品 #${oldestReady.taskId}（标题「${oldestReady.title || '未命名'}」，当前 READY 蓄水池 ${readyCount}/${DOUYIN_READY_BUFFER_TARGET}）处于 READY 状态。请立即调用 creator_publish(track="douyin-companion", taskId="${oldestReady.taskId}", mediaMode="${mediaMode}") 走无头抖音 CLI 发布（系统自动勾选「内容由AI生成」自主声明）。完成后静默收尾，禁止在此通道发桌宠闲聊。`,
      };
    }

    // Priority 1: Resume unfinished story_video draft (bounded breakpoint recovery: <= 24h old & <= 3/day).
    const resumableStatuses = new Set<CreatorPostStatus>(['DRAFT', 'GENERATING', 'QA']);
    const unfinishedStory = allDouyinTasks.find((t) => resumableStatuses.has(t.status) && isFreshStoryTask(t));
    if (unfinishedStory) {
      if (ctx.storyResumeTriggersToday >= 3) return null;
      if (ctx.lastStoryTriggerAt > 0 && nowMs - ctx.lastStoryTriggerAt < 20 * 60_000) return null;
      if (opts.idleSeconds !== undefined && idleSeconds < 60) return null;
      ctx.lastStoryTriggerAt = nowMs;
      ctx.storyResumeTriggersToday += 1;
      const sb = loadStoryboardContract(ctx.store.taskDir(unfinishedStory.track, unfinishedStory.taskId));
      const plannedSlides = sb?.slides.length ?? 0;
      const finalCount = unfinishedStory.finalImagePaths.length;
      const hasVideo = Boolean(unfinishedStory.finalVideoPath && existsSync(unfinishedStory.finalVideoPath));
      const releaseTail = allowAutoPublish && win.isReleaseWindow
        ? `随后调用 creator_publish(track="douyin-companion", taskId="${unfinishedStory.taskId}", mediaMode="video") 发布（自动带「内容由AI生成」声明）`
        : (!allowAutoPublish
          ? `当前处于校准期（douyinAllowAutoPublishAfterCalibration=false），到达 READY 后立即停手等待人工复核，严禁自动调用 creator_publish`
          : `到达 READY 后立即停手并进入蓄水池（等待今晚 ${win.targetTimeText} 定时发布窗口），切勿提前调用 creator_publish`);
      const nextHint = finalCount < plannedSlides
        ? `先检查出场 >= 4 镜的高频 NPC 是否已在 <postDir>/assets/npc_<charId>.png 落盘定妆卡（磁盘幂等，已存在则跳过），再按 v5.1 故事优先弹性分镜补齐剩余画面（当前 ${finalCount}/${plannedSlides}；头尾锚点为 xi_anchor_opening / xi_anchor_closing，中段以纯 2D story_world_illustration 为主并按需穿插 xi_story_observer / xi_reaction_cut）、跑 creator_qa(mode="batch")，合成成片并 creator_prepare_review；${releaseTail}`
        : !hasVideo
          ? `调用 creator_postprocess(action="render_narrated_video", motionMode="story_dynamic", burnSubtitles=true) 合成 9:16 有声故事视频并通过音频体检后 creator_prepare_review；${releaseTail}`
          : `调用 creator_prepare_review 完成终检并置 READY；${releaseTail}`;
      return {
        kind: 'resume_story_draft',
        taskId: unfinishedStory.taskId,
        prompt: `[system][autonomous-douyin-story:resume] 检测到 24h 内未完成的抖音有声故事视频草稿 #${unfinishedStory.taskId}（状态=${unfinishedStory.status}，标题「${unfinishedStory.title || '未命名'}」，今日第 ${ctx.storyResumeTriggersToday}/3 次续跑，当前 READY 蓄水池 ${readyCount}/${DOUYIN_READY_BUFFER_TARGET}）。请断点续跑，不要新建重复任务：${nextHint}。完成后正常静默收尾（禁止在此通道发微信/桌宠闲聊）。`,
      };
    }

    // Priority 2: Replenish READY buffer pool (target 2, max 3) during daytime prep window.
    if (readyCount >= DOUYIN_READY_BUFFER_TARGET || readyCount >= DOUYIN_READY_BUFFER_MAX) return null;
    if (!win.isPrepWindow) return null;
    if (opts.idleSeconds !== undefined && idleSeconds < 180) return null;
    if (ctx.storyTriggersToday >= 3) return null;
    if (ctx.lastStoryTriggerAt > 0 && nowMs - ctx.lastStoryTriggerAt < 45 * 60_000) return null;
    const hasOtherInProgress = allDouyinTasks.some((t) => t.status === 'GENERATING' || t.status === 'QA');
    if (hasOtherInProgress) return null;
    const briefs = ctx.opts.getDouyinGrowthBriefs?.({
      limit: 6,
      ...(cfg.douyinObservationPillars ? { observationPillars: cfg.douyinObservationPillars } : {}),
      ...(cfg.douyinTopicFocus?.length ? { topicFocus: cfg.douyinTopicFocus } : {}),
    }) ?? null;
    const candidates = briefs?.candidates ?? [];
    if (candidates.length === 0) return null;
    const top5Lines = candidates.slice(0, 5).map((c) => {
      const originTag = c.eraScope && c.regionScope ? `${c.eraScope}/${c.regionScope}` : c.category;
      const scoreTag = typeof c.storyScore === 'number' ? `storyScore=${c.storyScore}` : `hookImpact=${c.hookImpactScore ?? 1}`;
      return `- [${c.nodeId} | ${c.recommendedPillar ?? 'human_quirks'} | ${originTag} | ${c.topic}${c.matchedFocus ? ` | focus=${c.matchedFocus}` : ''} | ${scoreTag}]`;
    }).join('\n');
    const focusLine = cfg.douyinTopicFocus?.length
      ? `（主人定向关注词：${cfg.douyinTopicFocus.join('、')}）`
      : '';

    ctx.lastStoryTriggerAt = nowMs;
    ctx.storyTriggersToday += 1;
    return {
      kind: 'new_story_video',
      prompt: `[system][autonomous-douyin-story:new] 抖音全自动《一个 AI 少女的人类观察日记》v4 蓄水池备稿通道已触发（当前 READY 蓄水池 ${readyCount}/${DOUYIN_READY_BUFFER_TARGET}，今日已发 ${todayCount}/${maxPerDay}，今晚定时发布=${win.dayLabel} ${win.targetTimeText}${focusLine}，完整故事池 Top 5 候选如下）：
${top5Lines}
选材铁律：优先从古今中外完整故事池挑选冲突鲜明、因果闭环完整、画面感强的候选，严禁硬凑平淡随笔或残文。
请严格按 v4 技能流水线自主完成备稿：
1. 调用 creator_storyboard(action="get_prompt", track="douyin-companion", contentFormat="story_video") 获取当前故事池候选与栏目规范；
2. 调用 creator_storyboard(action="curate_story_brief", track="douyin-companion", nodeIds=[...])（可一次传入最多 5 个候选 nodeId，总编审稿官将逐篇审完整原文并在拒稿时自动顺延，通过后锁定该故事），随后调用 creator_task(action="init", track="douyin-companion", ...) 建任务并把 story_brief.json 落盘到任务目录；
3. 调用 creator_storyboard(action="produce_script", track="douyin-companion", taskId=...) 由独立编剧 + 盲审侧车自动产出并验收定稿 script.json；
4. 调用 creator_storyboard(action="produce_storyboard", track="douyin-companion", taskId=...) 产出 v5.1 故事优先弹性分镜与资产账本（完全按场景转换、道具揭示与情绪转折自然分镜，6–40 帧弹性安全边界，不硬卡帧数或强凑曦出镜率）；
5. 【NPC 定妆卡轻量化预生成】：在批量生图前，对 assetLedger.storyCharacters 中出场 >= 4 镜的高频 NPC，自动生成 1 张纯白底方向 A 扁平画风全身定妆卡至 <postDir>/assets/npc_<charId>.png（显式写入服装负向约束如 NO white lab coat；遵循磁盘幂等，已存在则跳过）；
6. 按分镜依次生成全部分镜画面（含曦帧 xi_anchor_opening / xi_story_observer / xi_reaction_cut / xi_anchor_closing 使用 xi_douyin_daily_ref.png 常服锚点，纯故事帧 story_world_illustration 复用对应 NPC 定妆卡；全程锁定单一后端，严禁半途混用），并完成 creator_qa(mode="batch")；
6. 调用 creator_postprocess(action="render_narrated_video", motionMode="story_dynamic", burnSubtitles=true) 合成 9:16 有声成片并通过音频体检，再执行 creator_prepare_review 置 READY。**${allowAutoPublish ? `完稿后停在 READY 即可进入蓄水池，切勿提前调用 creator_publish（系统将在今晚 ${win.targetTimeText} 到点自动唤醒走无头 sau CLI 发布并勾选「内容由AI生成」声明）` : '当前处于校准期（douyinAllowAutoPublishAfterCalibration=false），完稿后停在 READY 等待人工复核，切勿提前调用 creator_publish（默认勾选「内容由AI生成」声明）'}（严格遵守 xhs-coffee 隔离，禁止在此通道发桌宠闲聊）。**`,
    };
  }
