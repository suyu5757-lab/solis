/**
 * Douyin upload, task store, ops, prepare-post & verified creator publish bridge handlers (Step 2.4).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';
import type { ActionDispatchState, ActionReceiptCompletion, ActionReceiptEvidence, BrowserTaskIntent } from '../../action-receipts.ts';
import { inferBrowsePlatformFromUrl, sanitizeDouyinLearningText, type BrowseLearningPlatform, type DouyinBrowseLearningInput } from '../../growth/douyin-learning-ingest.ts';
import { checkOutboundPrivacy } from '../../growth/outbound-privacy-guard.ts';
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
  matchAutonomousExploreSite,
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

const BROWSER_SOP_FILE = fileURLToPath(new URL('../SOP.md', import.meta.url));

export function readBrowserSop(): string {
  try {
    return existsSync(BROWSER_SOP_FILE) ? readFileSync(BROWSER_SOP_FILE, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

  /** Explicit revocable per-account direct publish & comment-reply switch for an authorized own Douyin account. */
export function douyinDirectPublishAllowed(w: BrowserWorldRuntime, page: PageState | null): boolean {
    if (!w.self.douyinDirectPublish || !page || !isDouyinPage(page.url)) return false;
    const boundRef = w.self.douyinDirectPublishAccountRef;
    if (!boundRef) return true;
    return !!page.account?.ref && page.account.ref === boundRef;
  }

  /** Explicit revocable switch: allow popup-free lightweight social interactions on an allowlisted site or during open-web exploration. */
export function siteAutonomousInteractAllowed(w: BrowserWorldRuntime, page: PageState | null): boolean {
    if (!w.self.actions || !page) return false;
    if (!w.isAutonomousExploreWriteAllowed()) return false;
    const site = matchAutonomousExploreSite(page.url);
    if (!site) {
      return Boolean(w.isOpenWebExploreActive?.() && httpUrl(page.url));
    }
    if (site === 'douyin.com') {
      if (!w.self.douyinAutonomousInteract) return false;
      if (Array.isArray(w.self.autonomousInteractSites) && !w.self.autonomousInteractSites.includes('douyin.com')) {
        return false;
      }
      const boundRef = w.self.douyinDirectPublishAccountRef;
      if (!boundRef) return true;
      return !!page.account?.ref && page.account.ref === boundRef;
    }
    return Array.isArray(w.self.autonomousInteractSites) && w.self.autonomousInteractSites.includes(site);
  }

  /** Explicit revocable switch: allow popup-free like/favorite/follow and top-level comment on an authorized Douyin account. */
export function douyinAutonomousInteractAllowed(w: BrowserWorldRuntime, page: PageState | null): boolean {
    return Boolean(page && isDouyinPage(page.url) && siteAutonomousInteractAllowed(w, page));
  }

const SITE_RISK_CONTROL_NOTICE_RE = /(?:安全验证|滑动验证|滑块验证|请完成验证|验证码|操作过于频繁|操作太频繁|请稍后再试|评论功能受限|评论受限|账号已被禁言|已被禁言|禁言|风控|行为异常|风险提示|captcha|verify\s+to\s+continue|rate\s*limit|too\s+many\s+requests|temporarily\s+restricted|account\s+suspended|human\s+verification)/i;
const SITE_RISK_CONTROL_CONTENT_RE = /(?:请完成安全验证|请完成验证|滑动验证|滑块验证|拖动滑块|您的评论功能已被限制|评论功能受限|操作过于频繁[，,]?请稍后再试|操作太频繁[，,]?请稍后再试|账号已被禁言|当前账号存在异常|verify\s+to\s+continue|complete\s+the\s+captcha|temporarily\s+restricted\s+from\s+posting)/i;

export function detectSiteRiskControlNotice(messages: readonly string[] | undefined, content?: string): string | null {
    for (const msg of messages ?? []) {
      const clean = msg.replace(/\s+/g, ' ').trim();
      if (clean && SITE_RISK_CONTROL_NOTICE_RE.test(clean)) return clean.slice(0, 160);
    }
    if (content) {
      const match = SITE_RISK_CONTROL_CONTENT_RE.exec(content);
      if (match) return match[0];
    }
    return null;
  }

export const detectDouyinRiskControlNotice = detectSiteRiskControlNotice;

export function formatSiteBreakerNotice(w: BrowserWorldRuntime, site: string, reason: string): string {
    if (site === 'douyin.com') return formatDouyinBreakerNotice(w, reason);
    return w.opts.modelLanguage() === 'en'
      ? `Write actions on ${site} are paused for this browser session because risk-control or repeated failures were detected (${reason}). Stay read-only and inform the person.`
      : `本轮浏览会话在 ${site} 的写操作已自动熔断（原因：${reason}）。请立即降级为只读浏览并告知主人，不要尝试绕过验证或盲目重试。`;
  }

export function formatDouyinBreakerNotice(w: BrowserWorldRuntime, reason: string): string {
    return w.opts.modelLanguage() === 'en'
      ? `Douyin write actions are paused for this browser session because risk-control or repeated failures were detected (${reason}). Stop interacting and inform the person.`
      : `本轮浏览会话的抖音写操作已自动熔断（原因：${reason}）。请立即停止继续点赞/收藏/关注/评论，并将实际情况告知主人，不要盲目重试。`;
  }


export function recordDouyinUploadState(w: BrowserWorldRuntime, receiptId: string,
    selected: string[],
    expected: string[],
    messages: string[],
    selectionDigest: string,): void {
    const receipt = w.taskJournal?.listUnresolved().find((item) => item.id === receiptId);
    if (!receipt || receipt.intent !== 'media-upload') return;
    const normalizedSelected = selected.map((name) => name.trim());
    const exactSelection = expected.length > 0 && normalizedSelected.length === expected.length
      && normalizedSelected.every((name, index) => name === expected[index]);
    const mismatchedSelection = normalizedSelected.length > 0 && !exactSelection;
    const seen = new Set(receipt.evidence.filter((item) => item.source === 'douyin-upload-notice' && item.digest).map((item) => item.digest));
    const freshMessages: string[] = [];
    const noticeEvidence: ActionReceiptEvidence[] = [];
    for (const message of messages) {
      const normalized = normalizeUploadNotice(message);
      if (!normalized) continue;
      const digest = uploadNoticeDigest(normalized);
      if (seen.has(digest)) continue;
      seen.add(digest);
      freshMessages.push(normalized);
      noticeEvidence.push({
        source: 'douyin-upload-notice',
        status: mismatchedSelection ? 'unattributed' : 'observed',
        digest,
        observedAt: Date.now(),
      });
    }
    if (!exactSelection && !mismatchedSelection && !freshMessages.length) return;
    const observed: DouyinUploadState = mismatchedSelection
      ? 'unknown'
      : douyinUploadState({
        selected: exactSelection ? normalizedSelected : [],
        expected,
        beforeMessages: [],
        afterMessages: freshMessages,
      });
    if (observed === 'unknown' && !mismatchedSelection && !freshMessages.length) return;
    const previous = [...receipt.evidence].reverse().find((item) => item.source === 'douyin-upload-state'
      && item.status !== 'unknown' && ['file_selected', 'uploading', 'uploaded', 'processing', 'draft_ready', 'platform_acknowledged', 'review_pending', 'published_verified', 'failed'].includes(item.status))?.status as DouyinUploadState | undefined;
    const state = mismatchedSelection ? 'unknown' : advanceDouyinUploadState(previous ?? null, observed);
    const selectionStatus = exactSelection ? 'matched' : mismatchedSelection ? 'mismatch' : 'unavailable';
    const latestSelectionEvidence = [...receipt.evidence].reverse().find((item) => item.source === 'douyin-upload-file-input');
    const selectionEvidence: ActionReceiptEvidence[] = latestSelectionEvidence?.status === selectionStatus
      && latestSelectionEvidence.digest === selectionDigest
      ? []
      : [{ source: 'douyin-upload-file-input', status: selectionStatus, digest: selectionDigest, observedAt: Date.now() }];
    const latestState = [...receipt.evidence].reverse().find((item) => item.source === 'douyin-upload-state');
    const stateEvidence: ActionReceiptEvidence[] = latestState?.status === state && !noticeEvidence.length
      ? []
      : [{
        source: 'douyin-upload-state',
        status: state,
        summary: `the page and selected files were classified as ${state}`,
        digest: hashContent(JSON.stringify([selectionDigest, expected])),
        observedAt: Date.now(),
      }];
    const completion = uploadCompletion(state, [...noticeEvidence, ...selectionEvidence, ...stateEvidence]);
    if (!noticeEvidence.length && !selectionEvidence.length && !stateEvidence.length && receipt.phase === completion.phase) return;
    w.taskJournal?.complete(receiptId, completion);
  }

