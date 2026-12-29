/**
 * Shared types and pure helper functions for BrowserWorld handlers (Step 2.4).
 */
import type { ActionReceiptCompletion, ActionReceiptEvidence } from '../../action-receipts.ts';
import { hashContent } from '../actions.ts';
import type { AgentElement, BrowserMediaTarget, DouyinVideoIdentity, PageState, VideoState } from '../model-text.ts';
import type { DouyinUploadState } from '../submission-status.ts';
import { randomUUID } from 'node:crypto';
import type { ToolCallContext } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { ActionGate, Impact } from '../../action-gate.ts';
import { defaultActionRisk, type ActionRisk, type BrowserTaskIntent } from '../../action-receipts.ts';
import { coreText } from '../../i18n/index.ts';
import type { ModelLanguage } from '../../language.ts';
import type { BrowserTargetEvidence, StepRequest } from '../../task-grants.ts';
import { originOf } from '../actions.ts';
import type { BrowserTransport } from '../bridge.ts';
import { AUTONOMOUS_INTERACT_ALLOWED_SITES, type SelfTimeConfig } from '../config.ts';
import { browserDuplicateKey, type BrowserTaskActionJournal } from '../task-actions.ts';
import type { DouyinBrowseLearningInput, DouyinBrowseLearningResult } from '../../growth/douyin-learning-ingest.ts';
import type { BrowserWorld } from '../world.ts';

export type BrowserWorldRuntime = BrowserWorld;

export interface Shot {
  base64: string;
  width: number;
  height: number;
  state: PageState;
  captureId?: string;
  viewportWidth?: number;
  viewportHeight?: number;
}
export interface VisualCapture {
  captureId: string;
  url: string;
  snapshotId: string;
  imageWidth: number;
  imageHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  createdAt: number;
  used: boolean;
}
export interface BrowserActionAuthorization { journalId: string; grantDigest: string; approvedAt: number; expiresAt: number }
export type BrowserActionApproval = { approved: true; authorization: BrowserActionAuthorization } | { approved: false; reason: 'unavailable' | 'not-approved' | 'not-answered' | 'changed' | 'unknown' };
export interface SharePanelEvidence { url: string; snapshotId: string; targetUrl: string; targetTitle: string; accountRef: string }
export interface ClickAnswer { success?: boolean; message?: string }
export interface PlayAnswer { ok?: boolean; error?: string; video?: VideoState | null }
export type ChatGPTImageTaskStatus = 'not_dispatched' | 'prompt_submitted' | 'generating' | 'image_available' | 'unknown' | 'failed';
export interface ChatGPTImageTask {
  taskId: string;
  journalId: string;
  promptDigest: string;
  status: Exclude<ChatGPTImageTaskStatus, 'not_dispatched'>;
  imageCount: number;
  lastEvidenceDigest: string;
}

export const asRecord = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' ? value as Record<string, unknown> : null);
export const normalizeUploadNotice = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();
export const uploadNoticeDigest = (value: string): string => hashContent(normalizeUploadNotice(value));
export const fileInputId = (formId: string): number | null => {
  const match = /^file:(\d+)$/.exec(formId);
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : null;
};
export const fileName = (value: string): string => value.split(/[\\/]/).at(-1) ?? value;

export function uploadCompletion(state: DouyinUploadState, evidence: ActionReceiptEvidence[]): ActionReceiptCompletion {
  const note = `Douyin upload page state observed: ${state}`;
  const delivered = { dispatchState: 'delivered' as const };
  if (state === 'failed') return { phase: 'failed', ...delivered, outcome: 'failed', note, evidence };
  if (state === 'draft_ready') return { phase: 'draft-ready', ...delivered, outcome: 'draft-ready', note, evidence };
  if (state === 'platform_acknowledged') return { phase: 'submitted', ...delivered, outcome: 'remote-acknowledged', note, evidence };
  if (state === 'review_pending') return { phase: 'review-pending', ...delivered, outcome: 'review-pending', note, evidence };
  if (state === 'published_verified') return { phase: 'verified', ...delivered, outcome: 'verified', note, evidence };
  if (state === 'unknown') return { phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note, evidence };
  return { phase: 'acting', ...delivered, outcome: 'delivered', note, evidence };
}

