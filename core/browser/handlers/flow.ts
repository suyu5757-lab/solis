/**
 * Google Flow (`labs.google/fx/tools/flow` & `flow.google.com`) web image & video handlers.
 * Gated by `features.googleFlow` (default false — 0 tools / 0 prompt bytes when off).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import type { ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';
import { discoverTools, inspectVideo } from '../../media/ffmpeg-tools.ts';
import { loadPromptRecipe, resolveRecipeStep } from '../../worlds/creator/shared/prompt-recipes.ts';
import { readImageDimensions } from '../../worlds/creator/upscaler.ts';
import { hashContent } from '../actions.ts';
import { readBrowserSop } from './douyin.ts';
import { resolveAllowedReferenceRoots, validateGeminiReferenceImage } from './gemini.ts';
import { asRecord, asState, type BrowserWorldRuntime } from './shared.ts';

const VALID_FLOW_MODES = new Set(['t2i', 'i2i', 't2v', 'i2v', 'r2v']);
export const DEFAULT_FLOW_IMAGE_MODEL = 'Nano Banana 3';
export const DEFAULT_FLOW_IMAGE_THINKING_LEVEL = 'High';
const VALID_FLOW_THINKING_LEVELS = new Map<string, 'Low' | 'Medium' | 'High'>([
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
]);

function normalizeFlowImageModel(rawModel: string): string {
  const trimmed = rawModel.trim().slice(0, 80);
  if (!trimmed) return '';
  if (/^nano\s*banana\s*pro$/i.test(trimmed)) return DEFAULT_FLOW_IMAGE_MODEL;
  return trimmed;
}

function normalizeFlowThinkingLevel(raw: unknown): 'Low' | 'Medium' | 'High' | '' {
  if (typeof raw !== 'string') return '';
  return VALID_FLOW_THINKING_LEVELS.get(raw.trim().toLowerCase()) ?? '';
}

function sha256File(filePath: string): string {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function attachFlowSopOnce(w: BrowserWorldRuntime, text: string): string {
  if (w.flowSopDelivered) return text;
  w.flowSopDelivered = true;
  const sop = readBrowserSop();
  return sop ? `${text}\n\n[Browser SOP]\n${sop}` : text;
}

export async function generateFlowMedia(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
  return w.run('browser_flow_generate', ctx, async () => {
    if (!w.isGoogleFlowEnabled()) {
      return w.toast(w.t.failed('browser_flow_generate', 'Google Flow capability is disabled (features.googleFlow=false)'), true);
    }

    const promptRefId = typeof args.promptRefId === 'string' ? args.promptRefId.trim() : '';
    const requestedRecipeStep = typeof args.recipeStep === 'string' ? args.recipeStep.trim() : '';
    const baseImagePath = typeof args.baseImagePath === 'string' ? args.baseImagePath.trim() : '';
    const anchor = w.opts.taskJournalFile ?? w.opts.journalFile;
    const workspaceDir = w.opts.workspaceDir || (anchor ? join(dirname(dirname(anchor)), 'workspace') : '');
    let loadedRecipe: ReturnType<typeof loadPromptRecipe> = null;
    let recipePrompt = '';
    let recipeRefs: string[] = [];
    let recipeTaskAssetPool: string[] = [];
    let recipeAspectRatio = '';
    let recipeMode: string | undefined;
    let recipeTaskSlug = '';
    let resolvedRecipeStepName = '';

    if (promptRefId) {
      loadedRecipe = loadPromptRecipe(workspaceDir, promptRefId);
      if (!loadedRecipe) {
        return w.toast(w.t.failed('browser_flow_generate', `promptRefId "${promptRefId}" not found; call creator_prompt first`), true);
      }
      const resolved = resolveRecipeStep(loadedRecipe, requestedRecipeStep, baseImagePath);
      if (!resolved.ok) {
        return w.toast(w.t.failed('browser_flow_generate', resolved.error), true);
      }
      recipePrompt = resolved.step.prompt.slice(0, 4000);
      recipeRefs = resolved.step.referenceImages;
      recipeTaskAssetPool = Array.isArray(loadedRecipe.taskAssetPool) ? loadedRecipe.taskAssetPool : [];
      recipeAspectRatio = resolved.step.aspectRatio || loadedRecipe.aspectRatio || '';
      recipeMode = resolved.step.mode;
      recipeTaskSlug = loadedRecipe.taskId || '';
      resolvedRecipeStepName = resolved.step.step;
    }

    const prompt = recipePrompt || (typeof args.prompt === 'string' ? args.prompt.trim() : '');
    if (!prompt || prompt.length > 4000) {
      return w.toast(w.t.failed('browser_flow_generate', 'prompt (1 to 4000 chars) or valid promptRefId is required'), true);
    }
    const rawRefs = loadedRecipe ? recipeRefs : (Array.isArray(args.referenceImages) ? args.referenceImages : []);
    const referenceImages = rawRefs
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
    if (referenceImages.length > 8) {
      return w.toast(w.t.failed('browser_flow_generate', 'referenceImages supports at most 8 local image paths'), true);
    }
    const canonicalRefs: string[] = [];
    const allowedRoots = (referenceImages.length > 0 || recipeTaskAssetPool.length > 0)
      ? resolveAllowedReferenceRoots(w)
      : [];
    if (referenceImages.length > 0) {
      for (const refPath of referenceImages) {
        const checked = validateGeminiReferenceImage(w, refPath, allowedRoots);
        if (!checked.ok) {
          return w.toast(w.t.failed('browser_flow_generate', checked.error), true);
        }
        canonicalRefs.push(checked.realPath);
      }
    }
    const canonicalPreloadRefs: string[] = [];
    for (const poolPath of recipeTaskAssetPool) {
      if (typeof poolPath !== 'string' || !poolPath.trim()) continue;
      const checked = validateGeminiReferenceImage(w, poolPath.trim(), allowedRoots);
      if (checked.ok && !canonicalPreloadRefs.includes(checked.realPath)) {
        canonicalPreloadRefs.push(checked.realPath);
      }
    }

    const rawMode = recipeMode || (typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '');
    const mode = VALID_FLOW_MODES.has(rawMode) ? rawMode : undefined;
    const mediaType = promptRefId
      ? 'image'
      : (args.mediaType === 'image' || args.mediaType === 'video'
          ? args.mediaType
          : (mode === 't2i' || mode === 'i2i' ? 'image' : 'video'));
    const rawModel = typeof args.model === 'string' ? normalizeFlowImageModel(args.model) : '';
    const model = rawModel || (mediaType === 'image' ? DEFAULT_FLOW_IMAGE_MODEL : '');
    const rawThinkingLevel = normalizeFlowThinkingLevel(args.thinkingLevel);
    const thinkingLevel = rawThinkingLevel || (mediaType === 'image' ? DEFAULT_FLOW_IMAGE_THINKING_LEVEL : '');
    const aspectRatio = (typeof args.aspectRatio === 'string' && args.aspectRatio.trim() ? args.aspectRatio.trim() : recipeAspectRatio).slice(0, 24);
    const taskSlug = (typeof args.taskSlug === 'string' && args.taskSlug.trim() ? args.taskSlug.trim() : recipeTaskSlug).slice(0, 64);

    // Phase 3 hard guard: douyin-companion creator tasks MUST use a valid promptRefId from creator_prompt
    // (zero raw hand-written prompt bypass) and Xi anchor frames MUST carry >= 1 reference image (zero 0-ref downgrade).
    const isDouyinCreatorTask = Boolean(
      workspaceDir
      && taskSlug
      && existsSync(join(workspaceDir, 'creator-ops', 'douyin-companion', 'posts', taskSlug, 'post_task.json')),
    );
    if (isDouyinCreatorTask) {
      if (!promptRefId || !loadedRecipe) {
        return w.toast(
          w.t.failed(
            'browser_flow_generate',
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
            'browser_flow_generate',
            `Xi anchor frame (${loadedRecipe.storyFrameKind ?? loadedRecipe.castMode}) for "${taskSlug}" requires at least 1 reference image (0-ref generation is blocked)`,
          ),
          true,
        );
      }
    }

    const blocked = w.begin(w.started === null ? 'browser_open' : 'browser_flow_generate');
    if (blocked) return blocked;
    if (!w.allowed('image-generation', 'browser_flow_generate', 'Google Flow media prompt')) {
      return w.toast(w.t.lookOnly('Google Flow media prompt'), true);
    }
    if (w.chatGPTImageSubmitting || w.delegatedTaskBusy) {
      return w.toast(w.t.failed('browser_flow_generate', 'another web media generation job is currently running (serial lock active)'), true);
    }

    w.chatGPTImageSubmitting = true;
    try {
      const taskId = randomUUID();
      const promptDigest = hashContent(prompt);
      const taskDigests: string[] = [];
      for (const p of [...canonicalRefs, ...canonicalPreloadRefs, ...(baseImagePath && existsSync(baseImagePath) ? [baseImagePath] : [])]) {
        const d = sha256File(p);
        if (d) {
          w.flowBlockedDigests.add(d);
          if (!taskDigests.includes(d)) taskDigests.push(d);
        }
      }
      w.flowTaskMeta.set(taskId, {
        referenceImages: [...canonicalRefs],
        baseImagePath,
        recipeStep: resolvedRecipeStepName || requestedRecipeStep,
        digests: taskDigests,
      });
      while (w.flowTaskMeta.size > 32) {
        const oldest = w.flowTaskMeta.keys().next().value;
        if (oldest) w.flowTaskMeta.delete(oldest);
      }
      const perms = w.opts.selfTime();
      const excludedAccounts = perms.googleExcludedAccounts.length ? perms.googleExcludedAccounts : perms.geminiExcludedAccounts;
      const result = asRecord(await w.call('flow-generate', {
        prompt,
        mediaType,
        ...(mode ? { mode } : {}),
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(canonicalRefs.length ? { referenceImages: canonicalRefs } : {}),
        ...(canonicalPreloadRefs.length ? { preloadReferenceImages: canonicalPreloadRefs } : {}),
        ...(taskSlug ? { taskSlug } : {}),
        taskId,
        promptDigest,
        ...(excludedAccounts.length ? { excludedAccounts } : {}),
        partitionMode: perms.flowPartitionMode,
        autoSwitchOnQuota: true,
      }, ctx.signal));

      const task = asRecord(result?.task);
      const status = typeof result?.status === 'string' ? result.status : typeof task?.status === 'string' ? task.status : 'unknown';

      if (status === 'NEEDS_HUMAN_VERIFICATION') {
        const reason = typeof result?.reason === 'string' ? result.reason : 'Google Flow 需要人工验证';
        return w.toast(attachFlowSopOnce(w, `[浏览器] Google Flow 触发人工验证，已立即暂停并交回主人处理（NEEDS_HUMAN_VERIFICATION · taskId: ${taskId} · 原因：${reason}）。请勿自动重试或尝试绕过验证。`), true);
      }
      if (result?.waitingQuota === true || status === 'waiting_quota') {
        const resetHint = typeof result?.earliestResetAt === 'string' && result.earliestResetAt ? `（最早恢复：${result.earliestResetAt}）` : '';
        const reason = typeof result?.reason === 'string' && result.reason ? ` · ${result.reason}` : '';
        const nextAction = result?.allAccountsExhausted === true
          ? ' 全部可用 Google Flow 账号均已耗尽/冷却，此时可回退至 Gemini 网页版（先调用 browser_gemini_generate_image 发起生图并获取新的 Gemini taskId）。'
          : ' 请先调用 browser_flow_switch_account 切换到下一个有额度的 Pro 账号继续使用 Google Flow，不要因单个账号限额就直接回退 Gemini 网页版。';
        return w.toast(attachFlowSopOnce(w, `[浏览器] Google Flow 积分或配额不足，已进入 WAITING_QUOTA${resetHint}${reason}（taskId: ${taskId}）。${nextAction}`), true);
      }

      if (result?.failureKind === 'ui_control_error') {
        const reason = typeof result?.reason === 'string' && result.reason ? result.reason : '页面控件或提交未确认';
        return w.toast(attachFlowSopOnce(
          w,
          `[浏览器] Google Flow 页面控件异常（ui_control_error：${reason}）。禁止调用 browser_open 回首页重开新项目，也不要切号；同页最多重试 1 次，仍失败请直接调用 browser_gemini_generate_image（先发新请求拿新 taskId）。`,
        ), true);
      }

      const submitted = result?.submitted === true && task?.taskId === taskId;
      const activeEmail = typeof result?.accountEmail === 'string' && result.accountEmail ? ` · 账号：${result.accountEmail}` : '';
      const switchedFrom = typeof result?.switchedFromEmail === 'string' && result.switchedFromEmail ? `（已从 ${result.switchedFromEmail} 自动切换）` : '';
      const attachedRefs = typeof result?.attachedReferencesCount === 'number' ? result.attachedReferencesCount : canonicalRefs.length;
      if (submitted && canonicalRefs.length > 0 && attachedRefs < canonicalRefs.length) {
        return w.toast(
          attachFlowSopOnce(
            w,
            `[浏览器] Google Flow 参考图挂载数量不完整（期望 ${canonicalRefs.length} 张，实际仅附 ${attachedRefs} 张 · taskId: ${taskId}）。已中止继续轮询以防人设漂移，请检查参考图上传状态后重试。`,
          ),
          true,
        );
      }
      const attachedDigests = Array.isArray(result?.attachedReferenceDigests)
        ? result.attachedReferenceDigests.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
        : [];
      if (submitted && canonicalRefs.length > 0 && attachedDigests.length > 0) {
        const expectedDigests = canonicalRefs.map((p) => sha256File(p)).filter(Boolean);
        const missingDigest = expectedDigests.find((d) => !attachedDigests.includes(d));
        if (missingDigest) {
          return w.toast(
            attachFlowSopOnce(
              w,
              `[浏览器] Google Flow 参考图 SHA-256 核验不匹配（缺失 ${missingDigest.slice(0, 12)} · taskId: ${taskId}）。已中止继续轮询以防用错旧图导致人设漂移。`,
            ),
            true,
          );
        }
      }
      const uploadedRefs = typeof result?.uploadedReferencesCount === 'number' ? result.uploadedReferencesCount : attachedRefs;
      const reusedRefs = typeof result?.reusedReferencesCount === 'number' ? result.reusedReferencesCount : 0;
      const preloadedRefs = typeof result?.preloadedReferencesCount === 'number' ? result.preloadedReferencesCount : 0;
      const preloadNote = preloadedRefs > 0 ? ` · 窗口预传 ${preloadedRefs} 张素材` : '';
      const refNote = canonicalRefs.length > 0
        ? ` · 已附 ${attachedRefs} 张参考图（新传 ${uploadedRefs} / 复用 ${reusedRefs}）`
        : '';
      const recipeNote = promptRefId ? ` · 配方：${promptRefId}/${resolvedRecipeStepName || 'single'}` : '';
      const typeLabel = mediaType === 'image' ? '生图' : '生视频';
      const lead = submitted
        ? `[浏览器] 已向 Google Flow 提交${typeLabel}任务（taskId: ${taskId} · mode: ${String(task?.mode ?? mode ?? mediaType)}${recipeNote}${preloadNote}${refNote}${activeEmail}${switchedFrom}）。请调用 browser_flow_status 轮询进度（该 taskId 仅供 browser_flow_status / browser_flow_save_media 使用，不可传给 browser_gemini_image_status）。`
        : '[浏览器] Google Flow 未确认收到提交。禁止调用 browser_open 回首页重开新项目，也不要切号；同页最多重试 1 次，仍失败请直接调用 browser_gemini_generate_image（先发新请求拿新 taskId）。';
      return w.toast(attachFlowSopOnce(w, lead), !submitted);
    } finally {
      w.chatGPTImageSubmitting = false;
    }
  });
}

export async function flowTaskStatus(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
  return w.run('browser_flow_status', ctx, async () => {
    if (!w.isGoogleFlowEnabled()) {
      return w.toast(w.t.failed('browser_flow_status', 'Google Flow capability is disabled (features.googleFlow=false)'), true);
    }
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return w.toast(w.t.failed('browser_flow_status', 'taskId is required'), true);
    }
    const rawWait = typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds) ? Math.floor(args.waitSeconds) : 0;
    const waitSeconds = Math.max(0, Math.min(240, rawWait));
    const blocked = w.begin('browser_flow_status');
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
        observation = asRecord(await w.call('flow-status', { taskId }, ctx.signal).catch(() => null));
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

    const items = Array.isArray(observation?.items) ? observation.items : [];
    const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1_000));
    const waitNote = waitSeconds > 0 ? ` · 已等待 ${elapsedSec}s（轮询 ${polls} 次）` : '';
    const rawReason = typeof observation?.reason === 'string' ? observation.reason : '';
    const reason = rawReason ? ` · 提示：${rawReason}` : '';
    const recovered = observation?.recoveredFromLibrary === true ? '（已从 Flow Library 自动找回成品）' : '';
    const signals = Array.isArray(observation?.signals) ? observation.signals : [];
    const isAccountMismatch = signals.includes('account_mismatch');
    const switchHint = isAccountMismatch
      ? ' · 检测到 Flow 账号不一致（account_mismatch），请先调用 browser_flow_switch_account 轮换至可用 Pro 账号继续使用 Google Flow'
      : (observation?.shouldSwitchAccount === true
          ? ' · 当前 Flow 账号额度不足，请先调用 browser_flow_switch_account 轮换到下一个有额度的 Pro 账号继续在 Google Flow 生成（全部 Flow 账号耗尽前不要回退 Gemini 网页版）'
          : '');
    const isPolicyBlocked = observation?.failureKind === 'policy_blocked' || /POLICY_BLOCKED/i.test(rawReason);

    if (status === 'NEEDS_HUMAN_VERIFICATION') {
      return w.toast(`[浏览器] Google Flow 任务触发人工验证（NEEDS_HUMAN_VERIFICATION · taskId: ${taskId}${waitNote}${reason}），已暂停，请交回主人处理。`, true);
    }
    if (status === 'failed' && isPolicyBlocked) {
      const meta = w.flowTaskMeta.get(taskId);
      w.lastFlowPolicyBlocked = {
        taskId,
        at: Date.now(),
        reason: rawReason || 'POLICY_BLOCKED',
        referenceImages: meta?.referenceImages ?? [],
        baseImagePath: meta?.baseImagePath ?? '',
        digests: meta?.digests ?? [],
      };
      return w.toast(
        `[浏览器] Google Flow 任务状态：failed（POLICY_BLOCKED · taskId: ${taskId}${waitNote}${reason}）。本帧在 Google Flow 触发政策拦截（不计费）。请先暂缓跳过本帧，不要切号也不要立刻关闭 Flow，继续在当前 Flow 窗口跑完其余全部槽位；等全部可生成的 Flow 槽位完成后，再统一 browser_close 批量用 browser_gemini_generate_image 补齐所有暂缓槽位。`,
        true,
      );
    }
    return w.toast(
      `[浏览器] Google Flow 任务状态：${status}${recovered} · 任务：${taskId} · 可保存成品数：${items.length}${waitNote}${reason}${switchHint}`,
      status === 'failed' || status === 'unknown',
    );
  });
}

export async function saveFlowMedia(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
  return w.run('browser_flow_save_media', ctx, async () => {
    if (!w.isGoogleFlowEnabled()) {
      return w.toast(w.t.failed('browser_flow_save_media', 'Google Flow capability is disabled (features.googleFlow=false)'), true);
    }
    const blocked = w.begin('browser_flow_save_media');
    if (blocked) return blocked;
    if (!w.allowed('image-saving', 'browser_flow_save_media', 'save Google Flow media')) {
      return w.toast(w.t.lookOnly('save Google Flow media'), true);
    }
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    const taskSlug = typeof args.taskSlug === 'string' ? args.taskSlug.trim().slice(0, 64) : '';
    const versionName = typeof args.versionName === 'string' ? args.versionName.trim().slice(0, 64) : '';
    const mediaType = args.mediaType === 'image' || args.mediaType === 'video' ? args.mediaType : undefined;
    const itemIndex = typeof args.itemIndex === 'number' && Number.isInteger(args.itemIndex) && args.itemIndex >= 0 ? args.itemIndex : 0;
    const isFinal = args.final === true;
    const taskMeta = taskId ? w.flowTaskMeta.get(taskId) : undefined;
    const isStepA = taskMeta?.recipeStep === 'stepA' || /stepA/i.test(versionName);

    const saved = asRecord(await w.call('flow-save-media', {
      ...(taskId ? { taskId } : {}),
      ...(taskSlug ? { taskSlug } : {}),
      ...(versionName ? { versionName } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(w.flowBlockedDigests.size > 0 ? { blockedDigests: [...w.flowBlockedDigests] } : {}),
      ...(isStepA ? { isStepA: true } : {}),
      itemIndex,
      final: isFinal,
    }, ctx.signal));

    const file = typeof saved?.file === 'string' ? saved.file : '';
    const bytes = Number(saved?.bytes) || 0;
    if (!file || bytes <= 0) {
      return w.toast(w.t.failed('browser_flow_save_media', 'Google Flow media could not be saved'), true);
    }
    const savedDigest = typeof saved?.digest === 'string' ? saved.digest : '';
    if (savedDigest && w.flowBlockedDigests.has(savedDigest)) {
      return w.toast(w.t.failed('browser_flow_save_media', `refused to save uploaded reference or stepA base image as generated output (${savedDigest.slice(0, 12)})`), true);
    }
    if (isStepA && savedDigest) {
      w.flowBlockedDigests.add(savedDigest);
    }
    const savedType = saved?.mediaType === 'image' ? '图片' : '视频';
    const rawAbsPath = typeof saved?.path === 'string' && saved.path.trim() ? saved.path.trim() : '';
    let imageDims: { width: number; height: number } | null = null;
    if (saved?.mediaType === 'image' && rawAbsPath && existsSync(rawAbsPath)) {
      imageDims = readImageDimensions(rawAbsPath);
      if (imageDims && Math.max(imageDims.width, imageDims.height) < 1024) {
        return w.toast(
          w.t.failed(
            'browser_flow_save_media',
            `saved Google Flow image resolution too low (${imageDims.width}x${imageDims.height}, long edge < 1024px — likely thumbnail instead of =s0 full-res download)`,
          ),
          true,
        );
      }
    }
    let videoProbe: { width: number; height: number; durationSec: number; videoCodec: string; audioCodec: string } | null = null;
    if (saved?.mediaType === 'video' && rawAbsPath && existsSync(rawAbsPath)) {
      let tools: Awaited<ReturnType<typeof discoverTools>> | null = null;
      try {
        tools = await discoverTools();
      } catch {
        tools = null;
      }
      if (tools) {
        try {
          const probe = await inspectVideo(tools, rawAbsPath, ctx.signal);
          if (probe.width <= 0 || probe.height <= 0 || probe.durationSec <= 0) {
            return w.toast(w.t.failed('browser_flow_save_media', 'saved Google Flow video failed ffprobe validation (empty or corrupt stream)'), true);
          }
          videoProbe = {
            width: probe.width,
            height: probe.height,
            durationSec: Number(probe.durationSec.toFixed(2)),
            videoCodec: probe.videoCodec,
            audioCodec: probe.audioCodec ?? 'none',
          };
        } catch (err) {
          return w.toast(w.t.failed('browser_flow_save_media', `saved Google Flow video failed ffprobe validation: ${err instanceof Error ? err.message : String(err)}`), true);
        }
      }
    }
    const probeNote = videoProbe
      ? ` · ${videoProbe.width}x${videoProbe.height} · ${videoProbe.durationSec}s`
      : (imageDims ? ` · ${imageDims.width}x${imageDims.height}` : '');
    const absPath = rawAbsPath ? ` · 绝对路径：${rawAbsPath}` : '';
    return w.toast(`[浏览器] 已将 Google Flow ${savedType}保存到素材目录：${file}（${Math.ceil(bytes / 1024)} KB${probeNote}${absPath}）。`);
  });
}

export async function switchFlowAccount(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
  return w.run('browser_flow_switch_account', ctx, async () => {
    if (!w.isGoogleFlowEnabled()) {
      return w.toast(w.t.failed('browser_flow_switch_account', 'Google Flow capability is disabled (features.googleFlow=false)'), true);
    }
    const blocked = w.begin(w.started === null ? 'browser_open' : 'browser_flow_switch_account');
    if (blocked) return blocked;
    if (!w.allowed('image-generation', 'browser_flow_switch_account', 'Google Flow account switch')) {
      return w.toast(w.t.lookOnly('Google Flow account switch'), true);
    }
    const perms = w.opts.selfTime();
    const excludedAccounts = perms.googleExcludedAccounts.length ? perms.googleExcludedAccounts : perms.geminiExcludedAccounts;
    const targetEmail = typeof args.targetEmail === 'string' ? args.targetEmail.trim().toLowerCase() : '';
    const markCurrentCooldown = args.markCurrentCooldown !== false;
    const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 120) : '';

    const result = asRecord(await w.call('flow-switch-account', {
      excludedAccounts,
      partitionMode: perms.flowPartitionMode,
      markCurrentCooldown,
      forceRotate: true,
      ...(targetEmail ? { targetEmail } : {}),
      ...(reason ? { reason } : {}),
    }, ctx.signal));
    const state = asState(result?.state);

    if (result?.switched === true) {
      const email = typeof result.email === 'string' ? result.email : 'unknown';
      const credits = typeof result.creditsRemaining === 'number' ? ` · 剩余积分：${result.creditsRemaining}` : '';
      const lead = `[浏览器] 已无退出切换 Google Flow 账号至 ${email}${credits}（partitionMode: ${perms.flowPartitionMode}）。`;
      return w.toast(state ? w.full(state, lead) : lead);
    }
    if (result?.reason === 'unable_to_verify_active_account') {
      const lead = '[浏览器] Google Flow 切号后未能核验当前活跃账号（unable_to_verify_active_account），未确认切换成功；请检查浏览器登录状态后再试。';
      return w.toast(state ? w.full(state, lead) : lead, true);
    }
    if (result?.reason === 'account_unchanged_after_switch') {
      const cur = typeof result.email === 'string' && result.email ? result.email : (typeof result.fromEmail === 'string' ? result.fromEmail : 'unknown');
      const lead = `[浏览器] Google Flow 切号未生效，当前仍停留在原账号（${cur}），请重试或改用隔离会话模式。`;
      return w.toast(state ? w.full(state, lead) : lead, true);
    }
    const earliest = typeof result?.earliestResetAt === 'string' && result.earliestResetAt ? ` · 最早预计恢复：${result.earliestResetAt}` : '';
    const lead = `[浏览器] 当前所有非禁用 Google Flow 账号均处于冷却或积分不足状态${earliest}。`;
    return w.toast(state ? w.full(state, lead) : lead, true);
  });
}