export async function observePendingDouyinUploads(w: BrowserWorldRuntime, page: PageState, signal?: AbortSignal): Promise<void> {
    if (!w.taskJournal || !page.snapshotId || !page.account?.ref || !isDouyinCreatorPage(page.url)) return;
    const candidates = w.taskJournal.listUnresolved().filter((item) => item.intent === 'media-upload'
      && item.target.surface === 'browser' && item.target.url === page.url
      && item.target.accountRef === page.account?.ref && fileInputId(item.target.formId) !== null);
    if (candidates.length !== 1) return;
    const receipt = candidates[0];
    if (receipt.target.surface !== 'browser') return;
    const id = fileInputId(receipt.target.formId);
    if (id === null) return;
    let observation: Record<string, unknown> | null;
    try {
      observation = asRecord(await w.call('inspect-upload-progress', { fileId: id }, signal));
    } catch {
      return;
    }
    const account = asRecord(observation?.account);
    const selection = asRecord(observation?.selection);
    if (!observation || observation.url !== page.url || observation.snapshotId !== page.snapshotId
      || account?.ref !== receipt.target.accountRef) return;
    const names = Array.isArray(selection?.names) && selection.names.every((name) => typeof name === 'string')
      ? selection.names as string[]
      : [];
    if (selection && (!Array.isArray(selection.names) || !selection.names.every((name) => typeof name === 'string'))
      || (selection && typeof selection.accept !== 'string') || (selection && typeof selection.multiple !== 'boolean')) return;
    const expected = receipt.files.map((file) => fileName(file.path));
    const selectionDigest = hashContent(JSON.stringify({ names, accept: selection?.accept ?? null, multiple: selection?.multiple ?? null }));
    recordDouyinUploadState(w, receipt.id, names, expected, Array.isArray(observation.statusMessages)
      ? observation.statusMessages.filter((message): message is string => typeof message === 'string').slice(0, 20)
      : [], selectionDigest);
  }

export async function uploadMedia(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_upload_media', ctx, async () => {
      const fileId = w.indexArg(args.fileId);
      const files = Array.isArray(args.files) ? args.files.filter((file): file is string => typeof file === 'string' && !!file.trim()) : [];
      if (fileId === null) return w.toast(w.t.failed('browser_upload_media', 'fileId must be a non-negative page-local file input id'), true);
      if (!files.length || files.length > 20 || files.length !== (Array.isArray(args.files) ? args.files.length : 0)) {
        return w.toast(w.t.failed('browser_upload_media', 'choose 1 to 20 relative media paths'), true);
      }
      const blocked = w.begin('browser_upload_media');
      if (blocked) return blocked;
      const page = w.lastState;
      if (!page || !isDouyinCreatorPage(page.url) || !page.snapshotId) return w.toast(w.t.failed('browser_upload_media', 'read the current Douyin Creator Center page first'), true);
      const input = page.fileInputs?.find((candidate) => candidate.id === fileId);
      if (input?.disabled) return w.toast(w.t.failed('browser_upload_media', 'that file input is disabled'), true);
      if (input && !input.multiple && files.length > 1) return w.toast(w.t.failed('browser_upload_media', 'the page input accepts one file at a time'), true);
      if (!w.allowed('media-upload', 'browser_upload_media', `${files.length} media file(s) into Douyin`)) return w.toast(w.t.lookOnly('Douyin media upload'), true);
      const inspected = asRecord(await w.call('inspect-upload', { fileId, files }, ctx.signal));
      const approvedFiles = Array.isArray(inspected?.files)
        ? inspected.files.flatMap((value) => {
          const file = asRecord(value);
          return file && typeof file.path === 'string' && Number.isSafeInteger(file.bytes) && Number(file.bytes) > 0
            && typeof file.digest === 'string' && /^[a-f0-9]{64}$/.test(file.digest)
            && typeof file.mime === 'string' && file.mime.includes('/')
            ? [{ path: file.path, bytes: Number(file.bytes), digest: file.digest, mime: file.mime }]
            : [];
        })
        : [];
      if (!inspected || typeof inspected.url !== 'string' || !isDouyinCreatorPage(inspected.url)
        || approvedFiles.length !== files.length) {
        return w.toast(w.t.failed('browser_upload_media', 'the current Douyin upload form or media list could not be verified'), true);
      }
      const resolvedFileId = typeof inspected.fileId === 'number' ? inspected.fileId : fileId;
      const resolvedSnapshotId = typeof inspected.snapshotId === 'string' ? inspected.snapshotId : '';
      const permission = await w.approveBrowserAction('media-upload', 'Select inspected media in the current upload form', page,
        `file:${resolvedFileId}`, 'media-upload', '', ctx, { files: approvedFiles, durableRuleId: 'browser-media-upload-enabled' });
      if (!permission.approved) return w.toast(w.t.sendChanged, true);
      const approval = permission.authorization;
      let result: Record<string, unknown> | null;
      try {
        result = asRecord(await w.call('upload-media', {
          fileId: resolvedFileId,
          snapshotId: resolvedSnapshotId,
          files,
          expectedFiles: approvedFiles,
        }, ctx.signal));
      } catch (error) {
        w.taskJournal?.finish(approval.journalId, 'unknown', 'the page did not confirm the file selection');
        throw error;
      }
      const selected = Array.isArray(result?.files) ? result.files.filter((file): file is string => typeof file === 'string') : [];
      if (selected.length !== files.length || selected.some((file, index) => file !== files[index])) {
        w.taskJournal?.finish(approval.journalId, 'unknown', 'the selected files did not match the approved file list');
        return w.toast(w.t.failed('browser_upload_media', 'the browser did not confirm the selected media files'), true);
      }
      const state = asState(result?.state);
      const uploadState = douyinUploadState({
        selected,
        expected: approvedFiles.map((file) => file.path),
        beforeMessages: page.statusMessages ?? [],
        afterMessages: state?.statusMessages ?? [],
      });
      recordDouyinUploadState(w, 
        approval.journalId,
        selected,
        approvedFiles.map((file) => file.path),
        state?.statusMessages ?? [],
        hashContent(JSON.stringify(selected)),
      );
      if (uploadState === 'failed') {
        return w.toast(w.t.failed('browser_upload_media', 'the page reported an upload failure; inspect the form before deciding whether to continue'), true);
      }
      const taskSlugMatch = selected.map((item) => /^tasks\/([^/]+)\//.exec(item)?.[1]).find(Boolean);
      w.ensureExperienceLog()?.record({
        category: 'douyin_upload',
        provider: 'douyin',
        ...(taskSlugMatch ? { taskSlug: taskSlugMatch } : {}),
        summary: `抖音创作者中心图文上传成功（${selected.length} 张素材）`,
        lesson: `已成功上传素材至抖音图文页：${selected.join(', ')}`,
        outcome: 'verified',
        artifacts: selected,
        url: state?.url ?? page.url,
      });
      return w.toast(state ? w.full(state, w.t.uploadedMedia(selected)) : w.t.uploadedMedia(selected));
    });
  }

