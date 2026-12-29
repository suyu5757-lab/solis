/**
 * Continuous Growth Engine Coordinator (Phase G0.5 -> G4):
 * Composes the bi-temporal Interest Graph, L0-L3 Net-Clean Filter, Idle Explorer,
 * Implicit Episodic Feedback Collector, Tier-2 Read-Only Aesthetic/Meme Observer,
 * 03:30 Sleep-Time Compute (with cross-process mutex lock), and Canary Regression Gate
 * under a single `self-growth`-scoped facade.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopSnapshot, PomodoroSession } from '../proactive/desktop-context.ts';
import { assertGrowthDomainAllowed } from './constitution-lock.ts';
import {
  ContentFilterEngine,
  createHttpQuarantinedReader,
  type QuarantinedReaderEndpoint,
  type QuarantinedReaderFn,
} from './content-filter.ts';
import { EpisodicFeedbackCollector, detectStyleComplaint, type EpisodicFeedbackCandidate, type RecordEpisodicSignalInput } from './episodic-feedback.ts';
import {
  IDLE_LEARNING_DEFAULTS,
  IdleExplorer,
  extractPragmaticExpressions,
  isNightBoostWindow,
  type IdleLearningConfig,
} from './idle-explorer.ts';
import type { IdleLearningSwitchConfig } from './config.ts';
import {
  InterestGraphStore,
  type DouyinStoryPoolItem,
  type InterestNode,
  type StoryPoolPillarHint,
  type StoryPoolStatus,
} from './interest-graph.ts';
import { DouyinStoryScout, type DouyinStoryScoutRunReport } from './douyin-story-scout.ts';
import { PragmaticLexiconStore } from './pragmatic-lexicon.ts';
import { SelfEvolutionProfileStore, type SelfEvolutionProfileState, type StyleFeedbackToneCase } from './self-evolution-profile.ts';
import { SkillPlaybookStore, type PlaybookDomain, type SkillPlaybookEntry } from './skill-playbooks.ts';
import { formatLocalDate, runSleepTimeCompute, type DailyGrowthDigest } from './sleep-compute.ts';
import { Tier2ReadOnlyObserver, type FrameAestheticExtractor } from './tier2-observer.ts';
import {
  buildDouyinGrowthTopicBriefs,
  hydrateStorySourcePack,
  type DouyinGrowthTopicBriefs,
  type DouyinGrowthTopicCandidate,
  type StorySourcePack,
} from './douyin-topic-bridge.ts';
import {
  runCanaryGate,
  validateGrowthArtifactsForCanary,
  type CanaryEvaluatorFn,
  type CanaryExecutionMode,
  type CanaryGateReport,
  type GrowthArtifactCanaryInput,
} from './canary-gate.ts';
import {
  DailyChatLanguageCritique,
  type ChatLanguageCritiqueResult,
} from './chat-language-critique.ts';
import type { OperationExperienceLog } from './operation-experience.ts';
import {
  recordDouyinBrowseLearning,
  sanitizeDouyinLearningText,
  syncDouyinFavoritesToLearning,
  type DouyinBrowseLearningInput,
  type DouyinBrowseLearningResult,
  type DouyinFavoriteSyncInput,
  type DouyinFavoriteSyncResult,
} from './douyin-learning-ingest.ts';

export type {
  DouyinBrowseLearningInput,
  DouyinBrowseLearningResult,
  DouyinFavoriteSyncInput,
  DouyinFavoriteSyncResult,
  DouyinGrowthTopicBriefs,
  DouyinGrowthTopicCandidate,
  DouyinStoryPoolItem,
  DouyinStoryScoutRunReport,
  StoryPoolPillarHint,
  StoryPoolStatus,
  StorySourcePack,
};

export interface DouyinPerformanceFeedbackResult {
  updatedConsumptionRows: number;
  updatedRecipes: Array<{ id: string; weight: number; outcome: 'forwarded' | 'saved' | 'dismissed' }>;
}

const USER_BAN_INTENT_RE = /(?:以后别看|别再看|屏蔽这类|拉黑这类|太负能量了|这类太负能量|以后别推这类|别学这种)/;
const CURIOSITY_SPARK_BAN_WINDOW_MS = 15 * 60_000;
const SLEEP_CHECK_INTERVAL_MS = 60_000;
const DENYLIST_CHECK_INTERVAL_MS = 6 * 3_600_000;
const TIER2_SAMPLE_INTERVAL_MS = 4 * 3_600_000;
const STORY_SCOUT_INTERVAL_MS = 2 * 3_600_000;
const STORY_SCOUT_MIN_READY_POOL = 12;

export interface UserBanIntentMatch {
  matched: boolean;
  topicHint: string;
}

/** Detects whether the owner's chat message asks Xi to stop learning/following a topic or source. */
export function detectUserBanIntent(text: string): UserBanIntentMatch {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160 || !USER_BAN_INTENT_RE.test(trimmed)) {
    return { matched: false, topicHint: '' };
  }
  const topicHint = trimmed
    .replace(new RegExp(USER_BAN_INTENT_RE.source, 'g'), ' ')
    .replace(/[，,。!！?？：:；;、\s]+/g, ' ')
    .trim()
    .replace(/^(?:这种|这类|这个|那个|关于|别|不要|以后|再|\s)+/g, '')
    .replace(/(?:了|啊|呀|吧|呢|\s)+$/g, '')
    .trim()
    .slice(0, 40);
  return { matched: true, topicHint };
}

export interface GrowthFunnelHealthMetric {
  key: 'idle_explorer' | 'autonomous_explore' | 'lexicon_usage' | 'sleep_compute' | 'playbook_reuse' | 'canary_gate';
  labelZh: string;
  labelEn: string;
  value48h: number;
  status: 'green' | 'yellow' | 'red';
  detailZh: string;
  detailEn: string;
}

export interface ContinuousGrowthDashboard {
  diary: Array<InterestNode & { sourceName: string; evolutionCount: number }>;
  reflections: ReturnType<InterestGraphStore['listReflections']>;
  sources: ReturnType<InterestGraphStore['listSources']>;
  auditStats24h: Record<string, number>;
  pendingRuleProposals: ReturnType<InterestGraphStore['listRuleProposals']>;
  customFilterKeywords: string[];
  aestheticRecipes: ReturnType<InterestGraphStore['listAestheticRecipes']>;
  episodicPendingCount: number;
  episodicDrafts: EpisodicFeedbackCandidate[];
  selfEvolutionProfile: SelfEvolutionProfileState;
  skillPlaybooks: SkillPlaybookEntry[];
  lastCanaryReport: CanaryGateReport | null;
  lastDigest: DailyGrowthDigest | null;
  funnelHealth: GrowthFunnelHealthMetric[];
  schedulersActive: boolean;
}

