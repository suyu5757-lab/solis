/**
 * Sleep-time Compute Orchestrator (Phase G0.5 + G2 + G4):
 * Runs serially in the 03:30 maintenance window BEFORE Style-Rewriter LoRA retraining so memory
 * consolidation, reflection tree synthesis, and filter-rule clustering never contend for CPU/GPU.
 * Produces a strictly desensitized daily `growth-digest-YYYY-MM-DD.json`.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeState } from '../state-file.ts';
import { assertGrowthDomainAllowed } from './constitution-lock.ts';
import type { EpisodicFeedbackCollector } from './episodic-feedback.ts';
import type { OperationExperienceLog } from './operation-experience.ts';
import type { LexiconConsolidationResult } from './pragmatic-lexicon.ts';

export const DEFAULT_SLEEP_LOCK_STALE_MS = 2 * 3_600_000;

/** Formats a Date as local YYYY-MM-DD so 03:30 local runs align with the local calendar day. */
export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

interface SleepLockPayload {
  pid: number;
  owner: string;
  acquiredAt: string;
  acquiredAtMs: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Acquires a cross-process file mutex (`sleep-compute.lock`) shared between Core's 03:30
 * Sleep-Time Compute and any external LaunchAgent (`auto_retrain_rewriter.py`) so the two
 * never contend for CPU/GPU or double-trigger LoRA retraining.
 */
export function acquireSleepComputeLock(
  lockFile: string,
  nowMs: number = Date.now(),
  opts?: { owner?: string; staleMs?: number; pid?: number },
): { acquired: true; release: () => void } | { acquired: false; holder?: SleepLockPayload } {
  const staleMs = opts?.staleMs ?? DEFAULT_SLEEP_LOCK_STALE_MS;
  const payload: SleepLockPayload = {
    pid: opts?.pid ?? process.pid,
    owner: opts?.owner ?? 'coopanion-core-sleep-compute',
    acquiredAt: new Date(nowMs).toISOString(),
    acquiredAtMs: nowMs,
  };
  mkdirSync(dirname(lockFile), { recursive: true });

  const tryCreate = (): boolean => {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
      throw err;
    }
  };

  if (tryCreate()) {
    return {
      acquired: true,
      release: () => {
        try { unlinkSync(lockFile); } catch { /* already released */ }
      },
    };
  }

  // Inspect existing lock to see if it is stale (dead PID or expired TTL)
  let holder: SleepLockPayload | undefined;
  try {
    if (existsSync(lockFile)) {
      holder = JSON.parse(readFileSync(lockFile, 'utf8')) as SleepLockPayload;
    }
  } catch { /* corrupt lock file treated as stale */ }

  const ageMs = holder && typeof holder.acquiredAtMs === 'number' ? nowMs - holder.acquiredAtMs : Number.POSITIVE_INFINITY;
  const alive = holder && typeof holder.pid === 'number' ? isPidAlive(holder.pid) : false;
  if (!holder || !alive || ageMs >= staleMs) {
    try { unlinkSync(lockFile); } catch { /* raced */ }
    if (tryCreate()) {
      return {
        acquired: true,
        release: () => {
          try { unlinkSync(lockFile); } catch { /* already released */ }
        },
      };
    }
  }

  return { acquired: false, ...(holder ? { holder } : {}) };
}

export interface ReflectionSynthesisResult {
  topicsSynthesized: number;
  reflectionsCreated: number;
  archivedNodes?: number;
  promotedNodes?: number;
  enqueuedCuriosityTerms?: string[];
}

export interface SelfEvolutionDigestSummary {
  action: 'ADD' | 'UPDATE' | 'NOOP';
  version: number;
  changedFacets: string[];
  renderedPromptChars: number;
  rolledBack?: boolean;
}

export interface SkillPlaybookDigestSummary {
  added: number;
  updated: number;
  deprecated: number;
  totalActive: number;
}