export async function douyinTask(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_douyin_task', ctx, async () => {
      const store = w.ensureDouyinOpsStore();
      if (!store) return w.toast(w.t.failed('browser_douyin_task', 'workspace directory is unavailable'), true);
      const action = typeof args.action === 'string' ? args.action : '';
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      const expLog = w.ensureExperienceLog();

      if (action === 'list') {
        const tasks = store.listTasks();
        const experienceLessons = recallDouyinLessons(expLog, 5);
        return w.toast(`[抖音运营任务] ${JSON.stringify({ tasks, experienceLessons })}`);
      }
      if (!taskId) return w.toast(w.t.failed('browser_douyin_task', 'taskId is required'), true);

      if (action === 'init') {
        const res = store.initTask({
          taskId,
          ...(typeof args.targetAccount === 'string' ? { targetAccount: args.targetAccount } : {}),
          ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.body === 'string' ? { body: args.body } : {}),
          ...(Array.isArray(args.tags) ? { tags: normalizeTags(args.tags) } : {}),
          ...(Array.isArray(args.finalImagePaths) ? { finalImagePaths: args.finalImagePaths.filter((p): p is string => typeof p === 'string') } : {}),
          ...(typeof args.music === 'string' ? { music: args.music } : {}),
          ...(typeof args.aiDisclosure === 'boolean' ? { aiDisclosure: args.aiDisclosure } : {}),
        }, expLog);
        const sop = readBrowserSop();
        return w.toast(`[抖音运营任务] ${JSON.stringify({ ...res, ...(sop ? { sop } : {}) })}`);
      }

      if (action === 'get') {
        const task = store.getTask(taskId);
        if (!task) return w.toast(w.t.failed('browser_douyin_task', `task not found: ${taskId}`), true);
        const liveEntries = recallDouyinLessonEntries(expLog, 6, [task.topic, task.title, ...task.tags, task.music ?? '']);
        const liveExperienceLessons = liveEntries.map((entry) => expLog?.formatLesson(entry) ?? entry.lesson);
        const liveExperienceIds = liveEntries.map((entry) => entry.id);
        return w.toast(`[抖音运营任务] ${JSON.stringify({
          task,
          taskFile: store.taskFile(taskId),
          liveExperienceLessons,
          liveExperienceIds,
        })}`);
      }

      if (action === 'update') {
        const validStatuses = new Set<DouyinPostTaskStatus>(['DRAFT', 'READY', 'PUBLISHING', 'UNDER_REVIEW', 'PUBLISHED', 'FAILED', 'UNKNOWN']);
        const status = typeof args.status === 'string' && validStatuses.has(args.status as DouyinPostTaskStatus)
          ? args.status as DouyinPostTaskStatus
          : undefined;
        const task = store.updateTask(taskId, {
          ...(typeof args.targetAccount === 'string' ? { targetAccount: args.targetAccount } : {}),
          ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.body === 'string' ? { body: args.body } : {}),
          ...(Array.isArray(args.tags) ? { tags: normalizeTags(args.tags) } : {}),
          ...(Array.isArray(args.finalImagePaths) ? { finalImagePaths: args.finalImagePaths.filter((p): p is string => typeof p === 'string') } : {}),
          ...(typeof args.music === 'string' ? { music: args.music } : {}),
          ...(typeof args.aiDisclosure === 'boolean' ? { aiDisclosure: args.aiDisclosure } : {}),
          ...(status ? { status } : {}),
          ...(typeof args.postId === 'string' ? { postId: args.postId } : {}),
          ...(typeof args.postUrl === 'string' ? { postUrl: args.postUrl } : {}),
        });
        return w.toast(`[抖音运营任务] ${JSON.stringify({ task, taskFile: store.taskFile(taskId) })}`);
      }

      if (action === 'sync_images') {
        const anchor = w.opts.taskJournalFile ?? w.opts.journalFile;
        const mediaDir = w.opts.mediaDir || (anchor ? join(dirname(dirname(anchor)), 'data', 'video', 'media') : '');
        const paths = Array.isArray(args.finalImagePaths) ? args.finalImagePaths.filter((p): p is string => typeof p === 'string') : [];
        if (!mediaDir || !paths.length) return w.toast(w.t.failed('browser_douyin_task', 'finalImagePaths and mediaDir are required for sync_images'), true);
        const task = store.syncImagesFromMedia(taskId, mediaDir, paths);
        return w.toast(`[抖音运营任务] ${JSON.stringify({ task, imagesDir: store.imagesDir(taskId) })}`);
      }

      if (action === 'record_review') {
        const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
        const lesson = typeof args.lesson === 'string' ? args.lesson.trim() : '';
        if (!summary || !lesson) return w.toast(w.t.failed('browser_douyin_task', 'summary and lesson are required for record_review'), true);
        const task = store.getTask(taskId);
        const supersedesId = typeof args.supersedesId === 'string' && args.supersedesId.trim() ? args.supersedesId.trim() : undefined;
        const entry = expLog?.record({
          category: 'douyin_review',
          provider: 'douyin',
          domain: 'self-growth',
          taskSlug: taskId,
          tags: task?.tags,
          summary,
          lesson,
          outcome: 'verified',
          ...(supersedesId ? { supersedesId } : {}),
          ...(task?.postUrl ? { url: task.postUrl } : {}),
        });
        const feedbackRecorded: Array<{ experienceId: string; result: 'helpful' | 'ineffective' }> = [];
        const helpfulIds = Array.isArray(args.helpfulExperienceIds)
          ? args.helpfulExperienceIds.filter((x): x is string => typeof x === 'string' && !!x.trim())
          : [];
        const ineffectiveIds = Array.isArray(args.ineffectiveExperienceIds)
          ? args.ineffectiveExperienceIds.filter((x): x is string => typeof x === 'string' && !!x.trim())
          : [];
        for (const id of helpfulIds) {
          expLog?.recordFeedback(id, { result: 'helpful', taskSlug: taskId, note: summary.slice(0, 120) });
          feedbackRecorded.push({ experienceId: id, result: 'helpful' });
        }
        for (const id of ineffectiveIds) {
          expLog?.recordFeedback(id, { result: 'ineffective', taskSlug: taskId, note: summary.slice(0, 120) });
          feedbackRecorded.push({ experienceId: id, result: 'ineffective' });
        }
        return w.toast(`[抖音运营复盘] ${JSON.stringify({
          recorded: true,
          taskId,
          entry,
          ...(feedbackRecorded.length ? { feedbackRecorded } : {}),
          growthStats: expLog?.stats(),
        })}`);
      }

      return w.toast(w.t.failed('browser_douyin_task', `unsupported action: ${action}`), true);
    });
  }

