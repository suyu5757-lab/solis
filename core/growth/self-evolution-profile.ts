/**
 * Self-Evolution Profile Store (`self-evolution-profile.json`, Phase 2.2):
 * Maintains Xi's evolving, bounded, non-constitutional self-portrait across five facets:
 * - `tastes`: distilled aesthetic/cultural preferences
 * - `curiosities`: active topics Xi is currently exploring
 * - `expressionHabits`: natural conversational phrasing habits
 * - `skillStrengths`: verified operational strengths distilled from playbooks
 * - `interactionToneNotes`: concise, deduplicated "避免表达 → 自然替代" avoidance rules distilled from approved feedback
 *
 * Strictly confined to `self-growth`; never touches frozen core constitution files
 * (`CONSTITUTION.md`, `ORIENTATION.md`, `SELF.md`, `PARTNER.md`).
 * Keeps up to 5 rolling snapshots for instant rollback (e.g. on canary gate failure).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeState } from '../state-file.ts';
import { assertGrowthDomainAllowed, assertGrowthWriteAllowed } from './constitution-lock.ts';
import { isProfileItemSafeForCanary } from './canary-gate.ts';
import { detectPseudoHumanExperience } from '../worlds/wechat/style.ts';
import type { InterestNode, InterestReflection } from './interest-graph.ts';
import type { PragmaticLexiconEntry } from './pragmatic-lexicon.ts';
import type { SkillPlaybookEntry } from './skill-playbooks.ts';

export const SELF_EVOLUTION_MAX_PROMPT_CHARS = 500;
const MAX_ITEMS_PER_FACET = 6;
const MAX_HISTORY_SNAPSHOTS = 5;

export interface SelfEvolutionProfileData {
  tastes: string[];
  curiosities: string[];
  expressionHabits: string[];
  skillStrengths: string[];
  interactionToneNotes: string[];
}

export interface SelfEvolutionSnapshot {
  version: number;
  savedAt: string;
  reason: string;
  profile: SelfEvolutionProfileData;
}

export interface SelfEvolutionProfileState {
  version: number;
  domain: 'self-growth';
  updatedAt: string;
  profile: SelfEvolutionProfileData;
  history: SelfEvolutionSnapshot[];
}

export type ProfileUpdateAction = 'ADD' | 'UPDATE' | 'NOOP';

export interface SelfEvolutionUpdateResult {
  action: ProfileUpdateAction;
  version: number;
  changedFacets: Array<keyof SelfEvolutionProfileData>;
  renderedPromptChars: number;
}

export interface StyleFeedbackToneCase {
  id?: string;
  bad: string;
  good: string;
  note?: string;
}

export interface NightlyProfileInput {
  reflections?: readonly InterestReflection[];
  topNodes?: readonly InterestNode[];
  activeLexicon?: readonly PragmaticLexiconEntry[];
  topPlaybooks?: readonly SkillPlaybookEntry[];
  styleFeedbackBadCases?: readonly StyleFeedbackToneCase[];
  chatCritiqueToneCases?: readonly StyleFeedbackToneCase[];
  chatCritiqueHabits?: readonly string[];
  reason?: string;
}

function emptyProfile(): SelfEvolutionProfileData {
  return {
    tastes: [],
    curiosities: [],
    expressionHabits: [],
    skillStrengths: [],
    interactionToneNotes: [],
  };
}

function condenseToneSide(raw: string, maxLen = 18): string {
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[「」『』“”"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const firstClause = cleaned.split(/[。！？!?；;，,]/)[0]?.trim() ?? '';
  if (firstClause.length >= 4 && firstClause.length <= maxLen) return firstClause;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Distills approved bad→good phrasing corrections into concise, deduplicated
 * `避免「bad」→「good」` rules (newest first, strictly length-bounded to prevent prompt bloat).
 */