export interface ChatLanguageCritiqueDigestSummary {
  ran: boolean;
  mode: 'llm' | 'heuristic' | 'skipped';
  turnsReviewed: number;
  badCasesAdded: number;
  bannedPhrasesAdded: number;
  naturalHabitsCount: number;
  error?: string;
}

export interface FilterClusterResult {
  autoBlockedDomains: string[];
  proposalsCreated: number;
}

export interface RetrainTriggerDecision {
  checked: boolean;
  eligible: boolean;
  untrainedBadCases: number;
  threshold: number;
  triggered: boolean;
  blockedReason?: string;
}

export interface DailyGrowthDigest {
  date: string;
  generatedAt: string;
  domain: 'self-growth';
  episodicSignals: {
    negativeCount: number;
    positiveCount: number;
    pendingCandidates: number;
    promotedToStyleFeedback: number;
    autoDraftedRewrites?: number;
  };
  wechatOpsLessonsCount: number;
  reflections: ReflectionSynthesisResult;
  filterClustering: FilterClusterResult;
  lexicon?: LexiconConsolidationResult;
  chatLanguageCritique?: ChatLanguageCritiqueDigestSummary;
  selfEvolution?: SelfEvolutionDigestSummary;
  skillPlaybooks?: SkillPlaybookDigestSummary;
  canaryGate?: {
    ran: boolean;
    passed: boolean;
    reason?: string;
    rolledBack?: boolean;
  };
  retrain: RetrainTriggerDecision;
}

export interface SleepComputeDeps {
  digestDir: string;
  /** Cross-process mutex lock file shared with external 03:30 LaunchAgent (`auto_retrain_rewriter.py`). */
  lockFile?: string;
  lockOwner?: string;
  lockStaleMs?: number;
  episodicCollector: EpisodicFeedbackCollector;
  styleFeedbackFile?: string;
  operationExperienceLog?: OperationExperienceLog | null;
  /** Optional Phase 3.1 hook: auto-draft desensitized rewrites for pending negative episodic signals. */
  runEpisodicAutoDraft?: () => Promise<{ drafted: number }>;
  /** Optional G2/Phase 2.1 hook: evolve/decay graph + synthesize high-level reflections into `self-growth` domain. */
  runReflectionTree?: () => Promise<ReflectionSynthesisResult>;
  /** Optional G2 hook: cluster L2 blocks and emit filter rule proposals. */
  runFilterClustering?: () => Promise<FilterClusterResult>;
  /** Optional Phase 5 hook: quota-balanced pragmatic lexicon consolidation (serial, before LoRA retrain). */
  runLexiconConsolidation?: () => Promise<LexiconConsolidationResult>;
  /** Optional Phase 2.3 hook: distill domain-scoped skill playbooks from operation experiences. */
  runSkillPlaybooks?: () => Promise<SkillPlaybookDigestSummary>;
  /** Optional nightly hook: review today's desensitized desktop chats via LLM to spot robotic phrasing. */
  runChatLanguageCritique?: () => Promise<ChatLanguageCritiqueDigestSummary>;
  /** Optional Phase 2.2 hook: update self-evolution profile from nightly reflections/lexicon/playbooks. */
  runSelfEvolutionProfile?: () => Promise<SelfEvolutionDigestSummary>;
  /** Optional Phase 3.3 rollback hook invoked if canary gate fails after nightly mutations. */
  rollbackNightlyMutations?: () => Promise<void>;
  /** Optional G4/Phase 3.3 hook: canary regression gate before allowing nightly mutations/retrain. */
  runCanaryGate?: () => Promise<{ passed: boolean; reason?: string }>;
  /** Optional hook: invoke `auto_retrain_rewriter.py` serially after sleep compute. */
  triggerStyleRetrain?: () => Promise<boolean>;
  retrainThreshold?: number;
  now?: () => Date;
}