export async function douyinOps(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_douyin_ops', ctx, async () => {
      const action = typeof args.action === 'string' ? args.action : '';
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      const store = w.ensureDouyinOpsStore();
      const task = taskId && store ? store.getTask(taskId) : null;
      const expectedAccount = (typeof args.expectedAccount === 'string' && args.expectedAccount.trim())
        || task?.targetAccount
        || w.self.douyinDirectPublishAccountRef
        || '';

      if (action === 'check_account') {
        const blocked = w.begin('browser_douyin_ops');
        if (blocked) return blocked;
        const res = asRecord(await w.call('douyin-check-account', { expectedAccount }, ctx.signal));
        return w.toast(`[抖音账号核验] ${JSON.stringify(res)}`);
      }

      if (action === 'select_music') {
        const blocked = w.begin('browser_douyin_ops');
        if (blocked) return blocked;
        const music = (typeof args.music === 'string' && args.music.trim()) || task?.music || '';
        const res = asRecord(await w.call('douyin-select-music', { expectedAccount, music }, ctx.signal));
        const importedMusic = asRecord(res?.music);
        const appliedTitle = typeof importedMusic?.title === 'string' && importedMusic.title.trim() ? importedMusic.title.trim() : music;
        if (taskId && store && appliedTitle) {
          store.updateTask(taskId, { music: appliedTitle });
        }
        return w.toast(`[抖音配乐导入校验] ${JSON.stringify({
          status: res?.status ?? 'OK',
          already_applied: res?.already_applied === true,
          fallbackUsed: res?.fallbackUsed === true,
          account: res?.account,
          music: res?.music,
          pageUrl: res?.pageUrl,
        })}`);
      }

      if (action === 'fill_post') {
        const blocked = w.begin('browser_douyin_ops');
        if (blocked) return blocked;
        const title = (typeof args.title === 'string' && args.title.trim()) || task?.title || '';
        const body = (typeof args.body === 'string' && args.body.trim()) || task?.body || '';
        const tags = Array.isArray(args.tags) && args.tags.length ? normalizeTags(args.tags) : (task?.tags ?? []);
        const music = (typeof args.music === 'string' && args.music.trim()) || task?.music || '';
        const aiDisclosure = typeof args.aiDisclosure === 'boolean' ? args.aiDisclosure : (task?.aiDisclosure === true);
        const res = asRecord(await w.call('douyin-fill-post', { expectedAccount, title, body, tags, music, aiDisclosure }, ctx.signal));
        const resMusic = asRecord(res?.music);
        const appliedMusicTitle = typeof resMusic?.title === 'string' && resMusic.title.trim() ? resMusic.title.trim() : music;
        if (taskId && store) {
          store.updateTask(taskId, {
            ...(title ? { title } : {}),
            ...(body ? { body } : {}),
            ...(tags.length ? { tags } : {}),
            ...(appliedMusicTitle ? { music: appliedMusicTitle } : {}),
            aiDisclosure,
            status: 'READY',
          });
        }
        const summary = `[抖音填表校验快照] ${JSON.stringify({
          status: res?.status ?? 'OK',
          already_applied: res?.already_applied === true,
          account: res?.account,
          titleExact: res?.titleExact,
          bodyExact: res?.bodyExact,
          bodyPreview: res?.bodyPreview,
          hashtagCount: res?.hashtagCount,
          imageCount: res?.imageCount,
          aiDeclarationChecked: res?.aiDeclarationChecked,
          tagsApplied: res?.tagsApplied,
          music: res?.music,
          pageUrl: res?.pageUrl ?? res?.url,
        })}`;
        return w.toast(summary);
      }

      if (action === 'publish_post') {
        const title = (typeof args.title === 'string' && args.title.trim()) || task?.title || '';
        // Anti-bypass gate (Phase C0-v2): fail-fast before touching browser state — if this publish
        // corresponds to a CreatorPostStore (`douyin-companion`) task (by taskId, title match, or
        // unapproved active task when taskId is omitted), it MUST satisfy Xi 6-dimension QA +
        // Xi-POV copy-guard + READY status before publishing via browser_douyin_ops.
        if (w.opts.workspaceDir) {
          const creatorStore = new CreatorPostStore(w.opts.workspaceDir);
          const creatorTask = taskId
            ? creatorStore.getTask(taskId, 'douyin-companion')
            : (() => {
                const pending = creatorStore.listTasks('douyin-companion')
                  .filter((t) => !['PUBLISHED', 'UNDER_REVIEW'].includes(t.status));
                if (!pending.length) return null;
                const cleanTitle = title.trim();
                if (cleanTitle) {
                  const byTitle = pending.find((t) => t.title.trim() === cleanTitle);
                  if (byTitle) return byTitle;
                }
                return pending.find((t) => t.status !== 'READY') ?? pending[0] ?? null;
              })();
          if (creatorTask) {
            if (!taskId) {
              return w.toast(
                `[创作者双层审核门禁拦截] 当前工作区存在待审创作者任务 #${creatorTask.taskId}（状态=${creatorTask.status}），禁止省略 taskId 绕过门禁直接发布。`,
                true,
              );
            }
            const gates = validateTaskReadyGates(creatorTask, { taskDir: creatorStore.taskDir(creatorTask.track, creatorTask.taskId) });
            if (!gates.ok || creatorTask.status !== 'READY') {
              return w.toast(
                `[创作者双层审核门禁拦截] 任务 #${taskId} 禁止绕过初审或人工复审直接发布（当前状态=${creatorTask.status}；待修复项：${[...gates.qaIssues, ...gates.copyAudit.errors].join('；') || '请先执行 creator_prepare_review 进入 READY'}）。`,
                true,
              );
            }
          }
        }
        const blocked = w.begin('browser_douyin_ops');
        if (blocked) return blocked;
        // Idempotency guard (Baseline #2): never blindly re-publish if already published/in-flight/unknown.
        if (task && (task.status === 'PUBLISHED' || task.status === 'UNDER_REVIEW')) {
          return w.toast(`[抖音发布防重] 任务 ${taskId} 当前已为 ${task.status}（postId=${task.postId ?? '未知'}，url=${task.postUrl ?? '未知'}），未重复发布。`);
        }
        // Only run pre-publish manage-page dedupe when we are NOT currently on an active draft editor page,
        // because navigating to /content/manage destroys the live React draft state (especially imported BGM audio).
        const curPageUrl = w.lastState?.url || '';
        const onDraftEditPage = /\/(?:post\/image|publish-media\/image-text|publish)/i.test(curPageUrl);
        if (task && (task.status === 'PUBLISHING' || task.status === 'UNKNOWN') && !onDraftEditPage) {
          const dedupe = asRecord(await w.call('douyin-check-posts', { expectedAccount, title, postId: task.postId, refresh: true }, ctx.signal));
          const matched = asRecord(dedupe?.matchedPost);
          if (matched) {
            const postId = typeof matched.postId === 'string' ? matched.postId : '';
            const postUrl = typeof matched.postUrl === 'string' ? matched.postUrl : '';
            const status = (matched.status === 'PUBLISHED' || matched.status === 'UNDER_REVIEW') ? matched.status : 'UNDER_REVIEW';
            store?.updateTask(taskId, { status, ...(postId ? { postId } : {}), ...(postUrl ? { postUrl } : {}), reviewStatus: String(matched.rawStatus ?? '') });
            return w.toast(`[抖音幂等查重命中] 作品列表已存在匹配作品，未重复发布：${JSON.stringify(matched)}`);
          }
        }

        const page = w.lastState;
        if (!douyinDirectPublishAllowed(w, page)) {
          if (!page?.snapshotId) return w.toast(w.t.sendTargetUnverified, true);
          const decision = await w.approveBrowserAction(
            'platform-write',
            `Publish Douyin graphic post "${title || taskId || 'untitled'}" on ${page.url}`,
            page,
            `douyin-ops-publish:${taskId || page.url}`,
            '发布',
            [
              `账号：${expectedAccount || page.account?.label || '当前登录账号'}`,
              `标题：${title || '(当前表单)'}`,
              `页面：${page.url}`,
            ].join('\n'),
            ctx,
            { risk: 'IRREVERSIBLE_OR_PUBLIC' },
          );
          if (!decision.approved) return w.toast(decision.reason === 'unknown' ? w.t.sendUnknown : w.t.manualPublish, true);
        }

        const prevStatus: DouyinPostTaskStatus = task?.status ?? 'READY';
        const requireMusic = typeof args.requireMusic === 'boolean' ? args.requireMusic : Boolean(task?.music);
        let pub: Record<string, unknown> | null = null;
        try {
          pub = asRecord(await w.call('douyin-publish-post', { expectedAccount, requireMusic, music: task?.music || '' }, ctx.signal));
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          const isPreClickBlock = /publish blocked|not on Douyin image edit page|account mismatch before publish|primary Publish button/i.test(errMsg);
          if (taskId && store) {
            store.updateTask(taskId, { status: isPreClickBlock ? (prevStatus === 'PUBLISHING' || prevStatus === 'UNKNOWN' ? 'READY' : prevStatus) : 'UNKNOWN' });
          }
          throw error;
        }
        if (taskId && store) store.updateTask(taskId, { status: 'PUBLISHING' });

        let finalStatus: DouyinPostTaskStatus = pub?.status === 'PUBLISHED' ? 'PUBLISHED'
          : pub?.status === 'UNDER_REVIEW' ? 'UNDER_REVIEW'
            : pub?.status === 'FAILED' ? 'FAILED' : 'UNKNOWN';
        let postId = '';
        let postUrl = '';
        let reviewStatus = '';
        if (finalStatus !== 'FAILED') {
          const checked = asRecord(await w.call('douyin-check-posts', { expectedAccount, title, refresh: true }, ctx.signal).catch(() => null));
          const matched = asRecord(checked?.matchedPost) ?? (Array.isArray(checked?.posts) ? asRecord(checked.posts[0]) : null);
          if (matched) {
            postId = typeof matched.postId === 'string' ? matched.postId : '';
            postUrl = typeof matched.postUrl === 'string' ? matched.postUrl : '';
            reviewStatus = typeof matched.rawStatus === 'string' ? matched.rawStatus : '';
            if (matched.status === 'PUBLISHED' || matched.status === 'UNDER_REVIEW') finalStatus = matched.status;
          }
        }
        const publishedAt = finalStatus === 'PUBLISHED' || finalStatus === 'UNDER_REVIEW' ? new Date().toISOString() : undefined;
        if (taskId && store) {
          store.updateTask(taskId, {
            status: finalStatus,
            ...(postId ? { postId } : {}),
            ...(postUrl ? { postUrl } : {}),
            ...(reviewStatus ? { reviewStatus } : {}),
            ...(publishedAt ? { publishedAt } : {}),
          });
        }
        w.ensureExperienceLog()?.record({
          category: 'douyin_publish',
          provider: 'douyin',
          ...(taskId ? { taskSlug: taskId } : {}),
          summary: `抖音图文发布完成（状态：${finalStatus}${postId ? `，postId=${postId}` : ''}）`,
          lesson: `作品「${title || taskId}」已提交并回读作品列表，状态=${finalStatus}${postUrl ? `，链接=${postUrl}` : ''}。`,
          outcome: finalStatus === 'PUBLISHED' ? 'verified' : finalStatus === 'UNDER_REVIEW' ? 'submitted' : finalStatus === 'FAILED' ? 'failed' : 'unknown',
          ...(postUrl ? { url: postUrl } : {}),
        });
        return w.toast(`[抖音发布结果] ${JSON.stringify({ taskId, status: finalStatus, postId, postUrl, reviewStatus, publishedAt, account: pub?.account, music: pub?.music, statusMessages: pub?.statusMessages })}`);
      }

      if (action === 'check_posts' || action === 'fetch_metrics') {
        const blocked = w.begin(w.started === null ? 'browser_open' : 'browser_douyin_ops');
        if (blocked) return blocked;
        const title = (typeof args.title === 'string' && args.title.trim()) || task?.title || '';
        const postId = (typeof args.postId === 'string' && args.postId.trim()) || task?.postId || '';
        const res = asRecord(await w.call('douyin-check-posts', { expectedAccount, title, postId, refresh: true }, ctx.signal));
        const matched = asRecord(res?.matchedPost);
        let metricsResult: Record<string, unknown> | null = null;
        if (matched && taskId && store) {
          const mPostId = typeof matched.postId === 'string' ? matched.postId : '';
          const mPostUrl = typeof matched.postUrl === 'string' ? matched.postUrl : '';
          const mStatus = (matched.status === 'PUBLISHED' || matched.status === 'UNDER_REVIEW' || matched.status === 'FAILED') ? matched.status : undefined;
          store.updateTask(taskId, {
            ...(mPostId ? { postId: mPostId } : {}),
            ...(mPostUrl ? { postUrl: mPostUrl } : {}),
            ...(mStatus ? { status: mStatus } : {}),
            ...(typeof matched.rawStatus === 'string' ? { reviewStatus: matched.rawStatus } : {}),
          });
          const metrics = asRecord(matched.metrics);
          if (metrics) {
            const appended = store.appendMetrics(taskId, {
              views: Number(metrics.views) || 0,
              likes: Number(metrics.likes) || 0,
              collections: Number(metrics.collections) || 0,
              comments: Number(metrics.comments) || 0,
              shares: Number(metrics.shares) || 0,
            });
            metricsResult = { latest: appended.latest, delta: appended.delta };
            if (action === 'fetch_metrics') {
              w.ensureExperienceLog()?.record({
                category: 'douyin_metrics',
                provider: 'douyin',
                taskSlug: taskId,
                summary: `抖音作品数据快照（播放 ${appended.latest.views} / 赞 ${appended.latest.likes} / 藏 ${appended.latest.collections} / 评 ${appended.latest.comments}）`,
                lesson: `作品「${title || taskId}」数据快照已回读：views=${appended.latest.views}, likes=${appended.latest.likes}, collections=${appended.latest.collections}, comments=${appended.latest.comments}, shares=${appended.latest.shares}。`,
                outcome: 'verified',
                ...(mPostUrl ? { url: mPostUrl } : {}),
              });
            }
          }
        }
        return w.toast(`[抖音作品${action === 'fetch_metrics' ? '数据快照' : '列表查重'}] ${JSON.stringify({ ...res, ...(metricsResult ? { metricsSnapshot: metricsResult } : {}) })}`);
      }

      if (action === 'fetch_comments') {
        const blocked = w.begin(w.started === null ? 'browser_open' : 'browser_douyin_ops');
        if (blocked) return blocked;
        const res = asRecord(await w.call('douyin-fetch-comments', { expectedAccount, refresh: true }, ctx.signal));
        const comments = Array.isArray(res?.comments) ? res.comments as Array<{ commentId: string; user: string; text: string; isReplied?: boolean }> : [];
        if (taskId && store && comments.length) {
          store.mergeComments(taskId, comments);
        }
        return w.toast(`[抖音评论读取] ${JSON.stringify(res)}`);
      }

      if (action === 'reply_comment') {
        const blocked = w.begin('browser_douyin_ops');
        if (blocked) return blocked;
        const replyText = typeof args.replyText === 'string' ? args.replyText.trim() : '';
        if (!replyText) return w.toast(w.t.failed('browser_douyin_ops', 'replyText is required'), true);
        const privacyCheck = checkOutboundPrivacy(replyText, { forbidOwnerAddress: true });
        if (!privacyCheck.safe) {
          const labels = privacyCheck.violations.map((v) => v.label).join('、');
          return w.toast(`[抖音评论向外隐私拦截] 回复内容包含${labels}，已拦截发送。`, true);
        }
        const commentId = typeof args.commentId === 'string' ? args.commentId.trim() : '';
        const savedComment = commentId && task ? task.comments.find((c) => c.commentId === commentId) : undefined;
        const commentUser = (typeof args.commentUser === 'string' && args.commentUser.trim()) || savedComment?.user || '';
        const commentText = (typeof args.commentText === 'string' && args.commentText.trim()) || savedComment?.text || '';
        const page = w.lastState;
        if (!douyinDirectPublishAllowed(w, page)) {
          if (!page?.snapshotId) return w.toast(w.t.sendTargetUnverified, true);
          const decision = await w.approveBrowserAction(
            'platform-write',
            `Reply to Douyin comment by ${commentUser || 'user'}: ${replyText}`,
            page,
            `douyin-ops-reply:${commentId || commentUser}`,
            '回复评论',
            [
              `评论用户：${commentUser || '(未知)'}`,
              `原评论：${commentText || '(当前行)'}`,
              `回复内容：${replyText}`,
            ].join('\n'),
            ctx,
            { risk: 'IRREVERSIBLE_OR_PUBLIC' },
          );
          if (!decision.approved) return w.toast(w.t.sendCancelled, true);
        }
        const res = asRecord(await w.call('douyin-reply-comment', { expectedAccount, commentUser, commentText, replyText }, ctx.signal));
        if (res?.replied === true && taskId && store && commentId) {
          store.markCommentReplied(taskId, commentId, replyText);
        }
        if (res?.replied === true) {
          w.ensureExperienceLog()?.record({
            category: 'douyin_comment_reply',
            provider: 'douyin',
            ...(taskId ? { taskSlug: taskId } : {}),
            summary: `抖音评论回复完成（回复 ${commentUser || commentId}）`,
            lesson: `已回复评论「${commentText.slice(0, 40)}」→「${replyText.slice(0, 60)}」（verified=${res.verified === true}）。`,
            outcome: res.verified === true ? 'verified' : 'submitted',
            ...(typeof res.url === 'string' ? { url: res.url } : {}),
          });
        }
        return w.toast(`[抖音评论回复] ${JSON.stringify(res)}`);
      }

      return w.toast(w.t.failed('browser_douyin_ops', `unsupported action: ${action}`), true);
    });
  }