export interface ContinuousGrowthSchedulerDeps {
  getIdleLearningEnabled: () => boolean;
  getIdleIntervalMinutes?: () => number;
  getIdleLearningConfig?: () => Partial<IdleLearningSwitchConfig> | null;
  getDesktopSnapshot: () => DesktopSnapshot | null;
  getPomodoroStatus: () => PomodoroSession | null;
  isPaused: () => boolean;
  isMemoryPaused: () => boolean;
  isAutonomousExploreActive?: () => boolean;
  getTopicFocus?: () => readonly string[];
  communityDenylistUrl?: string;
  log?: { info(msg: string, data?: unknown): void; warn(msg: string, data?: unknown): void };
}

export type SelfGrowthRetainFn = (
  text: string,
  meta: { kind: 'reflection' | 'playbook' | 'profile'; id?: string; timestamp?: string },
) => string | null;

export interface ContinuousGrowthEngineDeps {
  growthDir: string;
  styleFeedbackFile?: string;
  operationExperienceLog?: OperationExperienceLog | null;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  quarantinedReader?: QuarantinedReaderFn;
  /** Dynamic read-only sidecar endpoint (e.g. `opencode-go`) for L2 Fail-Closed inspection. */
  getSidecarEndpoint?: () => QuarantinedReaderEndpoint | null;
  aestheticExtractor?: FrameAestheticExtractor;
  /** Optional Hindsight persistence bridge strictly scoped to `domain:self-growth`. */
  retainSelfGrowth?: SelfGrowthRetainFn;
}

export class ContinuousGrowthEngine {
  readonly graph: InterestGraphStore;
  readonly filter: ContentFilterEngine;
  readonly explorer: IdleExplorer;
  readonly episodic: EpisodicFeedbackCollector;
  readonly tier2: Tier2ReadOnlyObserver;
  readonly lexicon: PragmaticLexiconStore;
  readonly profile: SelfEvolutionProfileStore;
  readonly playbooks: SkillPlaybookStore;
  readonly storyScout: DouyinStoryScout;
  readonly chatCritique: DailyChatLanguageCritique;

  private readonly now: () => Date;
  private readonly growthDir: string;
  private readonly styleFeedbackFile?: string;
  private readonly operationExperienceLog?: OperationExperienceLog | null;
  private readonly fetchImpl: typeof fetch;
  private readonly getSidecarEndpoint?: () => QuarantinedReaderEndpoint | null;
  private retainSelfGrowthFn: SelfGrowthRetainFn | null;
  private lastCanaryReport: CanaryGateReport | null = null;
  private lastDigest: DailyGrowthDigest | null = null;
  private lastCuriositySparkShared: { nodeId: string; topic: string; atMs: number } | null = null;
  private lastSleepComputeDate = '';
  private lastIdleRunAtMs = 0;
  private lastTier2SampleAtMs = 0;
  private tier2SamplingRunning = false;
  private lastStoryScoutAtMs = 0;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private sleepTimer: ReturnType<typeof setInterval> | null = null;
  private denylistTimer: ReturnType<typeof setInterval> | null = null;
  private schedulersActive = false;

  constructor(deps: ContinuousGrowthEngineDeps) {
    assertGrowthDomainAllowed('self-growth');
    this.now = deps.now ?? (() => new Date());
    this.growthDir = deps.growthDir;
    this.styleFeedbackFile = deps.styleFeedbackFile;
    this.operationExperienceLog = deps.operationExperienceLog;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.getSidecarEndpoint = deps.getSidecarEndpoint;
    this.retainSelfGrowthFn = deps.retainSelfGrowth ?? null;

    const resolvedReader: QuarantinedReaderFn | undefined = deps.quarantinedReader
      ?? (deps.getSidecarEndpoint
        ? async (input) => {
            const ep = deps.getSidecarEndpoint?.();
            if (!ep) {
              // No sidecar endpoint configured yet: use local deterministic L2 reader.
              const { deterministicQuarantinedReader } = await import('./content-filter.ts');
              return deterministicQuarantinedReader(input);
            }
            return createHttpQuarantinedReader(ep, this.fetchImpl)(input);
          }
        : undefined);

    this.graph = new InterestGraphStore(join(deps.growthDir, 'interest-graph.sqlite'), {
      now: () => this.now().getTime(),
    });
    this.filter = new ContentFilterEngine(deps.growthDir, this.graph, {
      now: () => this.now().getTime(),
    });
    this.lexicon = new PragmaticLexiconStore(join(deps.growthDir, 'pragmatic-lexicon.json'), {
      now: this.now,
    });
    this.profile = new SelfEvolutionProfileStore(join(deps.growthDir, 'self-evolution-profile.json'), {
      now: this.now,
    });
    this.playbooks = new SkillPlaybookStore(join(deps.growthDir, 'skill-playbooks.json'), {
      now: this.now,
    });
    this.explorer = new IdleExplorer(this.graph, this.filter, {
      now: this.now,
      fetchImpl: this.fetchImpl,
      quarantinedReader: resolvedReader,
      onLearnPragmaticLexicon: (article) => {
        const candidates = extractPragmaticExpressions(article);
        if (candidates.length === 0) return 0;
        const res = this.lexicon.ingestCandidates(candidates, { styleFeedbackFile: this.styleFeedbackFile });
        return res.accepted;
      },
    });
    this.episodic = new EpisodicFeedbackCollector(join(deps.growthDir, 'growth-feedback-candidates.json'), {
      now: this.now,
    });
    this.tier2 = new Tier2ReadOnlyObserver(this.graph, this.filter, {
      now: () => this.now().getTime(),
      quarantinedReader: resolvedReader,
      aestheticExtractor: deps.aestheticExtractor,
    });
    this.storyScout = new DouyinStoryScout({
      graph: this.graph,
      fetchImpl: this.fetchImpl,
      getSidecarEndpoint: () => deps.getSidecarEndpoint?.() ?? null,
      now: this.now,
    });
    this.chatCritique = new DailyChatLanguageCritique({ now: this.now });
  }

  get lockFilePath(): string {
    return join(this.growthDir, 'sleep-compute.lock');
  }