/** When each frame is taken: the whole watch for one frame, both ends and even steps for more. */
export function watchTimes(seconds: number, frames: number): number[] {
  if (frames <= 1) return [seconds];
  return Array.from({ length: frames }, (_, index) => Math.round(seconds * index / (frames - 1)));
}

/** The samples of the page's 16 kHz mono 16-bit WAV, or null for anything else. */
export function pcm16Wav(base64: string): Int16Array | null {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null;
  let at = 12, data = -1, size = 0;
  while (at + 8 <= bytes.length) {
    const id = bytes.toString('ascii', at, at + 4);
    const length = bytes.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      const format = bytes.readUInt16LE(at + 8), channels = bytes.readUInt16LE(at + 10);
      const rate = bytes.readUInt32LE(at + 12), bits = bytes.readUInt16LE(at + 22);
      if (format !== 1 || channels !== 1 || rate !== 16_000 || bits !== 16) return null;
    }
    if (id === 'data') { data = at + 8; size = Math.min(length, bytes.length - data); break; }
    at += 8 + length + (length % 2);
  }
  if (data < 0 || size < 2) return null;
  const pcm = new Int16Array(Math.floor(size / 2));
  for (let index = 0; index < pcm.length; index++) pcm[index] = bytes.readInt16LE(data + index * 2);
  return pcm;
}

export const asVideo = (value: unknown): VideoState | null => {
  const v = asRecord(value);
  if (!v) return null;
  return {
    current: Number(v.current) || 0,
    duration: Number(v.duration) || 0,
    paused: v.paused === true,
    muted: v.muted === true,
    volume: Number(v.volume) || 0,
    width: Number(v.width) || 0,
    height: Number(v.height) || 0,
    src: typeof v.src === 'string' ? v.src : '',
  };
};

