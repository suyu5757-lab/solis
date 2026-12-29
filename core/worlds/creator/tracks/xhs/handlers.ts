/**
 * Xiaohongshu track & review/publish handlers: owner WeChat passkey, 7-dim QA, review pack, publish (Step 2.3).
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
import { CREATOR_TEMPLATE_CATALOG, defaultTemplateForSlotKind } from '../../card-templates.ts';
import { CONTACT_SHEET_MAX_CELLS, buildContactSheet, planContactSheetPages } from '../../contact-sheet.ts';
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
  type XiStoryRole,
} from '../../storyboard-planner.ts';
import { loadStoryScript } from '../douyin/story-writing-engine.ts';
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

import { shouldFallbackToBrowser } from '../../douyin-cli-adapter.ts';
import { shouldFallbackXhsToMcp } from './xhs-cli-adapter.ts';
import { buildCompactXhsHashtagReceipt } from './hashtag-engine.ts';
import { loadPromptRecipe } from '../../shared/prompt-recipes.ts';
import type { StoryFrameKind } from '../../shared/vision-qa.ts';
import { findFirstExisting, validateTaskReadyGates, type CreatorWorldRuntime } from "../../shared/world-base.ts";
import { countTodayDouyinActiveOrPublished } from "../douyin/scheduler.ts";

export function handleWeChatOwnerMessage(
  ctx: CreatorWorldRuntime,
  msg: { chatId: string; senderId: string; text: string },
): string | null {
  const cfg = ctx.opts.readConfig();
  if (cfg.tracks?.xhs?.enabled === false) return null;
    const cmd = parseWeChatCreatorReviewCommand(msg.text);
    if (!cmd) return null;

    const task = ctx.store.getTask(cmd.taskId);
    if (!task) {
      return `[创作者审稿指令未命中] 未找到任务 #${cmd.taskId}，未执行任何操作。`;
    }

    if (cmd.action === 'hold') {
      ctx.store.updateTask(task.track, task.taskId, { status: 'DRAFT' });
      return `[创作者审稿指令已核验] 已暂缓 #${task.taskId}（状态回退为 DRAFT，不执行发布）。`;
    }

    if (cmd.action === 'schedule') {
      const gates = validateTaskReadyGates(task, { taskDir: ctx.store.taskDir(task.track, task.taskId) });
      if (!gates.ok) {
        return `[创作者审稿拦截] #${task.taskId} 未满足初审/文案门禁，拒绝排期：${[...gates.qaIssues, ...gates.copyAudit.errors].join('；')}`;
      }
      ctx.store.updateTask(task.track, task.taskId, { scheduledAt: cmd.scheduleText, status: 'READY' });
      return `[创作者审稿指令已核验] 已为 #${task.taskId} 记录定时发布计划「${cmd.scheduleText}」，请配合闹钟到点执行。`;
    }

    if (cmd.action === 'edit_overlay_text') {
      const slotKey = `slot_${String(cmd.slotIndex).padStart(2, '0')}`;
      const slotSpec = task.slotRenderSpecs?.[slotKey];
      const isProgrammaticCard = slotSpec?.slotKind === 'styled_card' || slotSpec?.slotKind === 'infographic';
      const hasCleanBase = Boolean(task.cleanBaseImagePaths?.[slotKey] && existsSync(task.cleanBaseImagePaths[slotKey]!));
      if (hasCleanBase || isProgrammaticCard) {
        void ctx.reRenderOverlayTextFromCleanBase({
          track: task.track,
          taskId: task.taskId,
          slotIndex: cmd.slotIndex,
          newText: cmd.newText,
          sendToOwnerWeChat: true,
        });
        return `[创作者审稿指令已核验] 已收到 #${task.taskId} 第 ${cmd.slotIndex} 张图改字指令：「${cmd.newText}」。正在从无字底图 1 秒无损重渲（0 Gemini 消耗）并自动刷新 imageDigest、contact_sheet 与审稿单。`;
      }
      return `[创作者审稿指令已核验] 主人要求修改 #${task.taskId} 第 ${cmd.slotIndex} 张图排字：「${cmd.newText}」。请调用 creator_postprocess(action="rerender_overlay_text", track="${task.track}", taskId="${task.taskId}", slotIndex=${cmd.slotIndex}, newText="${cmd.newText}") 执行无损重渲。`;
    }

    if (cmd.action === 'edit_image') {
      ctx.store.updateTask(task.track, task.taskId, { status: 'GENERATING' });
      const threadHint = task.geminiThreadUrl ? `（原 Gemini 会话：${task.geminiThreadUrl}）` : '';
      return `[创作者审稿指令已核验] 主人要求局部精修 #${task.taskId} 第 ${cmd.imageIndex} 张图：「${cmd.instruction}」${threadHint}。请在原会话调用 mode="edit" 精修并复跑 creator_qa 与 creator_prepare_review。`;
    }

    if (ctx.rerenderLocks.has(task.taskId)) {
      return `[创作者审稿并发拦截] #${task.taskId} 正在更新图片文字并刷新审稿拼图，请 2 秒后确认新图再发放行口令。`;
    }

    const gates = validateTaskReadyGates(task, { taskDir: ctx.store.taskDir(task.track, task.taskId) });
    if (!gates.ok) {
      return `[创作者门禁拦截] #${task.taskId} 未通过曦 8 维初审或文案校验，拒绝签发放行票据：${[...gates.qaIssues, ...gates.copyAudit.errors].join('；')}`;
    }
    const dup = ctx.store.hasPublishedDuplicate(task);
    if (dup) {
      return `[创作者防重发拦截] #${task.taskId} 与已发布/发布中任务 #${dup.taskId} 内容哈希一致，拒绝签发放行票据。`;
    }
    const contentHash = computePostContentHash(task);
    const ticket = ctx.ledger.issueTicket({
      taskId: task.taskId,
      account: task.targetAccount || (task.platform === 'xiaohongshu' ? ctx.opts.readConfig().xhsAccountName : ctx.opts.readConfig().douyinAccountName),
      contentHash,
      issuedByChatId: msg.chatId,
    });
    return `[创作者审稿指令已核验] 主人已显式批准立即发布 #${task.taskId}（${task.platform}）。一次性放行票据 releaseTicketId=${ticket.ticketId}（15 分钟内单次有效，请立即调用 creator_publish(track="${task.track}", taskId="${task.taskId}", releaseTicketId="${ticket.ticketId}")）。`;
  }

export function createXhsTrackHandlers(ctx: CreatorWorldRuntime): Record<
  string,
  (args: Record<string, unknown>, toolCtx: ToolCallContext) => Promise<ToolOutcome>
> {
  return {
      creator_qa: async (args) => {
        const track = args.track as CreatorTrack;
        const taskId = String(args.taskId ?? '').trim();
        const task = ctx.store.getTask(taskId, track);
        if (!task) return ctx.fail(`task not found: ${taskId}`);
        const tDir = ctx.store.taskDir(track, taskId);
        const storyboard = loadStoryboardContract(tDir);
        const isStoryVideoTask = storyboard?.contentFormat === 'story_video';
        const mode = args.mode === 'import_blind_json'
          ? 'import_blind_json'
          : args.mode === 'batch'
            ? 'batch'
            : 'vision_sidecar';

        const inferImageBackend = (explicit?: unknown, candidatePath?: string): 'flow' | 'gemini' | undefined => {
          if (explicit === 'flow' || explicit === 'google_flow') return 'flow';
          if (explicit === 'gemini' || explicit === 'gemini_web') return 'gemini';
          const base = basename(String(candidatePath ?? '')).toLowerCase();
          if (/(?:^|[_-])flow(?:[_-]|\.)/i.test(base) || base.startsWith('flow')) return 'flow';
          if (/(?:^|[_-])gemini(?:[_-]|\.)/i.test(base) || base.startsWith('gemini')) return 'gemini';
          return undefined;
        };
        const allowBackendSwitch = args.allowBackendSwitch === true;

        const resolveIsStoryScene = (slotKeyVal: string, explicitCast?: string): boolean => {
          if (explicitCast === 'story_scene') return true;
          if (explicitCast === 'solo_xi' || explicitCast === 'owner_and_xi' || explicitCast === 'real_scene') return false;
          const slotNum = Number(slotKeyVal.replace(/^slot_/, ''));
          const sbSlide = Number.isInteger(slotNum) ? storyboard?.slides.find((s) => s.slotIndex === slotNum) : undefined;
          return sbSlide?.castMode === 'story_scene';
        };

        const isValidStoryFrameKind = (k: unknown): k is StoryFrameKind =>
          k === 'xi_anchor_opening' || k === 'xi_anchor_closing' || k === 'story_world_illustration' || k === 'xi_story_observer' || k === 'xi_reaction_cut';
        const resolveStoryFrameKind = (slotKeyVal: string): StoryFrameKind | undefined => {
          const slotNum = Number(slotKeyVal.replace(/^slot_/, ''));
          const sbSlide = Number.isInteger(slotNum) ? storyboard?.slides.find((s) => s.slotIndex === slotNum) : undefined;
          if (isValidStoryFrameKind(sbSlide?.frameKind)) {
            return sbSlide.frameKind;
          }
          const recipeId = task.latestPromptRefBySlot?.[slotKeyVal];
          const recipe = recipeId ? loadPromptRecipe(ctx.opts.workspaceDir, recipeId) : null;
          const rKind = recipe?.storyFrameKind;
          if (isValidStoryFrameKind(rKind)) {
            return rKind;
          }
          return undefined;
        };

        const resolveStoryQaRefs = (slotKeyVal: string, frameKind: StoryFrameKind | undefined, xiRef: string | null): string[] => {
          if (frameKind === 'story_world_illustration') {
            if (slotKeyVal === 'slot_02') return [];
            const slot2Anchor = ctx.resolveApprovedAnchorPath(task, 'slot_02');
            return slot2Anchor && existsSync(slot2Anchor) ? [slot2Anchor] : [];
          }
          return xiRef ? [xiRef] : [];
        };

        const invForQa = ctx.assetInventory();
        const resolveSlotQaReferences = (opts: {
          slotKey: string;
          explicitRefs?: string[];
          castModeOverride?: string;
          xiFormOverride?: 'normal' | 'chibi' | 'auto';
          roleplayOverride?: string;
          expectedIntentOverride?: string;
          expectedXiOutfitOverride?: string;
          productAnchorsOverride?: string[];
        }) => {
          const recipeId = task.latestPromptRefBySlot?.[opts.slotKey];
          const recipe = recipeId ? loadPromptRecipe(ctx.opts.workspaceDir, recipeId) : null;
          const rc = recipe?.qaContext;
          const resolvedCastMode: CreatorCastMode =
            opts.castModeOverride === 'story_scene' || opts.castModeOverride === 'solo_xi' || opts.castModeOverride === 'real_scene' || opts.castModeOverride === 'owner_and_xi'
              ? opts.castModeOverride
              : (rc?.castMode === 'story_scene' || rc?.castMode === 'solo_xi' || rc?.castMode === 'real_scene' || rc?.castMode === 'owner_and_xi'
                ? rc.castMode
                : 'owner_and_xi');
          const resolvedXiForm: 'normal' | 'chibi' | 'auto' | undefined =
            resolvedCastMode === 'real_scene'
              ? undefined
              : (opts.xiFormOverride ?? rc?.xiForm);
          const resolvedRoleplay = opts.roleplayOverride || rc?.roleplay || task.roleplay || undefined;
          const resolvedExpectedIntent = opts.expectedIntentOverride || rc?.expectedIntent || undefined;
          const resolvedExpectedXiOutfit = opts.expectedXiOutfitOverride || rc?.expectedXiOutfit || undefined;
          const resolvedProductAnchors = opts.productAnchorsOverride?.length
            ? opts.productAnchorsOverride
            : (rc?.productAnchors?.length ? rc.productAnchors : undefined);

          const mergedRefs: string[] = [];
          const addRef = (p?: string | null) => {
            if (!p || !p.trim()) return;
            const trimmed = p.trim();
            if (mergedRefs.includes(trimmed)) return;
            mergedRefs.push(trimmed);
          };
          for (const p of opts.explicitRefs ?? []) addRef(p);
          for (const p of recipe?.qaReferences ?? []) {
            if (existsSync(p)) addRef(p);
          }
          if (resolvedXiForm === 'chibi' && invForQa.xiChibiSheet && existsSync(invForQa.xiChibiSheet)) {
            addRef(invForQa.xiChibiSheet);
          }
          const lockedSlugs = [...new Set([...(task.lockedProductSlugs ?? []), ...(rc?.productSlugs ?? [])])];
          for (const slug of lockedSlugs) {
            const p = invForQa.productWhitebgPaths[slug];
            if (p && existsSync(p)) addRef(p);
          }
          return {
            referenceImagePaths: mergedRefs.slice(0, 8),
            castMode: resolvedCastMode,
            xiForm: resolvedXiForm,
            roleplay: resolvedRoleplay,
            expectedIntent: resolvedExpectedIntent,
            expectedXiOutfit: resolvedExpectedXiOutfit,
            productAnchors: resolvedProductAnchors,
          };
        };

        if (mode === 'batch') {
          if (task.status === 'MANUAL_INTERVENTION') {
            return ctx.fail(
              task.manualInterventionReason || `task #${taskId} is in MANUAL_INTERVENTION; automatic QA loop is halted`,
              { code: 'manual_intervention_blocked', status: 'MANUAL_INTERVENTION', qaEditAttempts: task.qaEditAttempts },
            );
          }
          const rawItems = Array.isArray(args.items) ? args.items : [];
          if (rawItems.length === 0) return ctx.fail('items array (1..26) is required when mode="batch"');
          const endpoint = ctx.opts.getVisionEndpoint?.() ?? null;
          if (!endpoint) return ctx.fail('Vision Sidecar endpoint is not configured');
          const topRefs = Array.isArray(args.referenceImagePaths)
            ? args.referenceImagePaths.filter((x): x is string => typeof x === 'string' && !!x.trim())
            : [];
          const xiHeadRefForStory = findFirstExisting(join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'characters', 'xi'), ['xi_douyin_daily_ref', 'xi_portrait_ref', 'xi_head_details_expressions']);
          const normalizedItems = rawItems.slice(0, 26).map((raw) => {
            const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
            const imageKey = String(it.imageKey ?? '').trim();
            const explicitSlotKey = typeof it.slotKey === 'string' && it.slotKey.trim() ? it.slotKey.trim() : undefined;
            const slotKey = normalizeCreatorSlotKey(imageKey, explicitSlotKey);
            const candidateImagePath = String(it.candidateImagePath ?? '').trim();
            const castOverride = typeof it.castMode === 'string' ? it.castMode : (typeof args.castMode === 'string' ? args.castMode : undefined);
            const isStoryScene = resolveIsStoryScene(slotKey, castOverride);
            const slotNum = Number(slotKey.replace(/^slot_/, ''));
            const sbSlide = Number.isInteger(slotNum) ? storyboard?.slides.find((s) => s.slotIndex === slotNum) : undefined;
            const frameKind = resolveStoryFrameKind(slotKey);
            const storyQaRefs = resolveStoryQaRefs(slotKey, frameKind, xiHeadRefForStory);
            const itemRefs = Array.isArray(it.referenceImagePaths)
              ? it.referenceImagePaths.filter((x): x is string => typeof x === 'string' && !!x.trim())
              : [];
            const itemXiForm = it.xiForm === 'normal' || it.xiForm === 'chibi' || it.xiForm === 'auto'
              ? it.xiForm
              : (args.xiForm === 'normal' || args.xiForm === 'chibi' || args.xiForm === 'auto' ? args.xiForm : undefined);
            const itemAnchors = Array.isArray(it.productAnchors)
              ? it.productAnchors.filter((x): x is string => typeof x === 'string' && !!x.trim())
              : (Array.isArray(args.productAnchors) ? args.productAnchors.filter((x): x is string => typeof x === 'string' && !!x.trim()) : undefined);
            const paired = resolveSlotQaReferences({
              slotKey,
              explicitRefs: [...itemRefs, ...topRefs],
              castModeOverride: isStoryScene ? 'story_scene' : (castOverride ?? sbSlide?.castMode),
              xiFormOverride: itemXiForm,
              roleplayOverride: typeof it.roleplay === 'string' && it.roleplay.trim() ? it.roleplay.trim() : undefined,
              expectedIntentOverride: typeof it.expectedIntent === 'string' && it.expectedIntent.trim() ? it.expectedIntent.trim() : undefined,
              expectedXiOutfitOverride: typeof it.expectedXiOutfit === 'string' && it.expectedXiOutfit.trim() ? it.expectedXiOutfit.trim() : undefined,
              productAnchorsOverride: itemAnchors,
            });
            const expectedScene = typeof it.sceneVisualBrief === 'string' && it.sceneVisualBrief.trim()
              ? it.sceneVisualBrief.trim()
              : (typeof it.expectedScene === 'string' && it.expectedScene.trim()
                ? it.expectedScene.trim()
                : (sbSlide?.sceneVisualBrief || undefined));
            const itemPromptDigest = (typeof it.promptDigest === 'string' && it.promptDigest.trim()
              ? it.promptDigest.trim()
              : ctx.latestPromptDigests.get(`${track}:${taskId}:${slotKey}`)) || undefined;
            return {
              imageKey,
              slotKey,
              candidateImagePath,
              isStoryScene: isStoryScene || paired.castMode === 'story_scene',
              frameKind,
              storyQaRefs,
              castMode: paired.castMode,
              expectedScene,
              voiceoverLine: sbSlide?.voiceoverLine,
              xiStoryRole: sbSlide?.xiStoryRole,
              xiRoleCostume: (typeof it.expectedXiOutfit === 'string' && it.expectedXiOutfit.trim() ? it.expectedXiOutfit.trim() : sbSlide?.xiRoleCostume),
              xiExpression: (typeof it.expectedIntent === 'string' && it.expectedIntent.trim() ? it.expectedIntent.trim() : sbSlide?.xiExpression),
              expectedText: typeof it.expectedText === 'string' && it.expectedText.trim() ? it.expectedText.trim() : undefined,
              expectedIntent: paired.expectedIntent,
              expectedXiOutfit: paired.expectedXiOutfit,
              xiForm: paired.xiForm,
              roleplay: paired.roleplay,
              productAnchors: paired.productAnchors,
              referenceImagePaths: paired.referenceImagePaths,
              promptDigest: itemPromptDigest,
              isEditRetry: it.isEditRetry === true,
              imageBackend: inferImageBackend(it.imageBackend ?? args.imageBackend, candidateImagePath),
            };
          });
          if (normalizedItems.some((it) => !it.imageKey || !it.candidateImagePath)) {
            return ctx.fail('every batch QA item requires imageKey and candidateImagePath');
          }
          if (!allowBackendSwitch && task.lockedImageBackend) {
            const mismatch = normalizedItems.find((it) => it.imageBackend && it.imageBackend !== task.lockedImageBackend);
            if (mismatch) {
              return ctx.fail(
                `backend_lock_mismatch: task #${taskId} is locked to image backend "${task.lockedImageBackend}"; cannot mix "${mismatch.imageBackend}" output on ${mismatch.slotKey}`,
                { code: 'backend_lock_mismatch', lockedImageBackend: task.lockedImageBackend, detectedBackend: mismatch.imageBackend, slotKey: mismatch.slotKey },
              );
            }
          }

          // Bounded concurrency worker pool (<= 4 concurrent VLM calls)
          const concurrency = Math.min(4, normalizedItems.length);
          const evalResults: Array<{ item: typeof normalizedItems[number]; imageDigest?: string; qa: Awaited<ReturnType<typeof evaluateCreatorImageQuality>> }> = new Array(normalizedItems.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < normalizedItems.length) {
              const idx = cursor++;
              const item = normalizedItems[idx]!;
              const imageDigest = computeFileSha256(item.candidateImagePath) ?? undefined;
              const qa = item.isStoryScene
                ? await evaluateStorySceneQuality({
                    candidateImagePath: item.candidateImagePath,
                    ...(item.frameKind ? { frameKind: item.frameKind } : {}),
                    expectedScene: item.expectedScene,
                    ...(item.voiceoverLine ? { voiceoverLine: item.voiceoverLine } : {}),
                    storyStyle: storyboard?.storyStyle,
                    ...(item.xiStoryRole ? { xiStoryRole: item.xiStoryRole } : {}),
                    ...(item.xiRoleCostume ? { xiRoleCostume: item.xiRoleCostume } : {}),
                    ...(item.xiExpression ? { xiExpression: item.xiExpression } : {}),
                    ...(item.storyQaRefs.length ? { referenceImagePaths: item.storyQaRefs } : {}),
                    ...(imageDigest ? { imageDigest } : {}),
                    endpoint,
                    ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
                  })
                : await evaluateCreatorImageQuality({
                    candidateImagePath: item.candidateImagePath,
                    referenceImagePaths: item.referenceImagePaths,
                    castMode: item.castMode,
                    ...(item.expectedText ? { expectedText: item.expectedText } : {}),
                    ...(item.expectedIntent ? { expectedIntent: item.expectedIntent } : {}),
                    ...(item.expectedXiOutfit ? { expectedXiOutfit: item.expectedXiOutfit } : {}),
                    ...(item.xiForm ? { xiForm: item.xiForm } : {}),
                    ...(item.productAnchors?.length ? { productAnchors: item.productAnchors } : {}),
                    ...(item.roleplay ? { roleplay: item.roleplay } : {}),
                    ...(imageDigest ? { imageDigest } : {}),
                    endpoint,
                    ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
                  });
              evalResults[idx] = { item, imageDigest, qa };
            }
          };
          await Promise.all(Array.from({ length: concurrency }, () => worker()));

          const STORY_SCENE_MAX_AUTO_RETRIES = 3;
          const batchSummary: Array<{
            imageKey: string;
            slotKey: string;
            passed: boolean;
            failedDimensions: string[];
            editInstruction?: string;
            manualIntervention?: boolean;
            retryTier?: number;
            nextStrategy?: 'rewrite_prompt' | 'simplify_framing';
            autoDropped?: boolean;
            autoDropReason?: string;
          }> = [];
          let currentTask = task;
          for (const res of evalResults) {
            const { item, imageDigest, qa } = res;
            if (!qa) {
              batchSummary.push({ imageKey: item.imageKey, slotKey: item.slotKey, passed: false, failedDimensions: ['vision_qa_error'], editInstruction: 'Vision QA returned empty result' });
              continue;
            }
            ctx.store.appendQaHistory(track, taskId, {
              type: 'qa_eval',
              mode: 'batch',
              imageKey: item.imageKey,
              slotKey: item.slotKey,
              ...(item.imageBackend ? { imageBackend: item.imageBackend } : {}),
              passed: qa.passed,
              failedDimensions: qa.failedDimensions,
              rawSummary: qa.rawSummary,
              ...(qa.editInstruction ? { editInstruction: qa.editInstruction } : {}),
            });
            const recorded = ctx.store.recordSlotAttempt(track, taskId, {
              imageKey: item.imageKey,
              slotKey: item.slotKey,
              imagePath: item.candidateImagePath,
              ...(imageDigest ? { imageDigest } : {}),
              ...(item.promptDigest ? { promptDigest: item.promptDigest } : {}),
              mode: 'single',
              passed: qa.passed,
              failedDimensions: qa.failedDimensions,
              ...(qa.correctionPlan?.strategy ? { correctionStrategy: qa.correctionPlan.strategy } : {}),
              ...(currentTask.geminiThreadUrl ? { threadUrl: currentTask.geminiThreadUrl } : {}),
            });
            currentTask = recorded.task;
            const backendLockPatch = qa.passed && !currentTask.lockedImageBackend && item.imageBackend
              ? { lockedImageBackend: item.imageBackend }
              : {};
            const nextReports = { ...(currentTask.qaReports ?? {}), [item.imageKey]: qa };
            const isDouyinStoryScene = track === 'douyin-companion' && (item.isStoryScene || isStoryVideoTask);
            let manualIntervention = false;
            let retryTier: number | undefined;
            let nextStrategy: 'rewrite_prompt' | 'simplify_framing' | undefined;
            let autoDropped = false;
            let autoDropReason: string | undefined;

            const preserveTerminalStatus = (s: CreatorPostStatus): CreatorPostStatus => (
              s === 'FAILED' || s === 'MANUAL_INTERVENTION' ? s : 'QA'
            );
            const countPassedUniqueSlots = (reports: Record<string, { passed?: boolean }>): number => {
              const passedSlots = new Set<string>();
              for (const [k, rep] of Object.entries(reports)) {
                if (rep?.passed) passedSlots.add(normalizeCreatorSlotKey(k));
              }
              return passedSlots.size;
            };
            if (isDouyinStoryScene && !qa.passed) {
              const nextCount = (currentTask.qaEditAttempts?.[item.slotKey] ?? 0) + 1;
              const attempts = { ...(currentTask.qaEditAttempts ?? {}), [item.slotKey]: nextCount };
              const totalSlides = Math.max(
                storyboard?.slides.length ?? 0,
                currentTask.finalImagePaths.length,
                Object.keys(attempts).length,
              );
              const multiSlotDropThreshold = Math.max(2, Math.ceil(totalSlides * 0.12));
              const multiSlotExhausted = Object.values(attempts).filter((c) => c >= 2).length >= multiSlotDropThreshold;
              const passedSlotCount = countPassedUniqueSlots(nextReports);
              if (nextCount >= STORY_SCENE_MAX_AUTO_RETRIES && !multiSlotExhausted && totalSlides > 0 && passedSlotCount >= totalSlides * 0.5) {
                manualIntervention = true;
                const reason = `槽位 ${item.slotKey}（${item.imageKey}）达到故事场景自动重试上限（${STORY_SCENE_MAX_AUTO_RETRIES} 轮），已有 ${passedSlotCount}/${totalSlides} 槽位通过 QA，转为人工定点恢复（可用 recover_manual_intervention 重置该槽位）。`;
                currentTask = ctx.store.updateTask(track, taskId, {
                  status: currentTask.status === 'FAILED' ? 'FAILED' : 'MANUAL_INTERVENTION',
                  manualInterventionReason: reason,
                  qaReports: nextReports,
                  qaEditAttempts: attempts,
                  ...backendLockPatch,
                });
              } else if (nextCount >= STORY_SCENE_MAX_AUTO_RETRIES || multiSlotExhausted) {
                autoDropped = true;
                autoDropReason = multiSlotExhausted
                  ? 'visual_qa_exhausted_multi_slot'
                  : `visual_qa_exhausted_${item.slotKey}`;
                currentTask = ctx.store.updateTask(track, taskId, {
                  status: 'FAILED',
                  autoDropReason,
                  qaReports: nextReports,
                  qaEditAttempts: attempts,
                  ...backendLockPatch,
                });
                for (const poolId of currentTask.sourceGrowthNodeIds ?? []) {
                  ctx.opts.updateDouyinStoryPoolStatus?.({
                    id: poolId,
                    status: 'rejected_visual_qa',
                    rejectReason: autoDropReason,
                    taskId,
                  });
                }
              } else {
                retryTier = nextCount;
                nextStrategy = nextCount === 1 ? 'rewrite_prompt' : 'simplify_framing';
                currentTask = ctx.store.updateTask(track, taskId, {
                  status: preserveTerminalStatus(currentTask.status),
                  qaReports: nextReports,
                  qaEditAttempts: attempts,
                  ...backendLockPatch,
                });
              }
            } else {
              const maxRetries = item.isStoryScene ? 1 : MAX_QA_EDIT_ROUNDS_PER_IMAGE;
              const priorFailures = recorded.history.records.slice(0, -1).filter((r) => !r.passed).length;
              let nextStatus: CreatorPostStatus = preserveTerminalStatus(currentTask.status);
              if (!qa.passed && (item.isEditRetry || priorFailures >= maxRetries)) {
                const attempts = { ...(currentTask.qaEditAttempts ?? {}), [item.slotKey]: (currentTask.qaEditAttempts?.[item.slotKey] ?? 0) + 1 };
                if (attempts[item.slotKey]! >= maxRetries) {
                  manualIntervention = true;
                  nextStatus = currentTask.status === 'FAILED' ? 'FAILED' : 'MANUAL_INTERVENTION';
                  currentTask = ctx.store.updateTask(track, taskId, {
                    status: nextStatus,
                    qaReports: nextReports,
                    qaEditAttempts: attempts,
                    ...backendLockPatch,
                    manualInterventionReason: `槽位 ${item.slotKey}（${item.imageKey}）达到故事场景重试上限（${maxRetries} 轮），已停止自动循环。`,
                  });
                } else {
                  currentTask = ctx.store.updateTask(track, taskId, { status: nextStatus, qaReports: nextReports, qaEditAttempts: attempts, ...backendLockPatch });
                }
              } else {
                currentTask = ctx.store.updateTask(track, taskId, { status: nextStatus, qaReports: nextReports, ...backendLockPatch });
              }
            }
            batchSummary.push({
              imageKey: item.imageKey,
              slotKey: item.slotKey,
              passed: qa.passed,
              failedDimensions: qa.failedDimensions,
              ...(qa.editInstruction ? { editInstruction: qa.editInstruction } : {}),
              ...(manualIntervention ? { manualIntervention: true } : {}),
              ...(retryTier !== undefined ? { retryTier, nextStrategy } : {}),
              ...(autoDropped ? { autoDropped: true, autoDropReason } : {}),
            });
          }

          const allPassed = batchSummary.every((b) => b.passed);
          ctx.opts.onOutcome?.({
            track,
            outcome: allPassed ? 'qa_passed' : 'qa_rejected',
            taskId,
            summary: allPassed
              ? `批量质检全部通过（${batchSummary.length} 张）`
              : `批量质检未通过（${batchSummary.filter((b) => !b.passed).length}/${batchSummary.length}）`,
          });
          return ctx.ok({
            ok: true,
            mode: 'batch',
            taskId,
            concurrency,
            allPassed,
            passedCount: batchSummary.filter((b) => b.passed).length,
            totalCount: batchSummary.length,
            results: batchSummary,
            status: currentTask.status,
          });
        }

        const imageKey = String(args.imageKey ?? '').trim();
        const explicitSlotKey = typeof args.slotKey === 'string' && args.slotKey.trim() ? args.slotKey.trim() : undefined;
        const slotKey = normalizeCreatorSlotKey(imageKey, explicitSlotKey);
        const candidateImagePath = String(args.candidateImagePath ?? '').trim();
        if (!imageKey || !candidateImagePath) {
          return ctx.fail('imageKey and candidateImagePath are required for single-image creator_qa');
        }
        const detectedBackend = inferImageBackend(args.imageBackend, candidateImagePath);
        if (!allowBackendSwitch && task.lockedImageBackend && detectedBackend && detectedBackend !== task.lockedImageBackend) {
          return ctx.fail(
            `backend_lock_mismatch: task #${taskId} is locked to image backend "${task.lockedImageBackend}"; cannot mix "${detectedBackend}" output on ${slotKey}`,
            { code: 'backend_lock_mismatch', lockedImageBackend: task.lockedImageBackend, detectedBackend, slotKey },
          );
        }
        const isEditRetry = args.isEditRetry === true;
        const postprocessRecheck = args.postprocessRecheck === true;
        const isStoryScene = resolveIsStoryScene(slotKey, typeof args.castMode === 'string' ? args.castMode : undefined);
        const maxRetriesForSlot = isStoryScene ? 1 : MAX_QA_EDIT_ROUNDS_PER_IMAGE;
        const promptDigest = (typeof args.promptDigest === 'string' && args.promptDigest.trim()
          ? args.promptDigest.trim()
          : ctx.latestPromptDigests.get(`${track}:${taskId}:${slotKey}`)) || undefined;
        const generationMode = args.generationMode === 'two_step' || args.generationMode === 'edit' ? args.generationMode : 'single';

        if (!postprocessRecheck && task.status === 'MANUAL_INTERVENTION') {
          return ctx.fail(
            task.manualInterventionReason || `task #${taskId} is in MANUAL_INTERVENTION; automatic edit loop is halted`,
            { code: 'manual_intervention_blocked', status: 'MANUAL_INTERVENTION', slotKey, qaEditAttempts: task.qaEditAttempts },
          );
        }

        const imageDigest = computeFileSha256(candidateImagePath) ?? undefined;

        // For story_video tasks whose raw frame already passed, skip postprocessRecheck VLM call and sync final digest.
        if (postprocessRecheck && isStoryVideoTask) {
          const prevPass = Object.entries(task.qaReports ?? {}).find(([k, r]) => normalizeCreatorSlotKey(k) === slotKey && r.passed)?.[1];
          if (prevPass && imageDigest) {
            const syncedQa = {
              ...prevPass,
              imageDigest,
              digestUpdatedBy: 'story_video_skip_postprocess_recheck',
              digestUpdatedAt: new Date().toISOString(),
            };
            const saved = ctx.store.updateTask(track, taskId, {
              qaReports: { ...(task.qaReports ?? {}), [imageKey]: syncedQa },
            });
            return ctx.ok({ taskId, imageKey, slotKey, qa: syncedQa, status: saved.status, skippedPostprocessRecheck: true });
          }
        }

        const singleSlotNum = Number(slotKey.replace(/^slot_/, ''));
        const singleSbSlide = Number.isInteger(singleSlotNum) ? storyboard?.slides.find((s) => s.slotIndex === singleSlotNum) : undefined;
        const singleExplicitRefs = Array.isArray(args.referenceImagePaths)
          ? args.referenceImagePaths.filter((x): x is string => typeof x === 'string' && !!x.trim())
          : [];
        const singleXiForm = args.xiForm === 'normal' || args.xiForm === 'chibi' || args.xiForm === 'auto'
          ? args.xiForm
          : undefined;
        const singlePaired = resolveSlotQaReferences({
          slotKey,
          explicitRefs: singleExplicitRefs,
          castModeOverride: isStoryScene ? 'story_scene' : (typeof args.castMode === 'string' ? args.castMode : singleSbSlide?.castMode),
          xiFormOverride: singleXiForm,
          expectedIntentOverride: typeof args.expectedIntent === 'string' && args.expectedIntent.trim() ? args.expectedIntent.trim() : undefined,
          expectedXiOutfitOverride: typeof args.expectedXiOutfit === 'string' && args.expectedXiOutfit.trim() ? args.expectedXiOutfit.trim() : undefined,
          productAnchorsOverride: Array.isArray(args.productAnchors) ? args.productAnchors.filter((x): x is string => typeof x === 'string' && !!x.trim()) : undefined,
        });
        const singleCastMode: CreatorCastMode = singlePaired.castMode;
        let qa = null;

        if (mode === 'import_blind_json') {
          const blindJson = typeof args.blindQaJson === 'string' ? args.blindQaJson.trim() : '';
          if (!blindJson) return ctx.fail('blindQaJson is required when mode="import_blind_json"');
          qa = importManualBlindQaJson(blindJson, { imageDigest, castMode: singleCastMode });
          if (!qa) return ctx.fail('blindQaJson is not a valid 8-dimension QA JSON payload');
        } else {
          const endpoint = ctx.opts.getVisionEndpoint?.() ?? null;
          if (!endpoint) return ctx.fail('Vision Sidecar endpoint is not configured');
          if (isStoryScene || singleCastMode === 'story_scene') {
            const slotNum = Number(slotKey.replace(/^slot_/, ''));
            const sbSlide = Number.isInteger(slotNum) ? storyboard?.slides.find((s) => s.slotIndex === slotNum) : undefined;
            const xiHeadRefForStory = findFirstExisting(join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'characters', 'xi'), ['xi_douyin_daily_ref', 'xi_portrait_ref', 'xi_head_details_expressions']);
            const singleFrameKind = resolveStoryFrameKind(slotKey);
            const singleStoryQaRefs = resolveStoryQaRefs(slotKey, singleFrameKind, xiHeadRefForStory);
            qa = await evaluateStorySceneQuality({
              candidateImagePath,
              ...(singleFrameKind ? { frameKind: singleFrameKind } : {}),
              expectedScene: typeof args.sceneVisualBrief === 'string' && args.sceneVisualBrief.trim() ? args.sceneVisualBrief.trim() : sbSlide?.sceneVisualBrief,
              ...(sbSlide?.voiceoverLine ? { voiceoverLine: sbSlide.voiceoverLine } : {}),
              storyStyle: storyboard?.storyStyle,
              ...(sbSlide?.xiStoryRole ? { xiStoryRole: sbSlide.xiStoryRole } : {}),
              ...(typeof args.expectedXiOutfit === 'string' && args.expectedXiOutfit.trim() ? { xiRoleCostume: args.expectedXiOutfit.trim() } : (sbSlide?.xiRoleCostume ? { xiRoleCostume: sbSlide.xiRoleCostume } : {})),
              ...(typeof args.expectedIntent === 'string' && args.expectedIntent.trim() ? { xiExpression: args.expectedIntent.trim() } : (sbSlide?.xiExpression ? { xiExpression: sbSlide.xiExpression } : {})),
              ...(singleStoryQaRefs.length ? { referenceImagePaths: singleStoryQaRefs } : {}),
              ...(imageDigest ? { imageDigest } : {}),
              endpoint,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
          } else {
            qa = await evaluateCreatorImageQuality({
              candidateImagePath,
              referenceImagePaths: singlePaired.referenceImagePaths,
              castMode: singleCastMode,
              ...(typeof args.expectedText === 'string' ? { expectedText: args.expectedText } : {}),
              ...(singlePaired.expectedIntent ? { expectedIntent: singlePaired.expectedIntent } : {}),
              ...(singlePaired.expectedXiOutfit ? { expectedXiOutfit: singlePaired.expectedXiOutfit } : {}),
              ...(singlePaired.xiForm ? { xiForm: singlePaired.xiForm } : {}),
              ...(singlePaired.productAnchors?.length ? { productAnchors: singlePaired.productAnchors } : {}),
              ...(singlePaired.roleplay ? { roleplay: singlePaired.roleplay } : {}),
              ...(imageDigest ? { imageDigest } : {}),
              endpoint,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
          }
          if (!qa) return ctx.fail('Vision QA failed to return a valid structured evaluation');
        }

        ctx.store.appendQaHistory(track, taskId, {
          type: 'qa_eval',
          mode,
          imageKey,
          slotKey,
          ...(detectedBackend ? { imageBackend: detectedBackend } : {}),
          passed: qa.passed,
          failedDimensions: qa.failedDimensions,
          rawSummary: qa.rawSummary,
          ...(qa.editInstruction ? { editInstruction: qa.editInstruction } : {}),
        });
        // Record attempt in canonical slotHistory (including failed promptDigest for duplicate blocking)
        const recordedSlot = ctx.store.recordSlotAttempt(track, taskId, {
          imageKey,
          slotKey,
          imagePath: candidateImagePath,
          ...(imageDigest ? { imageDigest } : {}),
          ...(promptDigest ? { promptDigest } : {}),
          mode: generationMode,
          passed: qa.passed,
          failedDimensions: qa.failedDimensions,
          ...(qa.correctionPlan?.strategy ? { correctionStrategy: qa.correctionPlan.strategy } : {}),
          ...(task.geminiThreadUrl ? { threadUrl: task.geminiThreadUrl } : {}),
        });

        const latestTask = recordedSlot.task;
        const backendLockPatch = qa.passed && !latestTask.lockedImageBackend && detectedBackend
          ? { lockedImageBackend: detectedBackend }
          : {};
        const nextReports = { ...(latestTask.qaReports ?? {}), [imageKey]: qa };
        const priorSlotRecords = recordedSlot.history.records.slice(0, -1);
        const slotHadPriorFailure = priorSlotRecords.some((r) => !r.passed);
        const slotHadPriorPass = priorSlotRecords.some((r) => r.passed);
        const effectiveEditRetry = !postprocessRecheck
          ? (isEditRetry || slotHadPriorFailure || (latestTask.qaEditAttempts?.[slotKey] ?? 0) > 0)
          : !qa.passed && !slotHadPriorPass;

        const STORY_SCENE_MAX_AUTO_RETRIES = 3;
        const isDouyinStoryScene = track === 'douyin-companion' && (isStoryScene || singleCastMode === 'story_scene' || isStoryVideoTask);
        const preserveTerminalStatus = (s: CreatorPostStatus): CreatorPostStatus => (
          s === 'FAILED' || s === 'MANUAL_INTERVENTION' ? s : 'QA'
        );
        const countPassedUniqueSlots = (reports: Record<string, { passed?: boolean }>): number => {
          const passedSlots = new Set<string>();
          for (const [k, rep] of Object.entries(reports)) {
            if (rep?.passed) passedSlots.add(normalizeCreatorSlotKey(k));
          }
          return passedSlots.size;
        };
        let nextStatus: CreatorPostStatus = preserveTerminalStatus(latestTask.status);
        let qaEditAttempts = latestTask.qaEditAttempts;
        let manualIntervention = false;
        let manualInterventionReason: string | undefined;
        let retryTier: number | undefined;
        let nextStrategy: 'rewrite_prompt' | 'simplify_framing' | undefined;
        let autoDropped = false;
        let autoDropReason: string | undefined;

        if (isDouyinStoryScene && !qa.passed && !postprocessRecheck) {
          const nextCount = (latestTask.qaEditAttempts?.[slotKey] ?? 0) + 1;
          qaEditAttempts = { ...(latestTask.qaEditAttempts ?? {}), [slotKey]: nextCount };
          const totalSlides = Math.max(
            storyboard?.slides.length ?? 0,
            latestTask.finalImagePaths.length,
            Object.keys(qaEditAttempts).length,
          );
          const multiSlotDropThreshold = Math.max(2, Math.ceil(totalSlides * 0.12));
          const multiSlotExhausted = Object.values(qaEditAttempts).filter((c) => c >= 2).length >= multiSlotDropThreshold;
          const passedSlotCount = countPassedUniqueSlots(nextReports);
          if (nextCount >= STORY_SCENE_MAX_AUTO_RETRIES && !multiSlotExhausted && totalSlides > 0 && passedSlotCount >= totalSlides * 0.5) {
            manualIntervention = true;
            nextStatus = latestTask.status === 'FAILED' ? 'FAILED' : 'MANUAL_INTERVENTION';
            manualInterventionReason = `槽位 ${slotKey}（${imageKey}）达到故事场景自动重试上限（${STORY_SCENE_MAX_AUTO_RETRIES} 轮），已有 ${passedSlotCount}/${totalSlides} 槽位通过 QA，转为人工定点恢复（可用 recover_manual_intervention 重置该槽位）。`;
          } else if (nextCount >= STORY_SCENE_MAX_AUTO_RETRIES || multiSlotExhausted) {
            autoDropped = true;
            autoDropReason = multiSlotExhausted
              ? 'visual_qa_exhausted_multi_slot'
              : `visual_qa_exhausted_${slotKey}`;
            nextStatus = 'FAILED';
            for (const poolId of latestTask.sourceGrowthNodeIds ?? []) {
              ctx.opts.updateDouyinStoryPoolStatus?.({
                id: poolId,
                status: 'rejected_visual_qa',
                rejectReason: autoDropReason,
                taskId,
              });
            }
          } else {
            retryTier = nextCount;
            nextStrategy = nextCount === 1 ? 'rewrite_prompt' : 'simplify_framing';
            nextStatus = preserveTerminalStatus(latestTask.status);
          }
        } else if (!isDouyinStoryScene && !qa.passed && (effectiveEditRetry || postprocessRecheck)) {
          if (isStoryScene) {
            const nextCount = (latestTask.qaEditAttempts?.[slotKey] ?? 0) + 1;
            qaEditAttempts = { ...(latestTask.qaEditAttempts ?? {}), [slotKey]: nextCount };
            if (nextCount >= maxRetriesForSlot) {
              nextStatus = latestTask.status === 'FAILED' ? 'FAILED' : 'MANUAL_INTERVENTION';
              manualIntervention = true;
            }
          } else {
            const attemptRes = ctx.store.recordQaEditAttempt(
              track,
              taskId,
              imageKey,
              `槽位 ${slotKey}（${imageKey}）连续精修/重抽超过 ${MAX_QA_EDIT_ROUNDS_PER_IMAGE} 轮仍未通过（${qa.failedDimensions.join(', ')}），已停止自动循环并转人工处理。`,
              slotKey,
            );
            qaEditAttempts = attemptRes.task.qaEditAttempts;
            nextStatus = latestTask.status === 'FAILED' ? 'FAILED' : attemptRes.task.status;
            manualIntervention = attemptRes.limitExceeded;
          }
        } else if (!qa.passed && latestTask.status === 'MANUAL_INTERVENTION') {
          nextStatus = 'MANUAL_INTERVENTION';
          manualIntervention = true;
        }

        const saved = ctx.store.updateTask(track, taskId, {
          status: nextStatus,
          qaReports: nextReports,
          ...backendLockPatch,
          ...(qaEditAttempts ? { qaEditAttempts } : {}),
          ...(autoDropped && autoDropReason ? { autoDropReason } : {}),
          ...(manualInterventionReason
            ? { manualInterventionReason }
            : (manualIntervention && isStoryScene ? { manualInterventionReason: `槽位 ${slotKey}（${imageKey}）达到故事场景重试上限（1 轮），已停止自动循环。` } : {})),
        });
        ctx.opts.onOutcome?.({
          track,
          outcome: qa.passed ? 'qa_passed' : 'qa_rejected',
          taskId,
          summary: qa.passed ? `${slotKey} 质检通过` : `${slotKey} 质检未通过：${qa.failedDimensions.join(', ')}`,
        });
        return ctx.ok({
          taskId,
          imageKey,
          slotKey,
          qa,
          status: saved.status,
          qaEditAttempts: saved.qaEditAttempts ?? {},
          slotHistory: saved.slotHistory?.[slotKey],
          ...(manualIntervention ? { manualIntervention: true, reason: saved.manualInterventionReason } : {}),
          ...(retryTier !== undefined ? { retryTier, nextStrategy } : {}),
          ...(autoDropped ? { autoDropped: true, autoDropReason } : {}),
        });
      },

      creator_prepare_review: async (args) => {
        const track = args.track as CreatorTrack;
        const taskId = String(args.taskId ?? '').trim();
        let task = ctx.store.getTask(taskId, track);
        if (!task) return ctx.fail(`task not found: ${taskId}`);
        if (!task.finalImagePaths.length) return ctx.fail('task has no finalImagePaths; run creator_task(action="sync_final") first');

        let gates = validateTaskReadyGates(task, { taskDir: ctx.store.taskDir(track, taskId) });
        if (!gates.ok && gates.copyAudit.errors.some((e) => e.includes('去 AI 味拦截'))) {
          const rw = await ctx.maybeRewriteCopy({
            track,
            title: task.title,
            body: task.body,
            tags: task.tags,
            forceSidecar: true,
          });
          if (rw?.bodyRewritten) {
            const candidateTask = { ...task, body: rw.body };
            const rechecked = validateTaskReadyGates(candidateTask, { taskDir: ctx.store.taskDir(track, taskId) });
            if (rechecked.copyAudit.errors.length < gates.copyAudit.errors.length) {
              task = ctx.store.updateTask(track, taskId, { body: rw.body });
              gates = rechecked;
            }
          }
        }
        if (!gates.ok) {
          return ctx.fail(
            'review gate blocked: all final images must pass Xi 8-dimension QA (with matching bytes) and copy must pass Xi-POV/platform/humanizer audit',
            {
              qaIssues: gates.qaIssues,
              copyAudit: gates.copyAudit,
            },
          );
        }

        const tDir = ctx.store.taskDir(track, taskId);
        const storyboard = loadStoryboardContract(tDir);
        const isStoryVideoTask = storyboard?.contentFormat === 'story_video';
        const paginateStoryAnchors = track === 'douyin-companion' && isStoryVideoTask && task.finalImagePaths.length > CONTACT_SHEET_MAX_CELLS;
        const pagePlans = planContactSheetPages(task.finalImagePaths, { paginateStoryAnchors });
        if (pagePlans.length === 0) {
          return ctx.fail('contact sheet generation failed: no valid final images');
        }
        const builtSheets: Array<{ pageIndex: number; slotNumbers: number[]; sheet: Awaited<ReturnType<typeof buildContactSheet>> }> = [];
        for (const page of pagePlans) {
          const pageOutPath = page.pageIndex === 1
            ? join(tDir, 'contact_sheet.png')
            : join(tDir, `contact_sheet_p${page.pageIndex}.png`);
          const pageSheet = await buildContactSheet({
            imagePaths: page.imagePaths,
            outputPath: pageOutPath,
            ...(pagePlans.length > 1 ? { labels: page.labels } : {}),
          });
          if (!pageSheet.ok) {
            return ctx.fail(`contact sheet generation failed (page ${page.pageIndex}): ${pageSheet.error || 'unknown'}`);
          }
          builtSheets.push({ pageIndex: page.pageIndex, slotNumbers: page.slotNumbers, sheet: pageSheet });
        }
        const outPath = builtSheets[0]!.sheet.outputPath;
        const sheet = builtSheets[0]!.sheet;

        // Lightweight album coherence final review on contact_sheet.png (and contact_sheet_p2.png when paginated >16 slides)
        let albumCoherenceQa = task.albumCoherenceQa;
        const albumCoherencePages: Array<{
          pageIndex: number;
          contactSheetPath: string;
          slotNumbers: number[];
          qa: NonNullable<Awaited<ReturnType<typeof evaluateCreatorAlbumCoherence>>>;
        }> = [];
        let albumCoherenceWarning: string | undefined;
        const xiHeadRefForStory = findFirstExisting(join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'characters', 'xi'), ['xi_douyin_daily_ref', 'xi_portrait_ref', 'xi_head_details_expressions']);
        const isStoryFrameKind = (k: unknown): k is StoryFrameKind =>
          k === 'xi_anchor_opening' || k === 'xi_anchor_closing' || k === 'story_world_illustration' || k === 'xi_story_observer' || k === 'xi_reaction_cut';
        const storyFrameKinds = storyboard?.slides
          .map((s) => s.frameKind)
          .filter(isStoryFrameKind);
        const isModeAStoryWorld = Boolean(storyFrameKinds?.includes('story_world_illustration'));
        if (isStoryVideoTask && task.audioHealthReport && task.audioHealthReport.passed === false) {
          return ctx.fail(
            `rendered narrated video audio health check failed (${Array.isArray(task.audioHealthReport.issues) ? task.audioHealthReport.issues.join('; ') : 'failed'}); fix voiceover/render before marking READY`,
            { audioHealthReport: task.audioHealthReport },
          );
        }
        const endpoint = (args.skipAlbumCoherence === true && !isStoryVideoTask) ? null : (ctx.opts.getVisionEndpoint?.() ?? null);
        if (endpoint && task.finalImagePaths.length >= 2) {
          const firstDayLock = task.sameDayOutfits?.day_1 ?? Object.values(task.sameDayOutfits ?? {})[0];
          const mergedContinuityLock = (storyboard?.continuityLock || task.sameDayOutfits)
            ? {
                ...(storyboard?.continuityLock ?? {}),
                ...(firstDayLock?.ownerOutfit ? { ownerOutfit: firstDayLock.ownerOutfit } : {}),
                ...(!storyboard?.continuityLock?.xiOutfit && firstDayLock?.xiOutfit ? { xiOutfit: firstDayLock.xiOutfit } : {}),
                ...(task.sameDayOutfits ? { sameDayOutfits: task.sameDayOutfits } : {}),
              }
            : undefined;
          const maxAttempts = isStoryVideoTask ? 3 : 1;
          const retryDelayMs = ctx.opts.albumCoherenceRetryDelayMs ?? 10_000;
          for (const built of builtSheets) {
            const pageFrameKinds = storyboard?.slides?.length
              ? built.slotNumbers
                  .map((slotNum) => storyboard.slides.find((s) => s.slotIndex === slotNum)?.frameKind)
                  .filter(isStoryFrameKind)
              : storyFrameKinds;
            let coherence: Awaited<ReturnType<typeof evaluateCreatorAlbumCoherence>> = null;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
              coherence = await evaluateCreatorAlbumCoherence({
                contactSheetPath: built.sheet.outputPath,
                title: task.title,
                body: task.body,
                overlayTexts: task.overlayTexts,
                ...(task.lockedProductSlugs?.length ? { lockedProductSlugs: task.lockedProductSlugs } : {}),
                continuityLock: mergedContinuityLock,
                isStoryVideo: isStoryVideoTask,
                ...(pageFrameKinds?.length ? { frameKinds: pageFrameKinds } : {}),
                slotNumbers: built.slotNumbers,
                pageIndex: built.pageIndex,
                totalPages: builtSheets.length,
                totalSlides: task.finalImagePaths.length,
                ...(isModeAStoryWorld ? { isModeAStoryWorld: true } : {}),
                ...(isStoryVideoTask && xiHeadRefForStory ? { xiIdentityReferencePath: xiHeadRefForStory } : {}),
                contactSheetDigest: computeFileSha256(built.sheet.outputPath) ?? undefined,
                endpoint,
                ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
              });
              if (coherence) break;
              if (attempt < maxAttempts - 1 && retryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, retryDelayMs));
              }
            }
            if (coherence) {
              albumCoherencePages.push({
                pageIndex: built.pageIndex,
                contactSheetPath: built.sheet.outputPath,
                slotNumbers: built.slotNumbers,
                qa: coherence,
              });
            } else if (isStoryVideoTask) {
              ctx.store.updateTask(track, taskId, {
                status: 'QA',
                ...(albumCoherencePages.length ? { albumCoherencePages } : {}),
              });
              return ctx.fail(
                `album coherence final review unavailable on page ${built.pageIndex}/${builtSheets.length} after 2 retries (Fail-Closed)`,
                { code: 'album_coherence_unavailable', retriesAttempted: 2, failedContactSheetPage: built.pageIndex },
              );
            } else {
              albumCoherenceWarning = '整组连贯性终审（albumCoherenceQa）未返回有效结果（Vision 端点异常或解析失败），请人工核验 contact_sheet.png 中的主理人穿搭、咖啡器具与曦人设跨图连贯性后再放行。';
            }
          }

          if (albumCoherencePages.length > 0) {
            const aggregatedPassed = albumCoherencePages.every((p) => p.qa.passed);
            const aggregatedBlockers = [...new Set(albumCoherencePages.flatMap((p) => p.qa.blockers))];
            const aggregatedNotes = [...new Set(albumCoherencePages.flatMap((p) => p.qa.notes))];
            const aggregatedFailingSlots = [...new Set(
              albumCoherencePages.flatMap((p) =>
                p.qa.failingSlots?.length
                  ? p.qa.failingSlots
                  : (!p.qa.passed ? p.slotNumbers : []),
              ),
            )].sort((a, b) => a - b);
            const aggregatedSummary = albumCoherencePages.length === 1
              ? albumCoherencePages[0]!.qa.summary
              : albumCoherencePages
                  .map((p) => `P${p.pageIndex}(${p.qa.passed ? 'PASS' : 'FAIL'}): ${p.qa.summary}`)
                  .join(' | ')
                  .slice(0, 480);
            const lastPage = albumCoherencePages[albumCoherencePages.length - 1]!;
            albumCoherenceQa = {
              passed: aggregatedPassed,
              blockers: aggregatedBlockers,
              notes: aggregatedNotes,
              ...(aggregatedFailingSlots.length ? { failingSlots: aggregatedFailingSlots } : {}),
              summary: aggregatedSummary,
              checkedAt: lastPage.qa.checkedAt,
              ...(albumCoherencePages[0]!.qa.contactSheetDigest ? { contactSheetDigest: albumCoherencePages[0]!.qa.contactSheetDigest } : {}),
            };
            if (!albumCoherenceQa.passed) {
              const failedPages = albumCoherencePages.filter((p) => !p.qa.passed).map((p) => p.pageIndex);
              ctx.store.updateTask(track, taskId, {
                albumCoherenceQa,
                albumCoherencePages,
                status: 'QA',
              });
              return ctx.fail(
                `album coherence final review blocked (pages ${failedPages.join(',')}/${builtSheets.length}): ${albumCoherenceQa.blockers.join(', ')} (${albumCoherenceQa.summary})`,
                {
                  albumCoherenceQa,
                  albumCoherencePages,
                  failedContactSheetPage: failedPages[0],
                  failedContactSheetPages: failedPages,
                  totalContactSheetPages: builtSheets.length,
                },
              );
            }
          }
        }

        const reviewPackHtmlPath = join(tDir, 'review-pack.html');
        const explicitRefs = Array.isArray(args.referenceImagePaths)
          ? args.referenceImagePaths.filter((x): x is string => typeof x === 'string' && !!x.trim())
          : [];
        const inv = ctx.assetInventory();
        const isXiOnlyPack = isStoryVideoTask
          || (storyboard?.slides?.length ? storyboard.slides.every((s) => s.castMode === 'story_scene' || s.castMode === 'solo_xi') : false);
        const refsForPack = explicitRefs.length > 0
          ? explicitRefs
          : isStoryVideoTask
            ? [...new Set([
                ...(xiHeadRefForStory ? [xiHeadRefForStory] : []),
                ...(task.finalImagePaths[0] ? [task.finalImagePaths[0]] : []),
              ])]
            : isXiOnlyPack
              ? [...new Set([
                  ...(xiHeadRefForStory ? [xiHeadRefForStory] : []),
                  ...inv.xiNormalSheets.filter((p) => !basename(p).toLowerCase().includes('jellyfish')).slice(0, 2),
                ])]
              : [...inv.ownerSheets.slice(0, 2), ...inv.xiNormalSheets.slice(0, 2), ...(inv.xiChibiSheet ? [inv.xiChibiSheet] : [])];

        let loadedTimeline: VoiceoverTimeline | null = null;
        if (task.voiceoverTimelinePath && existsSync(task.voiceoverTimelinePath)) {
          try {
            loadedTimeline = JSON.parse(readFileSync(task.voiceoverTimelinePath, 'utf8')) as VoiceoverTimeline;
          } catch { /* ignore unreadable timeline */ }
        }
        let loadedSrt: string | undefined;
        if (task.voiceoverSrtPath && existsSync(task.voiceoverSrtPath)) {
          try {
            loadedSrt = readFileSync(task.voiceoverSrtPath, 'utf8');
          } catch { /* ignore unreadable srt */ }
        }

        const ready = ctx.store.updateTask(track, taskId, {
          status: 'READY',
          contactSheetPath: outPath,
          reviewPackHtmlPath,
          ...(albumCoherenceQa ? { albumCoherenceQa } : {}),
          ...(albumCoherencePages.length ? { albumCoherencePages } : {}),
        });
        generateReviewPackHtml({
          task: ready,
          outputPath: reviewPackHtmlPath,
          referenceImagePaths: refsForPack,
          copyAudit: gates.copyAudit,
          ...(albumCoherenceWarning ? { albumCoherenceWarning } : {}),
          ...(storyboard ? { storyboard } : {}),
          ...(loadedTimeline ? { timeline: loadedTimeline } : {}),
          ...(loadedSrt ? { srtContent: loadedSrt } : {}),
        });

        const cfg = ctx.opts.readConfig();
        const configuredAccount = track === 'xhs-coffee' ? cfg.xhsAccountName : cfg.douyinAccountName;
        const normAcc = (v?: string) => String(v ?? '').trim().replace(/^@+/, '').toLowerCase();
        const accountMismatchWarning = ready.targetAccount && configuredAccount && normAcc(ready.targetAccount) !== normAcc(configuredAccount)
          ? `任务 targetAccount（${ready.targetAccount}）与轨道配置账号（${configuredAccount}）不一致，发布前请确认目标账号避免 PRE_PUBLISH_ABORT。`
          : undefined;
        let xhsHashtagRecommendations: ReturnType<typeof buildCompactXhsHashtagReceipt> | undefined;
        if (track === 'xhs-coffee') {
          const xhsRec = await ctx.resolveXhsHashtagRecommendations(
            {
              title: ready.title,
              body: ready.body,
              topic: ready.topic,
              existingTags: ready.tags,
              accountName: ready.targetAccount,
            },
            { sampleImagePath: ready.finalImagePaths[0] },
          );
          xhsHashtagRecommendations = buildCompactXhsHashtagReceipt(xhsRec);
        }

        const reviewText = track === 'xhs-coffee'
          ? formatWeChatReviewPackage(ready, {
              preferredPublishTime: cfg.xhsPreferredPublishTime ?? '19:30',
              aiDisclosure: cfg.xhsRequireAiDisclosure === true || ready.aiDisclosure === true,
            })
          : formatWeChatReviewPackage(ready);

        let wechatDelivery: { ok: boolean; error?: string } | undefined;
        if (args.sendToOwnerWeChat === true) {
          if (!ctx.opts.sendOwnerWeChat) {
            wechatDelivery = { ok: false, error: 'owner WeChat delivery callback is unavailable' };
          } else {
            wechatDelivery = await ctx.opts.sendOwnerWeChat({
              ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
              text: reviewText,
              imagePath: outPath,
            });
          }
        }
        return ctx.ok({
          ok: true,
          task: ctx.compactTaskForReceipt(ready),
          contactSheet: sheet,
          ...(builtSheets.length > 1 ? { contactSheets: builtSheets.map((b) => ({ pageIndex: b.pageIndex, slotNumbers: b.slotNumbers, ...b.sheet })) } : {}),
          reviewPackHtmlPath,
          copyAudit: gates.copyAudit,
          ...(albumCoherenceQa ? { albumCoherenceQa } : {}),
          ...(albumCoherencePages.length ? { albumCoherencePages } : {}),
          ...(albumCoherenceWarning ? { albumCoherenceWarning } : {}),
          ...(accountMismatchWarning ? { accountMismatchWarning } : {}),
          ...(xhsHashtagRecommendations ? { xhsHashtagRecommendations } : {}),
          reviewText,
          ...(wechatDelivery ? { wechatDelivery } : {}),
        });
      },

      creator_publish: async (args) => {
        const track = args.track as CreatorTrack;
        const taskId = String(args.taskId ?? '').trim();
        const releaseTicketId = typeof args.releaseTicketId === 'string' ? args.releaseTicketId.trim() : '';
        const cfg = ctx.opts.readConfig();
        const platform = platformForTrack(track);

        if (ctx.cookieMonitor.isCircuitOpen(platform)) {
          return ctx.fail(`${platform} cookie circuit-breaker is OPEN; re-login before publishing`);
        }

        const preflight = await checkCreatorNetworkPreflight({
          resolveRoute: ctx.opts.resolveRoute,
          proxyHandlesDomesticDirect: cfg.proxyHandlesDomesticDirect,
          probeLiveEgress: !ctx.opts.resolveRoute,
          ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
        });
        const targetRoute = platform === 'xiaohongshu' ? preflight.xiaohongshu : preflight.douyin;
        if (!targetRoute.ok) {
          return ctx.fail(`network preflight blocked ${platform} publish: domestic endpoint must use DIRECT route`, { preflight });
        }

        const task = ctx.store.getTask(taskId, track);
        if (!task) return ctx.fail(`task not found: ${taskId}`);
        if (!task.finalImagePaths.length) return ctx.fail('task has no finalized images');

        const liveContentHash = computePostContentHash(task);
        if (task.contentHash && task.contentHash !== liveContentHash) {
          ctx.store.updateTask(track, taskId, { status: 'QA' });
          return ctx.fail(
            'contentHash mismatch detected (final image bytes or copy modified after approval); task demoted to QA for re-review',
            { storedContentHash: task.contentHash, liveContentHash },
          );
        }

        const gates = validateTaskReadyGates(task, { taskDir: ctx.store.taskDir(track, taskId) });
        if (!gates.ok) {
          if (task.status === 'READY') {
            ctx.store.updateTask(track, taskId, { status: gates.qaIssues.length ? 'QA' : 'DRAFT' });
          }
          return ctx.fail(
            'publish gate blocked: task does not satisfy Xi 8-dimension QA or Xi-POV copy-guard requirements',
            { qaIssues: gates.qaIssues, copyAudit: gates.copyAudit },
          );
        }

        const dup = ctx.store.hasPublishedDuplicate(task);
        if (dup) return ctx.fail(`duplicate publish blocked: matches task #${dup.taskId}`);

        if (ctx.opts.gate) {
          const verdict = ctx.opts.gate.check({
            surface: 'browser',
            tool: 'creator_publish',
            impact: 'platform-write',
            target: `${platform}:${task.targetAccount || task.taskId}`,
          });
          if (!verdict.allow) return ctx.fail(`ActionGate refused creator_publish (${verdict.refusal}): ${verdict.detail}`);
        }

        const account = task.targetAccount || (platform === 'xiaohongshu' ? cfg.xhsAccountName : cfg.douyinAccountName);
        const isDouyinAutonomous = track === 'douyin-companion' && cfg.douyinAutonomousPublish === true && !releaseTicketId;
        if (publishRequiresOwnerApproval(cfg.autonomyLevel, {
          allowUnattendedL3: cfg.allowUnattendedL3,
          track,
          douyinAutonomousPublish: cfg.douyinAutonomousPublish,
        })) {
          if (!releaseTicketId) {
            return ctx.fail(`autonomyLevel=${cfg.autonomyLevel} requires an explicit owner WeChat releaseTicketId`);
          }
          const consumed = ctx.ledger.consumeTicket(releaseTicketId, {
            taskId: task.taskId,
            account,
            contentHash: liveContentHash,
          });
          if (!consumed.ok) {
            return ctx.fail(`release ticket rejected: ${consumed.reason}`);
          }
        } else if (isDouyinAutonomous) {
          const maxPerDay = Math.max(1, Math.min(5, Math.floor(cfg.douyinMaxPostsPerDay ?? 1)));
          const todayCount = countTodayDouyinActiveOrPublished(ctx, new Date(), task.taskId);
          if (todayCount >= maxPerDay) {
            return ctx.fail('douyin autonomous daily post limit reached', { todayCount, maxPerDay });
          }
        }

        const requestedMediaMode = args.mediaMode === 'images' || args.mediaMode === 'video' ? args.mediaMode : 'auto';
        if (platform === 'xiaohongshu' && requestedMediaMode === 'video') {
          return ctx.fail('xiaohongshu xhs-coffee supports graphic posts only (video publishing is reserved for douyin-companion)');
        }
        const useVideoPublish = platform === 'douyin'
          && (requestedMediaMode === 'video'
            || (requestedMediaMode === 'auto' && task.publishMediaMode === 'video' && Boolean(task.finalVideoPath)));
        if (useVideoPublish && (!task.finalVideoPath || !existsSync(task.finalVideoPath))) {
          return ctx.fail('narrated video MP4 not found; run creator_postprocess(action="render_narrated_video") before publishing as video');
        }

        const notifyDouyinAutonomousShare = (published: CreatorPostTask): void => {
          if (!isDouyinAutonomous || cfg.douyinPostPublishShare === false || !ctx.opts.sendOwnerWeChat) return;
          const kindLabel = useVideoPublish ? '有声图文视频' : '新图文';
          const audioLabel = useVideoPublish
            ? (published.bgmPath ? '（曦原声配音 + 轻配乐）' : '（曦原声配音）')
            : (published.music ? `（配乐：${published.music}）` : '');
          const shareText = `刚在抖音发了条${kindLabel}「${published.title}」${audioLabel}，有空可以去看看呀～${published.postUrl ? `\n${published.postUrl}` : ''}`;
          void ctx.opts.sendOwnerWeChat({
            ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
            text: shareText,
          }).catch(() => undefined);
        };

        ctx.store.updateTask(track, taskId, { status: 'PUBLISHING' });
        if (platform === 'xiaohongshu') {
          const effectiveXhsAiDisclosure = cfg.xhsRequireAiDisclosure === true || task.aiDisclosure === true;
          const xhsCli = ctx.getXhsCliAdapter();
          const xhsPublishPolicy = xhsCli ? xhsCli.policyFor('publish') : 'mcp_only';
          if (xhsCli && xhsPublishPolicy !== 'mcp_only') {
            const cliAccount = cfg.xhsCliAccount?.trim() || undefined;
            const cliRes = await xhsCli.publish({
              mediaMode: 'images',
              title: task.title,
              body: task.body,
              tags: task.tags,
              images: task.finalImagePaths,
              ...(cliAccount ? { account: cliAccount } : {}),
              ...(task.scheduledAt ? { scheduledAt: task.scheduledAt } : {}),
              aiDisclosure: effectiveXhsAiDisclosure,
            });
            if (cliRes.ok) {
              const nextStatus: CreatorPostStatus = cliRes.data?.status === 'UNDER_REVIEW' ? 'UNDER_REVIEW' : 'PUBLISHED';
              const published = ctx.store.updateTask(track, taskId, {
                status: nextStatus,
                publishedAt: new Date().toISOString(),
                aiDisclosure: effectiveXhsAiDisclosure,
                ...(cliRes.data?.noteId ? { postId: cliRes.data.noteId } : {}),
                ...(cliRes.data?.url ? { postUrl: cliRes.data.url } : {}),
              });
              ctx.experienceLog?.record({
                category: 'xhs_publish',
                provider: 'xiaohongshu',
                taskSlug: task.taskId,
                summary: `小红书图文已通过 CLI（${cliRes.provider}）发布：${task.title}`,
                lesson: `通过 xhs CLI（${cliRes.provider}）完成发布（${task.finalImagePaths.length} 图，状态=${nextStatus}）。`,
                outcome: nextStatus === 'PUBLISHED' ? 'verified' : 'submitted',
                ...(published.postUrl ? { url: published.postUrl } : {}),
              });
              ctx.opts.onOutcome?.({ track, outcome: 'published', taskId, summary: published.title || published.topic });
              return ctx.ok({
                ok: true,
                channel: 'xhs_cli',
                provider: cliRes.provider,
                task: ctx.compactTaskForReceipt(published),
              });
            }
            if (!shouldFallbackXhsToMcp(xhsPublishPolicy, cliRes)) {
              if (cliRes.stage === 'RISK_CONTROL') {
                const check = ctx.cookieMonitor.recordCheck({
                  platform: 'xiaohongshu',
                  healthy: false,
                  captchaDetected: true,
                  reason: cliRes.error || 'xhs_cli_risk_control',
                });
                if (check.shouldAlertWeChat && check.alertText) {
                  await ctx.opts.sendOwnerWeChat?.({
                    ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
                    text: check.alertText,
                  }).catch(() => undefined);
                }
                ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
                ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: cliRes.error || 'xhs_cli_risk_control' });
                return ctx.fail(
                  `xiaohongshu CLI publish triggered risk control / captcha (circuit-breaker opened; MCP fallback blocked): ${cliRes.error || 'risk_control'}`,
                  {
                    channel: 'xhs_cli',
                    provider: cliRes.provider,
                    stage: 'RISK_CONTROL',
                    submitted: cliRes.submitted,
                    status: 'UNKNOWN',
                  },
                );
              }
              if (cliRes.submitted || cliRes.stage === 'POST_SUBMIT_UNKNOWN') {
                ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
                ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: cliRes.error || 'xhs_cli_post_submit_unknown' });
                return ctx.fail(
                  `xiaohongshu CLI publish outcome unknown after submission (marked UNKNOWN; MCP fallback blocked to prevent duplicate publish): ${cliRes.error || 'post_submit_unknown'}`,
                  {
                    channel: 'xhs_cli',
                    provider: cliRes.provider,
                    stage: 'POST_SUBMIT_UNKNOWN',
                    submitted: true,
                    status: 'UNKNOWN',
                  },
                );
              }
              ctx.store.updateTask(track, taskId, { status: 'READY' });
              ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: cliRes.error || 'xhs_cli_pre_submit_error' });
              return ctx.fail(
                `xiaohongshu CLI publish failed before submission (policy=${xhsPublishPolicy}, rolled back to READY): ${cliRes.error || 'pre_submit_error'}`,
                {
                  channel: 'xhs_cli',
                  provider: cliRes.provider,
                  stage: 'PRE_SUBMIT',
                  submitted: false,
                  status: 'READY',
                },
              );
            }
          }

          const res = await ctx.getXhsAdapter().publishContent({
            title: task.title,
            content: task.body,
            images: task.finalImagePaths,
            tags: task.tags,
          });
          if (!res.ok) {
            ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
            ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: res.error || 'xhs_mcp_publish_failed' });
            return ctx.fail(`xiaohongshu publish failed: ${res.error || 'unknown'} (check published list before retrying)`);
          }
          const published = ctx.store.updateTask(track, taskId, {
            status: 'PUBLISHED',
            publishedAt: new Date().toISOString(),
            ...(res.data?.noteId ? { postId: res.data.noteId } : {}),
            ...(res.data?.url ? { postUrl: res.data.url } : {}),
          });
          ctx.experienceLog?.record({
            category: 'xhs_publish',
            provider: 'xiaohongshu',
            taskSlug: task.taskId,
            summary: `小红书图文已发布：${task.title}`,
            lesson: `通过 xiaohongshu-mcp 完成发布（${task.finalImagePaths.length} 图）。`,
            outcome: 'verified',
            ...(published.postUrl ? { url: published.postUrl } : {}),
          });
          ctx.opts.onOutcome?.({ track, outcome: 'published', taskId, summary: published.title || published.topic });
          return ctx.ok({ ok: true, channel: 'xhs_mcp', task: published });
        }

        const effectiveAiDisclosure = track === 'douyin-companion'
          ? (cfg.douyinRequireAiDisclosure !== false || task.aiDisclosure === true)
          : task.aiDisclosure === true;

        // Douyin CLI path (active only when features.douyinCli === true and policy !== 'browser_only')
        const douyinCli = ctx.getDouyinCliAdapter();
        const publishPolicy = douyinCli ? douyinCli.policyFor('publish') : 'browser_only';
        if (douyinCli && publishPolicy !== 'browser_only') {
          const cliAccount = cfg.douyinCliAccount?.trim() || undefined;
          const cliRes = await douyinCli.publish({
            mediaMode: useVideoPublish ? 'video' : 'images',
            title: task.title,
            body: task.body,
            tags: task.tags,
            ...(useVideoPublish && task.finalVideoPath ? { videoPath: task.finalVideoPath } : { images: task.finalImagePaths }),
            ...(cliAccount ? { account: cliAccount } : {}),
            ...(task.scheduledAt ? { scheduledAt: task.scheduledAt } : {}),
            aiDisclosure: effectiveAiDisclosure,
          });
          if (cliRes.ok) {
            const nextStatus: CreatorPostStatus = cliRes.data?.status === 'UNDER_REVIEW' ? 'UNDER_REVIEW' : 'PUBLISHED';
            const published = ctx.store.updateTask(track, taskId, {
              status: nextStatus,
              publishedAt: new Date().toISOString(),
              aiDisclosure: effectiveAiDisclosure,
              ...(cliRes.data?.postId ? { postId: cliRes.data.postId } : {}),
              ...(cliRes.data?.postUrl ? { postUrl: cliRes.data.postUrl } : {}),
              ...(cliRes.data?.reviewStatus ? { reviewStatus: cliRes.data.reviewStatus } : {}),
            });
            if ((nextStatus === 'PUBLISHED' || nextStatus === 'UNDER_REVIEW') && published.sourceGrowthNodeIds?.length) {
              const publishTaskDir = ctx.store.taskDir(track, taskId);
              const contentPillar = loadStoryboardContract(publishTaskDir)?.contentPillar ?? loadStoryScript(publishTaskDir)?.pillar ?? null;
              ctx.opts.markDouyinGrowthConsumed?.({
                nodeIds: published.sourceGrowthNodeIds,
                taskId: published.taskId,
                status: 'published',
                ...(published.postId ? { postId: published.postId } : {}),
                ...(contentPillar ? { contentPillar } : {}),
              });
            }
            notifyDouyinAutonomousShare(published);
            ctx.experienceLog?.record({
              category: 'douyin_publish',
              provider: 'douyin',
              taskSlug: task.taskId,
              summary: useVideoPublish
                ? `抖音视频已通过 CLI（${cliRes.provider}）发布：${task.title}`
                : `抖音图文已通过 CLI（${cliRes.provider}）发布：${task.title}`,
              lesson: `通过 douyin CLI（${cliRes.provider}）完成发布（状态=${nextStatus}）。`,
              outcome: nextStatus === 'PUBLISHED' ? 'verified' : 'submitted',
              ...(published.postUrl ? { url: published.postUrl } : {}),
            });
            ctx.opts.onOutcome?.({ track, outcome: 'published', taskId, summary: published.title || published.topic });
            return ctx.ok({
              ok: true,
              channel: 'douyin_cli',
              provider: cliRes.provider,
              mediaMode: useVideoPublish ? 'video' : 'images',
              task: ctx.compactTaskForReceipt(published),
            });
          }
          // Pre-submit-only fallback invariant: NEVER fall back to browser after submission or on risk control.
          if (!shouldFallbackToBrowser(publishPolicy, cliRes)) {
            if (cliRes.stage === 'RISK_CONTROL') {
              const check = ctx.cookieMonitor.recordCheck({
                platform: 'douyin',
                healthy: false,
                captchaDetected: true,
                reason: cliRes.error || 'douyin_cli_risk_control',
              });
              if (check.shouldAlertWeChat && check.alertText) {
                await ctx.opts.sendOwnerWeChat?.({
                  ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
                  text: check.alertText,
                }).catch(() => undefined);
              }
              ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
              ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: cliRes.error || 'douyin_cli_risk_control' });
              return ctx.fail(
                `douyin CLI publish triggered risk control / captcha (circuit-breaker opened; browser fallback blocked): ${cliRes.error || 'risk_control'}`,
                {
                  channel: 'douyin_cli',
                  provider: cliRes.provider,
                  stage: 'RISK_CONTROL',
                  submitted: cliRes.submitted,
                  status: 'UNKNOWN',
                },
              );
            }
            if (cliRes.submitted || cliRes.stage === 'POST_SUBMIT_UNKNOWN') {
              ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
              ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: cliRes.error || 'douyin_cli_post_submit_unknown' });
              return ctx.fail(
                `douyin CLI publish outcome unknown after submission (marked UNKNOWN; browser fallback blocked to prevent duplicate publish): ${cliRes.error || 'post_submit_unknown'}`,
                {
                  channel: 'douyin_cli',
                  provider: cliRes.provider,
                  stage: 'POST_SUBMIT_UNKNOWN',
                  submitted: true,
                  status: 'UNKNOWN',
                },
              );
            }
            ctx.store.updateTask(track, taskId, { status: 'READY' });
            ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: cliRes.error || 'douyin_cli_pre_submit_error' });
            return ctx.fail(
              `douyin CLI publish failed before submission (policy=${publishPolicy}, rolled back to READY): ${cliRes.error || 'pre_submit_error'}`,
              {
                channel: 'douyin_cli',
                provider: cliRes.provider,
                stage: 'PRE_SUBMIT',
                submitted: false,
                status: 'READY',
              },
            );
          }
        }

        // Douyin primary/fallback path: internal verified BrowserWorld bridge (CONF-04)
        if (ctx.opts.douyinBrowserPublisher) {
          const pubRes = await ctx.opts.douyinBrowserPublisher({
            taskId: task.taskId,
            releaseTicketId: releaseTicketId || (isDouyinAutonomous ? 'douyin_autonomous_grant' : 'unattended_l3_grant'),
            contentHash: liveContentHash,
            expectedAccount: account,
            title: task.title,
            body: task.body,
            tags: task.tags,
            images: task.finalImagePaths,
            ...(useVideoPublish && task.finalVideoPath
              ? { mediaMode: 'video' as const, videoPath: task.finalVideoPath }
              : { mediaMode: 'images' as const, ...(task.music ? { music: task.music } : {}) }),
            aiDisclosure: effectiveAiDisclosure,
            ...(isDouyinAutonomous ? { fallbackSaveDraftOnAbort: true } : {}),
          });
          if (!pubRes.ok) {
            ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: pubRes.error || pubRes.stage || 'douyin_browser_publish_failed' });
            if (pubRes.stage === 'PRE_PUBLISH_ABORT') {
              ctx.store.updateTask(track, taskId, { status: 'READY' });
              const rollbackHint = isDouyinAutonomous
                ? `已安全回滚至 READY${pubRes.draftSaved ? '，并已尝试保存草稿' : ''}`
                : `已安全回滚至 READY${pubRes.draftSaved ? '，并已尝试保存草稿' : ''}，排查后请由主人重新在微信发出口令放行`;
              return ctx.fail(`douyin browser publish aborted before submit（${rollbackHint}）: ${pubRes.error || 'pre_publish_abort'}`, {
                stage: 'PRE_PUBLISH_ABORT',
                status: 'READY',
                ...(pubRes.draftSaved !== undefined ? { draftSaved: pubRes.draftSaved } : {}),
                ...(pubRes.music ? { music: pubRes.music } : {}),
              });
            }
            ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
            return ctx.fail(`douyin browser publish outcome unknown (marked UNKNOWN to prevent duplicate submit): ${pubRes.error || 'post_submit_unknown'}`, {
              stage: 'POST_SUBMIT_UNKNOWN',
              status: 'UNKNOWN',
            });
          }
          const nextStatus: CreatorPostStatus = pubRes.status === 'UNDER_REVIEW' ? 'UNDER_REVIEW' : 'PUBLISHED';
          const published = ctx.store.updateTask(track, taskId, {
            status: nextStatus,
            publishedAt: new Date().toISOString(),
            ...(pubRes.postId ? { postId: pubRes.postId } : {}),
            ...(pubRes.postUrl ? { postUrl: pubRes.postUrl } : {}),
            ...(pubRes.reviewStatus ? { reviewStatus: pubRes.reviewStatus } : {}),
          });
          if ((nextStatus === 'PUBLISHED' || nextStatus === 'UNDER_REVIEW') && published.sourceGrowthNodeIds?.length) {
            const publishTaskDir = ctx.store.taskDir(track, taskId);
            const contentPillar = loadStoryboardContract(publishTaskDir)?.contentPillar ?? loadStoryScript(publishTaskDir)?.pillar ?? null;
            ctx.opts.markDouyinGrowthConsumed?.({
              nodeIds: published.sourceGrowthNodeIds,
              taskId: published.taskId,
              status: 'published',
              ...(published.postId ? { postId: published.postId } : {}),
              ...(contentPillar ? { contentPillar } : {}),
            });
          }
          notifyDouyinAutonomousShare(published);
          ctx.experienceLog?.record({
            category: 'douyin_publish',
            provider: 'douyin',
            taskSlug: task.taskId,
            summary: useVideoPublish
              ? `抖音有声图文视频已通过内置浏览器主通道发布：${task.title}`
              : `抖音图文已通过内置浏览器主通道发布：${task.title}`,
            lesson: useVideoPublish
              ? `已通过 verified browser bridge 发布有声图文视频（${task.finalImagePaths.length} 页分镜，状态=${nextStatus}${task.bgmPath ? '，含曦配音与轻配乐混音' : '，含曦原声配音'}）。`
              : `已通过 verified browser bridge 发布（${task.finalImagePaths.length} 图，状态=${nextStatus}${task.music ? `，配乐=${task.music}` : ''}）。`,
            outcome: nextStatus === 'PUBLISHED' ? 'verified' : 'submitted',
            ...(published.postUrl ? { url: published.postUrl } : {}),
          });
          ctx.opts.onOutcome?.({ track, outcome: 'published', taskId, summary: published.title || published.topic });
          return ctx.ok({
            ok: true,
            channel: 'browser_bridge',
            mediaMode: useVideoPublish ? 'video' : 'images',
            task: ctx.compactTaskForReceipt(published),
            ...(pubRes.music ? { music: pubRes.music } : {}),
          });
        }

        if (useVideoPublish) {
          ctx.store.updateTask(track, taskId, { status: 'READY' });
          return ctx.fail('douyin video publishing requires the built-in browser bridge (douyinBrowserPublisher)');
        }

        const dy = ctx.getDouyinAdapter();
        const prep = await dy.preparePublish({ title: task.title, body: task.body, images: task.finalImagePaths, tags: task.tags });
        if (!prep.ok || !prep.data?.prepareId) {
          ctx.store.updateTask(track, taskId, { status: 'READY' });
          ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: prep.error || 'douyin_prepare_publish_failed' });
          return ctx.fail(`douyin prepare_publish failed (rolled back to READY): ${prep.error || 'missing prepareId'}`);
        }
        const conf = await dy.confirmPublish(prep.data.prepareId);
        if (!conf.ok) {
          ctx.store.updateTask(track, taskId, { status: 'UNKNOWN' });
          ctx.opts.onOutcome?.({ track, outcome: 'publish_failed', taskId, summary: conf.error || 'douyin_confirm_publish_failed' });
          return ctx.fail(`douyin confirm_publish failed: ${conf.error || 'unknown'}`);
        }
        const published = ctx.store.updateTask(track, taskId, {
          status: 'PUBLISHED',
          publishedAt: new Date().toISOString(),
          ...(conf.data?.awemeId ? { postId: conf.data.awemeId } : {}),
          ...(conf.data?.url ? { postUrl: conf.data.url } : {}),
        });
        if (published.sourceGrowthNodeIds?.length) {
          const publishTaskDir = ctx.store.taskDir(track, taskId);
          const contentPillar = loadStoryboardContract(publishTaskDir)?.contentPillar ?? loadStoryScript(publishTaskDir)?.pillar ?? null;
          ctx.opts.markDouyinGrowthConsumed?.({
            nodeIds: published.sourceGrowthNodeIds,
            taskId: published.taskId,
            status: 'published',
            ...(published.postId ? { postId: published.postId } : {}),
            ...(contentPillar ? { contentPillar } : {}),
          });
        }
        notifyDouyinAutonomousShare(published);
        ctx.experienceLog?.record({
          category: 'douyin_publish',
          provider: 'douyin',
          taskSlug: task.taskId,
          summary: `抖音图文已发布：${task.title}`,
          lesson: `通过 douyin-mcp 完成发布（${task.finalImagePaths.length} 图）。`,
          outcome: 'verified',
          ...(published.postUrl ? { url: published.postUrl } : {}),
        });
        ctx.opts.onOutcome?.({ track, outcome: 'published', taskId, summary: published.title || published.topic });
        return ctx.ok({ ok: true, channel: 'douyin_mcp', task: ctx.compactTaskForReceipt(published) });
      },
  };
}
