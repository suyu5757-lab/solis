/**
 * ChatGPT web image generation & delegated image fallback handlers (Step 2.4).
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

export function markChatGPTImageTasksUnknown(w: BrowserWorldRuntime, note: string): void {
    for (const action of w.taskJournal?.listUnresolved() ?? []) {
      if (action.intent !== 'image-generation' || action.phase !== 'submitted') continue;
      const evidence: ActionReceiptEvidence = {
        source: 'chatgpt-image-task', status: 'unknown', digest: action.payloadDigest,
        summary: `task=${action.taskId}; prompt_digest=${action.payloadDigest}; image_count=0`, observedAt: Date.now(),
      };
      w.taskJournal?.finish(action.id, 'unknown', note, Date.now(), 'unknown', evidence);
      const task = w.chatGPTImageTasks.get(action.taskId);
      if (task) task.status = 'unknown';
    }
  }


export async function generateChatGPTImage(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_chatgpt_generate_image', ctx, async () => {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      const mode = args.mode === 'edit' ? 'edit' : 'generate';
      if (!prompt || prompt.length > 2000) return w.toast(w.t.failed('browser_chatgpt_generate_image', 'prompt must be 1 to 2000 characters'), true);
      const blocked = w.begin('browser_chatgpt_generate_image');
      if (blocked) return blocked;
      if (!isChatGPTPage(w.lastState?.url ?? '')) return w.toast(w.t.failed('browser_chatgpt_generate_image', 'open the ChatGPT website in this browser first'), true);
      if (!w.allowed('image-generation', 'browser_chatgpt_generate_image', 'ChatGPT image prompt')) return w.toast(w.t.lookOnly('ChatGPT image prompt'), true);
      if (w.chatGPTImageSubmitting || [...w.chatGPTImageTasks.values()].some(task => !['image_available', 'failed'].includes(task.status))) return w.toast(w.t.sendUnknown, true);
      w.chatGPTImageSubmitting = true;
      try {
        const composer = asRecord(await w.call('chatgpt-composer', {}, ctx.signal));
        const composerId = typeof composer?.id === 'string' || typeof composer?.id === 'number' ? composer.id : null;
        const composerSnapshot = typeof composer?.snapshotId === 'string' ? composer.snapshotId : '';
        if (composerId === null || !composerSnapshot) {
          return w.toast(w.t.failed('browser_chatgpt_generate_image', 'could not locate the ChatGPT composer; read the page again'), true);
        }
        const taskId = randomUUID();
        const promptDigest = hashContent(prompt);
        const page = w.lastState!;
        const permission = await w.approveBrowserAction('image-generation', 'Submit one ChatGPT image prompt', page,
          `composer:${composerId}`, 'chatgpt-image-prompt', '', ctx,
          { taskId, payloadDigest: promptDigest, durableRuleId: 'browser-image-generation-enabled' });
        if (!permission.approved) return w.toast(w.t.chatGPTImageUnknown, true);
        const journalId = permission.authorization.journalId;
        let result: Record<string, unknown> | null;
        try { result = asRecord(await w.call('chatgpt-generate-image', { prompt, mode, promptDigest, taskId, composerId, snapshotId: composerSnapshot }, ctx.signal)); }
        catch (error) {
          w.chatGPTImageTasks.set(taskId, { taskId, journalId, promptDigest, status: 'unknown', imageCount: 0, lastEvidenceDigest: promptDigest });
          w.taskJournal?.finish(journalId, 'unknown', 'Image prompt dispatch was not confirmed');
          throw error;
        }
        const state = asState(result?.state);
        const task = asRecord(result?.task);
        const submitted = result?.submitted === true && task?.taskId === taskId && task.status === 'prompt_submitted';
        w.taskJournal?.complete(journalId, submitted
          ? { phase: 'submitted', dispatchState: 'delivered', outcome: 'remote-acknowledged', note: 'Image prompt submission confirmed' }
          : { phase: 'unknown', dispatchState: 'unknown', outcome: 'unknown', note: 'Image prompt dispatch unconfirmed' });
        w.chatGPTImageTasks.set(taskId, {
          taskId, journalId, promptDigest, status: submitted ? 'prompt_submitted' : 'unknown', imageCount: 0,
          lastEvidenceDigest: typeof task?.evidenceDigest === 'string' ? task.evidenceDigest : promptDigest,
        });
        const lead = submitted ? w.t.chatGPTImageSubmitted(taskId, promptDigest) : w.t.chatGPTImageUnknown;
        if (state && typeof result?.base64 === 'string') {
          const shot = { base64: result.base64, width: Number(result.width) || 0, height: Number(result.height) || 0, state };
          return submitted ? w.image(shot, lead) : { ...w.image(shot, lead), failed: true };
        }
        if (state) return submitted ? w.toast(w.full(state, lead)) : w.toast(w.full(state, lead), true);
        return w.toast(lead, !submitted);
      } finally { w.chatGPTImageSubmitting = false; }
    });
  }

export async function chatGPTImageStatus(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_chatgpt_image_status', ctx, async () => {
      const taskId = typeof args.taskId === 'string' ? args.taskId : '';
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId)) {
        return w.toast(w.t.failed('browser_chatgpt_image_status', 'taskId must be the id returned by the image task'), true);
      }
      const blocked = w.begin('browser_chatgpt_image_status');
      if (blocked) return blocked;
      const task = w.chatGPTImageTasks.get(taskId);
      if (!task) return w.toast(w.t.chatGPTImageTaskStatus(taskId, 'unknown', 0, 'unavailable'), true);
      const observation = asRecord(await w.call('chatgpt-image-status', { taskId, promptDigest: task.promptDigest }, ctx.signal).catch(() => null));
      const statuses = new Set<ChatGPTImageTaskStatus>(['prompt_submitted', 'generating', 'image_available', 'unknown', 'failed']);
      const status = observation?.taskId === taskId && observation.promptDigest === task.promptDigest && statuses.has(observation.status as ChatGPTImageTaskStatus)
        ? observation.status as Exclude<ChatGPTImageTaskStatus, 'not_dispatched'>
        : 'unknown';
      const imageCount = Number.isSafeInteger(observation?.imageCount) && Number(observation?.imageCount) >= 0 ? Number(observation?.imageCount) : 0;
      task.status = status;
      task.imageCount = imageCount;
      const details = { note: `Image task ${status}`, evidence: { source: 'chatgpt-image-task', status,
        digest: typeof observation?.evidenceDigest === 'string' ? observation.evidenceDigest : task.promptDigest, observedAt: Date.now() } };
      const completion: ActionReceiptCompletion = status === 'image_available'
        ? { ...details, phase: 'verified', dispatchState: 'delivered', outcome: 'verified' }
        : status === 'failed' ? { ...details, phase: 'failed', dispatchState: 'delivered', outcome: 'failed' }
        : status === 'unknown' ? { ...details, phase: 'unknown', dispatchState: 'unknown', outcome: 'unknown' }
        : { ...details, phase: 'submitted', dispatchState: 'delivered', outcome: 'remote-acknowledged' };
      w.taskJournal?.complete(task.journalId, completion);
      return w.toast(w.t.chatGPTImageTaskStatus(taskId, status, imageCount, task.promptDigest), status === 'unknown' || status === 'failed');
    });
  }

export async function saveChatGPTImage(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_save_chatgpt_image', ctx, async () => {
      const index = w.indexArg(args.index);
      if (index === null) return w.toast(w.t.failed('browser_save_chatgpt_image', 'index must be a whole number of at least 0'), true);
      const blocked = w.begin('browser_save_chatgpt_image');
      if (blocked) return blocked;
      if (!isChatGPTPage(w.lastState?.url ?? '')) return w.toast(w.t.failed('browser_save_chatgpt_image', 'open the generated image on the ChatGPT website first'), true);
      if (!w.allowed('image-saving', 'browser_save_chatgpt_image', 'save ChatGPT image')) return w.toast(w.t.lookOnly('save ChatGPT image'), true);
      const element = await w.call('element', { index }, ctx.signal).then(asElement).catch(() => null);
      const usableElement = element && !w.renumbered(index, element) ? element : null;
      const permission = await w.approveBrowserAction('image-saving', 'Save one generated ChatGPT image', w.lastState!,
        `image:${index}`, 'chatgpt-image-save', '', ctx, { durableRuleId: 'browser-image-saving-enabled' });
      if (!permission.approved) return w.toast(w.t.sendChanged, true);
      let saved: Record<string, unknown> | null;
      try { saved = asRecord(await w.call('save-chatgpt-image-direct', {
        ...(usableElement ? { index, snapshotId: usableElement.snapshotId } : {}),
        ...(typeof args.taskSlug === 'string' ? { taskSlug: args.taskSlug } : {}),
        ...(typeof args.versionName === 'string' ? { versionName: args.versionName } : {}),
        ...(args.final === true ? { final: true } : {}),
      }, ctx.signal)); } catch (error) {
        w.taskJournal?.finish(permission.authorization.journalId, 'unknown', 'Image save was not confirmed');
        throw error;
      }
      const file = typeof saved?.file === 'string' ? saved.file : '';
      const bytes = Number(saved?.bytes) || 0;
      const state = asState(saved?.state);
      if (!file || bytes <= 0) {
        w.taskJournal?.finish(permission.authorization.journalId, 'unknown', 'Image save result did not include a file and byte count');
        return w.toast(w.t.failed('browser_save_chatgpt_image', 'the image could not be saved'), true);
      }
      w.taskJournal?.finish(permission.authorization.journalId, 'verified', `Image saved: ${file} (${bytes} bytes)`, Date.now(), 'verified');
      if (state && typeof saved?.base64 === 'string') {
        return w.image({ base64: saved.base64, width: Number(saved.width) || 0, height: Number(saved.height) || 0, state }, w.t.chatGPTImageSaved(file, bytes));
      }
      return w.toast(state ? w.full(state, w.t.chatGPTImageSaved(file, bytes)) : w.t.chatGPTImageSaved(file, bytes));
    });
  }

export async function executeDelegatedWebImageGeneration(w: BrowserWorldRuntime, req: {
    prompt: string;
    taskSlug: string;
    signal?: AbortSignal;
    pollIntervalMs?: number;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; filePath?: string; provider?: 'google-flow' | 'chatgpt' | 'gemini'; bytes?: number; error?: string }> {
    if (w.stopping) return { ok: false, error: 'browser_stopping' };
    if (w.isDelegatedTaskBusy()) return { ok: false, error: 'browser_busy' };
    const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
    if (!prompt || prompt.length > 1000) return { ok: false, error: 'invalid_prompt' };
    if (!w.allowed('image-generation', 'browser_chatgpt_generate_image', 'delegated group image prompt')
      || !w.allowed('image-saving', 'browser_save_chatgpt_image', 'delegated group image save')) {
      return { ok: false, error: 'image_generation_disabled' };
    }

    const pollIntervalMs = Math.max(50, Math.min(10_000, Math.floor(req.pollIntervalMs ?? 3_500)));
    const timeoutMs = Math.max(2_000, Math.min(300_000, Math.floor(req.timeoutMs ?? 240_000)));
    const wasClosed = w.started === null;
    w.delegatedTaskBusy = true;

    const resolveSavedPath = (saved: Record<string, unknown> | null): { filePath: string; bytes: number } | null => {
      const bytes = Number(saved?.bytes) || 0;
      const directPath = typeof saved?.path === 'string' ? saved.path.trim() : '';
      const relFile = typeof saved?.file === 'string' ? saved.file.trim() : '';
      const candidate = directPath || (relFile && w.opts.mediaDir ? join(w.opts.mediaDir, relFile) : relFile);
      if (!candidate || bytes <= 0) return null;
      if (isAbsolute(candidate) && existsSync(candidate)) return { filePath: candidate, bytes };
      return null;
    };

    const runGoogleFlow = async (): Promise<{ ok: boolean; filePath?: string; bytes?: number; error?: string }> => {
      const taskId = randomUUID();
      const promptDigest = hashContent(prompt);
      const perms = w.self;
      const excludedAccounts = perms.geminiExcludedAccounts ?? [];
      const submitRes = asRecord(await w.call('flow-generate', {
        prompt,
        mediaType: 'image',
        mode: 't2i',
        model: 'Nano Banana 3',
        thinkingLevel: 'High',
        taskSlug: req.taskSlug,
        taskId,
        promptDigest,
        ...(excludedAccounts.length ? { excludedAccounts } : {}),
        partitionMode: perms.flowPartitionMode,
        autoSwitchOnQuota: true,
      }, req.signal));
      const task = asRecord(submitRes?.task);
      const resolvedTaskId = typeof task?.taskId === 'string' && task.taskId.trim() ? task.taskId.trim() : taskId;
      const submitted = submitRes?.submitted === true && (submitRes.status === 'prompt_submitted' || task?.status === 'prompt_submitted' || typeof task?.taskId === 'string');
      if (!submitted) {
        const failureKind = typeof submitRes?.failureKind === 'string' && submitRes.failureKind ? submitRes.failureKind : 'submit_unconfirmed';
        return { ok: false, error: `flow_${failureKind}` };
      }

      const deadline = Date.now() + timeoutMs;
      let status = 'prompt_submitted';
      while (Date.now() < deadline) {
        if (req.signal?.aborted) return { ok: false, error: 'aborted' };
        await sleep(pollIntervalMs);
        const obs = asRecord(await w.call('flow-status', { taskId: resolvedTaskId }, req.signal).catch(() => null));
        if (typeof obs?.status === 'string') {
          status = obs.status;
          if (status === 'image_available' || status === 'media_available' || status === 'completed') break;
          if (status === 'failed' || status === 'unknown' || status === 'NEEDS_HUMAN_VERIFICATION') {
            return { ok: false, error: `flow_${status}` };
          }
        }
      }
      if (status !== 'image_available' && status !== 'media_available' && status !== 'completed') {
        return { ok: false, error: 'flow_timeout' };
      }

      const saved = asRecord(await w.call('flow-save-media', {
        taskId: resolvedTaskId,
        taskSlug: req.taskSlug,
        mediaType: 'image',
        itemIndex: 0,
        final: true,
      }, req.signal));
      const resolved = resolveSavedPath(saved);
      if (!resolved) return { ok: false, error: 'flow_save_failed' };
      return { ok: true, filePath: resolved.filePath, bytes: resolved.bytes };
    };

    const runChatGPT = async (): Promise<{ ok: boolean; filePath?: string; bytes?: number; error?: string }> => {
      const opened = asState(await w.call('open', { url: 'https://chatgpt.com', muted: true }, req.signal));
      if (!opened || !isChatGPTPage(opened.url)) return { ok: false, error: 'chatgpt_open_failed' };
      let composer: Record<string, unknown> | null = null;
      for (let i = 0; i < 4; i++) {
        if (req.signal?.aborted) return { ok: false, error: 'aborted' };
        composer = asRecord(await w.call('chatgpt-composer', {}, req.signal).catch(() => null));
        if (composer && (typeof composer.id === 'string' || typeof composer.id === 'number') && typeof composer.snapshotId === 'string') {
          break;
        }
        await sleep(Math.min(800, pollIntervalMs));
      }
      const composerId = typeof composer?.id === 'string' || typeof composer?.id === 'number' ? composer.id : null;
      const composerSnapshot = typeof composer?.snapshotId === 'string' ? composer.snapshotId : '';
      if (composerId === null || !composerSnapshot) return { ok: false, error: 'chatgpt_composer_unavailable' };

      const taskId = randomUUID();
      const promptDigest = hashContent(prompt);
      const submitRes = asRecord(await w.call('chatgpt-generate-image', {
        prompt,
        mode: 'generate',
        promptDigest,
        taskId,
        composerId,
        snapshotId: composerSnapshot,
      }, req.signal));
      const task = asRecord(submitRes?.task);
      const submitted = submitRes?.submitted === true && task?.taskId === taskId && task.status === 'prompt_submitted';
      if (!submitted) return { ok: false, error: 'chatgpt_submit_unconfirmed' };

      const deadline = Date.now() + timeoutMs;
      let status = 'prompt_submitted';
      while (Date.now() < deadline) {
        if (req.signal?.aborted) return { ok: false, error: 'aborted' };
        await sleep(pollIntervalMs);
        const obs = asRecord(await w.call('chatgpt-image-status', { taskId, promptDigest }, req.signal).catch(() => null));
        if (obs?.taskId === taskId && typeof obs.status === 'string') {
          status = obs.status;
          if (status === 'image_available') break;
          if (status === 'failed' || status === 'unknown') return { ok: false, error: `chatgpt_${status}` };
        }
      }
      if (status !== 'image_available') return { ok: false, error: 'chatgpt_timeout' };

      const saved = asRecord(await w.call('save-chatgpt-image-direct', {
        taskSlug: req.taskSlug,
        final: true,
      }, req.signal));
      const resolved = resolveSavedPath(saved);
      if (!resolved) return { ok: false, error: 'chatgpt_save_failed' };
      return { ok: true, filePath: resolved.filePath, bytes: resolved.bytes };
    };

    const runGemini = async (): Promise<{ ok: boolean; filePath?: string; bytes?: number; error?: string }> => {
      const opened = asState(await w.call('open', { url: 'https://gemini.google.com/app', muted: true }, req.signal));
      if (!opened || !isGeminiPage(opened.url)) return { ok: false, error: 'gemini_open_failed' };
      const taskId = randomUUID();
      const promptDigest = hashContent(prompt);
      const submitRes = asRecord(await w.call('gemini-generate-image', {
        prompt,
        mode: 'generate',
        promptDigest,
        taskId,
        taskSlug: req.taskSlug,
      }, req.signal));
      const task = asRecord(submitRes?.task);
      const submitted = submitRes?.submitted === true && task?.taskId === taskId && task.status === 'prompt_submitted';
      if (!submitted) return { ok: false, error: 'gemini_submit_unconfirmed' };

      const deadline = Date.now() + timeoutMs;
      let status = 'prompt_submitted';
      while (Date.now() < deadline) {
        if (req.signal?.aborted) return { ok: false, error: 'aborted' };
        await sleep(pollIntervalMs);
        const obs = asRecord(await w.call('gemini-image-status', { taskId }, req.signal).catch(() => null));
        if (typeof obs?.status === 'string') {
          status = obs.status;
          if (status === 'image_available') break;
          if (status === 'failed' || status === 'unknown') return { ok: false, error: `gemini_${status}` };
        }
      }
      if (status !== 'image_available') return { ok: false, error: 'gemini_timeout' };

      const saved = asRecord(await w.call('save-gemini-image-direct', {
        taskSlug: req.taskSlug,
        final: true,
      }, req.signal));
      const resolved = resolveSavedPath(saved);
      if (!resolved) return { ok: false, error: 'gemini_save_failed' };
      return { ok: true, filePath: resolved.filePath, bytes: resolved.bytes };
    };

    try {
      let flowError = 'disabled';
      if (w.isGoogleFlowEnabled()) {
        const flowResult = await runGoogleFlow().catch((err) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (flowResult.ok && flowResult.filePath) {
          return { ok: true, filePath: flowResult.filePath, provider: 'google-flow', bytes: flowResult.bytes };
        }
        flowError = flowResult.error ?? 'failed';
        if (req.signal?.aborted) return { ok: false, error: 'aborted' };
      }

      let chatgptError = 'disabled';
      if (w.isChatGPTImageEnabled()) {
        const chatgptResult = await runChatGPT().catch((err) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (chatgptResult.ok && chatgptResult.filePath) {
          return { ok: true, filePath: chatgptResult.filePath, provider: 'chatgpt', bytes: chatgptResult.bytes };
        }
        chatgptError = chatgptResult.error ?? 'failed';
        if (req.signal?.aborted) return { ok: false, error: 'aborted' };
      }

      const geminiResult = await runGemini().catch((err) => ({
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (geminiResult.ok && geminiResult.filePath) {
        return { ok: true, filePath: geminiResult.filePath, provider: 'gemini', bytes: geminiResult.bytes };
      }
      return {
        ok: false,
        error: `flow=${flowError}; chatgpt=${chatgptError}; gemini=${geminiResult.error ?? 'failed'}`,
      };
    } finally {
      if (wasClosed) await w.call('close').catch(() => undefined);
      w.delegatedTaskBusy = false;
    }
  }

