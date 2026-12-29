/**
 * Gemini web image generation, account switching, saving & creative canvas handlers (Step 2.4).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';
import type { ActionDispatchState, ActionReceiptCompletion, ActionReceiptEvidence, BrowserTaskIntent } from '../../action-receipts.ts';
import { coreText } from '../../i18n/index.ts';
import { CreatorPostStore } from '../../worlds/creator/post-store.ts';
import { loadPromptRecipe, resolveRecipeStep } from '../../worlds/creator/shared/prompt-recipes.ts';
import { validateTaskReadyGates } from '../../worlds/creator/world.ts';
import { hashContent, originOf, type ActionTarget } from '../actions.ts';
import { TEXT_MAX, WATCH_FRAMES_DEFAULT, WATCH_FRAMES_MAX, WATCH_MAX } from '../config.ts';
import { normalizeTags, recallDouyinLessonEntries, recallDouyinLessons, type DouyinPostTaskStatus } from '../douyin-ops.ts';
import { clickRefusal, isClipboardCopyControl, isFilePicker, isFinalPublishControl, isSearchField, isSendControl, isShareDismissControl, isShareDestinationControl, isWriteAction, removesState, targetStateToggle, typeRefusal } from '../guard.ts';
import type { AgentElement, PageState } from '../model-text.ts';
import { advanceDouyinUploadState, clipboardCopyConfirmed, commentReplyConfirmed, douyinUploadState, submissionStatus, type DouyinUploadState } from '../submission-status.ts';
import type { CreativeCanvasRenderRequest, CreativeCanvasRenderResult, VerifiedCreatorDouyinPublishRequest, VerifiedCreatorDouyinPublishResult } from '../world.ts';
import {
  asElement,
  asRecord,
  asState,
  asVideo,
  douyinVideoIdentity,
  fileInputId,
  fileName,
  httpUrl,
  isChatGPTPage,
  isDouyinCreatorPage,
  isDouyinPage,
  isGeminiPage,
  normalLabel,
  normalizeUploadNotice,
  pcm16Wav,
  PRESS_KEYS,
  uploadCompletion,
  uploadNoticeDigest,
  watchTimes,
  type BrowserActionAuthorization,
  type BrowserWorldRuntime,
  type ChatGPTImageTaskStatus,
  type ClickAnswer,
  type PlayAnswer,
  type Shot,
} from './shared.ts';

export function resolveAllowedReferenceRoots(w: BrowserWorldRuntime): string[] {
    const rawRoots: string[] = [];
    const anchor = w.opts.taskJournalFile ?? w.opts.journalFile;
    const workspaceDir = w.opts.workspaceDir || (anchor ? join(dirname(dirname(anchor)), 'workspace') : '');
    const mediaDir = w.opts.mediaDir || (anchor ? join(dirname(dirname(anchor)), 'data', 'video', 'media') : '');
    if (workspaceDir) {
      rawRoots.push(join(workspaceDir, 'creator-ops', 'assets'));
      rawRoots.push(join(workspaceDir, 'creator-ops'));
      rawRoots.push(join(dirname(resolve(workspaceDir)), 'data', 'media'));
    }
    if (mediaDir) rawRoots.push(mediaDir);
    rawRoots.push(join(homedir(), 'Downloads'));
    for (const extra of w.opts.allowedReferenceRoots ?? []) {
      if (typeof extra === 'string' && extra.trim()) rawRoots.push(extra.trim());
    }
    const canonical: string[] = [];
    for (const root of rawRoots) {
      try {
        const resolved = existsSync(root) ? realpathSync(root) : resolve(root);
        if (!canonical.includes(resolved)) canonical.push(resolved);
      } catch {
        const fallback = resolve(root);
        if (!canonical.includes(fallback)) canonical.push(fallback);
      }
    }
    return canonical;
  }

export function validateGeminiReferenceImage(w: BrowserWorldRuntime, refPath: string, allowedRoots: readonly string[]): { ok: true; realPath: string } | { ok: false; error: string } {
    if (!isAbsolute(refPath) || !existsSync(refPath)) {
      return { ok: false, error: `reference image does not exist: ${refPath}` };
    }
    const ext = extname(refPath).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return { ok: false, error: `reference image must be png/jpg/jpeg/webp: ${refPath}` };
    }
    let real: string;
    try {
      const st = statSync(refPath);
      if (!st.isFile() || st.size < 64) {
        return { ok: false, error: `reference image is not a valid file: ${refPath}` };
      }
      real = realpathSync(refPath);
    } catch {
      return { ok: false, error: `reference image could not be accessed: ${refPath}` };
    }
    if (!allowedRoots.length) {
      return { ok: false, error: 'referenceImages rejected: no allowed asset or media root is configured' };
    }
    const inside = allowedRoots.some((root) => real === root || real.startsWith(`${root}${sep}`));
    if (!inside) {
      return { ok: false, error: `reference image is outside allowed creator-ops/media directories: ${refPath}` };
    }
    return { ok: true, realPath: real };
  }

export async function generateGeminiImage(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_gemini_generate_image', ctx, async () => {
      const promptRefId = typeof args.promptRefId === 'string' ? args.promptRefId.trim() : '';
      const requestedRecipeStep = typeof args.recipeStep === 'string' ? args.recipeStep.trim() : '';
      const baseImagePath = typeof args.baseImagePath === 'string' ? args.baseImagePath.trim() : '';
      const anchor = w.opts.taskJournalFile ?? w.opts.journalFile;
      const workspaceDir = w.opts.workspaceDir || (anchor ? join(dirname(dirname(anchor)), 'workspace') : '');
      let loadedRecipe: ReturnType<typeof loadPromptRecipe> = null;
      let recipePrompt = '';
      let recipeRefs: string[] = [];
      let recipeTaskSlug = '';
      if (promptRefId) {
        loadedRecipe = loadPromptRecipe(workspaceDir, promptRefId);
        if (!loadedRecipe) {
          return w.toast(w.t.failed('browser_gemini_generate_image', `promptRefId "${promptRefId}" not found; call creator_prompt first`), true);
        }
        const resolved = resolveRecipeStep(loadedRecipe, requestedRecipeStep, baseImagePath);
        if (!resolved.ok) {
          return w.toast(w.t.failed('browser_gemini_generate_image', resolved.error), true);
        }
        recipePrompt = resolved.step.prompt.slice(0, 8000);
        recipeRefs = resolved.step.referenceImages;
        recipeTaskSlug = loadedRecipe.taskId || '';
      }
      const prompt = recipePrompt || (typeof args.prompt === 'string' ? args.prompt.trim() : '');
      const mode = args.mode === 'edit' ? 'edit' : 'generate';
      const threadUrl = typeof args.threadUrl === 'string' ? args.threadUrl.trim() : '';
      const editBaseImagePathRaw = typeof args.editBaseImagePath === 'string' ? args.editBaseImagePath.trim() : '';
      const taskSlug = (typeof args.taskSlug === 'string' && args.taskSlug.trim() ? args.taskSlug.trim() : recipeTaskSlug);
      const rawRefs = loadedRecipe ? recipeRefs : (Array.isArray(args.referenceImages) ? args.referenceImages : []);
      const referenceImages = rawRefs
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
      if (!prompt || prompt.length > 8000) return w.toast(w.t.failed('browser_gemini_generate_image', 'prompt (1 to 8000 chars) or valid promptRefId is required'), true);
      if (referenceImages.length > 10) return w.toast(w.t.failed('browser_gemini_generate_image', 'referenceImages supports at most 10 local image paths'), true);
      const canonicalRefs: string[] = [];
      let canonicalEditBaseImagePath = '';
      if (referenceImages.length > 0 || editBaseImagePathRaw) {
        const allowedRoots = resolveAllowedReferenceRoots(w);
        for (const refPath of referenceImages) {
          const checked = validateGeminiReferenceImage(w, refPath, allowedRoots);
          if (!checked.ok) {
            return w.toast(w.t.failed('browser_gemini_generate_image', checked.error), true);
          }
          canonicalRefs.push(checked.realPath);
        }
        if (editBaseImagePathRaw) {
          const checkedBase = validateGeminiReferenceImage(w, editBaseImagePathRaw, allowedRoots);
          if (!checkedBase.ok) {
            return w.toast(w.t.failed('browser_gemini_generate_image', `editBaseImagePath invalid: ${checkedBase.error}`), true);
          }
          canonicalEditBaseImagePath = checkedBase.realPath;
        }
      }
      const isDouyinCreatorTask = Boolean(
        workspaceDir
        && taskSlug
        && existsSync(join(workspaceDir, 'creator-ops', 'douyin-companion', 'posts', taskSlug, 'post_task.json')),
      );
      if (isDouyinCreatorTask) {
        if (!promptRefId || !loadedRecipe) {
          return w.toast(
            w.t.failed(
              'browser_gemini_generate_image',
              `douyin-companion task "${taskSlug}" requires a valid promptRefId from creator_prompt (bypassing creator_prompt with raw prompt is blocked)`,
            ),
            true,
          );
        }
        const requiresXiAnchorRef =
          loadedRecipe.storyFrameKind === 'xi_anchor_opening'
          || loadedRecipe.storyFrameKind === 'xi_anchor_closing'
          || (loadedRecipe.castMode === 'story_scene' && loadedRecipe.storyFrameKind !== 'story_world_illustration');
        if (requiresXiAnchorRef && canonicalRefs.length < 1) {
          return w.toast(
            w.t.failed(
              'browser_gemini_generate_image',
              `Xi anchor frame (${loadedRecipe.storyFrameKind ?? loadedRecipe.castMode}) for "${taskSlug}" requires at least 1 reference image (0-ref generation is blocked)`,
            ),
            true,
          );
        }
      }
      if (threadUrl && !isGeminiPage(threadUrl)) {
        return w.toast(w.t.failed('browser_gemini_generate_image', 'threadUrl must be a valid https://gemini.google.com/... URL'), true);
      }
      const circuitKey = taskSlug || '__default__';
      const openCircuit = w.geminiCircuitOpenTasks.get(circuitKey);
      if (openCircuit) {
        if (Date.now() - openCircuit.openedAt < 10 * 60_000) {
          return w.toast(
            `[浏览器] Gemini 网页在当前任务已触发快速熔断（GEMINI_UNSTABLE_CIRCUIT_OPEN · 原因：${openCircuit.reason}）。请停止继续重试 Gemini 或切号循环；优先切回 Google Flow，或暂停交由主人处理。`,
            true,
          );
        }
        w.geminiCircuitOpenTasks.delete(circuitKey);
        w.geminiTaskUnstableFailures.delete(circuitKey);
      }
      const freshThread = args.freshThread === true;
      const blocked = w.begin(w.started === null ? 'browser_open' : 'browser_gemini_generate_image');
      if (blocked) return blocked;
      if (!w.allowed('image-generation', 'browser_gemini_generate_image', 'Gemini image prompt')) return w.toast(w.t.lookOnly('Gemini image prompt'), true);
      if (w.chatGPTImageSubmitting || w.delegatedTaskBusy) {
        return w.toast(w.t.failed('browser_gemini_generate_image', 'another web image generation job is currently running (serial lock active)'), true);
      }
      w.chatGPTImageSubmitting = true;
      try {
        const taskId = randomUUID();
        w.geminiTaskSlugByTaskId.set(taskId, circuitKey);
        while (w.geminiTaskSlugByTaskId.size > 64) {
          const oldest = w.geminiTaskSlugByTaskId.keys().next().value;
          if (oldest) w.geminiTaskSlugByTaskId.delete(oldest);
        }
        const promptDigest = hashContent(prompt);
        const excludedAccounts = w.opts.selfTime().geminiExcludedAccounts;
        const result = asRecord(await w.call('gemini-generate-image', {
          prompt,
          mode,
          promptDigest,
          taskId,
          ...(canonicalRefs.length ? { referenceImages: canonicalRefs } : {}),
          ...(canonicalEditBaseImagePath ? { editBaseImagePath: canonicalEditBaseImagePath } : {}),
          ...(threadUrl ? { threadUrl } : {}),
          ...(freshThread ? { freshThread: true } : {}),
          ...(taskSlug ? { taskSlug } : {}),
          ...(excludedAccounts.length ? { excludedAccounts } : {}),
          autoSwitchOnQuota: true,
        }, ctx.signal));
        const state = asState(result?.state);
        const task = asRecord(result?.task);
        const quotaLimited = result?.waitingQuota === true || task?.status === 'waiting_quota';
        if (quotaLimited) {
          const isProDemoted = result?.proDemoted === true || /pro_demoted_high_demand|hydrogen/i.test(String(result?.reason ?? ''));
          const resetHint = typeof result?.resetHint === 'string' && result.resetHint.trim() ? `（预计重置：${result.resetHint.trim()}）` : '';
          const exhaustedNote = result?.allAccountsExhausted === true ? '（所有可用账号均已达限额或降级冷却，已跳过禁用账号）' : '';
          const lead = isProDemoted
            ? `[浏览器] Gemini Pro 因当前高需求被临时降级（Hydrogen/弱模型），已秒停并进入约 20 分钟 WAITING_QUOTA 短冷却${exhaustedNote}${resetHint}（taskId: ${taskId}）。这是服务端临时高需求，请勿重写提示词或丢弃参考图，稍后换号或约 20 分钟后原样续跑。`
            : `[浏览器] Gemini 网页触发生图限额，已进入 WAITING_QUOTA 挂起状态${exhaustedNote}${resetHint}（taskId: ${taskId}）。请稍后续跑，勿重复提交。`;
          return w.toast(state ? w.full(state, lead) : lead, true);
        }
        const submitted = result?.submitted === true && task?.taskId === taskId && task.status === 'prompt_submitted';
        const refNote = canonicalRefs.length ? `（已附 ${canonicalRefs.length} 张参考图）` : '';
        const urlNote = state?.url ? ` · 会话：${state.url}` : '';
        const switchedFrom = typeof result?.switchedFromEmail === 'string' && result.switchedFromEmail ? result.switchedFromEmail : '';
        const activeEmail = typeof result?.accountEmail === 'string' && result.accountEmail ? result.accountEmail : '';
        const switchNote = switchedFrom && activeEmail
          ? ` · 已自动从 ${switchedFrom} 切换至 ${activeEmail}${result?.isPro === true ? ' (Pro)' : ''}`
          : (activeEmail ? ` · 账号：${activeEmail}${result?.isPro === true ? ' (Pro)' : ''}` : '');
        const lead = submitted
          ? `[浏览器] 已向 Gemini 网页提交${mode === 'edit' ? '改图' : '生图'}任务${refNote}（taskId: ${taskId}${urlNote}${switchNote}）。请用 browser_gemini_image_status 轮询状态。`
          : '[浏览器] Gemini 网页未确认收到提示词，请先 browser_read 检查页面状态。';
        if (state && typeof result?.base64 === 'string') {
          const shot = { base64: result.base64, width: Number(result.width) || 0, height: Number(result.height) || 0, state };
          return submitted ? w.image(shot, lead) : { ...w.image(shot, lead), failed: true };
        }
        if (state) return submitted ? w.toast(w.full(state, lead)) : w.toast(w.full(state, lead), true);
        return w.toast(lead, !submitted);
      } finally {
        w.chatGPTImageSubmitting = false;
      }
    });
  }

export async function switchGeminiAccount(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_gemini_switch_account', ctx, async () => {
      const blocked = w.begin(w.started === null ? 'browser_open' : 'browser_gemini_switch_account');
      if (blocked) return blocked;
      if (!w.allowed('image-generation', 'browser_gemini_switch_account', 'Gemini account switch')) {
        return w.toast(w.t.lookOnly('Gemini account switch'), true);
      }
      const excludedAccounts = w.opts.selfTime().geminiExcludedAccounts;
      const markCurrentQuotaLimited = args.markCurrentQuotaLimited !== false;
      const resetHint = typeof args.resetHint === 'string' ? args.resetHint.trim().slice(0, 64) : '';
      const result = asRecord(await w.call('gemini-switch-account', {
        excludedAccounts,
        markCurrentQuotaLimited,
        forceRotate: true,
        ...(resetHint ? { resetHint } : {}),
      }, ctx.signal));
      const state = asState(result?.state);
      const skippedExcluded = Array.isArray(result?.skippedExcluded)
        ? result.skippedExcluded.filter((x): x is string => typeof x === 'string')
        : [];
      const skippedCooldown = Array.isArray(result?.skippedCooldown)
        ? result.skippedCooldown.filter((x): x is string => typeof x === 'string')
        : [];
      if (result?.switched === true) {
        const email = typeof result.email === 'string' ? result.email : 'unknown';
        const slot = Number.isInteger(result.authUserIndex) ? `/u/${result.authUserIndex}/app` : '';
        const proTag = result.isPro === true ? ' (Pro)' : '';
        const skippedNote = skippedExcluded.length ? ` · 已跳过禁用账号：${skippedExcluded.join(', ')}` : '';
        const cooldownNote = skippedCooldown.length ? ` · 已跳过限额冷却账号：${skippedCooldown.join(', ')}` : '';
        const lead = `[浏览器] 已无退出切换 Gemini 账号至 ${email}${proTag}（${slot}）${skippedNote}${cooldownNote}。可直接在此新账号挂载本地参考图继续生图。`;
        return w.toast(state ? w.full(state, lead) : lead);
      }
      const earliest = typeof result?.earliestResetAt === 'string' && result.earliestResetAt ? ` · 最早预计重置：${result.earliestResetAt}` : '';
      const skippedNote = skippedExcluded.length ? ` · 已跳过禁用账号：${skippedExcluded.join(', ')}` : '';
      const lead = `[浏览器] 当前浏览器内所有非禁用 Gemini 账号均处于配额冷却中，已进入 WAITING_QUOTA${earliest}${skippedNote}。`;
      return w.toast(state ? w.full(state, lead) : lead, true);
    });
  }

export async function geminiImageStatus(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_gemini_image_status', ctx, async () => {
      const taskId = typeof args.taskId === 'string' ? args.taskId : '';
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId)) {
        return w.toast(w.t.failed('browser_gemini_image_status', 'taskId must be the id returned by browser_gemini_generate_image'), true);
      }
      const rawWait = typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds) ? Math.floor(args.waitSeconds) : 0;
      const waitSeconds = Math.max(0, Math.min(180, rawWait));
      const blocked = w.begin('browser_gemini_image_status');
      if (blocked) return blocked;

      const pollIntervalMs = Math.max(20, Math.min(10_000, Math.floor(w.opts.geminiStatusPollIntervalMs ?? 5_000)));
      const startedAt = Date.now();
      const deadline = startedAt + waitSeconds * 1_000;
      let observation: Record<string, unknown> | null = null;
      let status = 'unknown';
      let polls = 0;

      w.imagePollingActive = true;
      try {
        while (true) {
          polls += 1;
          observation = asRecord(await w.call('gemini-image-status', { taskId }, ctx.signal).catch(() => null));
          status = typeof observation?.status === 'string' ? observation.status : 'unknown';
          if (status !== 'prompt_submitted' && status !== 'generating') break;
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0 || ctx.signal?.aborted) break;
          try {
            await sleep(Math.min(pollIntervalMs, remainingMs), undefined, { signal: ctx.signal });
          } catch {
            break;
          }
        }
      } finally {
        w.imagePollingActive = false;
      }

      if (status === 'unknown') {
        const prevCount = w.unknownGeminiStatusPolls.get(taskId) ?? 0;
        const nextCount = prevCount + 1;
        w.unknownGeminiStatusPolls.set(taskId, nextCount);
        while (w.unknownGeminiStatusPolls.size > 32) {
          const oldest = w.unknownGeminiStatusPolls.keys().next().value;
          if (oldest) w.unknownGeminiStatusPolls.delete(oldest);
        }
        if (nextCount >= 2) {
          return w.toast(
            '[浏览器] 该 taskId 不存在于当前 Gemini 会话（可能是 Google Flow 的 taskId 或未曾调用 browser_gemini_generate_image 创建）。请立即停止轮询 browser_gemini_image_status，先调用 browser_gemini_generate_image 发起生图并获取新的 Gemini taskId。',
            true,
          );
        }
      } else {
        w.unknownGeminiStatusPolls.delete(taskId);
      }

      const circuitKey = w.geminiTaskSlugByTaskId.get(taskId) ?? '__default__';
      if (status === 'image_available') {
        w.geminiTaskUnstableFailures.delete(circuitKey);
        w.geminiCircuitOpenTasks.delete(circuitKey);
      }
      const imageCount = Number(observation?.imageCount) || 0;
      const rawReason = typeof observation?.reason === 'string' ? observation.reason : '';
      const reason = rawReason ? ` · 提示：${rawReason}` : '';
      const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1_000));
      const waitNote = waitSeconds > 0 ? ` · 已等待 ${elapsedSec}s（轮询 ${polls} 次）` : '';
      if (status === 'waiting_quota') {
        const isProDemoted = observation?.proDemoted === true || /pro_demoted_high_demand|hydrogen/i.test(rawReason);
        if (isProDemoted) {
          return w.toast(`[浏览器] Gemini 图片任务状态：WAITING_QUOTA（Pro 高需求临时降级至弱模型，已秒停并进入约 20 分钟短冷却；请勿重写提示词或丢弃参考图，稍后换号或约 20 分钟后原样续跑） · 任务：${taskId}${waitNote}${reason}`, true);
        }
        return w.toast(`[浏览器] Gemini 图片任务状态：WAITING_QUOTA（额度上限挂起，待配额恢复后自动续跑） · 任务：${taskId}${waitNote}${reason}`, true);
      }
      let recoveryHint = '';
      if (status === 'failed') {
        const isTextRefusal = /只是一个文本|文本\s*ai|语言模型|text[- ]only|cannot\s+generate\s+images|无法生成图片|无法为您生成/i.test(rawReason);
        const isTimeout = /timeout|timed\s*out|超时|无响应|stalled/i.test(rawReason);
        if (isTextRefusal || isTimeout) {
          const nextStrikes = (w.geminiTaskUnstableFailures.get(circuitKey) ?? 0) + 1;
          w.geminiTaskUnstableFailures.set(circuitKey, nextStrikes);
          if (nextStrikes >= 2) {
            const breakerReason = rawReason || (isTextRefusal ? 'gemini_text_refusal' : 'gemini_timeout');
            w.geminiCircuitOpenTasks.set(circuitKey, { openedAt: Date.now(), reason: breakerReason });
            return w.toast(
              `[浏览器] Gemini 图片任务状态：failed（GEMINI_UNSTABLE_CIRCUIT_OPEN · 同一任务已连续 ${nextStrikes} 次触发文本拒绝/超时：${breakerReason}） · 任务：${taskId}${waitNote}。已触发快速熔断，请立即停止在当前任务继续重试 Gemini 或切号循环；优先切回 Google Flow，或暂停上报主人。`,
              true,
            );
          }
        }
        const suspectedPoison = Array.isArray(observation?.suspectedPoisonReferences)
          ? observation.suspectedPoisonReferences
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => basename(x))
          : [];
        const poisonHint = suspectedPoison.length > 0
          ? ` · 疑似连贯性锚点图（${suspectedPoison.join(', ')}）触发视觉风控或卡死：重试时请剥离该锚点图（仅传基础人设图，或在首帧健康会话中直接用 mode="edit" 零重传续帧）`
          : '';
        const promptRewriteHint = observation?.shouldRewritePrompt === true
          ? ' · 已连续 2 次非降级失败，请勿原样重复提交；请先用 creator_prompt(mode="rewrite") 简化构图/动作或剥离疑似风控参考图后，再新开会话（freshThread=true）重试'
          : '';
        const shouldSwitch = observation?.shouldSwitchAccount === true;
        if (shouldSwitch) {
          const excludedAccounts = w.opts.selfTime().geminiExcludedAccounts;
          const sw = asRecord(await w.call('gemini-switch-account', {
            excludedAccounts,
            markCurrentQuotaLimited: false,
            forceRotate: true,
            reason: typeof observation?.reason === 'string' ? observation.reason : 'consecutive_gemini_failure',
          }, ctx.signal).catch(() => null));
          if (sw?.switched === true) {
            const nextEmail = typeof sw.email === 'string' ? sw.email : 'next-account';
            recoveryHint = ` · 连续 2 次失败，已自动切换至 ${nextEmail}${sw.isPro === true ? ' (Pro)' : ''}，可直接重新调用 browser_gemini_generate_image${promptRewriteHint}${poisonHint}`;
          } else {
            recoveryHint = ` · 连续失败且暂无可切换的备用账号，请稍后再试或手动检查 Gemini${promptRewriteHint}${poisonHint}`;
          }
        } else if (observation?.shouldStartFreshThread === true) {
          recoveryHint = ` · 已标记当前对话失效，下次调用 browser_gemini_generate_image(freshThread=true) 将自动新开 Neon 高对话重试${promptRewriteHint}${poisonHint}`;
        } else if (promptRewriteHint || poisonHint) {
          recoveryHint = `${promptRewriteHint}${poisonHint}`;
        }
      }
      const threadPageUrl = status === 'image_available' && typeof observation?.pageUrl === 'string' && observation.pageUrl.trim()
        ? observation.pageUrl.trim()
        : '';
      const threadNote = threadPageUrl ? ` · 原会话：${threadPageUrl}` : '';
      return w.toast(`[浏览器] Gemini 图片任务状态：${status} · 任务：${taskId} · 可见新图：${imageCount}${threadNote}${waitNote}${reason}${recoveryHint}`, status === 'failed' || status === 'unknown');
    });
  }

export async function saveGeminiImage(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_save_gemini_image', ctx, async () => {
      const index = args.index === undefined ? null : w.indexArg(args.index);
      if (args.index !== undefined && index === null) {
        return w.toast(w.t.failed('browser_save_gemini_image', 'index must be a whole number of at least 0'), true);
      }
      const taskId = typeof args.taskId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.taskId.trim())
        ? args.taskId.trim()
        : '';
      const taskSlug = typeof args.taskSlug === 'string' ? args.taskSlug.trim() : '';
      const isFinal = args.final === true;
      const blocked = w.begin('browser_save_gemini_image');
      if (blocked) return blocked;
      if (!w.allowed('image-saving', 'browser_save_gemini_image', 'save Gemini image')) return w.toast(w.t.lookOnly('save Gemini image'), true);

      if (taskId) {
        const cached = w.savedGeminiByTask.get(taskId);
        if (cached && cached.taskSlug === taskSlug && cached.final === isFinal && (!cached.path || existsSync(cached.path))) {
          const dimNote = cached.imageWidth > 0 && cached.imageHeight > 0 ? ` · ${cached.imageWidth}×${cached.imageHeight}px` : '';
          const pathNote = cached.path ? ` · 绝对路径：${cached.path}` : '';
          return w.toast(`[浏览器] 该 Gemini 任务已落盘（幂等复用，未重复存图）：${cached.file}（${Math.ceil(cached.bytes / 1024)} KB${dimNote}${pathNote}）。`);
        }
      }

      if (!isGeminiPage(w.lastState?.url ?? '')) return w.toast(w.t.failed('browser_save_gemini_image', 'open https://gemini.google.com first'), true);
      const element = index !== null ? await w.call('element', { index }, ctx.signal).then(asElement).catch(() => null) : null;
      const usableElement = element && index !== null && !w.renumbered(index, element) ? element : null;
      const minWidth = typeof args.minWidth === 'number' && Number.isFinite(args.minWidth) ? Math.max(64, Math.round(args.minWidth)) : 512;
      const minHeight = typeof args.minHeight === 'number' && Number.isFinite(args.minHeight) ? Math.max(64, Math.round(args.minHeight)) : 512;
      const saved = asRecord(await w.call('save-gemini-image-direct', {
        ...(usableElement && index !== null ? { index, snapshotId: usableElement.snapshotId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(taskSlug ? { taskSlug } : {}),
        ...(typeof args.versionName === 'string' ? { versionName: args.versionName } : {}),
        ...(isFinal ? { final: true } : {}),
        minWidth,
        minHeight,
      }, ctx.signal));
      const file = typeof saved?.file === 'string' ? saved.file : '';
      const bytes = Number(saved?.bytes) || 0;
      const imgWidth = Number(saved?.imageWidth) || 0;
      const imgHeight = Number(saved?.imageHeight) || 0;
      const reusedExisting = saved?.reusedExisting === true;
      const state = asState(saved?.state);
      if (!file || bytes <= 0) return w.toast(w.t.failed('browser_save_gemini_image', 'the Gemini image could not be saved'), true);
      const absPath = typeof saved?.path === 'string' && saved.path.trim() ? saved.path.trim() : '';
      if (taskId) {
        w.savedGeminiByTask.set(taskId, { file, path: absPath, bytes, imageWidth: imgWidth, imageHeight: imgHeight, taskSlug, final: isFinal });
        while (w.savedGeminiByTask.size > 32) w.savedGeminiByTask.delete(w.savedGeminiByTask.keys().next().value!);
      }
      const dimNote = imgWidth > 0 && imgHeight > 0 ? ` · ${imgWidth}×${imgHeight}px` : '';
      const pathNote = absPath ? ` · 绝对路径：${absPath}` : '';
      const reuseTag = reusedExisting ? '（检测到同摘要成图已落盘，幂等复用）' : '';
      const lead = `[浏览器] 已将 Gemini 图片保存到素材目录${reuseTag}：${file}（${Math.ceil(bytes / 1024)} KB${dimNote}${pathNote}）。`;
      if (state && typeof saved?.base64 === 'string') {
        return w.image({ base64: saved.base64, width: Number(saved.width) || 0, height: Number(saved.height) || 0, state }, lead);
      }
      return w.toast(state ? w.full(state, lead) : lead);
    });
  }

export async function imageWorkspace(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_image_workspace', ctx, async () => {
      const result = asRecord(await w.call('image-workspace', args, ctx.signal));
      const recentLessons = w.ensureExperienceLog()?.recentLessonsText(5, {
        provider: ['chatgpt', 'gemini'],
        domain: 'skill-methods',
      }) ?? '';
      const payload = recentLessons ? { ...(result ?? {}), recentExperienceLessons: recentLessons } : result;
      return w.toast(`[素材工作区] ${JSON.stringify(payload)}`);
    });
  }

  /**
   * Renders a sandboxed Tier 2 HTML/CSS/SVG creative poster in an ephemeral offscreen Electron
   * BrowserWindow with all external network requests blocked and an 8s hard timeout.
   */