export function distillInteractionToneNotes(
  cases: readonly StyleFeedbackToneCase[],
  maxItems = MAX_ITEMS_PER_FACET,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = cases.length - 1; i >= 0; i -= 1) {
    const item = cases[i];
    if (!item) continue;
    const bad = condenseToneSide(String(item.bad ?? ''), 16);
    const good = condenseToneSide(String(item.good ?? ''), 16);
    if (bad.length < 2 || good.length < 2 || bad === good) continue;
    if (detectPseudoHumanExperience(good).matched) continue;
    const key = `${bad.toLowerCase()}=>${good.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sanitizeLine(`避免「${bad}」→「${good}」`, 44));
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeLine(raw: string, maxLen = 48): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function mergeFacet(
  existing: readonly string[],
  incoming: readonly string[],
  facet: keyof SelfEvolutionProfileData,
  maxItems = MAX_ITEMS_PER_FACET,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const clean = sanitizeLine(raw);
    if (!clean || clean.length < 2) return;
    if (detectPseudoHumanExperience(clean).matched) return;
    if (!isProfileItemSafeForCanary(clean, facet)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const item of incoming) add(item);
  for (const item of existing) {
    if (out.length >= maxItems) break;
    add(item);
  }
  return out.slice(0, maxItems);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class SelfEvolutionProfileStore {
  private readonly filePath: string;
  private readonly now: () => Date;
  private state: SelfEvolutionProfileState;

  constructor(filePath: string, opts?: { now?: () => Date }) {
    assertGrowthDomainAllowed('self-growth');
    assertGrowthWriteAllowed(filePath);
    this.filePath = filePath;
    this.now = opts?.now ?? (() => new Date());
    this.state = this.load();
  }

  private load(): SelfEvolutionProfileState {
    if (!existsSync(this.filePath)) {
      return {
        version: 0,
        domain: 'self-growth',
        updatedAt: this.now().toISOString(),
        profile: emptyProfile(),
        history: [],
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SelfEvolutionProfileState>;
      const p = parsed.profile ?? emptyProfile();
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 0,
        domain: 'self-growth',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : this.now().toISOString(),
        profile: {
          tastes: Array.isArray(p.tastes) ? p.tastes.map((x) => sanitizeLine(String(x))).filter(Boolean).slice(0, MAX_ITEMS_PER_FACET) : [],
          curiosities: Array.isArray(p.curiosities) ? p.curiosities.map((x) => sanitizeLine(String(x))).filter(Boolean).slice(0, MAX_ITEMS_PER_FACET) : [],
          expressionHabits: Array.isArray(p.expressionHabits) ? p.expressionHabits.map((x) => sanitizeLine(String(x))).filter(Boolean).slice(0, MAX_ITEMS_PER_FACET) : [],
          skillStrengths: Array.isArray(p.skillStrengths) ? p.skillStrengths.map((x) => sanitizeLine(String(x))).filter(Boolean).slice(0, MAX_ITEMS_PER_FACET) : [],
          interactionToneNotes: Array.isArray(p.interactionToneNotes) ? p.interactionToneNotes.map((x) => sanitizeLine(String(x), 44)).filter(Boolean).slice(0, MAX_ITEMS_PER_FACET) : [],
        },
        history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY_SNAPSHOTS) : [],
      };
    } catch {
      return {
        version: 0,
        domain: 'self-growth',
        updatedAt: this.now().toISOString(),
        profile: emptyProfile(),
        history: [],
      };
    }
  }

  private save(): void {
    assertGrowthWriteAllowed(this.filePath);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeState(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  getState(): SelfEvolutionProfileState {
    return {
      ...this.state,
      profile: {
        tastes: [...this.state.profile.tastes],
        curiosities: [...this.state.profile.curiosities],
        expressionHabits: [...this.state.profile.expressionHabits],
        skillStrengths: [...this.state.profile.skillStrengths],
        interactionToneNotes: [...this.state.profile.interactionToneNotes],
      },
      history: this.state.history.map((snap) => ({
        ...snap,
        profile: {
          tastes: [...snap.profile.tastes],
          curiosities: [...snap.profile.curiosities],
          expressionHabits: [...snap.profile.expressionHabits],
          skillStrengths: [...snap.profile.skillStrengths],
          interactionToneNotes: [...(snap.profile.interactionToneNotes ?? [])],
        },
      })),
    };
  }

  getInteractionToneNotes(maxItems = 4): string[] {
    return this.state.profile.interactionToneNotes.slice(0, Math.max(0, maxItems));
  }

  /**
   * Nightly incremental profile update with Mem0-like ADD/UPDATE/NOOP semantics.
   * Saves a rolling snapshot (max 5) before mutating so canary regression can roll back cleanly.
   */
  updateNightly(input: NightlyProfileInput): SelfEvolutionUpdateResult {
    assertGrowthDomainAllowed('self-growth');
    const hadAnyBefore =
      this.state.profile.tastes.length > 0
      || this.state.profile.curiosities.length > 0
      || this.state.profile.expressionHabits.length > 0
      || this.state.profile.skillStrengths.length > 0
      || this.state.profile.interactionToneNotes.length > 0;

    const incomingTastes: string[] = [];
    for (const ref of (input.reflections ?? []).slice(0, 4)) {
      const line = sanitizeLine(`${ref.category}：${ref.topic_cluster}`, 42);
      if (line) incomingTastes.push(line);
    }
    for (const node of (input.topNodes ?? []).filter((n) => n.stance === 'fond' || n.stance === 'inspired').slice(0, 4)) {
      const line = sanitizeLine(node.topic, 32);
      if (line) incomingTastes.push(line);
    }

    const incomingCuriosities: string[] = [];
    for (const node of (input.topNodes ?? []).filter((n) => n.stance === 'curious').slice(0, 5)) {
      const line = sanitizeLine(node.topic, 32);
      if (line) incomingCuriosities.push(line);
    }

    const incomingHabits: string[] = [];
    for (const habit of (input.chatCritiqueHabits ?? []).slice(0, 4)) {
      const line = sanitizeLine(habit, 36);
      if (line) incomingHabits.push(line);
    }
    for (const entry of (input.activeLexicon ?? []).slice(0, 5)) {
      const line = sanitizeLine(`${entry.phrase}（${entry.whenToUse.slice(0, 18)}）`, 36);
      if (line) incomingHabits.push(line);
    }

    const incomingSkills: string[] = [];
    for (const pb of (input.topPlaybooks ?? []).filter((p) => p.status === 'active').slice(0, 5)) {
      const line = sanitizeLine(`[${pb.domain}] ${pb.title}`, 40);
      if (line) incomingSkills.push(line);
    }

    const mergedToneCases: StyleFeedbackToneCase[] = [
      ...(input.styleFeedbackBadCases ?? []),
      ...(input.chatCritiqueToneCases ?? []),
    ];
    const incomingToneNotes = distillInteractionToneNotes(mergedToneCases, MAX_ITEMS_PER_FACET);

    const nextProfile: SelfEvolutionProfileData = {
      tastes: mergeFacet(this.state.profile.tastes, incomingTastes, 'tastes'),
      curiosities: mergeFacet(this.state.profile.curiosities, incomingCuriosities, 'curiosities'),
      expressionHabits: mergeFacet(this.state.profile.expressionHabits, incomingHabits, 'expressionHabits'),
      skillStrengths: mergeFacet(this.state.profile.skillStrengths, incomingSkills, 'skillStrengths'),
      interactionToneNotes: mergeFacet(this.state.profile.interactionToneNotes, incomingToneNotes, 'interactionToneNotes'),
    };

    const changedFacets: Array<keyof SelfEvolutionProfileData> = [];
    if (!sameList(this.state.profile.tastes, nextProfile.tastes)) changedFacets.push('tastes');
    if (!sameList(this.state.profile.curiosities, nextProfile.curiosities)) changedFacets.push('curiosities');
    if (!sameList(this.state.profile.expressionHabits, nextProfile.expressionHabits)) changedFacets.push('expressionHabits');
    if (!sameList(this.state.profile.skillStrengths, nextProfile.skillStrengths)) changedFacets.push('skillStrengths');
    if (!sameList(this.state.profile.interactionToneNotes, nextProfile.interactionToneNotes)) changedFacets.push('interactionToneNotes');

    if (changedFacets.length === 0) {
      return {
        action: 'NOOP',
        version: this.state.version,
        changedFacets: [],
        renderedPromptChars: this.renderForPrompt().length,
      };
    }

    const nowIso = this.now().toISOString();
    const snapshot: SelfEvolutionSnapshot = {
      version: this.state.version,
      savedAt: nowIso,
      reason: input.reason ?? 'nightly_consolidation',
      profile: {
        tastes: [...this.state.profile.tastes],
        curiosities: [...this.state.profile.curiosities],
        expressionHabits: [...this.state.profile.expressionHabits],
        skillStrengths: [...this.state.profile.skillStrengths],
        interactionToneNotes: [...this.state.profile.interactionToneNotes],
      },
    };
    const nextHistory = [snapshot, ...this.state.history].slice(0, MAX_HISTORY_SNAPSHOTS);
    this.state = {
      version: this.state.version + 1,
      domain: 'self-growth',
      updatedAt: nowIso,
      profile: nextProfile,
      history: nextHistory,
    };
    this.save();

    return {
      action: hadAnyBefore ? 'UPDATE' : 'ADD',
      version: this.state.version,
      changedFacets,
      renderedPromptChars: this.renderForPrompt().length,
    };
  }

  /**
   * Rolls back to a previous snapshot (default index 0 = immediately prior version).
   * Returns true if rollback succeeded.
   */
  rollback(snapshotIndex = 0): boolean {
    if (snapshotIndex < 0 || snapshotIndex >= this.state.history.length) return false;
    const target = this.state.history[snapshotIndex]!;
    this.state = {
      version: target.version,
      domain: 'self-growth',
      updatedAt: this.now().toISOString(),
      profile: {
        tastes: [...target.profile.tastes],
        curiosities: [...target.profile.curiosities],
        expressionHabits: [...target.profile.expressionHabits],
        skillStrengths: [...target.profile.skillStrengths],
        interactionToneNotes: [...(target.profile.interactionToneNotes ?? [])],
      },
      history: this.state.history.slice(snapshotIndex + 1),
    };
    this.save();
    return true;
  }

  /**
   * Renders a compact, strictly <= 500-char Chinese projection for system prompt / proactive prompts.
   * Returns empty string if no facets are populated yet.
   */
  renderForPrompt(maxChars = SELF_EVOLUTION_MAX_PROMPT_CHARS): string {
    const cap = Math.max(80, Math.min(SELF_EVOLUTION_MAX_PROMPT_CHARS, maxChars));
    const lines: string[] = [];
    if (this.state.profile.tastes.length > 0) {
      lines.push(`审美偏好：${this.state.profile.tastes.slice(0, 4).join('、')}`);
    }
    if (this.state.profile.curiosities.length > 0) {
      lines.push(`近期好奇：${this.state.profile.curiosities.slice(0, 4).join('、')}`);
    }
    if (this.state.profile.expressionHabits.length > 0) {
      lines.push(`自然表达：${this.state.profile.expressionHabits.slice(0, 4).join('、')}`);
    }
    if (this.state.profile.skillStrengths.length > 0) {
      lines.push(`擅长能力：${this.state.profile.skillStrengths.slice(0, 4).join('、')}`);
    }
    if (this.state.profile.interactionToneNotes.length > 0) {
      lines.push(`语气避坑：${this.state.profile.interactionToneNotes.slice(0, 4).join('；')}`);
    }
    if (lines.length === 0) return '';
    const joined = lines.join('\n');
    return joined.length <= cap ? joined : `${joined.slice(0, cap - 1)}…`;
  }
}