export async function douyinPreparePost(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('douyin_prepare_post', ctx, async () => {
      const images = Array.isArray(args.images) ? args.images.filter((f): f is string => typeof f === 'string' && !!f.trim()) : [];
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const body = typeof args.body === 'string' ? args.body.trim() : '';
      const hashtags = Array.isArray(args.hashtags) ? normalizeTags(args.hashtags) : [];
      if (!images.length) {
        const sop = readBrowserSop();
        const guidance = sop ? `\n\n[Browser SOP]\n${sop}` : '';
        return w.toast(`${w.t.failed('douyin_prepare_post', 'images must be a non-empty array of relative media paths')}${guidance}`, true);
      }
      if (!w.allowed('media-upload', 'douyin_prepare_post', `${images.length} image(s) into Douyin`)) {
        return w.toast(w.t.lookOnly('Douyin media upload'), true);
      }
      const blocked = w.begin(w.started === null ? 'browser_open' : 'douyin_prepare_post');
      if (blocked) return blocked;
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      const store = w.ensureDouyinOpsStore();
      const task = taskId && store ? store.getTask(taskId) : null;
      const expectedAccount = (typeof args.expectedAccount === 'string' && args.expectedAccount.trim())
        || task?.targetAccount
        || w.self.douyinDirectPublishAccountRef
        || '';
      const music = (typeof args.music === 'string' && args.music.trim()) || task?.music || '';
      const aiDisclosure = typeof args.aiDisclosure === 'boolean' ? args.aiDisclosure : (task?.aiDisclosure === true);
      const res = asRecord(await w.call('douyin-prepare-post', {
        images,
        title: title || task?.title || '',
        body: body || task?.body || '',
        hashtags: hashtags.length ? hashtags : (task?.tags ?? []),
        music,
        expectedAccount,
        aiDisclosure,
      }, ctx.signal));
      const resMusic = asRecord(res?.music);
      const appliedMusicTitle = typeof resMusic?.title === 'string' && resMusic.title.trim() ? resMusic.title.trim() : music;
      if (taskId && store) {
        store.updateTask(taskId, {
          ...(title ? { title } : {}),
          ...(body ? { body } : {}),
          ...(hashtags.length ? { tags: hashtags } : {}),
          ...(appliedMusicTitle ? { music: appliedMusicTitle } : {}),
          aiDisclosure,
          status: 'READY',
        });
      }
      w.ensureExperienceLog()?.record({
        category: 'douyin_upload',
        provider: 'douyin',
        ...(taskId ? { taskSlug: taskId } : {}),
        summary: `抖音复合草稿准备完成（${images.length} 张图，titleExact=${res?.titleExact}，bodyExact=${res?.bodyExact}，musicImported=${resMusic?.imported === true}）`,
        lesson: `douyin_prepare_post 一步完成上传跳页与防叠字填表，停留在草稿页 ${res?.pageUrl ?? ''}。`,
        outcome: 'verified',
        artifacts: images,
        ...(typeof res?.pageUrl === 'string' ? { url: res.pageUrl } : {}),
      });
      return w.toast(`[抖音草稿准备完成] ${JSON.stringify({
        status: res?.status ?? 'OK',
        stage: res?.stage ?? 'draft_ready',
        files: res?.files ?? images,
        imageCount: res?.imageCount,
        titleExact: res?.titleExact,
        bodyExact: res?.bodyExact,
        bodyPreview: res?.bodyPreview,
        hashtagCount: res?.hashtagCount,
        aiDeclarationChecked: res?.aiDeclarationChecked,
        music: res?.music,
        account: res?.account,
        pageUrl: res?.pageUrl ?? res?.url,
      })}`);
    });
  }


  /**
   * Internal verified Douyin graphic publish bridge invoked exclusively by `CreatorWorld.creator_publish`
   * AFTER 7-dim QA, Xi-POV copy-guard, byte contentHash, domestic DIRECT preflight, and one-time
   * WeChat `releaseTicketId` verification have already passed and moved the task into `PUBLISHING`.
   *
   * Security & State-Machine Invariants (CONF-04):
   * - Requires non-empty `releaseTicketId` + `contentHash` and verifies `CreatorPostStore` task is in
   *   `PUBLISHING` with matching `contentHash` (breaking the `READY` self-lock safely).
   * - Exempt from secondary desktop `approveBrowserAction` popup (already approved via L1 WeChat ticket).
   * - Failures BEFORE clicking final publish return `{ ok: false, stage: 'PRE_PUBLISH_ABORT' }` so
   *   `CreatorWorld` can safely roll back `PUBLISHING -> READY`.
   * - Ambiguous failures AFTER clicking final publish return `{ ok: false, stage: 'POST_SUBMIT_UNKNOWN' }`
   *   so `CreatorWorld` transitions to `UNKNOWN` and never blindly double-publishes.
   * - External `browser_douyin_ops(action="publish_post")` stays strictly unchanged (still enforces `READY`).
   */