export async function renderCreativeCanvas(w: BrowserWorldRuntime, req: CreativeCanvasRenderRequest): Promise<CreativeCanvasRenderResult> {
    if (w.stopping) return { ok: false, error: 'browser_stopping' };
    const html = String(req.html ?? '').trim();
    const outputPath = String(req.outputPath ?? '').trim();
    if (!html || !outputPath) return { ok: false, error: 'html and outputPath are required' };
    try {
      const res = asRecord(await w.call('render-creative-canvas', {
        html,
        outputPath,
        ...(req.width ? { width: req.width } : {}),
        ...(req.height ? { height: req.height } : {}),
        ...(req.cssVars ? { cssVars: req.cssVars } : {}),
        ...(req.paperGrain !== undefined ? { paperGrain: req.paperGrain } : {}),
        ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
      }, req.signal));
      if (res?.ok === true && typeof res.outputPath === 'string') {
        return {
          ok: true,
          outputPath: res.outputPath,
          ...(typeof res.width === 'number' ? { width: res.width } : {}),
          ...(typeof res.height === 'number' ? { height: res.height } : {}),
          ...(typeof res.bytes === 'number' ? { bytes: res.bytes } : {}),
        };
      }
      return { ok: false, error: typeof res?.error === 'string' ? res.error : 'creative_canvas_render_failed' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

