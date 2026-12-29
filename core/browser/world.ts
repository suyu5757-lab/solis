/**
 * Coo's own browser as a World — Slim Lifecycle, Gate & Dispatcher (Step 2.4).
 * Tool handlers live in `core/browser/handlers/{general,gemini,chatgpt,douyin}.ts`.
 */
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { OperationExperienceLog } from '../growth/operation-experience.ts';
import { DouyinOpsStore } from './douyin-ops.ts';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptValue, WorldEnvPromptVars, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { nowIso } from 'cortico/core/util.ts';
import type { ModelLanguage } from '../language.ts';
import { ActionGate, type Impact } from '../action-gate.ts';
import { MAX_AUTONOMOUS_WRITES_PER_SESSION } from '../proactive/exploration-config.ts';
import { ActionJournal, ReplyJournal, type PublicAction } from './actions.ts';
import { BrowserTaskActionJournal } from './task-actions.ts';
import { CONTENT_MAX, SESSION_MAX_CALLS, type SelfTimeConfig } from './config.ts';
import { BROWSER_TEXT, type AgentElement, type BrowserText, type PageState } from './model-text.ts';
import { BROWSER_TOOL_DECLS } from './tools.ts';
import {
  asState,
  approveBrowserAction as runApproveBrowserAction,
  type BrowserWorldOptions,
  type CreativeCanvasRenderRequest,
  type CreativeCanvasRenderResult,
  type VerifiedCreatorDouyinPublishRequest,
  type VerifiedCreatorDouyinPublishResult,
  isDouyinCreatorPage,
  isGeminiPage,
  isGoogleFlowPage,
  isLoginOrAuthPage,
  normalLabel,
  type BrowserActionApproval,
  type ChatGPTImageTask,
  type SharePanelEvidence,
  type Shot,
  type VisualCapture,
} from './handlers/shared.ts';
import {
  back,
  click,
  close,
  downloadMedia,
  executeDelegatedWebLookup as generalDelegatedWebLookup,
  find,
  hover,
  open,
  play,
  press,
  read,
  screenshot,
  scroll,
  search,
  share,
  text,
  type,
  watch,
} from './handlers/general.ts';
import {
  chatGPTImageStatus,
  executeDelegatedWebImageGeneration as chatgptDelegatedWebImageGeneration,
  generateChatGPTImage,
  markChatGPTImageTasksUnknown,
  saveChatGPTImage,
} from './handlers/chatgpt.ts';
import {
  generateGeminiImage,
  geminiImageStatus,
  imageWorkspace,
  renderCreativeCanvas as geminiRenderCreativeCanvas,
  saveGeminiImage,
  switchGeminiAccount,
} from './handlers/gemini.ts';
import {
  flowTaskStatus,
  generateFlowMedia,
  saveFlowMedia,
  switchFlowAccount,
} from './handlers/flow.ts';
import {
  douyinOps,
  douyinPreparePost,
  douyinStudy,
  douyinTask,
  executeVerifiedCreatorDouyinPublish as douyinVerifiedCreatorPublish,
  uploadMedia,
} from './handlers/douyin.ts';


export const BROWSER_WORLD_ID = 'browser';

/** Grace window (ms) after explicit foreground user browser interaction before autonomous exploration may reuse the window. */
export const BROWSER_FOREGROUND_INTERACTION_GRACE_MS = 5 * 60_000;

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};

export type {
  ApprovalAnswer,
  BrowserWorldOptions,
  CreativeCanvasRenderRequest,
  CreativeCanvasRenderResult,
  VerifiedCreatorDouyinPublishRequest,
  VerifiedCreatorDouyinPublishResult,
} from './handlers/shared.ts';

export class BrowserWorld implements World {
  readonly id = BROWSER_WORLD_ID;
  readonly instanceId = randomUUID();
  host: WorldHost | null = null;
  unsubscribe: (() => void) | null = null;
  /** Epoch ms the current browsing session started; null when there is none. */
  started: number | null = null;
  /** Epoch ms when the current browsing session expires (auto-extended while image/creator tasks run). */
  sessionDeadline = 0;
  /** True while `browser_gemini_image_status` is actively polling. */
  imagePollingActive = false;
  /** The session's time or call budget ran out; only a new open starts another. */
  ended = false;
  calls = 0;
  timer: NodeJS.Timeout | null = null;
  /** The World is stopping: do not re-arm a heartbeat for a session that ends now. */
  stopping = false;
  /** What each element number meant when the model last saw the page; a changed entry means it was renumbered. */
  shown = new Map<number, string>();
  /** The page those numbers belong to; another address drops them. */
  shownUrl = '';
  shownSnapshotId = '';
  /** The last page shown to the model: what a confirmation names as its target. */
  lastState: PageState | null = null;
  /** The only screenshot coordinate mapping that may authorize one visual click. */
  lastVisualCapture: VisualCapture | null = null;
  /** The share options returned by browser_share, scoped to their page snapshot. */
  sharePanel: SharePanelEvidence | null = null;
  /** The unresolved public writes; a resolved one leaves the file as soon as it is written. */
  actions: PublicAction[] = [];
  journal: ActionJournal | null = null;
  replyJournal: ReplyJournal | null = null;
  taskJournal: BrowserTaskActionJournal | null = null;
  experienceLog: OperationExperienceLog | null = null;

  douyinOpsStore: DouyinOpsStore | null = null;

  ensureExperienceLog(): OperationExperienceLog | null {
    if (this.experienceLog) return this.experienceLog;
    const explicit = this.opts.experienceLogFile;
    const anchor = this.opts.taskJournalFile ?? this.opts.journalFile;
    const file = explicit || (anchor ? join(dirname(anchor), 'growth', 'operation-experiences.jsonl') : '');
    if (!file) return null;
    this.experienceLog = new OperationExperienceLog(file);
    return this.experienceLog;
  }