export async function executeVerifiedCreatorDouyinPublish(w: BrowserWorldRuntime, req: VerifiedCreatorDouyinPublishRequest,): Promise<VerifiedCreatorDouyinPublishResult> {
    if (w.stopping) {
      return { ok: false, stage: 'PRE_PUBLISH_ABORT', error: 'browser_stopping' };
    }
    if (w.isDelegatedTaskBusy()) {
      return { ok: false, stage: 'PRE_PUBLISH_ABORT', error: 'browser_busy' };
    }
    const taskId = String(req.taskId ?? '').trim();
    const releaseTicketId = String(req.releaseTicketId ?? '').trim();
    const contentHash = String(req.contentHash ?? '').trim();
    const expectedAccount = String(req.expectedAccount ?? '').trim();
    const images = Array.isArray(req.images) ? req.images.filter((p): p is string => typeof p === 'string' && !!p.trim()) : [];
    const videoPath = typeof req.videoPath === 'string' ? req.videoPath.trim() : '';
    const isVideoMode = req.mediaMode === 'video' || Boolean(videoPath);
    if (!taskId || !releaseTicketId || !contentHash || (isVideoMode ? !videoPath : !images.length)) {
      return { ok: false, stage: 'PRE_PUBLISH_ABORT', error: 'missing_verified_publish_context' };
    }

    const stageForDouyinUpload = (rawPath: string): string => {
      if (!rawPath || !isAbsolute(rawPath)) return rawPath;
      const mediaRoot = w.opts.mediaDir?.trim();
      if (!mediaRoot || !existsSync(rawPath)) return rawPath;
      try {
        const safeTask = taskId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'task';
        const relDir = join('creator-publish', safeTask);
        const destDir = join(resolve(mediaRoot), relDir);
        mkdirSync(destDir, { recursive: true });
        const destName = basename(rawPath);
        const destAbs = join(destDir, destName);
        if (resolve(rawPath) !== resolve(destAbs)) {
          copyFileSync(rawPath, destAbs);
        }
        return `${relDir.split(sep).join('/')}/${destName}`;
      } catch {
        return rawPath;
      }
    };

    if (w.opts.workspaceDir) {
      const creatorStore = new CreatorPostStore(w.opts.workspaceDir);
      const creatorTask = creatorStore.getTask(taskId, 'douyin-companion');
      if (!creatorTask) {
        return { ok: false, stage: 'PRE_PUBLISH_ABORT', error: `creator_task_not_found: ${taskId}` };
      }
      if (creatorTask.status !== 'PUBLISHING') {
        return {
          ok: false,
          stage: 'PRE_PUBLISH_ABORT',
          error: `verified_douyin_publish_requires_PUBLISHING_status (got ${creatorTask.status})`,
        };
      }
      if (creatorTask.contentHash && creatorTask.contentHash !== contentHash) {
        return { ok: false, stage: 'PRE_PUBLISH_ABORT', error: 'contentHash_mismatch_in_browser_bridge' };
      }
    }

    w.publishing = true;
    try {
      const music = isVideoMode ? '' : (typeof req.music === 'string' ? req.music.trim() : '');
      const aiDisclosure = req.aiDisclosure === true;
      const stagedImages = isVideoMode ? [] : images.map(stageForDouyinUpload);
      const stagedVideo = isVideoMode ? stageForDouyinUpload(videoPath) : '';
      let prep: Record<string, unknown> | null = null;
      try {
        prep = asRecord(await w.call('douyin-prepare-post', {
          ...(isVideoMode ? { mediaMode: 'video', video: stagedVideo } : { images: stagedImages }),
          title: req.title,
          body: req.body,
          hashtags: normalizeTags(req.tags),
          music,
          expectedAccount,
          aiDisclosure,
        }, req.signal));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, stage: 'PRE_PUBLISH_ABORT', error: `douyin_prepare_post_failed: ${msg}` };
      }

      const trySaveDraftOnAbort = async (): Promise<boolean | undefined> => {
        if (req.fallbackSaveDraftOnAbort !== true) return undefined;
        const draftRes = asRecord(await w.call('douyin-save-draft', {}, req.signal).catch(() => null));
        return Boolean(draftRes?.saved);
      };

      const prepMusic = asRecord(prep?.music);
      if (music && prepMusic && prepMusic.imported === false) {
        const draftSaved = await trySaveDraftOnAbort();
        return {
          ok: false,
          stage: 'PRE_PUBLISH_ABORT',
          account: prep?.account,
          music: prepMusic,
          ...(draftSaved !== undefined ? { draftSaved } : {}),
          error: `douyin_music_not_imported: ${String(prepMusic.warning ?? 'effectiveDurationSec=00:00 or original sound')}`,
        };
      }

      const requireMusic = Boolean(music);
      let pub: Record<string, unknown> | null = null;
      try {
        pub = asRecord(await w.call('douyin-publish-post', {
          expectedAccount,
          requireMusic,
          music,
          title: req.title,
          body: req.body,
          tags: normalizeTags(req.tags),
          verifiedCreatorTicketId: releaseTicketId,
          returnStructuredError: true,
        }, req.signal));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const submittedFlag = (err && typeof err === 'object' && 'submittedClick' in err)
          ? (err as { submittedClick?: unknown }).submittedClick
          : undefined;
        // Conservative rule: ONLY explicit submittedClick === false allows PRE_PUBLISH_ABORT rollback.
        const stage = submittedFlag === false ? 'PRE_PUBLISH_ABORT' : 'POST_SUBMIT_UNKNOWN';
        const draftSaved = stage === 'PRE_PUBLISH_ABORT' ? await trySaveDraftOnAbort() : undefined;
        return {
          ok: false,
          stage,
          ...(stage === 'POST_SUBMIT_UNKNOWN' ? { status: 'UNKNOWN' as const } : {}),
          account: prep?.account,
          music: prepMusic ?? undefined,
          ...(draftSaved !== undefined ? { draftSaved } : {}),
          error: `douyin_publish_post_failed: ${errMsg}`,
        };
      }

      const submittedClick = typeof pub?.submittedClick === 'boolean' ? pub.submittedClick : undefined;

      let finalStatus: 'PUBLISHED' | 'UNDER_REVIEW' | 'FAILED' | 'UNKNOWN' =
        pub?.status === 'PUBLISHED' ? 'PUBLISHED'
          : pub?.status === 'UNDER_REVIEW' ? 'UNDER_REVIEW'
            : pub?.status === 'FAILED' ? 'FAILED'
              : 'UNKNOWN';

      if (pub?.ok === false || finalStatus === 'FAILED') {
        const reason = typeof pub?.error === 'string' && pub.error.trim()
          ? pub.error.trim()
          : 'douyin_publish_reported_failed';
        // Strict point-of-no-return check: if Publish was clicked (or flag missing), NEVER roll back to READY.
        if (submittedClick === false) {
          const draftSaved = await trySaveDraftOnAbort();
          return {
            ok: false,
            stage: 'PRE_PUBLISH_ABORT',
            status: 'FAILED',
            account: pub?.account ?? prep?.account,
            music: pub?.music ?? prepMusic ?? undefined,
            ...(draftSaved !== undefined ? { draftSaved } : {}),
            error: reason,
          };
        }
        return {
          ok: false,
          stage: 'POST_SUBMIT_UNKNOWN',
          status: 'UNKNOWN',
          account: pub?.account ?? prep?.account,
          music: pub?.music ?? prepMusic ?? undefined,
          error: `douyin_publish_post_click_uncertain: ${reason}`,
        };
      }

      await sleep(300, undefined, { signal: req.signal }).catch(() => undefined);
      let postId = '';
      let postUrl = '';
      let reviewStatus = '';
      const checked = asRecord(await w.call('douyin-check-posts', {
        expectedAccount,
        title: req.title,
        refresh: true,
      }, req.signal).catch(() => null));
      const matched = asRecord(checked?.matchedPost)
        ?? (Array.isArray(checked?.posts) ? asRecord(checked.posts[0]) : null);
      if (matched) {
        postId = typeof matched.postId === 'string' ? matched.postId : '';
        postUrl = typeof matched.postUrl === 'string' ? matched.postUrl : '';
        reviewStatus = typeof matched.rawStatus === 'string' ? matched.rawStatus : '';
        if (matched.status === 'PUBLISHED' || matched.status === 'UNDER_REVIEW') {
          finalStatus = matched.status;
        }
      }

      if (finalStatus === 'UNKNOWN') {
        return {
          ok: false,
          stage: 'POST_SUBMIT_UNKNOWN',
          status: 'UNKNOWN',
          ...(postId ? { postId } : {}),
          ...(postUrl ? { postUrl } : {}),
          account: pub?.account ?? prep?.account,
          music: pub?.music ?? prepMusic ?? undefined,
          error: 'douyin_publish_status_unknown_after_submit',
        };
      }

      return {
        ok: true,
        status: finalStatus,
        ...(postId ? { postId } : {}),
        ...(postUrl ? { postUrl } : {}),
        ...(reviewStatus ? { reviewStatus } : {}),
        account: pub?.account ?? prep?.account,
        music: pub?.music ?? prepMusic ?? undefined,
      };
    } finally {
      w.publishing = false;
    }
  }