export const asState = (value: unknown): PageState | null => {
  const s = asRecord(value);
  if (!s || typeof s.url !== 'string' || typeof s.title !== 'string' || typeof s.content !== 'string') return null;
  const elements = Array.isArray(s.elements)
    ? s.elements.flatMap((raw) => {
      const e = asRecord(raw);
      return e && typeof e.id === 'number'
        ? [{
          id: e.id,
          label: typeof e.label === 'string' ? e.label : '',
          ...(typeof e.pressed === 'boolean' ? { pressed: e.pressed } : {}),
          ...(typeof e.editable === 'boolean' ? { editable: e.editable } : {}),
        }]
        : [];
    })
    : undefined;
  const current = asRecord(s.current);
  const account = asRecord(s.account);
  const timestamps = Array.isArray(s.timestamps)
    ? s.timestamps.flatMap((raw) => {
      const value = asRecord(raw);
      return value && typeof value.datetime === 'string'
        ? [{
          text: typeof value.text === 'string' ? value.text : '',
          datetime: value.datetime,
          context: typeof value.context === 'string' ? value.context : '',
        }]
        : [];
    })
    : undefined;
  const fileInputs = Array.isArray(s.fileInputs)
    ? s.fileInputs.flatMap((raw) => {
      const value = asRecord(raw);
      return value && typeof value.id === 'number'
        ? [{
          id: value.id,
          label: typeof value.label === 'string' ? value.label : 'file input',
          accept: typeof value.accept === 'string' ? value.accept : '',
          multiple: value.multiple === true,
          disabled: value.disabled === true,
          visible: value.visible !== false,
        }]
        : [];
    })
    : undefined;
  const statusMessages = Array.isArray(s.statusMessages)
    ? s.statusMessages.filter((message): message is string => typeof message === 'string').slice(0, 20)
    : undefined;
  const mediaTargets = Array.isArray(s.mediaTargets)
    ? s.mediaTargets.flatMap((raw): BrowserMediaTarget[] => {
      const value = asRecord(raw);
      return value && Number.isInteger(value.index) && typeof value.token === 'string' && /^[a-f0-9]{64}$/.test(value.token)
        && (value.mediaType === 'image' || value.mediaType === 'video') && typeof value.host === 'string'
        ? [{
          index: Number(value.index),
          token: value.token,
          mediaType: value.mediaType,
          label: typeof value.label === 'string' ? value.label : value.mediaType,
          host: value.host.slice(0, 255),
          filenameHint: typeof value.filenameHint === 'string' ? value.filenameHint : '',
        }]
        : [];
    })
    : undefined;
  const replyTargets = Array.isArray(s.replyTargets)
    ? s.replyTargets.flatMap((raw) => {
      const value = asRecord(raw);
      return value && typeof value.boxId === 'number' && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint)
        && typeof value.evidenceHash === 'string' && /^[a-f0-9]{64}$/.test(value.evidenceHash) && typeof value.author === 'string'
        ? [{
          boxId: value.boxId,
          fingerprint: value.fingerprint,
          evidenceHash: value.evidenceHash,
          author: value.author,
          authorRef: typeof value.authorRef === 'string' ? value.authorRef : '',
          context: typeof value.context === 'string' ? value.context : '',
          timestamp: typeof value.timestamp === 'string' ? value.timestamp : '',
          needsExpand: value.needsExpand === true,
        }]
        : [];
    })
    : undefined;
  return {
    url: s.url,
    title: s.title,
    header: typeof s.header === 'string' ? s.header : '',
    content: s.content,
    footer: typeof s.footer === 'string' ? s.footer : '',
    video: asVideo(s.video),
    ...(elements ? { elements } : {}),
    current: current && typeof current.url === 'string' ? {
      url: current.url,
      title: typeof current.title === 'string' ? current.title : '',
      ...(typeof current.itemId === 'string' ? { itemId: current.itemId } : {}),
      ...(typeof current.authorRef === 'string' ? { authorRef: current.authorRef } : {}),
      ...(typeof current.authorLabel === 'string' ? { authorLabel: current.authorLabel } : {}),
      ...(typeof current.contentSnippet === 'string' ? { contentSnippet: current.contentSnippet } : {}),
      ...(typeof current.containerIdentity === 'string' ? { containerIdentity: current.containerIdentity } : {}),
      ...(typeof current.playing === 'boolean' ? { playing: current.playing } : {}),
      ...(typeof current.observedAt === 'number' && Number.isFinite(current.observedAt) ? { observedAt: current.observedAt } : {}),
    } : null,
    account: account && typeof account.ref === 'string' && typeof account.label === 'string'
      ? { ref: account.ref, label: account.label }
      : null,
    ...(timestamps ? { timestamps } : {}),
    ...(fileInputs ? { fileInputs } : {}),
    ...(statusMessages ? { statusMessages } : {}),
    ...(mediaTargets ? { mediaTargets } : {}),
    ...(replyTargets ? { replyTargets } : {}),
    ...(typeof s.snapshotId === 'string' ? { snapshotId: s.snapshotId } : {}),
  };
};

export const asElement = (value: unknown): AgentElement | null => {
  const e = asRecord(value);
  if (!e || typeof e.id !== 'number') return null;
  const text = (key: string) => (typeof e[key] === 'string' ? e[key] as string : '');
  return {
    id: e.id,
    tag: text('tag'),
    text: text('text'),
    label: text('label'),
    type: text('type'),
    placeholder: text('placeholder'),
    aria: text('aria'),
    title: text('title'),
    role: text('role'),
    dataE2e: text('dataE2e'),
    ...(typeof e.pressed === 'boolean' ? { pressed: e.pressed } : {}),
    ...(typeof e.editable === 'boolean' ? { editable: e.editable } : {}),
    href: text('href'),
    disabled: e.disabled === true,
    visible: e.visible !== false,
    filePicker: e.filePicker === true,
    ...(typeof e.snapshotId === 'string' ? { snapshotId: e.snapshotId } : {}),
  };
};