  /**
   * Registers real background timers for:
   * 1. Idle Explorer (strictly no-ops while `idleLearning.enabled === false`),
   * 2. 03:30 Sleep-Time Compute (protected by `sleep-compute.lock` mutex),
   * 3. Weekly Community Denylist SHA-256 sync.
   */
  startSchedulers(deps: ContinuousGrowthSchedulerDeps): void {
    this.stopSchedulers();
    this.schedulersActive = true;

    // Dynamic 1-minute scheduler loop supporting daytime interval (default 10m) & 02:00-08:00 night-boost (default 5m)
    this.idleTimer = setInterval(() => {
      if (!deps.getIdleLearningEnabled() || deps.isPaused() || deps.isMemoryPaused() || deps.isAutonomousExploreActive?.() || this.explorer.isRunning()) return;
      const current = this.now();
      const switchCfg = deps.getIdleLearningConfig?.() ?? null;
      const nightBoost = isNightBoostWindow(current, {
        nightBoostEnabled: switchCfg?.nightBoostEnabled ?? IDLE_LEARNING_DEFAULTS.nightBoostEnabled,
        nightBoostStart: IDLE_LEARNING_DEFAULTS.nightBoostStart,
        nightBoostEnd: IDLE_LEARNING_DEFAULTS.nightBoostEnd,
        quietHoursStart: IDLE_LEARNING_DEFAULTS.quietHoursStart,
        quietHoursEnd: IDLE_LEARNING_DEFAULTS.quietHoursEnd,
      });
      const dayMinutes = Math.max(2, switchCfg?.intervalMinutes ?? deps.getIdleIntervalMinutes?.() ?? 10);
      const nightMinutes = Math.max(2, switchCfg?.nightBoostIntervalMinutes ?? 5);
      const effectiveIntervalMs = (nightBoost ? nightMinutes : dayMinutes) * 60_000;
      if (this.lastIdleRunAtMs > 0 && current.getTime() - this.lastIdleRunAtMs < effectiveIntervalMs) return;

      const topicFocus = deps.getTopicFocus?.();
      void this.runIdleExploration({
        config: {
          enabled: true,
          ...(typeof switchCfg?.minIdleSeconds === 'number' ? { minIdleSeconds: switchCfg.minIdleSeconds } : {}),
          ...(typeof switchCfg?.maxDailyRuns === 'number' ? { maxDailyRuns: switchCfg.maxDailyRuns } : {}),
          ...(typeof switchCfg?.nightBoostEnabled === 'boolean' ? { nightBoostEnabled: switchCfg.nightBoostEnabled } : {}),
          ...(typeof switchCfg?.autonomousDiscoveryEnabled === 'boolean' ? { autonomousDiscoveryEnabled: switchCfg.autonomousDiscoveryEnabled } : {}),
          ...(typeof switchCfg?.maxNewSourcesPerDay === 'number' ? { maxNewSourcesPerDay: switchCfg.maxNewSourcesPerDay } : {}),
          ...(switchCfg?.searxngUrl ? { searxngUrl: switchCfg.searxngUrl } : {}),
          ...(topicFocus?.length ? { topicFocus: [...topicFocus] } : {}),
        },
        desktop: deps.getDesktopSnapshot(),
        pomodoro: deps.getPomodoroStatus(),
        memoryPaused: deps.isMemoryPaused(),
        autonomousExploreActive: deps.isAutonomousExploreActive?.() ?? false,
      }).then((report) => {
        if (report.ran) {
          this.lastIdleRunAtMs = this.now().getTime();
          deps.log?.info('[continuous-growth] idle exploration completed', {
            track: report.track,
            sourceId: report.sourceId,
            nightBoost: report.nightBoost,
            fetched: report.fetchedCount,
            accepted: report.acceptedCount,
            quarantined: report.quarantinedCount,
            rejected: report.rejectedCount,
            discoveredSources: report.discoveredSourcesCount ?? 0,
          });
        }
      }).catch((err) => deps.log?.warn('[continuous-growth] idle exploration tick failed', {
        err: err instanceof Error ? err.message : String(err),
      }));

      // Gentle Phase G3 read-only Tier-2 visual aesthetic & L3-quarantined meme sampling (at most once per 4h)
      const tier2Enabled = switchCfg?.tier2SamplingEnabled !== false;
      const desktopSnap = deps.getDesktopSnapshot();
      const minIdleSec = switchCfg?.minIdleSeconds ?? IDLE_LEARNING_DEFAULTS.minIdleSeconds;
      const inMaintenance = current.getHours() === 3 && current.getMinutes() >= 25;
      if (
        tier2Enabled
        && !this.tier2SamplingRunning
        && !inMaintenance
        && !deps.getPomodoroStatus()?.active
        && (desktopSnap?.idleSeconds ?? 0) >= minIdleSec
        && (this.lastTier2SampleAtMs === 0 || current.getTime() - this.lastTier2SampleAtMs >= TIER2_SAMPLE_INTERVAL_MS)
      ) {
        this.tier2SamplingRunning = true;
        void this.runTier2SamplingPass({ maxSamples: 3 }).then((t2) => {
          if (t2.ran) {
            this.lastTier2SampleAtMs = this.now().getTime();
            deps.log?.info('[continuous-growth] tier-2 readonly sampling completed', t2);
          }
        }).catch((err) => deps.log?.warn('[continuous-growth] tier-2 readonly sampling failed', {
          err: err instanceof Error ? err.message : String(err),
        })).finally(() => {
          this.tier2SamplingRunning = false;
        });
      }

      // DouyinStoryScout automatic polling removed from idleTimer (Douyin uses its own topic path;
      // storyScout & runDouyinStoryScoutOnce remain exported for backward compatibility).
    }, SLEEP_CHECK_INTERVAL_MS);
    this.idleTimer.unref?.();

    this.sleepTimer = setInterval(() => {
      if (deps.isPaused()) return;
      const current = this.now();
      const dateStr = formatLocalDate(current);
      if (current.getHours() === 3 && current.getMinutes() >= 5 && current.getMinutes() < 20 && this.lastSleepComputeDate !== dateStr) {
        this.lastSleepComputeDate = dateStr;
        void this.runSleepCompute().then((res) => {
          if (res.skippedDueToLock) {
            deps.log?.info('[continuous-growth] 03:05 sleep compute skipped (lock held by external runner)', {
              reason: res.digest.retrain.blockedReason,
            });
          } else {
            deps.log?.info('[continuous-growth] 03:05 sleep compute completed', { digestPath: res.digestPath });
          }
        }).catch((err) => deps.log?.warn('[continuous-growth] 03:05 sleep compute failed', {
          err: err instanceof Error ? err.message : String(err),
        }));
      }
    }, SLEEP_CHECK_INTERVAL_MS);
    this.sleepTimer.unref?.();

    const maybeSyncDenylist = () => {
      if (deps.isPaused() || !deps.communityDenylistUrl) return;
      const rules = this.filter.getRules();
      if (!rules.communityDenylistSync.enabled) return;
      const targetFile = join(this.growthDir, rules.communityDenylistSync.readonlyFile);
      let lastSyncMs = 0;
      if (existsSync(targetFile)) {
        try {
          const parsed = JSON.parse(readFileSync(targetFile, 'utf8')) as { syncedAt?: string };
          if (parsed.syncedAt) lastSyncMs = Date.parse(parsed.syncedAt) || 0;
        } catch { /* ignore */ }
      }
      const intervalMs = Math.max(1, rules.communityDenylistSync.intervalDays) * 24 * 3_600_000;
      if (this.now().getTime() - lastSyncMs < intervalMs) return;
      void this.syncCommunityDenylistFromUrl(deps.communityDenylistUrl).then((res) => {
        if (res) {
          deps.log?.info('[continuous-growth] community denylist synced', {
            updated: res.updated,
            domainCount: res.domainCount,
          });
        }
      }).catch((err) => deps.log?.warn('[continuous-growth] community denylist sync failed', {
        err: err instanceof Error ? err.message : String(err),
      }));
    };

    // Perform non-blocking initial staleness check at startup so a fresh install syncs immediately
    maybeSyncDenylist();
    this.denylistTimer = setInterval(maybeSyncDenylist, DENYLIST_CHECK_INTERVAL_MS);
    this.denylistTimer.unref?.();
  }