  ensureDouyinOpsStore(): DouyinOpsStore | null {
    if (this.douyinOpsStore) return this.douyinOpsStore;
    const explicit = this.opts.workspaceDir;
    const anchor = this.opts.taskJournalFile ?? this.opts.journalFile;
    const dir = explicit || (anchor ? join(dirname(dirname(anchor)), 'workspace') : '');
    if (!dir) return null;
    this.douyinOpsStore = new DouyinOpsStore(dir);
    return this.douyinOpsStore;
  }
  /** Only digests and Browser-confirmed task states are retained in Core memory. */
  readonly chatGPTImageTasks = new Map<string, ChatGPTImageTask>();
  /** Idempotent save cache keyed by Gemini `taskId` so repeated saves return the existing file. */
  readonly savedGeminiByTask = new Map<string, { file: string; path: string; bytes: number; imageWidth: number; imageHeight: number; taskSlug: string; final: boolean }>();
  /** Tracks whether Browser SOP has been delivered on demand during the current Flow session. */
  flowSopDelivered = false;
  /** SHA-256 digests of uploaded references and saved stepA base images that must never be saved as final outputs. */
  readonly flowBlockedDigests = new Set<string>();
  /** Per-task reference/step metadata for Flow policy-block tracking and blind-save guards. */
  readonly flowTaskMeta = new Map<string, { referenceImages: string[]; baseImagePath: string; recipeStep: string; digests: string[] }>();
  /** Most recent Flow policy_blocked occurrence in this session. */
  lastFlowPolicyBlocked: { taskId: string; at: number; reason: string; referenceImages: string[]; baseImagePath: string; digests: string[] } | null = null;
  /** Tracks consecutive unknown status polls per taskId to stop Flow/Gemini taskId confusion loops. */
  readonly unknownGeminiStatusPolls = new Map<string, number>();
  /** Maps Gemini taskId -> taskSlug for per-task unstable failure circuit-breaking. */
  readonly geminiTaskSlugByTaskId = new Map<string, string>();
  /** Counts consecutive Gemini unstable failures (text refusal / timeout) per taskSlug. */
  readonly geminiTaskUnstableFailures = new Map<string, number>();
  /** Tasks with Gemini unstable circuit-breaker open (fail-fast for 10 minutes). */
  readonly geminiCircuitOpenTasks = new Map<string, { openedAt: number; reason: string }>();
  /** Session-level Douyin write circuit-breaker (trips on risk-control/captcha or >= 3 consecutive write failures within 10 min). */
  douyinWriteBreaker: { trippedAt: number; reason: string } | null = null;
  /** Timestamps of consecutive Douyin write failures within the rolling 10-minute window. */
  douyinWriteFailureTimestamps: number[] = [];
  /** Per-site session write circuit-breakers for multi-platform autonomous exploration. */
  readonly siteWriteBreakers = new Map<string, { trippedAt: number; reason: string }>();
  /** Per-site consecutive write failure timestamps within the rolling 10-minute window. */
  readonly siteWriteFailureTimestamps = new Map<string, number[]>();
  /** Active heartbeat-triggered autonomous exploration session guardrails (mute & write quota). */
  autonomousExploreSession: {
    active: boolean;
    mode: 'platforms' | 'open_web' | 'unified';
    startedAt: number;
    expiresAt: number;
    muteAudio: boolean;
    allowSocialInteract: boolean;
    maxWritesPerSession: number;
    writesUsed: number;
  } | null = null;
  chatGPTImageSubmitting = false;
  /** Single-flight mutex for scoped external delegated tasks (e.g. WeChat group web lookup / image gen). */
  delegatedTaskBusy = false;
  /** One public write at a time: a second Enter while the first awaits an answer is refused. */
  publishing = false;
  /** Number of browser tool invocations currently executing in flight. */
  activeToolCalls = 0;
  /** Epoch ms of the most recent explicit foreground (non-autonomous) browser interaction while the window is open. */
  lastForegroundInteractionAt = 0;
  /** What Coo last typed, so a send control knows which text it would publish. */
  lastTyped: { index: number; text: string; label: string } | null = null;
  journalUnavailable = false;
  replyJournalUnavailable = true;

  constructor(readonly opts: BrowserWorldOptions) {}

  get t(): BrowserText {
    return BROWSER_TEXT[this.opts.modelLanguage()];
  }

  get self(): SelfTimeConfig {
    return this.opts.selfTime();
  }

  fallbackGate: ActionGate | null = null;

  ensureTaskJournal(): boolean {
    if (this.taskJournal) return true;
    if (this.opts.taskJournal) {
      this.taskJournal = this.opts.taskJournal;
      return true;
    }
    if (!this.opts.taskJournalFile) return false;
    try {
      this.taskJournal = new BrowserTaskActionJournal(this.opts.taskJournalFile);
      return true;
    } catch (err) {
      console.warn('[browser] ensureTaskJournal failed:', err);
      return false;
    }
  }

  /** Core's gate when the app lent one; otherwise a gate reading this World's own settings. */
  get gate(): ActionGate {
    return this.opts.gate ?? (this.fallbackGate ??= new ActionGate({
      platformWrites: () => this.self.actions,
      imageGeneration: () => this.self.imageGeneration,
      imageSaving: () => this.self.imageSaving,
      mediaUpload: () => this.self.mediaUpload,
      mediaDownload: () => this.self.mediaDownload,
      computerInput: () => true,
      desktopTargetAllowed: () => false,
    }));
  }

  /** Whether an action of this weight may run now. */
  allowed(impact: Impact, tool: string, target?: string): boolean {
    return this.gate.check({ surface: 'browser', tool, impact, ...(target ? { target } : {}) }).allow;
  }