export const PRESS_KEYS = new Set(['Enter', 'Escape', 'Tab', 'Space', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown']);

/** A label without counts and case: a like count ticks up without the element becoming a different one. */
export const normalLabel = (value: string): string => value.toLowerCase().replace(/\d+/g, '').replace(/\s+/g, ' ').trim();

/** The answer, or `dismissed` when the call is interrupted while the person is deciding. */
export function askUnlessAborted(answer: Promise<ApprovalAnswer>, signal?: AbortSignal): Promise<ApprovalAnswer> {
  if (!signal) return answer;
  if (signal.aborted) return Promise.resolve('dismissed');
  return new Promise((resolve) => {
    const stop = () => resolve('dismissed');
    signal.addEventListener('abort', stop, { once: true });
    const settle = (value: ApprovalAnswer) => { signal.removeEventListener('abort', stop); resolve(value); };
    answer.then(settle, () => settle('dismissed'));
  });
}

/** Public http(s) only: not this machine, the local network or the Core's own console. IPv6 literals are refused. */
export const PUBLIC = /^(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
export const httpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '0.0.0.0' || host.startsWith('[')) return false;
    // public sites are named: a single label is an intranet name, and an IP literal is not needed
    if (!host.includes('.') || /^[0-9.]+$/.test(host)) return false;
    if (['localhost', 'local', 'internal', 'lan', 'home'].some((name) => host === name || host.endsWith(`.${name}`))) return false;
    return !PUBLIC.test(host);
  } catch { return false; }
};

export const isChatGPTPage = (value: string): boolean => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'chatgpt.com' || host.endsWith('.chatgpt.com') || host === 'chat.openai.com');
  } catch { return false; }
};

export const isGeminiPage = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'gemini.google.com';
  } catch { return false; }
};

export const isGoogleFlowPage = (value: string): boolean => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return false;
    if (host === 'flow.google.com') return true;
    return host === 'labs.google' && /^\/fx\/(?:[a-z-]+\/)?tools\/flow(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
};

export const isDouyinPage = (value: string): boolean => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && ['douyin.com', 'www.douyin.com', 'creator.douyin.com'].includes(host);
  } catch { return false; }
};

export const isDouyinCreatorPage = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'creator.douyin.com';
  } catch { return false; }
};

/** True when the URL is a sign-in, OAuth, SSO, or verification page where user login may be in progress. */
export const isLoginOrAuthPage = (value: string): boolean => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (
      host === 'accounts.google.com'
      || /(?:^|\.)(?:login|signin|passport|sso|oauth|auth)\./i.test(host)
    ) {
      return true;
    }
    return /(?:^|\/)(?:login|log-in|signin|sign-in|oauth2?|passport|sso|captcha|verify-human|checkpoint)(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
};

/** Normalized public hostname for open-web exploration breaker & quota tracking, or null for non-public URLs. */
export const publicHostOf = (value: string): string | null => {
  if (!httpUrl(value)) return null;
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
    return host || null;
  } catch { return null; }
};

/** Matches an allowlisted autonomous-exploration platform site domain, or null (strictly excludes QQ). */
export const matchAutonomousExploreSite = (value: string): string | null => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    if (['douyin.com', 'www.douyin.com', 'creator.douyin.com'].includes(host)) return 'douyin.com';
    for (const site of AUTONOMOUS_INTERACT_ALLOWED_SITES) {
      if (site === 'douyin.com') continue;
      if (host === site || host.endsWith(`.${site}`)) return site;
    }
    return null;
  } catch { return null; }
};