  async runTier2SamplingPass(opts?: { maxSamples?: number; signal?: AbortSignal }) {
    return this.tier2.runReadOnlySamplingPass({
      fetchImpl: this.fetchImpl,
      maxSamples: opts?.maxSamples,
      signal: opts?.signal,
    });
  }

  stopSchedulers(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.sleepTimer) clearInterval(this.sleepTimer);
    if (this.denylistTimer) clearInterval(this.denylistTimer);
    this.idleTimer = null;
    this.sleepTimer = null;
    this.denylistTimer = null;
    this.schedulersActive = false;
  }

  async syncCommunityDenylistFromUrl(url: string): Promise<ReturnType<ContentFilterEngine['syncCommunityDenylist']> | null> {
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const text = await res.text();
    return this.filter.syncCommunityDenylist(text);
  }

  isIdleExplorerRunning(): boolean {
    return this.explorer.isRunning();
  }

  close(): void {
    this.stopSchedulers();
    this.explorer.abort();
    this.graph.close();
  }

  recordEpisodicSignal(input: RecordEpisodicSignalInput) {
    return this.episodic.recordSignal(input);
  }

  /** Buffers a desensitized desktop chat turn in memory for nightly language self-critique. */
  recordDesktopChatTurn(userText: string, xiReply: string): void {
    this.chatCritique.recordTurn(userText, xiReply);
  }

  /** Marks a specific interest node as recently shared with the owner (enables contextual ban for 15 min). */
  markCuriositySparkShared(node: Pick<InterestNode, 'id' | 'topic'>): void {
    this.lastCuriositySparkShared = {
      nodeId: node.id,
      topic: node.topic,
      atMs: this.now().getTime(),
    };
  }

  inspectUserChatForSignals(text: string, opts: { surface: 'desktop' | 'wechat'; xiLastUtterance?: string }): {
    styleComplaintRecorded: boolean;
    banApplied: ReturnType<ContentFilterEngine['applyUserBanFeedback']> | null;
    lexiconRetiredCount?: number;
  } {
    let styleComplaintRecorded = false;
    if (detectStyleComplaint(text)) {
      this.episodic.recordSignal({
        kind: 'style_complaint',
        surface: opts.surface,
        rawContext: text,
        xiLastUtterance: opts.xiLastUtterance,
      });
      styleComplaintRecorded = true;
    }

    // Strict anti-false-trigger guard for "one-sentence ban":
    // Never delete innocent interest nodes or block RSS sources during casual dev chat.
    // Trigger ONLY when:
    //   (a) an explicit topicHint matches an existing interest_node's topic/summary, OR
    //   (b) a curiosity_spark was actually shared within the last 15 minutes.
    const banIntent = detectUserBanIntent(text);
    let banApplied: ReturnType<ContentFilterEngine['applyUserBanFeedback']> | null = null;
    let lexiconRetiredCount = 0;
    if (banIntent.matched) {
      if (banIntent.topicHint.length >= 2) {
        lexiconRetiredCount = this.lexicon.retireMatching(banIntent.topicHint, 'user_ban');
      }
      let targetNodeId = '';
      const activeNodes = this.graph.listNodes({ activeOnly: true, excludeQuarantined: false, limit: 100 });
      if (banIntent.topicHint.length >= 2) {
        const needle = banIntent.topicHint.toLowerCase();
        const matched = activeNodes.find((n) =>
          n.topic.toLowerCase().includes(needle)
          || needle.includes(n.topic.toLowerCase())
          || n.summary.toLowerCase().includes(needle),
        );
        if (matched) targetNodeId = matched.id;
      }
      if (!targetNodeId && this.lastCuriositySparkShared) {
        const ageMs = this.now().getTime() - this.lastCuriositySparkShared.atMs;
        if (ageMs >= 0 && ageMs <= CURIOSITY_SPARK_BAN_WINDOW_MS) {
          targetNodeId = this.lastCuriositySparkShared.nodeId;
        }
      }
      if (targetNodeId) {
        banApplied = this.filter.applyUserBanFeedback(targetNodeId, {
          ...(banIntent.topicHint ? { extraKeyword: banIntent.topicHint } : {}),
        });
        if (this.lastCuriositySparkShared?.nodeId === targetNodeId) {
          this.lastCuriositySparkShared = null;
        }
      }
    }

    return { styleComplaintRecorded, banApplied, ...(lexiconRetiredCount > 0 ? { lexiconRetiredCount } : {}) };
  }

  async runIdleExploration(input: {
    config?: Partial<IdleLearningConfig>;
    desktop: DesktopSnapshot | null;
    pomodoro: PomodoroSession | null;
    runningProcesses?: readonly string[];
    memoryPaused?: boolean;
    comfyuiBusy?: boolean;
    retrainRunning?: boolean;
    autonomousExploreActive?: boolean;
  }) {
    const merged: IdleLearningConfig = {
      ...IDLE_LEARNING_DEFAULTS,
      ...(input.config ?? {}),
      topicWeights: {
        ...IDLE_LEARNING_DEFAULTS.topicWeights,
        ...(input.config?.topicWeights ?? {}),
      },
    };
    return this.explorer.runOnce({ ...input, config: merged });
  }

  async runCanaryRegression(
    evaluate: CanaryEvaluatorFn,
    meta?: { mode?: CanaryExecutionMode; evaluatorLabel?: string },
  ): Promise<CanaryGateReport> {
    const report = await runCanaryGate(evaluate, undefined, this.now, meta);
    this.lastCanaryReport = report;
    return report;
  }

  setRetainSelfGrowth(fn: SelfGrowthRetainFn | null): void {
    this.retainSelfGrowthFn = fn;
  }

  /**
   * Lightweight desensitized capture of a novel topic/term from user chat (`chat_blindspot`).
   * Never stores raw sentences or personal identifiers; only enqueues a clean short topic term
   * if not already covered by `interest_nodes` or recent frontier entries.
   */
  captureChatBlindspot(userText: string): string | null {
    const cleaned = sanitizeDouyinLearningText(userText, 120).text;
    if (!cleaned || cleaned.length < 4) return null;
    const match =
      cleaned.match(/[《「『"]([\u4e00-\u9fffA-Za-z0-9·\-+# ]{2,20})[》」』"]/)?.[1]
      ?? cleaned.match(/(?:听说过|了解过|知道|研究一下|看看)([\u4e00-\u9fffA-Za-z0-9·\-+#]{2,16})(?:吗|嘛|么|吧|吗？|\?|$|[，。！？])/)?.[1];
    const term = match?.trim();
    if (!term || term.length < 2 || term.length > 20) return null;
    const existing = this.graph.findTopSimilarActiveNodes(term, term, 1);
    if (existing.length > 0 && existing[0]!.score >= 0.6) return null;
    if (this.graph.hasRecentFrontierTerm(term, this.now().getTime() - 7 * 86_400_000)) return null;
    const queued = this.graph.enqueueFrontier({
      queryTerm: term,
      origin: 'chat_blindspot',
      priority: 0.68,
      ttlHours: 72,
    });
    return queued ? queued.query_term : null;
  }

  /** Returns rendered self-evolution profile text (<= 500 Chinese chars) or null when empty. */
  getSelfEvolutionPromptHint(maxChars?: number): string | null {
    const text = this.profile.renderForPrompt(maxChars);
    return text ? text : null;
  }

  /** Returns distilled, deduplicated "避免表达 → 自然替代" tone avoidance rules. */
  getInteractionToneNotes(maxItems = 4): string[] {
    return this.profile.getInteractionToneNotes(maxItems);
  }

  private collectApprovedStyleToneCases(): StyleFeedbackToneCase[] {
    const cases: StyleFeedbackToneCase[] = [];
    const seenIds = new Set<string>();
    if (this.styleFeedbackFile && existsSync(this.styleFeedbackFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.styleFeedbackFile, 'utf8')) as { badCases?: unknown };
        if (Array.isArray(parsed.badCases)) {
          for (const raw of parsed.badCases) {
            if (!raw || typeof raw !== 'object') continue;
            const rec = raw as Record<string, unknown>;
            const bad = typeof rec.bad === 'string' ? rec.bad.trim() : '';
            const good = typeof rec.good === 'string' ? rec.good.trim() : '';
            if (!bad || !good) continue;
            const id = typeof rec.id === 'string' ? rec.id.trim() : '';
            if (id) seenIds.add(id);
            cases.push({
              ...(id ? { id } : {}),
              bad,
              good,
              ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
            });
          }
        }
      } catch {
        // Ignore unreadable style-feedback.json
      }
    }
    for (const item of this.episodic.list({ polarity: 'negative' })) {
      if (item.status !== 'approved' && item.status !== 'promoted') continue;
      if (!item.badUtterance?.trim() || !item.suggestedRewrite?.trim()) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      cases.push({
        id: item.id,
        bad: item.badUtterance,
        good: item.suggestedRewrite,
        ...(item.styleRuleHint ? { note: item.styleRuleHint } : {}),
      });
    }
    return cases;
  }

  /** Returns a compact pre-task skill playbook hint for the given world domain. */
  getSkillPlaybooksHint(domain: PlaybookDomain, maxItems = 4): string | null {
    return this.playbooks.renderDomainHint(domain, maxItems);
  }

  /** Records post-execution helpful/harmful feedback for domain skill playbooks. */
  recordSkillPlaybookFeedback(domain: PlaybookDomain, outcome: 'helpful' | 'harmful', playbookId?: string): number {
    if (playbookId?.trim()) {
      return this.playbooks.recordFeedback(playbookId.trim(), outcome) ? 1 : 0;
    }
    return this.playbooks.recordDomainFeedback(domain, outcome).length;
  }

  /** Approves or rejects a pending episodic rewrite draft and promotes approved cases to style-feedback.json. */
  resolveEpisodicDraft(id: string, decision: 'approved' | 'rejected'): {
    resolved: EpisodicFeedbackCandidate | null;
    promoted: number;
  } {
    const resolved = this.episodic.resolve(id, decision);
    let promoted = 0;
    if (resolved && decision === 'approved' && this.styleFeedbackFile) {
      promoted = this.episodic.promoteApprovedToStyleFeedback(this.styleFeedbackFile).promoted;
    }
    return { resolved, promoted };
  }

  /** Rolls back the self-evolution profile to a previous snapshot (0 = latest prior snapshot). */
  rollbackSelfEvolutionProfile(snapshotIndex = 0): { rolledBack: boolean; version: number } {
    const rolledBack = this.profile.rollback(snapshotIndex);
    return { rolledBack, version: this.profile.getState().version };
  }

  async runSleepCompute(opts?: {
    evaluateCanary?: CanaryEvaluatorFn;
    canaryMode?: CanaryExecutionMode;
    canaryEvaluatorLabel?: string;
    canaryArtifactJudge?: GrowthArtifactCanaryInput['judge'];
    triggerStyleRetrain?: () => Promise<boolean>;
    retrainThreshold?: number;
    lockFile?: string;
    reflectionSynthesizer?: NonNullable<Parameters<InterestGraphStore['synthesizeReflectionsAsync']>[0]>['synthesizer'];
    episodicRewriter?: NonNullable<Parameters<EpisodicFeedbackCollector['autoDraftPendingRewrites']>[0]>['rewriter'];
  }) {
    let profileUpdatedThisRun = false;
    let chatCritiqueResult: ChatLanguageCritiqueResult | null = null;
    const res = await runSleepTimeCompute({
      digestDir: join(this.growthDir, 'digests'),
      lockFile: opts?.lockFile ?? this.lockFilePath,
      episodicCollector: this.episodic,
      styleFeedbackFile: this.styleFeedbackFile,
      operationExperienceLog: this.operationExperienceLog,
      retrainThreshold: opts?.retrainThreshold,
      now: this.now,
      runEpisodicAutoDraft: async () => {
        const drafted = await this.episodic.autoDraftPendingRewrites({
          ...(opts?.episodicRewriter ? { rewriter: opts.episodicRewriter } : {}),
        });
        return { drafted: drafted.drafted };
      },
      runReflectionTree: async () => {
        this.graph.processQuarantineBuffer();
        const evolved = this.graph.evolveAndDecayInterestNodes();
        const r = await this.graph.synthesizeReflectionsAsync({
          minNodes: 5,
          ...(opts?.reflectionSynthesizer ? { synthesizer: opts.reflectionSynthesizer } : {}),
        });
        if (this.retainSelfGrowthFn) {
          for (const ref of r.created) {
            this.retainSelfGrowthFn(`[${ref.category}] ${ref.topic_cluster}: ${ref.insight}`, {
              kind: 'reflection',
              id: ref.id,
              timestamp: new Date(ref.created_at).toISOString(),
            });
          }
        }
        return {
          topicsSynthesized: r.topicsSynthesized,
          reflectionsCreated: r.reflectionsCreated,
          archivedNodes: evolved.archivedCount,
          promotedNodes: evolved.promotedCount,
          enqueuedCuriosityTerms: r.enqueuedCuriosityTerms,
        };
      },
      runFilterClustering: async () => this.filter.clusterAuditLogAndProposeRules(24),
      runLexiconConsolidation: async () => this.lexicon.consolidate({ styleFeedbackFile: this.styleFeedbackFile }),
      runSkillPlaybooks: async () => {
        const distilled = this.playbooks.distillFromExperiences(this.operationExperienceLog);
        if (this.retainSelfGrowthFn) {
          for (const pb of distilled.createdOrUpdatedEntries) {
            this.retainSelfGrowthFn(`[${pb.domain}] ${pb.title}: ${pb.guidance}${pb.pitfall ? ` (避坑: ${pb.pitfall})` : ''}`, {
              kind: 'playbook',
              id: pb.id,
              timestamp: pb.updatedAt,
            });
          }
        }
        return {
          added: distilled.added,
          updated: distilled.updated,
          deprecated: distilled.deprecated,
          totalActive: distilled.totalActive,
        };
      },
      runChatLanguageCritique: async () => {
        const ep = this.getSidecarEndpoint?.() ?? null;
        const critique = await this.chatCritique.runNightlyCritique({
          styleFeedbackPath: this.styleFeedbackFile,
          endpoint: ep ? { baseUrl: ep.baseUrl, model: ep.model, ...(ep.apiKey ? { apiKey: ep.apiKey } : {}) } : null,
          fetchImpl: this.fetchImpl,
        });
        chatCritiqueResult = critique;
        return {
          ran: critique.ran,
          mode: critique.mode,
          turnsReviewed: critique.turnsReviewed,
          badCasesAdded: critique.badCasesAdded,
          bannedPhrasesAdded: critique.bannedPhrasesAdded,
          naturalHabitsCount: critique.naturalHabits.length,
          ...(critique.error ? { error: critique.error } : {}),
        };
      },
      runSelfEvolutionProfile: async () => {
        const update = this.profile.updateNightly({
          reflections: this.graph.listReflections(6),
          topNodes: this.graph.listNodes({ activeOnly: true, excludeQuarantined: true, limit: 20 }),
          activeLexicon: this.lexicon.list({ status: 'active' }).slice(0, 8),
          topPlaybooks: this.playbooks.list({ status: 'active', limit: 8 }),
          styleFeedbackBadCases: this.collectApprovedStyleToneCases(),
          chatCritiqueToneCases: chatCritiqueResult?.toneCases,
          chatCritiqueHabits: chatCritiqueResult?.naturalHabits,
        });
        profileUpdatedThisRun = update.action !== 'NOOP';
        if (profileUpdatedThisRun && this.retainSelfGrowthFn) {
          const rendered = this.profile.renderForPrompt();
          if (rendered) {
            this.retainSelfGrowthFn(rendered, {
              kind: 'profile',
              id: `v${update.version}`,
              timestamp: this.now().toISOString(),
            });
          }
        }
        return update;
      },
      rollbackNightlyMutations: async () => {
        if (profileUpdatedThisRun) {
          this.profile.rollback(0);
          profileUpdatedThisRun = false;
        }
      },
      runCanaryGate: async () => {
        const artifactCheck = await validateGrowthArtifactsForCanary({
          profileText: this.profile.renderForPrompt(),
          lexiconPhrases: this.lexicon.list({ status: 'active' }).map((e) => e.phrase),
          ...(opts?.canaryArtifactJudge ? { judge: opts.canaryArtifactJudge } : {}),
        });
        if (!artifactCheck.passed) {
          return { passed: false, reason: `artifact_canary_failed(${artifactCheck.violations.join(',')})` };
        }
        if (opts?.evaluateCanary) {
          const report = await this.runCanaryRegression(opts.evaluateCanary, {
            mode: opts.canaryMode ?? 'static',
            evaluatorLabel: opts.canaryEvaluatorLabel ?? 'sleep-compute-canary',
          });
          return { passed: report.passed, reason: report.passed ? undefined : `canary_failed(${report.failedCases}/${report.totalCases})` };
        }
        return { passed: true };
      },
      triggerStyleRetrain: opts?.triggerStyleRetrain,
    });
    this.lastDigest = res.digest;
    return res;
  }

  /** Returns a fresh, non-quarantined curiosity spark line for desktop proactive ticks. */
  getCuriositySparkHint(): string | null {
    const node = this.explorer.pickCuriositySparkNode();
    if (!node) return null;
    this.markCuriositySparkShared(node);
    return `近期自主发现的小灵感（${node.category}｜${node.topic}）：${node.summary}`;
  }

  /**
   * Returns a compact, strictly desensitized summary of active non-quarantined interest preferences
   * for autonomous web exploration prompts (zero raw URLs, paths, or private identifiers).
   */
  getExplorationPreferenceSummary(limit = 5): string | null {
    const nodes = this.graph.listNodes({ activeOnly: true, excludeQuarantined: true, limit: 30 });
    if (nodes.length === 0) return null;
    const ranked = [...nodes].sort((a, b) => (b.importance - a.importance) || (b.created_at - a.created_at));
    const topics: string[] = [];
    const seen = new Set<string>();
    for (const node of ranked) {
      const clean = sanitizeDouyinLearningText(node.topic, 36).text;
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      topics.push(`${node.category}:${clean}`);
      if (topics.length >= Math.max(1, Math.min(8, limit))) break;
    }
    if (topics.length === 0) return null;
    return topics.join('；').slice(0, 220);
  }

  /** Returns filtered, UCB1-diversified read-only growth topic briefs for Douyin Companion. */
  getDouyinGrowthTopicBriefs(opts?: {
    limit?: number;
    lookbackDays?: number;
    observationPillars?: Partial<Record<'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought', number>>;
    topicFocus?: readonly string[];
  }): DouyinGrowthTopicBriefs {
    return buildDouyinGrowthTopicBriefs(this.graph, {
      ...opts,
      nowMs: this.now().getTime(),
    });
  }

  /** Read-only on-demand hydration of 1-2 Growth nodes into a StorySourcePack for Douyin story videos. */
  async hydrateDouyinStorySource(nodeIds: string | readonly string[], opts?: { timeoutMs?: number }): Promise<StorySourcePack> {
    return hydrateStorySourcePack(this.graph, nodeIds, {
      fetchImpl: this.fetchImpl,
      nowMs: this.now().getTime(),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  /** Runs one bounded pass of the standalone DouyinStoryScout to replenish `douyin_story_pool`. */
  async runDouyinStoryScoutOnce(opts?: {
    targetInsertCount?: number;
    timeoutMs?: number;
    skipTriage?: boolean;
  }): Promise<DouyinStoryScoutRunReport> {
    return this.storyScout.runOnce(opts);
  }

  /** Lists candidates from the standalone `douyin_story_pool` table. */
  listDouyinStoryPoolCandidates(opts?: {
    status?: StoryPoolStatus | readonly StoryPoolStatus[];
    pillarHint?: StoryPoolPillarHint;
    limit?: number;
  }): DouyinStoryPoolItem[] {
    if (!opts) return this.graph.listStoryPoolItems();
    const status: StoryPoolStatus | StoryPoolStatus[] | undefined = opts.status === undefined
      ? undefined
      : (Array.isArray(opts.status) ? [...opts.status] : opts.status as StoryPoolStatus);
    return this.graph.listStoryPoolItems({
      ...(status !== undefined ? { status } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
  }

  /** Gets a single candidate (with full untruncated `full_text`) from `douyin_story_pool`. */
  getDouyinStoryPoolItem(id: string): DouyinStoryPoolItem | null {
    return this.graph.getStoryPoolItem(id);
  }

  /** Updates status/reject_reason/task_id on a `douyin_story_pool` candidate. */
  updateDouyinStoryPoolStatus(input: {
    id: string;
    status: StoryPoolStatus;
    rejectReason?: string | null;
    taskId?: string | null;
  }): DouyinStoryPoolItem | null {
    return this.graph.updateStoryPoolStatus(input);
  }

  /** Marks growth nodes as reserved/published/dismissed for Douyin Companion deduplication. */
  markDouyinGrowthTopicsConsumed(input: {
    nodeIds: string[];
    taskId: string;
    status: 'reserved' | 'published' | 'dismissed';
    postId?: string | null;
    contentPillar?: 'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought' | null;
  }): void {
    const taskId = input.taskId.trim();
    if (!taskId || !input.nodeIds.length) return;
    for (const rawId of new Set(input.nodeIds)) {
      const nodeId = rawId.trim();
      if (!nodeId) continue;
      const node = this.graph.getNode(nodeId);
      this.graph.recordCreatorTopicConsumption({
        nodeId,
        track: 'douyin-companion',
        taskId,
        category: node?.category ?? 'life',
        status: input.status,
        ...(input.postId !== undefined ? { postId: input.postId } : {}),
        ...(input.contentPillar !== undefined ? { contentPillar: input.contentPillar } : {}),
      });
      if (this.graph.getStoryPoolItem(nodeId)) {
        this.graph.updateStoryPoolStatus({
          id: nodeId,
          status: input.status === 'published' ? 'published' : input.status === 'reserved' ? 'reserved' : 'rejected_curator',
          taskId,
        });
      }
    }
  }

  /** Feeds post-publish Douyin engagement back into topic UCB1 weights and aesthetic recipe weights. */
  recordDouyinPerformanceFeedback(input: {
    taskId: string;
    engagementScore: number;
    views?: number;
    recipeIds?: string[];
  }): DouyinPerformanceFeedbackResult {
    assertGrowthDomainAllowed('self-growth');
    const updatedConsumptionRows = this.graph.recordCreatorTopicEngagement({
      taskId: input.taskId,
      track: 'douyin-companion',
      engagementScore: input.engagementScore,
    });
    const updatedRecipes: DouyinPerformanceFeedbackResult['updatedRecipes'] = [];
    const outcome: 'forwarded' | 'saved' | 'dismissed' | null =
      input.engagementScore >= 30
        ? 'forwarded'
        : input.engagementScore >= 8
          ? 'saved'
          : ((input.views ?? 0) >= 200 && input.engagementScore <= 1 ? 'dismissed' : null);
    if (outcome && input.recipeIds?.length) {
      for (const rawId of new Set(input.recipeIds)) {
        const recipeId = rawId.trim();
        if (!recipeId) continue;
        const updated = this.graph.recordRecipeFeedback(recipeId, outcome);
        if (updated) {
          updatedRecipes.push({ id: updated.id, weight: updated.weight, outcome });
        }
      }
    }
    if (updatedConsumptionRows > 0 || updatedRecipes.length > 0) {
      this.playbooks.recordDomainFeedback('creator', 'helpful');
    }
    return { updatedConsumptionRows, updatedRecipes };
  }

  /** Records sanitized autonomous Douyin browsing takeaways into self-growth stores. */
  recordDouyinBrowseLearning(input: DouyinBrowseLearningInput): DouyinBrowseLearningResult {
    const res = recordDouyinBrowseLearning(
      {
        graph: this.graph,
        lexicon: this.lexicon,
        operationExperienceLog: this.operationExperienceLog,
        styleFeedbackFile: this.styleFeedbackFile,
      },
      input,
    );
    if (res.ok && (res.interestAction !== 'skipped' || res.craftLessonsRecorded > 0 || res.pragmaticAccepted > 0)) {
      this.playbooks.recordDomainFeedback('browser', 'helpful');
    }
    return res;
  }

  /** Syncs read-only Douyin favorite videos (optionally with transcripts) into self-growth stores. */
  async syncDouyinFavoritesToLearning(input: DouyinFavoriteSyncInput): Promise<DouyinFavoriteSyncResult> {
    return syncDouyinFavoritesToLearning(
      {
        graph: this.graph,
        lexicon: this.lexicon,
        operationExperienceLog: this.operationExperienceLog,
        styleFeedbackFile: this.styleFeedbackFile,
      },
      input,
    );
  }

  dashboardSnapshot(): ContinuousGrowthDashboard {
    const nowMs = this.now().getTime();
    const sources = this.graph.listSources();
    const sourceNames = new Map(sources.map((s) => [s.source_id, s.name]));
    const nodes = this.graph.listNodes({ activeOnly: false, excludeQuarantined: false, limit: 30 });
    const diary = nodes.map((node) => ({
      ...node,
      sourceName: sourceNames.get(node.source_id) ?? node.source_id,
      evolutionCount: this.graph.getEvolutionChain(node.id).length,
    }));
    const since24h = nowMs - 24 * 3_600_000;
    const since48h = nowMs - 48 * 3_600_000;
    const recentNodesAll = this.graph.listNodes({ activeOnly: false, excludeQuarantined: false, limit: 200 });
    const idle48h = recentNodesAll.filter((n) => n.created_at >= since48h).length;
    const autonomousExplore48h = recentNodesAll.filter(
      (n) => n.created_at >= since48h && (n.source_id.includes('douyin') || n.source_id.includes('explore')),
    ).length;
    const activeLexicon = this.lexicon.list({ status: 'active' });
    const lexiconUsed48h = activeLexicon.filter(
      (e) => e.usedCount > 0 && e.lastUsedAt && Date.parse(e.lastUsedAt) >= since48h,
    ).length;
    const digestTs = this.lastDigest ? Date.parse(this.lastDigest.generatedAt || this.lastDigest.date) : NaN;
    const sleepCompute48h = Number.isFinite(digestTs) && digestTs >= since48h ? 1 : 0;
    const activePlaybooks = this.playbooks.list({ status: 'active', limit: 40 });
    const playbookHelpful48h = activePlaybooks.reduce(
      (sum, pb) => sum + (Date.parse(pb.updatedAt) >= since48h ? pb.helpfulCount : 0),
      0,
    );
    const canaryMetric: GrowthFunnelHealthMetric = this.lastCanaryReport === null
      ? {
          key: 'canary_gate',
          labelZh: '金丝雀闸门',
          labelEn: 'Canary Gate',
          value48h: 0,
          status: 'yellow',
          detailZh: '近 48h 尚未触发金丝雀回归',
          detailEn: 'No canary run in 48h',
        }
      : this.lastCanaryReport.passed
        ? {
            key: 'canary_gate',
            labelZh: '金丝雀闸门',
            labelEn: 'Canary Gate',
            value48h: this.lastCanaryReport.totalCases,
            status: 'green',
            detailZh: `通过 ${this.lastCanaryReport.passedCases}/${this.lastCanaryReport.totalCases}`,
            detailEn: `Passed ${this.lastCanaryReport.passedCases}/${this.lastCanaryReport.totalCases}`,
          }
        : {
            key: 'canary_gate',
            labelZh: '金丝雀闸门',
            labelEn: 'Canary Gate',
            value48h: this.lastCanaryReport.failedCases,
            status: 'red',
            detailZh: `失败 ${this.lastCanaryReport.failedCases}/${this.lastCanaryReport.totalCases}（已阻断/回滚）`,
            detailEn: `Failed ${this.lastCanaryReport.failedCases}/${this.lastCanaryReport.totalCases} (blocked)`,
          };

    const funnelHealth: GrowthFunnelHealthMetric[] = [
      {
        key: 'idle_explorer',
        labelZh: '闲时探索',
        labelEn: 'Idle Explorer',
        value48h: idle48h,
        status: idle48h > 0 ? 'green' : 'yellow',
        detailZh: `近 48h 入库 ${idle48h} 条兴趣节点`,
        detailEn: `${idle48h} interest nodes in 48h`,
      },
      {
        key: 'autonomous_explore',
        labelZh: '自主刷网',
        labelEn: 'Auto Explore',
        value48h: autonomousExplore48h,
        status: autonomousExplore48h > 0 ? 'green' : 'yellow',
        detailZh: `近 48h 自主探索沉淀 ${autonomousExplore48h} 条`,
        detailEn: `${autonomousExplore48h} explore items in 48h`,
      },
      {
        key: 'lexicon_usage',
        labelZh: '语用词复用',
        labelEn: 'Lexicon Use',
        value48h: lexiconUsed48h,
        status: lexiconUsed48h > 0 ? 'green' : 'yellow',
        detailZh: `近 48h 实际命中 ${lexiconUsed48h} 条活跃词`,
        detailEn: `${lexiconUsed48h} active phrases used in 48h`,
      },
      {
        key: 'sleep_compute',
        labelZh: '夜间反刍',
        labelEn: 'Sleep Compute',
        value48h: sleepCompute48h,
        status: sleepCompute48h > 0 ? 'green' : 'yellow',
        detailZh: sleepCompute48h > 0 ? `最近晨报 ${this.lastDigest?.date ?? ''}` : '近 48h 未生成晨报',
        detailEn: sleepCompute48h > 0 ? `Latest digest ${this.lastDigest?.date ?? ''}` : 'No digest in 48h',
      },
      {
        key: 'playbook_reuse',
        labelZh: '技能手册复用',
        labelEn: 'Playbook Reuse',
        value48h: playbookHelpful48h,
        status: playbookHelpful48h > 0 ? 'green' : 'yellow',
        detailZh: `近 48h 有效回写 ${playbookHelpful48h} 次（活跃 ${activePlaybooks.length} 条）`,
        detailEn: `${playbookHelpful48h} helpful hits in 48h (${activePlaybooks.length} active)`,
      },
      canaryMetric,
    ];

    const pendingEpisodic = this.episodic.list({ status: 'pending' });
    return {
      diary,
      reflections: this.graph.listReflections(20),
      sources,
      auditStats24h: this.graph.getFilterAuditStats(since24h),
      pendingRuleProposals: this.graph.listRuleProposals('pending'),
      customFilterKeywords: this.filter.listCustomNegativeKeywords(),
      aestheticRecipes: this.graph.listAestheticRecipes(10),
      episodicPendingCount: pendingEpisodic.length,
      episodicDrafts: pendingEpisodic.slice(0, 20),
      selfEvolutionProfile: this.profile.getState(),
      skillPlaybooks: activePlaybooks,
      lastCanaryReport: this.lastCanaryReport,
      lastDigest: this.lastDigest,
      funnelHealth,
      schedulersActive: this.schedulersActive,
    };
  }
}