export async function douyinStudy(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_douyin_study', ctx, async () => {
      const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
      const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
      if (!topic || !summary) {
        return w.toast(w.t.failed('browser_douyin_study', 'topic and summary are required'), true);
      }
      const page = w.lastState;
      const explicitPageUrl = typeof args.pageUrl === 'string' && httpUrl(args.pageUrl.trim()) ? args.pageUrl.trim() : '';
      const explicitVideoUrl = typeof args.videoUrl === 'string' && httpUrl(args.videoUrl.trim()) ? args.videoUrl.trim() : '';
      const currentPublicUrl = page?.url && httpUrl(page.url) ? page.url : '';
      const resolvedUrl = explicitPageUrl || explicitVideoUrl || page?.current?.url || currentPublicUrl || '';
      const validPlatforms = new Set<BrowseLearningPlatform>(['douyin', 'bilibili', 'xiaohongshu', 'discord', 'bluesky', 'open_web']);
      const platform: BrowseLearningPlatform = typeof args.platform === 'string' && validPlatforms.has(args.platform as BrowseLearningPlatform)
        ? args.platform as BrowseLearningPlatform
        : inferBrowsePlatformFromUrl(resolvedUrl);
      const authorLabel = (typeof args.authorLabel === 'string' && args.authorLabel.trim())
        || page?.current?.authorLabel
        || '';
      const includeTranscript = args.includeTranscript === true;
      let transcriptExcerpt = '';
      let transcriptStatus: 'skipped' | 'ok' | 'unavailable' | 'failed' = 'skipped';
      if (includeTranscript) {
        if (!resolvedUrl || !isDouyinPage(resolvedUrl) || !w.opts.extractDouyinVideoText) {
          transcriptStatus = 'unavailable';
        } else {
          const extracted = await w.opts.extractDouyinVideoText(resolvedUrl).catch((err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          }));
          if (extracted.ok && extracted.text?.trim()) {
            transcriptExcerpt = extracted.text.trim().slice(0, 400);
            transcriptStatus = 'ok';
          } else {
            transcriptStatus = 'failed';
          }
        }
      }
      const craftLessons = Array.isArray(args.craftLessons)
        ? args.craftLessons.filter((item): item is string => typeof item === 'string' && !!item.trim()).slice(0, 5)
        : [];
      const rawRecipe = asRecord(args.aestheticRecipe);
      const aestheticRecipe = rawRecipe && typeof rawRecipe.title === 'string' && Array.isArray(rawRecipe.styleKeywords)
        ? {
            title: rawRecipe.title,
            ...(typeof rawRecipe.lighting === 'string' ? { lighting: rawRecipe.lighting } : {}),
            ...(typeof rawRecipe.palette === 'string' ? { palette: rawRecipe.palette } : {}),
            ...(typeof rawRecipe.composition === 'string' ? { composition: rawRecipe.composition } : {}),
            styleKeywords: rawRecipe.styleKeywords.filter((k): k is string => typeof k === 'string' && !!k.trim()),
            ...(Array.isArray(rawRecipe.negativeKeywords)
              ? { negativeKeywords: rawRecipe.negativeKeywords.filter((k): k is string => typeof k === 'string' && !!k.trim()) }
              : {}),
          }
        : null;
      const rawExprs = Array.isArray(args.pragmaticExpressions) ? args.pragmaticExpressions : [];
      const pragmaticExpressions = rawExprs.flatMap((item) => {
        const rec = asRecord(item);
        if (!rec || typeof rec.phrase !== 'string' || !rec.phrase.trim()) return [];
        return [{
          phrase: rec.phrase.trim(),
          ...(typeof rec.valence === 'string' ? { valence: rec.valence as NonNullable<DouyinBrowseLearningInput['pragmaticExpressions']>[number]['valence'] } : {}),
          ...(typeof rec.register === 'string' ? { register: rec.register as NonNullable<DouyinBrowseLearningInput['pragmaticExpressions']>[number]['register'] } : {}),
          ...(typeof rec.whenToUse === 'string' ? { whenToUse: rec.whenToUse } : {}),
          ...(typeof rec.avoidWhen === 'string' ? { avoidWhen: rec.avoidWhen } : {}),
        }];
      });
      const validCategories = new Set(['aesthetic', 'anime', 'life', 'science', 'creative', 'light_tech', 'meme']);
      const category = typeof args.category === 'string' && validCategories.has(args.category)
        ? args.category as DouyinBrowseLearningInput['category']
        : 'creative';
      const input: DouyinBrowseLearningInput = {
        topic,
        summary,
        platform,
        category,
        ...(typeof args.stance === 'string' && args.stance.trim() ? { stance: args.stance.trim() } : {}),
        ...(typeof args.importance === 'number' && Number.isFinite(args.importance) ? { importance: args.importance } : {}),
        ...(resolvedUrl ? { pageUrl: resolvedUrl, videoUrl: resolvedUrl } : {}),
        ...(authorLabel ? { authorLabel } : {}),
        ...(transcriptExcerpt ? { transcriptExcerpt } : {}),
        ...(craftLessons.length ? { craftLessons } : {}),
        ...(aestheticRecipe ? { aestheticRecipe } : {}),
        ...(pragmaticExpressions.length ? { pragmaticExpressions } : {}),
      };
      const growthResult = w.opts.onDouyinLearning ? await w.opts.onDouyinLearning(input) : null;
      let fallbackLessonsRecorded = 0;
      if (!growthResult && craftLessons.length > 0) {
        const expLog = w.ensureExperienceLog();
        if (expLog) {
          const cleanTopic = sanitizeDouyinLearningText(topic, 120).text;
          const expCategory = platform === 'douyin' ? 'douyin_craft_study' : 'web_browse_study';
          for (const rawLesson of craftLessons) {
            const cleanLesson = sanitizeDouyinLearningText(rawLesson, 360).text;
            if (!cleanLesson) continue;
            expLog.record({
              category: expCategory,
              provider: platform,
              domain: 'skill-methods',
              tags: [category ?? 'creative', `${platform}_browse`],
              summary: `${platform} 拆解笔记：${cleanTopic}`,
              lesson: cleanLesson,
              outcome: 'verified',
              ...(resolvedUrl ? { url: resolvedUrl } : {}),
            });
            fallbackLessonsRecorded += 1;
          }
        }
      }
      return w.toast(`[浏览学习入库] ${JSON.stringify({
        ok: Boolean(growthResult?.ok || fallbackLessonsRecorded > 0),
        domain: 'self-growth',
        platform: growthResult?.platform ?? platform,
        sourceId: growthResult?.sourceId ?? `${platform}-browse`,
        topic: sanitizeDouyinLearningText(topic, 120).text,
        pageUrl: resolvedUrl || undefined,
        videoUrl: resolvedUrl || undefined,
        transcriptStatus,
        ...(growthResult
          ? {
              interestAction: growthResult.interestAction,
              nodeId: growthResult.nodeId,
              recipeId: growthResult.recipeId,
              craftLessonsRecorded: growthResult.craftLessonsRecorded,
              pragmaticAccepted: growthResult.pragmaticAccepted,
              sanitized: growthResult.sanitized,
            }
          : { craftLessonsRecorded: fallbackLessonsRecorded, mode: 'experience_log_fallback' }),
      })}`);
    });
  }