export const douyinVideoIdentity = (page: PageState | null, now = Date.now()): DouyinVideoIdentity | null => {
  const current = page?.current;
  if (!page?.snapshotId || !current || !current.itemId
    || !current.contentSnippet || !current.containerIdentity || typeof current.playing !== 'boolean'
    || typeof current.observedAt !== 'number' || current.observedAt > now || now - current.observedAt > 30_000) return null;
  try {
    const pageUrl = new URL(page.url);
    const videoUrl = new URL(current.url);
    const pathItemId = videoUrl.pathname.match(/\/video\/([^/]+)/)?.[1] ?? videoUrl.searchParams.get('item_id') ?? '';
    if (pageUrl.origin !== videoUrl.origin || current.itemId !== pathItemId) return null;
  } catch { return null; }
  return {
    pageUrl: page.url,
    sessionSnapshot: page.snapshotId,
    videoUrl: current.url,
    itemId: current.itemId,
    authorRef: current.authorRef ?? '',
    authorLabel: current.authorLabel ?? '',
    contentSnippet: current.contentSnippet,
    containerIdentity: current.containerIdentity,
    playing: current.playing,
    observedAt: current.observedAt,
  };
};

export interface VerifiedCreatorDouyinPublishRequest {
  taskId: string;
  releaseTicketId: string;
  contentHash: string;
  expectedAccount: string;
  title: string;
  body: string;
  tags: string[];
  images: string[];
  /** Publishing format on Douyin: `images` (default) or `video` (narrated MP4). */
  mediaMode?: 'images' | 'video';
  /** Narrated video MP4 path when `mediaMode === 'video'`. */
  videoPath?: string;
  music?: string;
  aiDisclosure?: boolean;
  fallbackSaveDraftOnAbort?: boolean;
  signal?: AbortSignal;
}

export interface VerifiedCreatorDouyinPublishResult {
  ok: boolean;
  stage?: 'PRE_PUBLISH_ABORT' | 'POST_SUBMIT_UNKNOWN';
  status?: 'PUBLISHED' | 'UNDER_REVIEW' | 'FAILED' | 'UNKNOWN';
  postId?: string;
  postUrl?: string;
  reviewStatus?: string;
  account?: unknown;
  music?: unknown;
  draftSaved?: boolean;
  error?: string;
}