export async function runSleepTimeCompute(deps: SleepComputeDeps): Promise<{
  digest: DailyGrowthDigest;
  digestPath: string;
  skippedDueToLock?: boolean;
}> {
  // Enforce strict domain boundary: sleep-time compute operates strictly in `self-growth`.
  assertGrowthDomainAllowed('self-growth');

  const now = (deps.now ?? (() => new Date()))();
  const dateStr = formatLocalDate(now);
  const digestPath = join(deps.digestDir, `growth-digest-${dateStr}.json`);

  let releaseLock: (() => void) | null = null;
  if (deps.lockFile) {
    const lock = acquireSleepComputeLock(deps.lockFile, now.getTime(), {
      owner: deps.lockOwner,
      staleMs: deps.lockStaleMs,
    });
    if (!lock.acquired) {
      const skippedDigest: DailyGrowthDigest = {
        date: dateStr,
        generatedAt: now.toISOString(),
        domain: 'self-growth',
        episodicSignals: { negativeCount: 0, positiveCount: 0, pendingCandidates: 0, promotedToStyleFeedback: 0 },
        wechatOpsLessonsCount: 0,
        reflections: { topicsSynthesized: 0, reflectionsCreated: 0 },
        filterClustering: { autoBlockedDomains: [], proposalsCreated: 0 },
        retrain: {
          checked: Boolean(deps.styleFeedbackFile),
          eligible: false,
          untrainedBadCases: 0,
          threshold: deps.retrainThreshold ?? 10,
          triggered: false,
          blockedReason: `sleep_lock_held_by:${lock.holder?.owner ?? 'unknown'}(pid=${lock.holder?.pid ?? '?'})`,
        },
      };
      return { digest: skippedDigest, digestPath, skippedDueToLock: true };
    }
    releaseLock = lock.release;
  }

  try {
    const sinceIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();

    // 1. Optional Phase 3.1: auto-draft desensitized rewrites for pending negative signals
    let autoDraftedRewrites = 0;
    if (deps.runEpisodicAutoDraft) {
      const draftRes = await deps.runEpisodicAutoDraft();
      autoDraftedRewrites = draftRes.drafted;
    }

    // Collect last 24h episodic signals and promote approved bad-cases to style-feedback.json
    const recentSignals = deps.episodicCollector.list({ sinceIso });
    const negativeCount = recentSignals.filter((s) => s.polarity === 'negative').length;
    const positiveCount = recentSignals.filter((s) => s.polarity === 'positive').length;
    const pendingCandidates = deps.episodicCollector.list({ status: 'pending' }).length;

    let promotedToStyleFeedback = 0;
    let totalUntrained = 0;
    if (deps.styleFeedbackFile) {
      const promo = deps.episodicCollector.promoteApprovedToStyleFeedback(deps.styleFeedbackFile);
      promotedToStyleFeedback = promo.promoted;
      totalUntrained = promo.totalUntrained;
    }

    // 2. Count recent wechat_ops lessons from operation-experiences.jsonl
    const opsRecords = deps.operationExperienceLog?.recallRelevant({
      provider: 'wechat',
      category: 'wechat_ops',
      limit: 50,
      includeFailed: true,
      deduplicate: false,
    }) ?? [];
    const wechatOpsLessonsCount = opsRecords.filter((r) => r.createdAt >= sinceIso).length;

    // 3. Run G2/Phase 2.1 Reflection Tree synthesis & interest graph evolution (serial, before retrain)
    const reflections: ReflectionSynthesisResult = deps.runReflectionTree
      ? await deps.runReflectionTree()
      : { topicsSynthesized: 0, reflectionsCreated: 0 };

    // 4. Run G2 Filter Audit clustering (serial, before retrain)
    const filterClustering: FilterClusterResult = deps.runFilterClustering
      ? await deps.runFilterClustering()
      : { autoBlockedDomains: [], proposalsCreated: 0 };

    // 4.5. Run Phase 5 Pragmatic Lexicon consolidation (serial, inside sleep-compute.lock, before retrain)
    const lexicon: LexiconConsolidationResult | undefined = deps.runLexiconConsolidation
      ? await deps.runLexiconConsolidation()
      : undefined;

    // 4.6. Run Phase 2.3 Skill Playbook distillation (serial)
    const skillPlaybooks: SkillPlaybookDigestSummary | undefined = deps.runSkillPlaybooks
      ? await deps.runSkillPlaybooks()
      : undefined;

    // 4.65. Run nightly desktop-chat language self-critique (before profile update so tone notes flow in)
    const chatLanguageCritique: ChatLanguageCritiqueDigestSummary | undefined = deps.runChatLanguageCritique
      ? await deps.runChatLanguageCritique()
      : undefined;

    // 4.7. Run Phase 2.2 Self-Evolution Profile nightly update (serial)
    const selfEvolution: SelfEvolutionDigestSummary | undefined = deps.runSelfEvolutionProfile
      ? await deps.runSelfEvolutionProfile()
      : undefined;

    // 4.8. Phase 3.3: Decoupled Canary Regression Gate — runs whenever ANY nightly mutation occurred
    // or when Style-Rewriter retrain is eligible, independent of triggerStyleRetrain.
    const threshold = deps.retrainThreshold ?? 10;
    const hasNightlyMutation =
      (selfEvolution !== undefined && selfEvolution.action !== 'NOOP')
      || (lexicon !== undefined && lexicon.promoted > 0)
      || promotedToStyleFeedback > 0
      || (chatLanguageCritique !== undefined && (chatLanguageCritique.badCasesAdded > 0 || chatLanguageCritique.bannedPhrasesAdded > 0))
      || (skillPlaybooks !== undefined && (skillPlaybooks.added > 0 || skillPlaybooks.updated > 0));
    const retrainEligible = totalUntrained >= threshold;

    let canaryGate: DailyGrowthDigest['canaryGate'];
    let canaryFailedReason: string | undefined;
    if (deps.runCanaryGate && (hasNightlyMutation || (retrainEligible && Boolean(deps.triggerStyleRetrain)))) {
      const gate = await deps.runCanaryGate();
      let rolledBack = false;
      if (!gate.passed) {
        canaryFailedReason = gate.reason ?? 'canary_regression_failed';
        if (hasNightlyMutation && deps.rollbackNightlyMutations) {
          await deps.rollbackNightlyMutations();
          rolledBack = true;
          if (selfEvolution) selfEvolution.rolledBack = true;
        }
      }
      canaryGate = {
        ran: true,
        passed: gate.passed,
        ...(canaryFailedReason ? { reason: canaryFailedReason } : {}),
        ...(rolledBack ? { rolledBack } : {}),
      };
    }

    // 5. Check Style-Rewriter incremental retrain eligibility (serially after memory work & canary gate)
    const retrain: RetrainTriggerDecision = {
      checked: Boolean(deps.styleFeedbackFile),
      eligible: retrainEligible,
      untrainedBadCases: totalUntrained,
      threshold,
      triggered: false,
      ...(canaryFailedReason && retrainEligible ? { blockedReason: canaryFailedReason } : {}),
    };

    if (retrain.eligible && deps.triggerStyleRetrain && !retrain.blockedReason) {
      retrain.triggered = await deps.triggerStyleRetrain();
    }

    const digest: DailyGrowthDigest = {
      date: dateStr,
      generatedAt: now.toISOString(),
      domain: 'self-growth',
      episodicSignals: {
        negativeCount,
        positiveCount,
        pendingCandidates,
        promotedToStyleFeedback,
        ...(autoDraftedRewrites > 0 ? { autoDraftedRewrites } : {}),
      },
      wechatOpsLessonsCount,
      reflections,
      filterClustering,
      ...(lexicon ? { lexicon } : {}),
      ...(chatLanguageCritique ? { chatLanguageCritique } : {}),
      ...(selfEvolution ? { selfEvolution } : {}),
      ...(skillPlaybooks ? { skillPlaybooks } : {}),
      ...(canaryGate ? { canaryGate } : {}),
      retrain,
    };

    mkdirSync(deps.digestDir, { recursive: true });
    writeState(digestPath, `${JSON.stringify(digest, null, 2)}\n`);

    return { digest, digestPath };
  } finally {
    releaseLock?.();
  }
}