  /** Starts tracking a heartbeat-triggered autonomous web exploration session (enforces mode, mute, write cap & TTL). */
  beginAutonomousExploreSession(opts: {
    mode?: 'platforms' | 'open_web' | 'unified';
    muteAudio?: boolean;
    maxWritesPerSession?: number;
    allowSocialInteract?: boolean;
    maxMinutesPerSession?: number;
    ttlMs?: number;
  } = {}): void {
    const maxWrites = typeof opts.maxWritesPerSession === 'number' && Number.isFinite(opts.maxWritesPerSession)
      ? Math.max(0, Math.min(MAX_AUTONOMOUS_WRITES_PER_SESSION, Math.round(opts.maxWritesPerSession)))
      : 3;
    const now = Date.now();
    const defaultTtlMs = (typeof opts.maxMinutesPerSession === 'number' && Number.isFinite(opts.maxMinutesPerSession)
      ? Math.max(3, Math.min(90, Math.round(opts.maxMinutesPerSession) + 5))
      : 35) * 60_000;
    const ttlMs = typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs)
      ? Math.max(1, Math.round(opts.ttlMs))
      : defaultTtlMs;
    this.autonomousExploreSession = {
      active: true,
      mode: opts.mode === 'open_web' || opts.mode === 'unified' ? opts.mode : 'platforms',
      startedAt: now,
      expiresAt: now + ttlMs,
      muteAudio: opts.muteAudio !== false,
      allowSocialInteract: opts.allowSocialInteract === true,
      maxWritesPerSession: maxWrites,
      writesUsed: 0,
    };
  }

  /** Clears autonomous exploration session state (called automatically on session close, expiry, or unrelated user turn). */
  endAutonomousExploreSession(): void {
    this.autonomousExploreSession = null;
  }

  private activeAutonomousExploreSession() {
    const session = this.autonomousExploreSession;
    if (!session?.active) return null;
    if (Date.now() > session.expiresAt) {
      this.autonomousExploreSession = null;
      return null;
    }
    return session;
  }

  /** Whether any autonomous exploration session is currently active (and not expired). */
  isAutonomousExploreActive(): boolean {
    return this.activeAutonomousExploreSession() !== null;
  }

  /** Whether the active autonomous exploration session is in open-web free exploration mode. */
  isOpenWebExploreActive(): boolean {
    const session = this.activeAutonomousExploreSession();
    return session !== null && (session.mode === 'open_web' || session.mode === 'unified');
  }

  /** Whether the current browser session must force muted audio for autonomous exploration. */
  isAutonomousExploreMuted(): boolean {
    const session = this.activeAutonomousExploreSession();
    return session !== null && session.muteAudio === true;
  }

  /** Remaining write budget for an active autonomous exploration session, or null outside autonomous sessions. */
  remainingAutonomousWrites(): number | null {
    const session = this.activeAutonomousExploreSession();
    if (!session) return null;
    if (!session.allowSocialInteract) return 0;
    return Math.max(0, session.maxWritesPerSession - session.writesUsed);
  }

  /** Whether autonomous social writes are still within the active session budget (always true outside autonomous sessions). */
  isAutonomousExploreWriteAllowed(): boolean {
    const remaining = this.remainingAutonomousWrites();
    return remaining === null || remaining > 0;
  }

  /** Consumes one write slot from the active autonomous exploration session budget. */
  consumeAutonomousWriteQuota(): void {
    const session = this.activeAutonomousExploreSession();
    if (session) {
      session.writesUsed += 1;
    }
  }

  /** Returns the active per-site write circuit-breaker state, or null when clear. */
  getSiteWriteBreaker(site: string): { trippedAt: number; reason: string } | null {
    const key = site.trim().toLowerCase();
    if (key === 'douyin.com') return this.douyinWriteBreaker ?? this.siteWriteBreakers.get(key) ?? null;
    return this.siteWriteBreakers.get(key) ?? null;
  }

  /** Trips the per-site write circuit-breaker; read-only browsing remains available. */
  tripSiteWriteBreaker(site: string, reason: string): void {
    const key = site.trim().toLowerCase();
    const state = { trippedAt: Date.now(), reason: reason.trim() || 'risk_control' };
    if (!this.siteWriteBreakers.has(key)) this.siteWriteBreakers.set(key, state);
    if (key === 'douyin.com' && !this.douyinWriteBreaker) this.douyinWriteBreaker = state;
  }

  /** Resets consecutive write failure counter for a site after a confirmed write. */
  recordSiteWriteSuccess(site: string): void {
    const key = site.trim().toLowerCase();
    this.siteWriteFailureTimestamps.set(key, []);
    if (key === 'douyin.com') this.douyinWriteFailureTimestamps = [];
  }

  /** Records a site write failure; trips the site breaker at >= 3 consecutive failures within 10 minutes. */
  recordSiteWriteFailure(site: string, reason: string, nowMs = Date.now()): boolean {
    const key = site.trim().toLowerCase();
    const cutoff = nowMs - 10 * 60_000;
    const prev = key === 'douyin.com' ? this.douyinWriteFailureTimestamps : (this.siteWriteFailureTimestamps.get(key) ?? []);
    const next = [...prev.filter((ts) => ts >= cutoff), nowMs];
    this.siteWriteFailureTimestamps.set(key, next);
    if (key === 'douyin.com') this.douyinWriteFailureTimestamps = next;
    if (next.length >= 3) {
      this.tripSiteWriteBreaker(key, `consecutive_write_failures (${next.length}): ${reason}`);
      return true;
    }
    return false;
  }

  /** Returns the active Douyin session write circuit-breaker state, or null when clear. */
  isDouyinWriteBreakerTripped(): { trippedAt: number; reason: string } | null {
    return this.getSiteWriteBreaker('douyin.com');
  }

  /** Trips the session-level Douyin write circuit-breaker; read-only browsing stays available. */
  tripDouyinWriteBreaker(reason: string): void {
    this.tripSiteWriteBreaker('douyin.com', reason);
  }

  /** Resets consecutive Douyin write failure counter after a confirmed write. */
  recordDouyinWriteSuccess(): void {
    this.recordSiteWriteSuccess('douyin.com');
  }

  /** Records a Douyin write failure; trips the session breaker at >= 3 consecutive failures within 10 minutes. */
  recordDouyinWriteFailure(reason: string, nowMs = Date.now()): boolean {
    return this.recordSiteWriteFailure('douyin.com', reason, nowMs);
  }


  approveBrowserAction(
    impact: Extract<Impact, 'platform-write' | 'image-generation' | 'image-saving' | 'media-upload' | 'media-download'>,
    taskText: string,
    page: PageState,
    formId: string,
    control: string,
    details: string,
    ctx: ToolCallContext,
    scope: Parameters<typeof runApproveBrowserAction>[8] = {},
  ): Promise<BrowserActionApproval> {
    return runApproveBrowserAction(this, impact, taskText, page, formId, control, details, ctx, scope);
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.journal = this.opts.journalFile ? new ActionJournal(this.opts.journalFile) : null;
    this.replyJournal = this.opts.replyJournalFile ? new ReplyJournal(this.opts.replyJournalFile) : null;
    try {
      this.actions = this.journal?.load() ?? [];
      this.journalUnavailable = !this.journal;
    } catch (err) {
      console.warn('[browser] ActionJournal.load failed:', err);
      this.actions = [];
      this.journalUnavailable = true;
    }
    try {
      this.replyJournal?.load();
      this.replyJournalUnavailable = !this.replyJournal;
    } catch {
      this.replyJournalUnavailable = true;
    }
    this.unsubscribe = this.opts.bridge.onEvent((event) => {
      if (event === 'closed') void this.windowClosed();
    });
    this.ensureTaskJournal();
    this.taskJournal?.recoverInterrupted();
    const recentCutoffMs = Date.now() - 24 * 60 * 60_000;
    const interruptedTaskActions = this.taskJournal?.listUnresolved().filter(
      (action) => action.phase === 'unknown'
        && action.target.surface === 'browser'
        && (action.updatedAt ?? action.createdAt ?? 0) >= recentCutoffMs,
    ).length ?? 0;
    await this.recover();
    if (interruptedTaskActions) {
      await this.host?.pushEvent({
        type: 'browser.unresolved',
        source: this.id,
        senderKey: 'browser.unresolved',
        ts: nowIso(this.opts.timezone),
        text: this.t.unresolved(interruptedTaskActions),
      }, { trigger: 'debounce' }).catch(() => undefined);
    }
    this.migrateLegacyActions();
  }

  migrateLegacyActions(): void {
    if (!this.actions.length) return;
    if (!this.journal || !this.taskJournal) {
      this.journalUnavailable = true;
      return;
    }
    try {
      for (const action of this.actions) this.taskJournal.importLegacy(action);
      this.journal.save([]);
      this.actions = [];
    } catch {
      this.journalUnavailable = true;
    }
  }

  /**
   * A record left in `acting` by a crash has an unknown result: no input is re-sent, and Coo is told
   * to check the page before trying again.
   */
  async recover(): Promise<void> {
    const stuck = this.actions.filter((action) => action.phase === 'acting' || action.phase === 'awaiting-approval' || action.phase === 'planned');
    if (!stuck.length) return;
    const now = Date.now();
    for (const action of stuck) {
      action.phase = 'unknown';
      action.outcome = 'unknown';
      action.note = 'the app stopped before the result was seen';
      action.updatedAt = now;
    }
    try { this.journal?.save(this.actions); } catch { /* the record stays in memory and in the event */ }
    await this.host?.pushEvent({
      type: 'browser.unresolved',
      source: this.id,
      senderKey: 'browser.unresolved',
      ts: nowIso(this.opts.timezone),
      text: this.t.unresolved(stuck.length),
    }, { trigger: 'debounce' }).catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    const open = this.started !== null;
    this.finish(false);
    if (open) await this.opts.bridge.call('close').catch(() => undefined);
    this.host = null;
    this.stopping = false;
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const open = this.started !== null && !this.ended;
    return {
      label: en ? 'Browser' : '浏览器',
      lamps: [{
        label: en ? 'Browser window' : '浏览器窗口',
        state: open ? 'online' : 'offline',
        hint: open ? (en ? 'Open; one browsing session is running.' : '开着,正在一段自己的时间里。') : (en ? 'Closed; opens when Coo does.' : '关着,她打开时才出现。'),
      }],
      panels: [{
        id: 'status',
        title: en ? 'Browser status' : '浏览器状态',
        getMethods: ['state'],
      }],
      invoke: async (panel, method) => {
        if (panel !== 'status' || method !== 'state') throw new Error(`no method ${panel}.${method}`);
        const st = this.self;
        const open = this.started !== null && !this.ended;
        return {
          open,
          url: this.currentPageUrl(),
          busy: open && this.isBusyWithActiveWork(),
          chatgptImageEnabled: this.isChatGPTImageEnabled(),
          googleFlowEnabled: this.isGoogleFlowEnabled(),
          flowPartitionMode: st.flowPartitionMode,
          permissions: {
            actions: st.actions,
            imageGeneration: st.imageGeneration,
            imageSaving: st.imageSaving,
            mediaUpload: st.mediaUpload,
            mediaDownload: st.mediaDownload,
            douyinDirectPublish: st.douyinDirectPublish,
            douyinAutonomousInteract: st.douyinAutonomousInteract,
          },
          geminiExcludedCount: st.geminiExcludedAccounts.length,
        };
      },
      promptDocs: [{
        key: 'worlds.browser.envPrompt',
        title: en ? 'Browser environment' : '浏览器环境',
        description: en ? 'Describes her own browser window, its tools and what it refuses.' : '描述她自己的浏览器窗口、工具和不能做的事。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
        vars: [
          { name: 'browser.session', description: en ? 'How long one stretch may last.' : '一段自己的时间有多长。' },
          { name: 'browser.actions', description: en ? 'What she may do besides look.' : '除了看,她还能做什么。' },
          { name: 'browser.audio', description: en ? 'Whether the window is muted.' : '窗口是否静音。' },
          { name: 'browser.imageRoute', description: en ? 'Primary web image generation route.' : '网页生图默认通道。' },
        ],
      }],
    };
  }

  promptValue(text: string): WorldEnvPromptValue {
    return {
      text,
      ...(text ? {
        sourceMapSpans: [{
          start: 0, end: text.length,
          digest: createHash('sha256').update(text, 'utf8').digest('hex'),
          origin: 'core-generated' as const,
        }],
      } : {}),
    };
  }

  isChatGPTImageEnabled(): boolean {
    return this.opts.chatgptImageEnabled ? this.opts.chatgptImageEnabled() : false;
  }

  isGoogleFlowEnabled(): boolean {
    return this.opts.googleFlowEnabled ? this.opts.googleFlowEnabled() : false;
  }

  envPromptVars(): WorldEnvPromptVars {
    const st = this.self;
    const en = this.opts.modelLanguage() === 'en';
    const chatgptOn = this.isChatGPTImageEnabled();
    const flowOn = this.isGoogleFlowEnabled();
    const permissions = en ? [
      st.actions ? 'social actions are enabled' : 'social actions are disabled',
      st.imageGeneration ? (chatgptOn ? 'web image generation (Gemini/ChatGPT) is enabled' : 'Gemini web image generation is enabled') : 'web image generation is disabled',
      ...(flowOn ? ['Google Flow image/video generation is enabled (primary channel for image generation, default image model: Nano Banana 3 with High thinking level; when one account runs out of quota/credits, rotate to another Pro account via browser_flow_switch_account first, and fall back to Gemini web browser_gemini_* ONLY after all Flow accounts are exhausted or Flow is unavailable)'] : []),
      st.imageSaving ? 'saving generated web images is enabled' : 'saving generated web images is disabled',
      st.mediaDownload ? 'one-time approved media downloads are enabled' : 'media downloads are disabled',
      st.mediaUpload ? 'placing eligible media into upload controls is enabled' : 'placing media into upload controls is disabled',
      st.douyinAutonomousInteract ? 'Douyin autonomous browsing interactions (like/favorite/follow/top-level comment on douyin.com) are enabled without per-action popups' : 'Douyin browsing interactions require confirmation',
    ] : [
      st.actions ? '常规互动已开启' : '常规互动已关闭',
      st.imageGeneration ? '网页生图已开启' : '网页生图已关闭',
      ...(flowOn ? ['Google Flow 生图/生视频已开启（优先用于生图，默认图片模型为 Nano Banana 3 且默认思考等级 High；单个账号额度用完时先调用 browser_flow_switch_account 切到其他 Pro 账号继续用 Flow，仅当全部 Flow 账号额度耗尽/冷却或 Flow 服务不可用时才回退至 Gemini 网页版 browser_gemini_*）'] : []),
      st.imageSaving ? '保存生成图片已开启' : '保存生成图片已关闭',
      st.mediaDownload ? '素材下载已开启' : '素材下载已关闭',
      st.mediaUpload ? '素材上传已开启' : '素材上传已关闭',
      st.douyinAutonomousInteract ? '抖音自主刷看互动已开启（douyin.com 点赞/收藏/关注/顶层评论免弹窗，仍受账本与风控熔断保护）' : '抖音互动需逐条确认',
    ];
    const imageRoute = en
      ? (flowOn
        ? 'Prefer Google Flow (`browser_flow_generate` with mediaType="image", default model="Nano Banana 3", thinkingLevel="High" -> `browser_flow_status` -> `browser_flow_save_media`). If one Flow account hits its quota/credits limit, rotate across all other Pro accounts via `browser_flow_switch_account` first; fall back to Gemini web (`browser_gemini_generate_image` -> `browser_gemini_image_status` -> `browser_save_gemini_image`) ONLY after all Flow accounts are exhausted/cooling down or Flow itself is unavailable.'
        : 'Default to `browser_gemini_generate_image` -> `browser_gemini_image_status` -> `browser_save_gemini_image` (use `browser_gemini_switch_account` on quota limits).')
      : (flowOn
        ? '优先用 Google Flow（`browser_flow_generate`(mediaType="image", 默认模型 "Nano Banana 3", thinkingLevel="High") → `browser_flow_status` → `browser_flow_save_media`）。单个 Flow 账号额度用完时，必须先用 `browser_flow_switch_account` 轮换到其他可用 Pro 账号继续在 Flow 出图，不要单号限额就直接退回 Gemini；仅当全部 Flow 账号均耗尽/冷却或 Flow 不可用时，才回退 Gemini 网页版（`browser_gemini_generate_image` → `browser_gemini_image_status` → `browser_save_gemini_image`）。'
        : '默认用 `browser_gemini_generate_image` → `browser_gemini_image_status` → `browser_save_gemini_image`（遇限额用 `browser_gemini_switch_account`）。');
    const playbooks = this.opts.getSkillPlaybooksHint?.()?.trim() ?? '';
    return {
      'browser.session': this.promptValue(st.sessionUnlimited
        ? (en ? 'has no time limit' : '不限时长')
        : (en ? `lasts at most ${st.sessionMinutes} minutes` : `最多 ${st.sessionMinutes} 分钟`)),
      'browser.actions': this.promptValue(permissions.join(en ? '; ' : '；')),
      'browser.audio': this.promptValue(st.sound ? (en ? 'sound on' : '有声音') : (en ? 'muted' : '静音')),
      'browser.imageRoute': this.promptValue(imageRoute),
      ...(playbooks ? { 'browser.playbooks': this.promptValue(playbooks) } : {}),
    };
  }

  tools(): ToolDef[] {
    const chatgptOn = this.isChatGPTImageEnabled();
    const flowOn = this.isGoogleFlowEnabled();
    const handlers: Record<string, ToolDef['handler']> = {
      browser_open: (args, ctx) => open(this, args, ctx),
      browser_search: (args, ctx) => search(this, args, ctx),
      browser_read: (_args, ctx) => read(this, ctx),
      browser_text: (_args, ctx) => text(this, ctx),
      browser_find: (args, ctx) => find(this, args, ctx),
      browser_click: (args, ctx) => click(this, args, ctx),
      browser_hover: (args, ctx) => hover(this, args, ctx),
      browser_share: (_args, ctx) => share(this, ctx),
      browser_type: (args, ctx) => type(this, args, ctx),
      browser_press: (args, ctx) => press(this, args, ctx),
      browser_scroll: (args, ctx) => scroll(this, args, ctx),
      browser_play: (args, ctx) => play(this, args, ctx),
      browser_watch: (args, ctx) => watch(this, args, ctx),
      browser_screenshot: (args, ctx) => screenshot(this, args, ctx),
      browser_chatgpt_generate_image: (args, ctx) => generateChatGPTImage(this, args, ctx),
      browser_chatgpt_image_status: (args, ctx) => chatGPTImageStatus(this, args, ctx),
      browser_save_chatgpt_image: (args, ctx) => saveChatGPTImage(this, args, ctx),
      browser_gemini_generate_image: (args, ctx) => generateGeminiImage(this, args, ctx),
      browser_gemini_image_status: (args, ctx) => geminiImageStatus(this, args, ctx),
      browser_gemini_switch_account: (args, ctx) => switchGeminiAccount(this, args, ctx),
      browser_save_gemini_image: (args, ctx) => saveGeminiImage(this, args, ctx),
      browser_flow_generate: (args, ctx) => generateFlowMedia(this, args, ctx),
      browser_flow_status: (args, ctx) => flowTaskStatus(this, args, ctx),
      browser_flow_save_media: (args, ctx) => saveFlowMedia(this, args, ctx),
      browser_flow_switch_account: (args, ctx) => switchFlowAccount(this, args, ctx),
      browser_image_workspace: (args, ctx) => imageWorkspace(this, args, ctx),
      browser_download_media: (args, ctx) => downloadMedia(this, args, ctx),
      browser_upload_media: (args, ctx) => uploadMedia(this, args, ctx),
      browser_douyin_task: (args, ctx) => douyinTask(this, args, ctx),
      browser_douyin_ops: (args, ctx) => douyinOps(this, args, ctx),
      douyin_prepare_post: (args, ctx) => douyinPreparePost(this, args, ctx),
      browser_douyin_study: (args, ctx) => douyinStudy(this, args, ctx),
      browser_back: (_args, ctx) => back(this, ctx),
      browser_close: (_args, _ctx) => close(this),
    };
    const filtered = BROWSER_TOOL_DECLS
      .filter((decl) => chatgptOn || (!decl.name.startsWith('browser_chatgpt_') && decl.name !== 'browser_save_chatgpt_image'))
      .filter((decl) => flowOn || !decl.name.startsWith('browser_flow_'));
    const ordered = flowOn
      ? [
          ...filtered.filter((decl) => decl.name.startsWith('browser_flow_')),
          ...filtered.filter((decl) => !decl.name.startsWith('browser_flow_')),
        ]
      : filtered;
    return ordered.map((decl) => {
      const handler = handlers[decl.name];
      if (!handler) throw new Error(`no handler for browser tool ${decl.name}`);
      if (flowOn && decl.name === 'browser_gemini_generate_image') {
        return {
          ...decl,
          description: 'Fallback web image generator via signed-in Gemini website (gemini.google.com). Use ONLY when Google Flow is unavailable or all Flow Pro accounts are exhausted/cooling down; prefer browser_flow_generate (mediaType="image", model="Nano Banana 3", thinkingLevel="High") first. Supports up to 10 local referenceImages, optional threadUrl for same-thread edits (mode="edit"), serial lock, and WAITING_QUOTA detection.',
          handler,
        };
      }
      return { ...decl, handler };
    });
  }

  /* ---------- session ---------- */

  /** Live URL of the active browser page, or empty string when closed. */
  currentPageUrl(): string {
    return this.started !== null && !this.ended ? (this.lastState?.url ?? '') : '';
  }

  isBusyWithActiveWork(): boolean {
    if (this.chatGPTImageSubmitting || this.delegatedTaskBusy || this.imagePollingActive) return true;
    const url = this.lastState?.url ?? '';
    if (isGeminiPage(url) || isGoogleFlowPage(url) || isDouyinCreatorPage(url)) return true;
    try {
      if (this.opts.hasActiveCreatorTask?.()) return true;
    } catch { /* ignore */ }
    return false;
  }

  scheduleSessionTimer(minutes: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const durationMs = Math.max(1, minutes) * 60_000;
    this.sessionDeadline = Date.now() + durationMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopping || this.started === null) return;
      if (this.isBusyWithActiveWork()) {
        // Auto-extend while Gemini image generation or a creator-ops workflow is actively running.
        this.scheduleSessionTimer(this.self.sessionMinutes);
        return;
      }
      this.finish(true);
    }, durationMs);
    this.timer.unref?.();
  }

  /** Starts or continues a session; a reason the call cannot run, or null. */
  begin(tool: string): ToolOutcome | null {
    const fresh = tool === 'browser_open' || tool === 'browser_search';
    const isStatusPoll = tool === 'browser_gemini_image_status' || tool === 'browser_chatgpt_image_status' || tool === 'browser_flow_status';
    const st = this.self;
    if (this.ended && !fresh) return this.toast(this.t.timeUp, true);
    if (this.started === null) {
      if (!fresh) return this.toast(this.t.notOpen, true);
      this.ended = false;
      this.started = Date.now();
      this.sessionDeadline = 0;
      this.calls = 0;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      if (!st.sessionUnlimited) {
        this.scheduleSessionTimer(st.sessionMinutes);
      }
    }
    if (!st.sessionUnlimited && this.sessionDeadline > 0 && Date.now() > this.sessionDeadline) {
      if (this.isBusyWithActiveWork()) {
        this.scheduleSessionTimer(st.sessionMinutes);
      } else {
        this.finish(true);
        return this.toast(this.t.timeUp, true);
      }
    }
    if (!isStatusPoll) {
      if (this.calls >= SESSION_MAX_CALLS) {
        this.finish(true);
        return this.toast(this.t.budget, true);
      }
      this.calls++;
    }
    return null;
  }

  finish(close: boolean): void {
    const active = this.started !== null;
    if (close) markChatGPTImageTasksUnknown(this, 'the Browser session ended before the image result was confirmed');
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.started = null;
    this.sessionDeadline = 0;
    this.ended = true;
    this.calls = 0;
    this.lastTyped = null;
    this.lastState = null;
    this.lastVisualCapture = null;
    this.sharePanel = null;
    this.shown.clear();
    this.shownUrl = '';
    this.flowSopDelivered = false;
    this.flowBlockedDigests.clear();
    this.flowTaskMeta.clear();
    this.lastFlowPolicyBlocked = null;
    this.unknownGeminiStatusPolls.clear();
    this.geminiTaskSlugByTaskId.clear();
    this.geminiTaskUnstableFailures.clear();
    this.geminiCircuitOpenTasks.clear();
    this.douyinWriteBreaker = null;
    this.douyinWriteFailureTimestamps = [];
    this.siteWriteBreakers.clear();
    this.siteWriteFailureTimestamps.clear();
    this.autonomousExploreSession = null;
    this.lastForegroundInteractionAt = 0;
    if (close) void this.opts.bridge.call('close').catch(() => undefined);
    if (active && !this.stopping) {
      try { this.opts.onSessionEnd?.(); } catch { /* arming the next heartbeat is a convenience */ }
    }
  }


  async windowClosed(): Promise<void> {
    const wasOpen = this.started !== null && !this.ended;
    markChatGPTImageTasksUnknown(this, 'the Browser window closed before the image result was confirmed');
    this.finish(false);
    if (!wasOpen || !this.host) return;
    await this.host.pushEvent({
      type: 'browser.closed',
      source: this.id,
      senderKey: 'browser.closed',
      ts: nowIso(this.opts.timezone),
      text: this.t.closedEvent,
    }, { trigger: 'debounce' }).catch(() => undefined);
  }

  /* ---------- tools ---------- */


  /* ---------- scoped delegated tasks ---------- */

  isDelegatedTaskBusy(): boolean {
    return this.delegatedTaskBusy || this.chatGPTImageSubmitting || this.publishing;
  }

  /**
   * True only when an active browser task, runtime lock, foreground login/auth flow,
   * or recent explicit foreground user interaction is occupying the browser.
   * An open window resting on a normal idle page returns false.
   */
  isBusyForAutonomousExplore(opts?: { nowMs?: number; foregroundGraceMs?: number }): boolean {
    if (this.isDelegatedTaskBusy() || this.imagePollingActive || this.activeToolCalls > 0) return true;
    for (const task of this.chatGPTImageTasks.values()) {
      if (task.status === 'prompt_submitted' || task.status === 'generating') return true;
    }
    const url = this.currentPageUrl();
    if (!url) return false;
    if (isLoginOrAuthPage(url)) return true;
    if (this.lastForegroundInteractionAt > 0 && !this.isAutonomousExploreActive()) {
      const nowMs = opts?.nowMs ?? Date.now();
      const graceMs = opts?.foregroundGraceMs ?? BROWSER_FOREGROUND_INTERACTION_GRACE_MS;
      const ageMs = nowMs - this.lastForegroundInteractionAt;
      if (ageMs >= -60_000 && ageMs <= graceMs) return true;
    }
    return false;
  }

  executeVerifiedCreatorDouyinPublish(
    req: VerifiedCreatorDouyinPublishRequest,
  ): Promise<VerifiedCreatorDouyinPublishResult> {
    return douyinVerifiedCreatorPublish(this, req);
  }

  renderCreativeCanvas(req: CreativeCanvasRenderRequest): Promise<CreativeCanvasRenderResult> {
    return geminiRenderCreativeCanvas(this, req);
  }

  executeDelegatedWebLookup(req: {
    query?: string;
    url?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; title?: string; url?: string; text?: string; error?: string }> {
    return generalDelegatedWebLookup(this, req);
  }

  executeDelegatedWebImageGeneration(req: {
    prompt: string;
    taskSlug: string;
    signal?: AbortSignal;
    pollIntervalMs?: number;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; filePath?: string; provider?: 'google-flow' | 'chatgpt' | 'gemini'; bytes?: number; error?: string }> {
    return chatgptDelegatedWebImageGeneration(this, req);
  }

  /* ---------- helpers ---------- */

  async call(op: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    return this.opts.bridge.call(op, args, signal);
  }

  async run(tool: string, ctx: ToolCallContext, work: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
    if (ctx.signal?.aborted) return this.toast(this.t.interrupted);
    this.activeToolCalls += 1;
    try {
      return await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'interrupted' || ctx.signal?.aborted) return this.toast(this.t.interrupted);
      if (/ambiguous share target/.test(message)) return this.toast(this.t.ambiguous(this.t.share), true);
      if (/window is closed|not open/i.test(message)) return this.toast(this.t.noWindow, true);
      return this.toast(this.t.failed(tool, message), true);
    } finally {
      this.activeToolCalls = Math.max(0, this.activeToolCalls - 1);
      if (!this.isAutonomousExploreActive() && this.started !== null && !this.ended) {
        this.lastForegroundInteractionAt = Date.now();
      }
    }
  }

  toast(text: string, failed = false): ToolOutcome {
    return failed ? { text, failed: true } : { text };
  }

  indexArg(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
  }

  labelOf(element: AgentElement): string {
    const parts = [element.label, element.text, element.aria, element.title, element.placeholder]
      .filter((part) => typeof part === 'string' && part.trim())
      .map((part) => part.trim());
    return [...new Set(parts)].join(' · ').slice(0, 160);
  }

  /** Remembers what each number meant on the page the model is about to read. */
  seen(state: PageState): void {
    if (this.lastVisualCapture && (state.url !== this.lastVisualCapture.url
      || state.snapshotId !== this.lastVisualCapture.snapshotId)) this.lastVisualCapture = null;
    this.lastState = state;
    if (state.url !== this.shownUrl) {
      this.shownUrl = state.url;
      this.shown.clear();
      this.shownSnapshotId = '';
      this.lastTyped = null;
    }
    if (!state.elements) return;
    this.shown = new Map(state.elements.map((element) => [element.id, normalLabel(element.label)]));
    this.shownSnapshotId = state.snapshotId ?? '';
  }

  /** Whether this number is no longer the element the model read; act only after another read. */
  renumbered(index: number, element: AgentElement): boolean {
    const before = this.shown.get(index);
    if (this.shownSnapshotId && element.snapshotId && this.shownSnapshotId !== element.snapshotId) return true;
    return before !== undefined && before !== normalLabel(element.label || element.text);
  }

  findLines(lines: string[], query: string): Array<{ line: number; text: string }> {
    const needle = query.toLowerCase();
    const hits: Array<{ line: number; text: string }> = [];
    for (let i = 0; i < lines.length && hits.length < 20; i++) {
      if (lines[i]!.toLowerCase().includes(needle)) hits.push({ line: i + 1, text: lines[i]!.slice(0, 600) });
    }
    return hits;
  }

  full(state: PageState, lead = ''): string {
    this.seen(state);
    const content = state.content.replace(/^(\s*)\*\[/gm, '$1[');
    const body = content.length > CONTENT_MAX ? `${content.slice(0, CONTENT_MAX)}\n${this.t.truncated}` : content;
    const header = state.header.length > 1200 ? `${state.header.slice(0, 1200)}…` : state.header;
    const assembled = [lead, header, body, state.footer.slice(0, 300), this.currentVideo(state), this.editableInputs(state), this.t.timestamps(state.timestamps ?? []), this.t.fileInputs(state.fileInputs ?? []), this.t.replyTargets(state.replyTargets ?? []), this.t.mediaTargets(state.mediaTargets ?? []), state.statusMessages?.length ? `Page status: ${state.statusMessages.join(' · ')}` : '', this.t.video(state.video)].filter(Boolean).join('\n');
    return assembled.length > 7_500 ? `${assembled.slice(0, 7_460)}\n${this.t.truncated}` : assembled;
  }

  /** Editable inputs surfaced outside body truncation so comment boxes remain reachable on long feeds. */
  editableInputs(state: PageState): string {
    const editable = (state.elements ?? []).filter((element) => element.editable === true && element.label.trim());
    if (!editable.length) return '';
    const isSearch = (label: string) => /搜索|搜一搜|search/i.test(label);
    const ordered = [...editable.filter((e) => !isSearch(e.label)), ...editable.filter((e) => isSearch(e.label))].slice(0, 8);
    return this.t.editableInputs(ordered.map((e) => ({ id: e.id, label: e.label.slice(0, 100) })));
  }

  brief(state: PageState, lead = ''): string {
    this.seen(state);
    return [lead, this.t.pageLine(state.title, state.url), this.currentVideo(state), this.t.mediaTargets(state.mediaTargets ?? []), this.t.video(state.video)].filter(Boolean).join('\n');
  }

  /** The playing video's own address, when the page names one. */
  currentVideo(state: PageState): string {
    return state.current ? this.t.currentVideo(state.current.title, state.current.url) : '';
  }

  image(shot: Shot, lead: string): ToolOutcome {
    this.seen(shot.state);
    const text = [lead, this.t.pageLine(shot.state.title, shot.state.url), this.currentVideo(shot.state), this.t.video(shot.state.video)].filter(Boolean).join('\n');
    if (!(this.host?.modelFacts.accepts('image/jpeg') ?? true)) return this.toast(`${text}\n${this.t.noImage}`);
    return {
      text,
      blobs: [{
        bytes: Buffer.from(shot.base64, 'base64'),
        mime: 'image/jpeg',
        name: 'page.jpg',
        fallbackText: this.t.imageFallback(shot.width, shot.height),
      }],
    };
  }

  frames(shots: Shot[], seconds: number, times: number[], audioNote = ''): ToolOutcome {
    const last = shots[shots.length - 1]!;
    this.seen(last.state);
    const shown = times.slice(0, shots.length);
    const text = [this.t.watched(seconds, shots.length, shown), this.t.pageLine(last.state.title, last.state.url), this.currentVideo(last.state), this.t.video(last.state.video), audioNote]
      .filter(Boolean).join('\n');
    if (!(this.host?.modelFacts.accepts('image/jpeg') ?? true)) return this.toast(`${text}\n${this.t.noImage}`);
    return {
      text,
      blobs: shots.map((shot, index) => ({
        bytes: Buffer.from(shot.base64, 'base64'),
        mime: 'image/jpeg',
        name: `frame-${index + 1}.jpg`,
        fallbackText: this.t.frameFallback(shot.width, shot.height, shown[index]!),
      })),
    };
  }
}