export interface CreativeCanvasRenderRequest {
  html: string;
  outputPath: string;
  width?: number;
  height?: number;
  cssVars?: string;
  paperGrain?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CreativeCanvasRenderResult {
  ok: boolean;
  outputPath?: string;
  width?: number;
  height?: number;
  bytes?: number;
  error?: string;
}



export interface BrowserWorldOptions {
  bridge: BrowserTransport;
  /** The live `companion.selfTime` settings. */
  selfTime: () => SelfTimeConfig;
  modelLanguage: () => ModelLanguage;
  /** The app language, for the confirmation the person reads; Chinese when absent. */
  language?: () => Language;
  /** The deployment's time zone, for event timestamps. */
  timezone: string;
  /** Decides what may write to a site; the app hands in Core's one gate. Without it the gate reads `selfTime`. */
  gate?: ActionGate;
  /**
   * Asks the person to confirm one public write, in the pet's bubble. Absent: a public write cannot
   * be confirmed and is not sent.
   */
  ask?: (question: string, choices: [yes: string, no: string]) => Promise<ApprovalAnswer>;
  /** The file of unresolved public writes; absent: the records live only in memory. */
  journalFile?: string;
  /** Durable duplicate guard for completed comment replies. */
  replyJournalFile?: string;
  /** Durable transaction log for scoped image and media actions. */
  taskJournalFile?: string;
  /** Durable Rev31 Growth experience log for web image & Douyin operation outcomes. */
  experienceLogFile?: string;
  /** Core's shared receipt ledger. */
  taskJournal?: BrowserTaskActionJournal;
  /** Companion workspace directory for `douyin-ops/<taskId>/post_task.json`. */
  workspaceDir?: string;
  /** Video/image media directory for syncing finalized assets. */
  mediaDir?: string;
  /** Optional extra canonical root directories allowed for Gemini `referenceImages`. */
  allowedReferenceRoots?: readonly string[];
  /** Optional poll interval override (ms) for `browser_gemini_image_status(waitSeconds)`; defaults to 5000ms. */
  geminiStatusPollIntervalMs?: number;
  /** Transcribes one finished 16 kHz mono utterance from the page's audio; absent when speech recognition is unavailable. */
  transcribe?: (pcm: Int16Array) => Promise<{ text: string; error?: string | null }>;
  /** A browsing session ended (closed, timed out or out of calls); Coo's next heartbeat starts from now. */
  onSessionEnd?: () => void;
  /** Optional check indicating an unfinished creator-ops task is active so the browser auto-extends instead of closing mid-task. */
  hasActiveCreatorTask?: () => boolean;
  /** Optional capability gate for the 3 ChatGPT web image tools (default false). */
  chatgptImageEnabled?: () => boolean;
  /** Optional capability gate for the 4 Google Flow web image/video tools (default false). */
  googleFlowEnabled?: () => boolean;
  /** Optional read-only Growth ingest callback for `browser_douyin_study`. */
  onDouyinLearning?: (input: DouyinBrowseLearningInput) => DouyinBrowseLearningResult | null | Promise<DouyinBrowseLearningResult | null>;
  /** Optional read-only video transcript extractor (`douyin-open-cli`) for `browser_douyin_study`. */
  extractDouyinVideoText?: (videoUrl: string) => Promise<{ ok: boolean; text?: string; title?: string; error?: string }>;
  /** Optional pre-task skill playbooks hint supplier for `browser` domain. */
  getSkillPlaybooksHint?: () => string | null;
}

export type ApprovalAnswer = 'yes' | 'always' | 'no' | 'dismissed' | 'timeout' | 'unavailable';

export async function approveBrowserAction(
  w: BrowserWorldRuntime,
    impact: Extract<Impact, 'platform-write' | 'image-generation' | 'image-saving' | 'media-upload' | 'media-download'>,
    taskText: string,
    page: PageState,
    formId: string,
    control: string,
    details: string,
    ctx: ToolCallContext,
    scope: {
      accountRef?: string;
      files?: Array<{ path: string; digest: string; bytes: number; mime: string }>;
      initialEvidence?: ActionReceiptEvidence[];
      dedupeKey?: string;
      actionLabel?: string;
      durableRuleId?: string;
      taskId?: string;
      payloadDigest?: string;
      commentFingerprint?: string;
      risk?: ActionRisk;
      intent?: BrowserTaskIntent;
    } = {},
  ): Promise<BrowserActionApproval> {
    if (!w.ensureTaskJournal() || !w.taskJournal) return { approved: false, reason: 'unavailable' };
    const url = page.url;
    const target: BrowserTargetEvidence = {
      surface: 'browser',
      instanceId: w.instanceId,
      origin: originOf(url),
      url,
      accountRef: scope.accountRef ?? page.account?.ref ?? w.instanceId,
      snapshotId: page.snapshotId ?? '',
      formId,
      control,
    };
    const text = coreText(w.opts.language?.() ?? 'zh').browserAction;
    const taskId = scope.taskId ?? (ctx.callId ? `${ctx.role}:${ctx.callId}` : `${ctx.role}:${ctx.round ?? 'direct'}:${randomUUID()}`);
    const files = scope.files ?? [];
    const payloadDigest = scope.payloadDigest ?? hashContent(taskText);
    const risk = scope.risk ?? defaultActionRisk(impact);
    const intent: BrowserTaskIntent = scope.intent ?? impact;
    const duplicateKey = browserDuplicateKey(intent, target, payloadDigest, scope.dedupeKey, files);
    if (w.taskJournal.hasUnresolved(duplicateKey)) return { approved: false, reason: 'unknown' };
    let action: ReturnType<BrowserTaskActionJournal['begin']>;
    try {
      action = w.taskJournal.begin({
        taskId,
        intent,
        action: `${impact}:${control}`,
        target,
        payloadDigest,
        files,
        ...(scope.initialEvidence?.length ? { evidence: scope.initialEvidence } : {}),
        ...(scope.commentFingerprint ? { commentFingerprint: scope.commentFingerprint } : {}),
        risk,
        duplicateKey,
      });
      w.taskJournal.awaitingApproval(action.id);
    } catch (err) {
      console.warn('[browser] approveBrowserAction journal begin/awaitingApproval failed:', err);
      return { approved: false, reason: 'unavailable' };
    }
    const finishCancelled = () => w.taskJournal?.finish(action.id, 'cancelled');
    let grant;
    let answer: ApprovalAnswer | null = null;
    try {
      grant = await w.gate.requestTaskGrant({
        taskId,
        taskText,
        risk,
        target,
        actions: [impact],
        ...(scope.files ? { files: scope.files } : {}),
        expiresInMs: 30_000,
        maxSteps: 1,
        ...(scope.durableRuleId ? { policyRuleId: scope.durableRuleId } : {}),
      }, async () => {
        if (scope.durableRuleId) return { approved: true, channel: 'durable-rule' as const, ruleId: scope.durableRuleId };
        if (!w.opts.ask) {
          answer = 'unavailable';
          return false;
        }
        answer = await askUnlessAborted(
          w.opts.ask(text.question(scope.actionLabel ?? text[impact === 'platform-write' ? 'platformWrite' : impact === 'image-generation' ? 'imageGeneration' : impact === 'image-saving' ? 'imageSaving' : impact === 'media-download' ? 'mediaDownload' : 'mediaUpload'], `${page.title} (${target.origin})`, details), [text.yes, text.no]),
          ctx.signal,
        );
        return answer === 'yes';
      });
    } catch {
      finishCancelled();
      return { approved: false, reason: 'not-approved' };
    }
    if (!grant || !target.origin || !target.snapshotId) {
      finishCancelled();
      const reason = answer && answer !== 'yes' && answer !== 'no' ? 'not-answered' : 'not-approved';
      return { approved: false, reason };
    }

    // Interactive approvals wait for the human, so re-read to ensure the page did not change underneath.
    // Instantaneous Douyin autonomous browse durable rules run in the same tick right after `element` verification,
    // so skipping a destructive full `read` avoids renumbering `selectorMap` on live feeds before the click fires.
    const skipInstantRescan = scope.durableRuleId === 'browser-douyin-autonomous-interact-enabled'
      || scope.durableRuleId === 'browser-site-autonomous-interact-enabled'
      || scope.durableRuleId === 'browser-open-web-autonomous-interact-enabled';
    if (!skipInstantRescan) {
      const current = asState(await w.call('read', {}, ctx.signal));
      if (!current || current.snapshotId !== target.snapshotId || current.url !== target.url
        || (current.account?.ref ?? w.instanceId) !== target.accountRef) {
        finishCancelled();
        return { approved: false, reason: 'changed' };
      }
    }
    const step: StepRequest = { action: impact, target, expectedChange: taskText, ...(scope.files ? { files: scope.files } : {}) };
    const ticket = w.gate.issueStepTicket(grant.id, step);
    w.taskJournal.acting(action.id, grant.digest, grant.approvedAt, grant.expiresAt);
    if (!ticket || !w.gate.consumeStepTicket(ticket.id, step)) {
      finishCancelled();
      return { approved: false, reason: 'changed' };
    }
    return {
      approved: true,
      authorization: { journalId: action.id, grantDigest: grant.digest, approvedAt: grant.approvedAt, expiresAt: grant.expiresAt },
    };
  }
