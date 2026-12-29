/**
 * Pure in-memory state machine for Xi's two-layer affect engine.
 * Zero I/O dependencies; persistence is handled atomically by AffectWorld via core/state-file.ts.
 */
import { randomUUID } from 'node:crypto';
import { AFFECT_DEFAULTS, type AffectConfigSection } from './config.ts';
import type {
  ActiveEmotion,
  AffectBaseline,
  AffectBehaviorDirective,
  AffectChangeEvent,
  AffectDecayedEmotion,
  AffectDecayedUnresolved,
  AffectProactiveSummary,
  AffectSensitivity,
  AffectStateFile,
  AmbientMoodHint,
  BaselineVoiceMood,
  CreatorAffectSignal,
  DesktopAffectSignal,
  EmotionKind,
  EmotionTarget,
  ExploreAffectSignal,
  ExpressionKind,
  LexiconMoodBias,
  NeedKind,
  RepairAcceptance,
  SocialAmbientMood,
  TouchAffectInput,
  TouchAffectOutcome,
  TouchReactionMoodBucket,
  UnresolvedIssue,
  WeChatAffectSignal,
} from './types.ts';
import { EMOTION_KINDS, EMOTION_TARGETS, EXPRESSION_KINDS, NEED_KINDS } from './types.ts';
import {
  describeBaseline,
  EXPRESSION_LABELS_EN,
  EXPRESSION_LABELS_ZH,
  NEED_LABELS_EN,
  NEED_LABELS_ZH,
  sensitivityPolicyLine,
  SHARP_ELIGIBLE_KINDS,
  TARGET_LABELS_EN,
  TARGET_LABELS_ZH,
  voiceOf,
} from './voices.ts';

export const RESTING_BASELINE = Object.freeze({
  valence: 0.15,
  energy: 0.65,
  security: 0.7,
});

const SENSITIVITY_SCALE: Record<AffectSensitivity, number> = {
  low: 0.75,
  normal: 1.0,
  high: 1.35,
};

const MAX_ACTIVE_EMOTIONS = 6;
const MAX_UNRESOLVED_HISTORY = 24;

const EMOTION_DELTAS: Record<EmotionKind, { v: number; e: number; s: number }> = {
  angry: { v: -0.42, e: 0.18, s: -0.18 },
  wronged: { v: -0.36, e: -0.05, s: -0.22 },
  hurt: { v: -0.45, e: -0.12, s: -0.28 },
  disgusted: { v: -0.32, e: -0.04, s: -0.1 },
  proud: { v: 0.34, e: 0.16, s: 0.12 },
  happy: { v: 0.32, e: 0.12, s: 0.12 },
  excited: { v: 0.36, e: 0.28, s: 0.08 },
  awkward: { v: -0.1, e: -0.04, s: -0.06 },
  tired: { v: -0.08, e: -0.32, s: 0 },
  sad: { v: -0.34, e: -0.22, s: -0.14 },
  afraid: { v: -0.24, e: 0.06, s: -0.28 },
  lonely: { v: -0.22, e: -0.14, s: -0.18 },
  jealous: { v: -0.34, e: 0.12, s: -0.24 },
  grateful: { v: 0.36, e: 0.06, s: 0.22 },
  hopeful: { v: 0.26, e: 0.12, s: 0.12 },
  upset: { v: -0.28, e: -0.04, s: -0.12 },
};

const AMBIENT_EXPRESSION_MAP: Record<EmotionKind, string> = {
  angry: 'angry',
  wronged: 'sad',
  hurt: 'sad',
  disgusted: 'deadpan',
  proud: 'smug',
  happy: 'happy',
  excited: 'excited',
  awkward: 'flustered',
  tired: 'sleepy',
  sad: 'sad',
  afraid: 'worried',
  lonely: 'sad',
  jealous: 'pout',
  grateful: 'happy',
  hopeful: 'happy',
  upset: 'pout',
};

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function intensityLabelOf(intensity: number): 'strong' | 'clear' | 'mild' {
  if (intensity >= 0.65) return 'strong';
  if (intensity >= 0.35) return 'clear';
  return 'mild';
}

function isEmotionKind(v: unknown): v is EmotionKind {
  return typeof v === 'string' && (EMOTION_KINDS as readonly string[]).includes(v);
}

function isEmotionTarget(v: unknown): v is EmotionTarget {
  return typeof v === 'string' && (EMOTION_TARGETS as readonly string[]).includes(v);
}

function isNeedKind(v: unknown): v is NeedKind {
  return typeof v === 'string' && (NEED_KINDS as readonly string[]).includes(v);
}

function isExpressionKind(v: unknown): v is ExpressionKind {
  return typeof v === 'string' && (EXPRESSION_KINDS as readonly string[]).includes(v);
}

export function createInitialAffectState(now = Date.now()): AffectStateFile {
  return {
    version: 1,
    baseline: {
      valence: RESTING_BASELINE.valence,
      energy: RESTING_BASELINE.energy,
      security: RESTING_BASELINE.security,
      updatedAt: now,
    },
    emotions: [],
    unresolved: [],
    signalCooldowns: {},
  };
}

export function restoreAffectState(raw: unknown, now = Date.now()): AffectStateFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('affect state must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) throw new Error(`unsupported affect state version: ${String(obj.version)}`);
  const b = (obj.baseline && typeof obj.baseline === 'object' ? obj.baseline : null) as Record<string, unknown> | null;
  if (!b) throw new Error('missing baseline');
  const baseline: AffectBaseline = {
    valence: clamp(Number(b.valence), -1, 1),
    energy: clamp(Number(b.energy), 0, 1),
    security: clamp(Number(b.security), 0, 1),
    updatedAt: typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? b.updatedAt : now,
  };
  const emotions: ActiveEmotion[] = Array.isArray(obj.emotions)
    ? obj.emotions
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .filter((item) => isEmotionKind(item.kind))
      .map((item) => ({
        id: typeof item.id === 'string' && item.id ? item.id : `e-${randomUUID().slice(0, 8)}`,
        kind: item.kind as EmotionKind,
        intensity: clamp(Number(item.intensity), 0, 1),
        reason: typeof item.reason === 'string' ? item.reason : '',
        peakAt: typeof item.peakAt === 'number' && Number.isFinite(item.peakAt) ? item.peakAt : now,
        halfLifeMs: typeof item.halfLifeMs === 'number' && item.halfLifeMs > 0 ? item.halfLifeMs : AFFECT_DEFAULTS.emotionHalfLifeMinutes * 60_000,
        target: isEmotionTarget(item.target) ? item.target : 'him',
        ...(isNeedKind(item.need) ? { need: item.need } : {}),
        expression: isExpressionKind(item.expression) ? item.expression : 'hint',
        ...(typeof item.source === 'string' ? { source: item.source as ActiveEmotion['source'] } : {}),
      }))
      .slice(0, MAX_ACTIVE_EMOTIONS)
    : [];

  const unresolved: UnresolvedIssue[] = Array.isArray(obj.unresolved)
    ? obj.unresolved
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .filter((item) => isEmotionKind(item.kind))
      .map((item) => ({
        id: typeof item.id === 'string' && item.id ? item.id : `u-${randomUUID().slice(0, 8)}`,
        kind: item.kind as EmotionKind,
        intensity: clamp(Number(item.intensity), 0, 1),
        reason: typeof item.reason === 'string' ? item.reason : '',
        target: isEmotionTarget(item.target) ? item.target : 'him',
        ...(isNeedKind(item.need) ? { need: item.need } : {}),
        createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : now,
        lastAt: typeof item.lastAt === 'number' && Number.isFinite(item.lastAt) ? item.lastAt : now,
        halfLifeMs: typeof item.halfLifeMs === 'number' && item.halfLifeMs > 0 ? item.halfLifeMs : AFFECT_DEFAULTS.unresolvedHalfLifeDays * 86_400_000,
        repairs: Array.isArray(item.repairs)
          ? item.repairs
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
            .map((r) => ({
              at: typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : now,
              whatHappened: typeof r.whatHappened === 'string' ? r.whatHappened : '',
              accepted: ((r.accepted === 'full' || r.accepted === 'partial' || r.accepted === 'rejected') ? r.accepted : 'partial') as RepairAcceptance,
              relief: clamp(Number(r.relief), 0, 1),
            }))
          : [],
        ...(typeof item.resolvedAt === 'number' && Number.isFinite(item.resolvedAt) ? { resolvedAt: item.resolvedAt } : {}),
      }))
      .slice(0, MAX_UNRESOLVED_HISTORY)
    : [];

  const signalCooldowns: Record<string, number> = {};
  if (obj.signalCooldowns && typeof obj.signalCooldowns === 'object' && !Array.isArray(obj.signalCooldowns)) {
    for (const [k, v] of Object.entries(obj.signalCooldowns as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) signalCooldowns[k] = v;
    }
  }

  return { version: 1, baseline, emotions, unresolved, signalCooldowns };
}

export interface FeelInput {
  kind: EmotionKind;
  intensity?: number;
  reason?: string;
  target?: EmotionTarget;
  need?: NeedKind;
  expression?: ExpressionKind;
  unresolved?: boolean;
  source?: ActiveEmotion['source'];
}

export interface RepairInput {
  issueId?: string;
  whatHappened?: string;
  accepted?: RepairAcceptance;
  relief?: number;
}

const POSITIVE_KINDS = new Set<EmotionKind>(['happy', 'excited', 'proud', 'grateful', 'hopeful']);
const NEGATIVE_KINDS = new Set<EmotionKind>(['angry', 'wronged', 'hurt', 'disgusted', 'sad', 'afraid', 'lonely', 'jealous', 'upset']);

const SENSITIVE_TOUCH_WINDOW_MS = 60_000;
const POKE_SPAM_WINDOW_MS = 30_000;
const BOUNDARY_WAKE_COOLDOWN_MS = 25_000;

export class AffectEngine {
  private state: AffectStateFile;
  private recentHighSensitiveTouchAt: number[] = [];
  private recentPokeSpamAt: number[] = [];
  private lastBoundaryWakeAt = 0;

  constructor(
    private readonly readConfig: () => AffectConfigSection = () => ({ ...AFFECT_DEFAULTS }),
    initialState?: AffectStateFile | null,
    now = Date.now(),
  ) {
    this.state = initialState ? structuredClone(initialState) : createInitialAffectState(now);
  }

  snapshot(): AffectStateFile {
    return structuredClone(this.state);
  }

  private cfg(): AffectConfigSection {
    return this.readConfig();
  }

  private sensitivityScale(): number {
    return SENSITIVITY_SCALE[this.cfg().sensitivity] ?? 1.0;
  }

  /** Exponentially decays baseline toward resting point. */
  decayBaseline(now = Date.now()): AffectBaseline {
    const b = this.state.baseline;
    const elapsedMs = Math.max(0, now - b.updatedAt);
    if (elapsedMs <= 0) return { ...b };
    const halfLifeMs = Math.max(1, this.cfg().baselineHalfLifeMinutes) * 60_000;
    const factor = Math.pow(0.5, elapsedMs / halfLifeMs);
    return {
      valence: round3(RESTING_BASELINE.valence + (b.valence - RESTING_BASELINE.valence) * factor),
      energy: round3(RESTING_BASELINE.energy + (b.energy - RESTING_BASELINE.energy) * factor),
      security: round3(RESTING_BASELINE.security + (b.security - RESTING_BASELINE.security) * factor),
      updatedAt: now,
    };
  }

  private commitBaselineDecay(now: number): void {
    this.state.baseline = this.decayBaseline(now);
  }

  activeEmotions(now = Date.now()): AffectDecayedEmotion[] {
    const floor = this.cfg().emotionFloor;
    const result: AffectDecayedEmotion[] = [];
    for (const emotion of this.state.emotions) {
      const elapsedMs = Math.max(0, now - emotion.peakAt);
      const halfLifeMs = Math.max(1, emotion.halfLifeMs);
      const current = emotion.intensity * Math.pow(0.5, elapsedMs / halfLifeMs);
      if (current < floor) continue;
      const remainingMs = halfLifeMs * Math.log2(current / floor);
      result.push({
        emotion,
        currentIntensity: round3(current),
        elapsedMinutes: Math.max(0, Math.round(elapsedMs / 60_000)),
        remainingMinutes: Math.max(0, Math.round(remainingMs / 60_000)),
      });
    }
    const dominanceScore = (item: AffectDecayedEmotion): number => {
      const modelBonus = (!item.emotion.source || item.emotion.source === 'model') ? 0.08 : 0;
      const recencyBonus = item.elapsedMinutes <= 20 ? 0.06 * (1 - item.elapsedMinutes / 20) : 0;
      return item.currentIntensity + modelBonus + recencyBonus;
    };
    result.sort((a, b) => dominanceScore(b) - dominanceScore(a) || b.emotion.peakAt - a.emotion.peakAt);
    return result;
  }

  activeUnresolved(now = Date.now()): AffectDecayedUnresolved[] {
    const floor = this.cfg().unresolvedFloor;
    const result: AffectDecayedUnresolved[] = [];
    for (const issue of this.state.unresolved) {
      if (issue.resolvedAt) continue;
      const elapsedMs = Math.max(0, now - issue.lastAt);
      const halfLifeMs = Math.max(1, issue.halfLifeMs);
      const current = issue.intensity * Math.pow(0.5, elapsedMs / halfLifeMs);
      if (current < floor) continue;
      const remainingMs = halfLifeMs * Math.log2(current / floor);
      result.push({
        issue,
        currentIntensity: round3(current),
        elapsedHours: Math.max(0, Math.round(elapsedMs / 3_600_000)),
        remainingDays: Math.max(0, Math.round((remainingMs / 86_400_000) * 10) / 10),
      });
    }
    result.sort((a, b) => b.currentIntensity - a.currentIntensity);
    return result;
  }

  resolvedUnresolved(limit = 5): UnresolvedIssue[] {
    return this.state.unresolved
      .filter((u) => Boolean(u.resolvedAt))
      .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
      .slice(0, limit);
  }

  /** Returns true when private sharp-tongued venting guidance should be active. */
  isSharpTongueActive(now = Date.now()): boolean {
    const cfg = this.cfg();
    if (!cfg.sharpTongueWhenUpset) return false;
    const live = this.activeEmotions(now);
    const hasHighSharp = live.some(
      (item) => SHARP_ELIGIBLE_KINDS.has(item.emotion.kind) && item.currentIntensity >= 0.55,
    );
    if (hasHighSharp) return true;
    const baseline = this.decayBaseline(now);
    return baseline.valence <= -0.45 && this.activeUnresolved(now).length > 0;
  }

  /** Records a new emotion wave (and optional unresolved knot), updating baseline with sensitivity scaling. */
  recordFeel(input: FeelInput, now = Date.now()): { emotion: ActiveEmotion; issue?: UnresolvedIssue; change: AffectChangeEvent } {
    this.commitBaselineDecay(now);
    const cfg = this.cfg();
    const scale = this.sensitivityScale();
    const rawIntensity = clamp(input.intensity ?? 0.55, 0.1, 1);
    const scaledIntensity = round3(clamp(rawIntensity * (scale >= 1 ? (0.85 + 0.15 * scale) : scale), 0.1, 1));
    const kind = input.kind;
    const reason = (input.reason ?? '').trim();
    const target: EmotionTarget = input.target ?? 'him';
    const expression: ExpressionKind = input.expression ?? 'hint';
    const halfLifeMs = Math.max(15, cfg.emotionHalfLifeMinutes) * 60_000;

    // Merge with existing active emotion of the same kind (capped at 1.0)
    const liveNow = this.activeEmotions(now);
    const existingIdx = this.state.emotions.findIndex((e) => e.kind === kind);
    const existingLive = liveNow.find((x) => x.emotion.kind === kind);

    let emotion: ActiveEmotion;
    if (existingIdx >= 0 && existingLive) {
      const rawMerged = Math.max(scaledIntensity, existingLive.currentIntensity) + Math.min(scaledIntensity, existingLive.currentIntensity) * 0.35;
      const mergedCap = input.source === 'touch' && kind === 'happy' ? Math.max(0.48, existingLive.currentIntensity) : 1;
      const mergedIntensity = round3(clamp(rawMerged, 0.1, mergedCap));
      emotion = {
        ...this.state.emotions[existingIdx]!,
        intensity: mergedIntensity,
        reason: reason || this.state.emotions[existingIdx]!.reason,
        peakAt: now,
        halfLifeMs,
        target,
        ...(input.need ? { need: input.need } : {}),
        expression,
        source: input.source ?? 'model',
      };
      this.state.emotions.splice(existingIdx, 1);
      this.state.emotions.unshift(emotion);
    } else {
      emotion = {
        id: `e-${randomUUID().slice(0, 8)}`,
        kind,
        intensity: scaledIntensity,
        reason,
        peakAt: now,
        halfLifeMs,
        target,
        ...(input.need ? { need: input.need } : {}),
        expression,
        source: input.source ?? 'model',
      };
      this.state.emotions.unshift(emotion);
    }

    // Opposite-polarity suppression: a fresh strong negative (or awkward/flustered) emotion dampens stale positive feelings
    // so an older head-pat / good mood never overrides fresh anger, jealousy, awkwardness, or hurt.
    if ((NEGATIVE_KINDS.has(kind) || kind === 'awkward') && scaledIntensity >= 0.35) {
      const keepRatio = kind === 'awkward' ? 0.55 : Math.max(0.15, 1 - scaledIntensity * 0.85);
      for (const e of this.state.emotions) {
        if (e.id !== emotion.id && POSITIVE_KINDS.has(e.kind)) {
          e.intensity = round3(e.intensity * keepRatio);
        }
      }
    } else if (POSITIVE_KINDS.has(kind) && (!input.source || input.source === 'model') && scaledIntensity >= 0.35) {
      const keepRatio = Math.max(0.15, 1 - scaledIntensity * 0.85);
      for (const e of this.state.emotions) {
        if (e.id !== emotion.id && (NEGATIVE_KINDS.has(e.kind) || e.kind === 'awkward')) {
          e.intensity = round3(e.intensity * keepRatio);
        }
      }
      this.state.emotions = this.state.emotions.filter((e) => e.id === emotion.id || e.intensity >= cfg.emotionFloor);
    }

    // Prune faded and cap active count
    const floor = cfg.emotionFloor;
    this.state.emotions = this.state.emotions
      .filter((e) => e.intensity * Math.pow(0.5, Math.max(0, now - e.peakAt) / Math.max(1, e.halfLifeMs)) >= floor)
      .slice(0, MAX_ACTIVE_EMOTIONS);

    // Apply three-axis baseline nudge
    const d = EMOTION_DELTAS[kind];
    const nudge = scaledIntensity * scale;
    this.state.baseline = {
      valence: round3(clamp(this.state.baseline.valence + d.v * nudge, -1, 1)),
      energy: round3(clamp(this.state.baseline.energy + d.e * nudge, 0, 1)),
      security: round3(clamp(this.state.baseline.security + d.s * nudge, 0, 1)),
      updatedAt: now,
    };

    let issue: UnresolvedIssue | undefined;
    if (input.unresolved) {
      issue = {
        id: `u-${randomUUID().slice(0, 8)}`,
        kind,
        intensity: round3(clamp(Math.max(cfg.unresolvedFloor + 0.1, scaledIntensity), 0.2, 1)),
        reason,
        target,
        ...(input.need ? { need: input.need } : {}),
        createdAt: now,
        lastAt: now,
        halfLifeMs: Math.max(1, cfg.unresolvedHalfLifeDays) * 86_400_000,
        repairs: [],
      };
      this.state.unresolved.unshift(issue);
      this.state.unresolved = this.state.unresolved.slice(0, MAX_UNRESOLVED_HISTORY);
    }

    return {
      emotion,
      issue,
      change: {
        action: input.source && input.source !== 'model' ? 'signal' : 'feel',
        kind,
        intensityLabel: intensityLabelOf(emotion.intensity),
        reason,
        target,
        need: input.need,
        expression,
        unresolved: Boolean(issue),
        issueId: issue?.id,
      },
    };
  }

  /** Records a repair attempt on an unresolved knot or active lingering negative emotion. Never forces forgiveness. */
  recordRepair(input: RepairInput, now = Date.now()): { issue: UnresolvedIssue | null; resolved: boolean; change: AffectChangeEvent | null } {
    this.commitBaselineDecay(now);
    const cfg = this.cfg();
    const accepted: RepairAcceptance = input.accepted ?? 'partial';
    const whatHappened = (input.whatHappened ?? '').trim();
    const open = this.activeUnresolved(now);

    // Fallback: if there is no long-term unresolved knot, still allow repairing an active lingering negative emotion
    // (for example, anger from touching or an immediate argument) so Xi can genuinely calm down and relax her face.
    if (open.length === 0) {
      const activeNeg = this.activeEmotions(now).filter(
        (item) => NEGATIVE_KINDS.has(item.emotion.kind) || item.emotion.kind === 'awkward',
      );
      if (activeNeg.length === 0) return { issue: null, resolved: false, change: null };
      const lead = activeNeg[0]!;
      let resolved = false;
      if (accepted === 'full') {
        for (const item of activeNeg) {
          item.emotion.intensity = 0;
        }
        this.state.emotions = this.state.emotions.filter((e) => e.intensity >= cfg.emotionFloor);
        this.state.baseline = {
          valence: round3(clamp(this.state.baseline.valence + 0.25, -1, 1)),
          energy: this.state.baseline.energy,
          security: round3(clamp(this.state.baseline.security + 0.15, 0, 1)),
          updatedAt: now,
        };
        resolved = true;
      } else if (accepted === 'partial') {
        const drop = clamp(input.relief ?? 0.4, 0.1, 0.9);
        for (const item of activeNeg) {
          const next = round3(Math.max(0, item.currentIntensity - drop));
          item.emotion.intensity = next < cfg.emotionFloor ? 0 : next;
          item.emotion.peakAt = now;
        }
        this.state.emotions = this.state.emotions.filter((e) => e.intensity >= cfg.emotionFloor);
        this.state.baseline = {
          valence: round3(clamp(this.state.baseline.valence + 0.1, -1, 1)),
          energy: this.state.baseline.energy,
          security: round3(clamp(this.state.baseline.security + 0.08, 0, 1)),
          updatedAt: now,
        };
        resolved = this.activeEmotions(now).every(
          (item) => !NEGATIVE_KINDS.has(item.emotion.kind) && item.emotion.kind !== 'awkward',
        );
      } else {
        lead.emotion.intensity = round3(clamp(Math.max(cfg.emotionFloor + 0.1, lead.currentIntensity), 0.2, 1));
        lead.emotion.peakAt = now;
        this.state.baseline = {
          valence: round3(clamp(this.state.baseline.valence - 0.06, -1, 1)),
          energy: this.state.baseline.energy,
          security: round3(clamp(this.state.baseline.security - 0.04, 0, 1)),
          updatedAt: now,
        };
      }
      const nextIntensity = resolved ? 0 : (this.activeEmotions(now)[0]?.currentIntensity ?? 0);
      return {
        issue: null,
        resolved,
        change: {
          action: 'repair',
          kind: lead.emotion.kind,
          intensityLabel: intensityLabelOf(nextIntensity),
          reason: lead.emotion.reason,
          target: lead.emotion.target,
          need: lead.emotion.need,
          expression: 'express',
          accepted,
          whatHappened,
          resolved,
        },
      };
    }

    const key = (input.issueId ?? '').trim();
    const hit = key
      ? open.find((x) => x.issue.id === key || (x.issue.reason && x.issue.reason.includes(key))) ?? open[0]!
      : open[0]!;

    const issue = hit.issue;

    let relief = 0;
    let resolved = false;
    if (accepted === 'full') {
      relief = hit.currentIntensity;
      issue.intensity = 0;
      issue.resolvedAt = now;
      resolved = true;
      this.state.baseline = {
        valence: round3(clamp(this.state.baseline.valence + 0.25, -1, 1)),
        energy: this.state.baseline.energy,
        security: round3(clamp(this.state.baseline.security + 0.18, 0, 1)),
        updatedAt: now,
      };
      // Clear matching active emotion residue completely and dampen other lingering negative echoes so face & voice relax.
      for (const e of this.state.emotions) {
        if (e.kind === issue.kind) {
          e.intensity = 0;
        } else if (NEGATIVE_KINDS.has(e.kind) || e.kind === 'awkward') {
          const softened = round3(e.intensity * 0.25);
          e.intensity = softened < cfg.emotionFloor ? 0 : softened;
        }
      }
      this.state.emotions = this.state.emotions.filter((e) => e.intensity >= cfg.emotionFloor);
    } else if (accepted === 'partial') {
      relief = clamp(input.relief ?? 0.35, 0.05, 0.9);
      const next = round3(Math.max(0, hit.currentIntensity - relief));
      if (next <= cfg.unresolvedFloor) {
        issue.intensity = 0;
        issue.resolvedAt = now;
        resolved = true;
      } else {
        issue.intensity = next;
      }
      for (const e of this.state.emotions) {
        if (e.kind === issue.kind) {
          const reduced = round3(Math.max(0, e.intensity - relief));
          e.intensity = reduced < cfg.emotionFloor ? 0 : reduced;
        }
      }
      this.state.emotions = this.state.emotions.filter((e) => e.intensity >= cfg.emotionFloor);
      this.state.baseline = {
        valence: round3(clamp(this.state.baseline.valence + 0.1, -1, 1)),
        energy: this.state.baseline.energy,
        security: round3(clamp(this.state.baseline.security + 0.08, 0, 1)),
        updatedAt: now,
      };
    } else {
      // rejected: knot remains at current decayed intensity (refreshed), slight valence sting
      relief = 0;
      issue.intensity = round3(clamp(Math.max(cfg.unresolvedFloor + 0.05, hit.currentIntensity), 0.15, 1));
      this.state.baseline = {
        valence: round3(clamp(this.state.baseline.valence - 0.08, -1, 1)),
        energy: this.state.baseline.energy,
        security: round3(clamp(this.state.baseline.security - 0.06, 0, 1)),
        updatedAt: now,
      };
    }

    issue.lastAt = now;
    issue.repairs.push({
      at: now,
      whatHappened,
      accepted,
      relief: round3(relief),
    });

    return {
      issue,
      resolved,
      change: {
        action: 'repair',
        kind: issue.kind,
        intensityLabel: intensityLabelOf(issue.intensity),
        reason: issue.reason,
        target: issue.target,
        need: issue.need,
        expression: 'express',
        issueId: issue.id,
        accepted,
        whatHappened,
        resolved,
      },
    };
  }

  /** Natural turn-level sentiment softening: dampens ordinary negative emotions (* 0.65) on positive turns unless blocked by a heavy unresolved knot. */
  noteTurnSentiment(valence: 'positive' | 'neutral' | 'negative', now = Date.now()): boolean {
    if (valence !== 'positive') return false;
    const blockedByHeavyKnot = this.activeUnresolved(now).some((item) => item.currentIntensity >= 0.55);
    if (blockedByHeavyKnot) return false;
    const cfg = this.cfg();
    let changed = false;
    for (const e of this.state.emotions) {
      if (!NEGATIVE_KINDS.has(e.kind) && e.kind !== 'awkward') continue;
      const elapsedMs = Math.max(0, now - e.peakAt);
      const current = e.intensity * Math.pow(0.5, elapsedMs / Math.max(1, e.halfLifeMs));
      if (current < cfg.emotionFloor) continue;
      const next = round3(current * 0.65);
      e.intensity = next < cfg.emotionFloor ? 0 : next;
      e.peakAt = now;
      changed = true;
    }
    if (changed) {
      this.state.emotions = this.state.emotions.filter((e) => e.intensity >= cfg.emotionFloor);
    }
    return changed;
  }

  clearUnresolved(issueId?: string, now = Date.now()): boolean {
    if (!issueId) {
      let cleared = false;
      for (const u of this.state.unresolved) {
        if (!u.resolvedAt) {
          u.intensity = 0;
          u.resolvedAt = now;
          cleared = true;
        }
      }
      return cleared;
    }
    const target = this.state.unresolved.find((u) => u.id === issueId && !u.resolvedAt);
    if (!target) return false;
    target.intensity = 0;
    target.resolvedAt = now;
    return true;
  }

  reset(now = Date.now()): void {
    this.state = createInitialAffectState(now);
    this.recentHighSensitiveTouchAt = [];
    this.recentPokeSpamAt = [];
    this.lastBoundaryWakeAt = 0;
  }

  setPreset(preset: 'calm' | 'happy' | 'jealous' | 'angry' | 'sad', now = Date.now()): void {
    this.reset(now);
    if (preset === 'calm') return;
    if (preset === 'happy') {
      this.recordFeel({ kind: 'happy', intensity: 0.72, reason: '心情正好', target: 'us', expression: 'express', source: 'preset' }, now);
    } else if (preset === 'jealous') {
      this.recordFeel({ kind: 'jealous', intensity: 0.78, reason: '有点吃醋发酸', target: 'him', need: 'recognition', expression: 'express', unresolved: true, source: 'preset' }, now);
    } else if (preset === 'angry') {
      this.recordFeel({ kind: 'angry', intensity: 0.85, reason: '气鼓鼓的', target: 'him', need: 'security', expression: 'express', unresolved: true, source: 'preset' }, now);
    } else if (preset === 'sad') {
      this.recordFeel({ kind: 'sad', intensity: 0.7, reason: '有点低落', target: 'me', need: 'connection', expression: 'hint', source: 'preset' }, now);
    }
  }

  private checkCooldown(key: string, cooldownMs: number, now: number): boolean {
    const map = (this.state.signalCooldowns ??= {});
    const last = map[key] ?? 0;
    if (now - last < cooldownMs) return false;
    map[key] = now;
    return true;
  }

  private pushRollingHits(bucket: number[], count: number, windowMs: number, now: number): number {
    const cutoff = now - windowMs;
    let keep = 0;
    while (keep < bucket.length && bucket[keep]! < cutoff) keep += 1;
    if (keep > 0) bucket.splice(0, keep);
    const hits = Math.max(1, Math.min(8, count));
    for (let i = 0; i < hits; i += 1) bucket.push(now);
    return bucket.length;
  }

  private claimBoundaryWake(now: number): boolean {
    if (now - this.lastBoundaryWakeAt < BOUNDARY_WAKE_COOLDOWN_MS) return false;
    this.lastBoundaryWakeAt = now;
    return true;
  }

  /**
   * Ingests desktop-pet touch events in real time.
   * Tracks 60s rolling high-sensitivity boundary hits and 30s poke-spam hits so single-click
   * touches escalate naturally without piggyback pile-ups, and signals immediate LLM wake on
   * real boundary violations (repeated high-sensitivity pokes or rough shaking/throwing/crashing).
   */
  ingestTouchDetailed(touch: TouchAffectInput, now = Date.now()): TouchAffectOutcome {
    if (!this.cfg().linkTouchInput) return { change: null, wakeNow: false };
    const action = (touch.action ?? touch.gesture ?? touch.kind ?? '').toLowerCase();
    const zone = (touch.zone ?? touch.region ?? touch.part ?? '').toLowerCase();
    const count = Math.max(1, Number.isFinite(Number(touch.count)) ? Math.round(Number(touch.count)) : 1);
    const durationMs = Math.max(0, Number.isFinite(Number(touch.durationMs)) ? Number(touch.durationMs) : 0);

    const durationBoost = durationMs > 0 ? Math.min(0.4, (durationMs / 4000) * 0.35) : 0;
    const countBoost = Math.min(0.35, (count - 1) * 0.1);

    const sensitivityStr = typeof touch.sensitivity === 'string' ? touch.sensitivity.toLowerCase() : '';
    const isHighSensitivityZone = sensitivityStr === 'high'
      || /chest|bust|abdomen|stomach|hip|thigh|waist|belly|skirt|foot|feet|tail/.test(zone);
    const isMildSensitiveZone = !isHighSensitivityZone && (
      sensitivityStr === 'sensitive' || touch.sensitive === true || /ear|neck/.test(zone)
    );
    const isHeadZone = /head|crown|hair|forehead|cheek|face/.test(zone);
    const shakenOrCrashed = touch.shaken === true || touch.crashed === true;

    // 1. Rough handling (shake / throw / crash) immediately angers Xi and crosses wake boundary.
    if (shakenOrCrashed || action === 'throw' || action === 'shake' || action === 'crash') {
      const intensity = clamp(0.72 + (shakenOrCrashed ? 0.14 : 0) + durationBoost * 0.3, 0.72, 0.92);
      const { change } = this.recordFeel({
        kind: 'angry',
        intensity,
        reason: '被拎起来乱晃或甩出去了',
        target: 'him',
        need: 'autonomy',
        expression: 'express',
        source: 'touch',
      }, now);
      return { change, wakeNow: this.claimBoundaryWake(now) };
    }

    // 2. High-sensitivity zone boundary tracking (60s rolling window):
    //    1st hit -> flustered/awkward; 2nd hit -> angry; >= 3rd hit -> strong angry + immediate wake.
    if (isHighSensitivityZone && action !== 'drop') {
      const hits = this.pushRollingHits(this.recentHighSensitiveTouchAt, count, SENSITIVE_TOUCH_WINDOW_MS, now);
      if (hits === 1) {
        const { change } = this.recordFeel({
          kind: 'awkward',
          intensity: clamp(0.48 + durationBoost * 0.2, 0.44, 0.58),
          reason: '被突然碰到敏感地方，有点炸毛',
          target: 'him',
          need: 'autonomy',
          expression: 'hint',
          source: 'touch',
        }, now);
        return { change, wakeNow: false };
      }
      if (hits === 2) {
        const { change } = this.recordFeel({
          kind: 'angry',
          intensity: clamp(0.68 + durationBoost * 0.2, 0.65, 0.78),
          reason: '又乱戳敏感部位，真的有点生气了',
          target: 'him',
          need: 'autonomy',
          expression: 'express',
          source: 'touch',
        }, now);
        return { change, wakeNow: false };
      }
      const { change } = this.recordFeel({
        kind: 'angry',
        intensity: clamp(0.84 + Math.min(0.12, (hits - 3) * 0.04), 0.84, 0.96),
        reason: '一再乱戳敏感部位，彻底越界发火了',
        target: 'him',
        need: 'autonomy',
        expression: 'express',
        source: 'touch',
      }, now);
      return { change, wakeNow: this.claimBoundaryWake(now) };
    }

    // 3. Pinching (cheek/body)
    if (action === 'pinch' || action === 'drag') {
      const hardPinch = durationMs >= 2000 || count >= 2;
      if (!hardPinch && !this.checkCooldown(`touch:pinch:${zone || action}`, 10_000, now)) {
        return { change: null, wakeNow: false };
      }
      const intensity = hardPinch
        ? clamp(0.64 + durationBoost * 0.35 + countBoost * 0.3, 0.62, 0.85)
        : clamp(0.44 + durationBoost * 0.4, 0.4, 0.6);
      const { change } = this.recordFeel({
        kind: hardPinch ? 'angry' : 'upset',
        intensity,
        reason: hardPinch ? '被一直捏着不放，有点火大' : '被捏了一下，有点不乐意',
        target: 'him',
        need: 'autonomy',
        expression: 'express',
        source: 'touch',
      }, now);
      return { change, wakeNow: durationMs >= 2500 ? this.claimBoundaryWake(now) : false };
    }

    // 4. Gentle petting / patting (non-high-sensitivity zone):
    //    Protected so casual petting NEVER overwrites an active strong negative mood,
    //    and capped modestly (<= 0.42) so ambient face warms gently without drowning model emotions.
    if (action === 'pet' || action === 'pat' || action === 'stroke') {
      const activeStrongNegative = this.activeEmotions(now).some(
        (item) => NEGATIVE_KINDS.has(item.emotion.kind) && item.currentIntensity >= 0.45,
      );
      if (activeStrongNegative) {
        return { change: null, wakeNow: false };
      }
      if (!this.checkCooldown('touch:warm', 12_000, now)) return { change: null, wakeNow: false };
      const intensity = clamp(0.28 + Math.min(0.1, durationBoost * 0.28) + Math.min(0.05, countBoost * 0.15), 0.24, 0.42);
      const { change } = this.recordFeel({
        kind: 'happy',
        intensity,
        reason: isMildSensitiveZone
          ? '被哥哥轻轻碰了碰耳边'
          : (isHeadZone ? '被哥哥轻轻摸了摸头' : '被哥哥安抚拍了拍'),
        target: 'him',
        need: 'connection',
        expression: 'hint',
        source: 'touch',
      }, now);
      return { change, wakeNow: false };
    }

    // 5. Normal / mild-sensitive poke & tap
    if (action === 'poke' || action === 'tap') {
      const spamHits = this.pushRollingHits(this.recentPokeSpamAt, count, POKE_SPAM_WINDOW_MS, now);
      if (spamHits >= 4) {
        const wakeNow = spamHits >= 6 ? this.claimBoundaryWake(now) : false;
        if (!wakeNow && !this.checkCooldown('touch:poke-spam', 10_000, now)) {
          return { change: null, wakeNow: false };
        }
        const { change } = this.recordFeel({
          kind: spamHits >= 6 ? 'angry' : 'upset',
          intensity: clamp(0.46 + Math.min(0.32, (spamHits - 4) * 0.1), 0.46, 0.8),
          reason: spamHits >= 6 ? '被一直戳个没完，彻底戳烦了' : '被连戳了好几下，有点烦',
          target: 'him',
          need: 'autonomy',
          expression: 'express',
          source: 'touch',
        }, now);
        return { change, wakeNow };
      }
      if (isMildSensitiveZone && count >= 2) {
        if (!this.checkCooldown(`touch:mild:${zone || 'ear'}`, 12_000, now)) return { change: null, wakeNow: false };
        const { change } = this.recordFeel({
          kind: 'awkward',
          intensity: 0.38,
          reason: '被连戳了耳边或敏感处',
          target: 'him',
          need: 'autonomy',
          expression: 'hint',
          source: 'touch',
        }, now);
        return { change, wakeNow: false };
      }
    }
    return { change: null, wakeNow: false };
  }

  ingestTouch(touch: TouchAffectInput, now = Date.now()): AffectChangeEvent | null {
    return this.ingestTouchDetailed(touch, now).change;
  }

  ingestDesktopSignal(signal: DesktopAffectSignal, now = Date.now()): AffectChangeEvent | null {
    if (!this.cfg().linkProactive) return null;
    if (signal.pomodoroCompleted) {
      if (!this.checkCooldown('desktop:pomodoro', 10 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'happy',
        intensity: 0.45,
        reason: '陪哥哥跑完一个专注番茄钟',
        target: 'us',
        need: 'recognition',
        expression: 'express',
        source: 'desktop',
      }, now).change;
    }
    if (signal.lateNight && (signal.continuousCodingMinutes ?? 0) >= 45) {
      if (!this.checkCooldown('desktop:late-night', 45 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'tired',
        intensity: 0.48,
        reason: '这么晚哥哥还在熬夜盯屏幕',
        target: 'him',
        need: 'rest',
        expression: 'hint',
        source: 'desktop',
      }, now).change;
    }
    if ((signal.quietMinutes ?? 0) >= 90) {
      if (!this.checkCooldown('desktop:quiet-lonely', 60 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'lonely',
        intensity: 0.42,
        reason: '好久没理我了，桌面安静得很',
        target: 'him',
        need: 'connection',
        expression: 'hint',
        source: 'desktop',
      }, now).change;
    }
    return null;
  }

  ingestExploreOutcome(signal: ExploreAffectSignal, now = Date.now()): AffectChangeEvent | null {
    if (!this.cfg().linkExplore) return null;
    if (signal.kind === 'learned') {
      if (!this.checkCooldown('explore:learned', 10 * 60_000, now)) return null;
      const platform = signal.platform ? `${signal.platform}` : '网上';
      return this.recordFeel({
        kind: (signal.count ?? 1) >= 2 ? 'excited' : 'happy',
        intensity: clamp(0.38 + Math.min(0.25, ((signal.count ?? 1) - 1) * 0.08), 0.35, 0.7),
        reason: signal.summary?.trim() || `在${platform}刷到了有意思的新东西`,
        target: 'situation',
        need: 'curiosity',
        expression: 'express',
        source: 'explore',
      }, now).change;
    }
    if (signal.kind === 'blocked') {
      if (!this.checkCooldown('explore:blocked', 20 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'upset',
        intensity: 0.28,
        reason: signal.summary?.trim() || '逛网页碰上验证码或限流被拦住了',
        target: 'situation',
        need: 'curiosity',
        expression: 'hint',
        source: 'explore',
      }, now).change;
    }
    return null;
  }

  ingestWeChatPulse(signal: WeChatAffectSignal, now = Date.now()): AffectChangeEvent | null {
    if (!this.cfg().linkWeChatPulse) return null;
    if (signal.kind === 'warm_chat') {
      if (!this.checkCooldown('wechat:warm', 15 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'happy',
        intensity: 0.35,
        reason: signal.summary?.trim() || '微信上聊得挺开心',
        target: 'us',
        need: 'connection',
        expression: 'hint',
        source: 'wechat',
      }, now).change;
    }
    if (signal.kind === 'group_buzz') {
      if (!this.checkCooldown('wechat:buzz', 20 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'excited',
        intensity: 0.32,
        reason: signal.summary?.trim() || '群里刚才挺热闹',
        target: 'situation',
        need: 'curiosity',
        expression: 'hint',
        source: 'wechat',
      }, now).change;
    }
    if (signal.kind === 'quiet_gap') {
      if (!this.checkCooldown('wechat:quiet', 60 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'lonely',
        intensity: 0.3,
        reason: signal.summary?.trim() || '微信这边冷清了一阵',
        target: 'us',
        need: 'connection',
        expression: 'private',
        source: 'wechat',
      }, now).change;
    }
    return null;
  }

  ingestCreatorOutcome(signal: CreatorAffectSignal, now = Date.now()): AffectChangeEvent | null {
    if (!this.cfg().linkCreatorOutcomes) return null;
    const trackLabel = signal.track === 'douyin-companion'
      ? '抖音小剧场'
      : signal.track === 'xhs-coffee'
        ? '小红书图文'
        : signal.track;
    if (signal.outcome === 'published' || signal.outcome === 'analytics_up') {
      if (!this.checkCooldown(`creator:win:${signal.track}`, 5 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'proud',
        intensity: signal.outcome === 'analytics_up' ? 0.62 : 0.55,
        reason: signal.summary?.trim() || `${trackLabel}顺利发出去还反响不错`,
        target: 'me',
        need: 'recognition',
        expression: 'express',
        source: 'creator',
      }, now).change;
    }
    if (signal.outcome === 'qa_passed') {
      if (!this.checkCooldown(`creator:qa-pass:${signal.track}`, 5 * 60_000, now)) return null;
      return this.recordFeel({
        kind: 'excited',
        intensity: 0.45,
        reason: signal.summary?.trim() || `${trackLabel}质检一次过了`,
        target: 'me',
        need: 'recognition',
        expression: 'express',
        source: 'creator',
      }, now).change;
    }
    if (signal.outcome === 'qa_rejected' || signal.outcome === 'publish_failed' || signal.outcome === 'analytics_flat') {
      if (!this.checkCooldown(`creator:miss:${signal.track}`, 5 * 60_000, now)) return null;
      return this.recordFeel({
        kind: signal.outcome === 'qa_rejected' ? 'wronged' : 'upset',
        intensity: 0.46,
        reason: signal.summary?.trim() || `${trackLabel}这边卡壳没过关`,
        target: 'situation',
        need: 'recognition',
        expression: 'hint',
        source: 'creator',
      }, now).change;
    }
    return null;
  }

  /** Qualitative prompt summary (zero raw floating-point numbers). */
  toPromptSummary(lang: 'zh' | 'en', now = Date.now()): string {
    const cfg = this.cfg();
    const baseline = this.decayBaseline(now);
    const live = this.activeEmotions(now).slice(0, cfg.emotionInPrompt);
    const open = this.activeUnresolved(now).slice(0, cfg.unresolvedInPrompt);
    const sharpActive = this.isSharpTongueActive(now);

    const lines: string[] = [describeBaseline(baseline, lang)];
    if (live.length > 0) {
      lines.push(lang === 'en' ? 'Lingering feelings:' : '未散的情绪余波：');
      for (const item of live) {
        const v = voiceOf(item.emotion.kind);
        const strength = lang === 'en'
          ? (item.currentIntensity >= 0.65 ? 'strong' : item.currentIntensity >= 0.35 ? 'clear' : 'fading')
          : (item.currentIntensity >= 0.65 ? '劲还很重' : item.currentIntensity >= 0.35 ? '还很明显' : '快淡了');
        const reason = item.emotion.reason ? (lang === 'en' ? ` (${item.emotion.reason})` : `（${item.emotion.reason}）`) : '';
        const target = lang === 'en' ? TARGET_LABELS_EN[item.emotion.target] : TARGET_LABELS_ZH[item.emotion.target];
        const expr = lang === 'en' ? EXPRESSION_LABELS_EN[item.emotion.expression] : EXPRESSION_LABELS_ZH[item.emotion.expression];
        const need = item.emotion.need
          ? (lang === 'en' ? `; need: ${NEED_LABELS_EN[item.emotion.need]}` : `；缺：${NEED_LABELS_ZH[item.emotion.need]}`)
          : '';
        if (lang === 'en') {
          lines.push(`- ${v.labelEn}${reason} — ${strength}, ${target}${need}; stance: ${expr}`);
          lines.push(`  Tone: ${v.sayEn} Do: ${v.doEn} Avoid: ${v.dontEn}`);
          if (sharpActive && v.sharpEn && item.currentIntensity >= 0.55) {
            lines.push(`  Private venting: ${v.sharpEn}`);
          }
        } else {
          lines.push(`- ${v.labelZh}${reason}——${strength}，${target}${need}；表达：${expr}`);
          lines.push(`  调子：${v.sayZh} 做法：${v.doZh} 避坑：${v.dontZh}`);
          if (sharpActive && v.sharpZh && item.currentIntensity >= 0.55) {
            lines.push(`  私域发泄尺度：${v.sharpZh}`);
          }
        }
      }
      const lead = live[0];
      if (lead && NEGATIVE_KINDS.has(lead.emotion.kind) && lead.currentIntensity >= 0.5 && lead.emotion.expression !== 'private') {
        lines.push(lang === 'en'
          ? 'Stay in this mood through your reply instead of snapping back to neutral/polite or inserting <thinking>; pair bubbles with a matching expression and <tone: ...>. If he genuinely calms you down, call affect_update(action="repair", accepted="full") or record your new feeling so your mood and expression actually relax.'
          : '情绪还没消，这轮回复别两句就切回【neutral】、客气腔或顺手插 <thinking>；顺着这股劲配对应表情和 <tone: ...> 演到位。如果他这次真的哄好了，记得调 affect_update(action="repair", accepted="full") 或记下新心情，情绪和常驻表情才会真正平复下来。');
      }
    }
    if (open.length > 0) {
      lines.push(lang === 'en' ? 'Unresolved knots (linger across days unless genuinely repaired):' : '还没过去的长期心结（按天衰减，别轻易假装忘了）：');
      for (const item of open) {
        const v = voiceOf(item.issue.kind);
        const strength = lang === 'en'
          ? (item.currentIntensity >= 0.65 ? 'still heavy' : item.currentIntensity >= 0.35 ? 'still sitting there' : 'mostly faded')
          : (item.currentIntensity >= 0.65 ? '还压在心里' : item.currentIntensity >= 0.35 ? '还没完全过去' : '快淡了');
        const reason = item.issue.reason || (lang === 'en' ? 'unspecified' : '未写明');
        lines.push(lang === 'en'
          ? `- [${item.issue.id}] ${v.labelEn}: ${reason} (${strength})`
          : `- [${item.issue.id}] ${v.labelZh}：${reason}（${strength}）`);
      }
    }
    return lines.join('\n');
  }

  /** Read-only behavioral directive derived from visible (non-private) active emotions and baseline. */
  toBehaviorDirective(now = Date.now()): AffectBehaviorDirective {
    const visible = this.activeEmotions(now).filter((x) => x.emotion.expression !== 'private');
    const top = visible[0];
    const sharp = this.isSharpTongueActive(now);
    const hasUnresolved = this.activeUnresolved(now).length > 0;
    if (top) {
      const { kind } = top.emotion;
      const intensity = top.currentIntensity;
      if ((kind === 'angry' || kind === 'disgusted' || kind === 'upset') && intensity >= 0.55) {
        const isColdShoulder = sharp || (kind === 'angry' && intensity >= 0.65 && hasUnresolved);
        return {
          mode: 'cold_shoulder',
          promptHintZh: sharp
            ? '当下行为倾向（仅私域桌宠/主人私聊生效，绝不带入微信群聊）：话短直球带刺，别客气铺垫，配合【angry】或【deadpan】与 <tone: 赌气/不耐烦>。'
            : '当下行为倾向（仅私域桌宠/主人私聊生效，绝不带入微信群聊）：回复简短偏冷、少哄少解释，配合【pout】或【angry】与 <tone: 淡淡/赌气>。',
          promptHintEn: sharp
            ? 'Current behavioral lean (private desktop/owner-DM only, never WeChat groups): keep replies short and sharp with [angry]/[deadpan] and a testy tone.'
            : 'Current behavioral lean (private desktop/owner-DM only, never WeChat groups): keep replies brief and cool with [pout]/[angry] and a flat tone.',
          preferredExpression: kind === 'disgusted' ? 'deadpan' : 'angry',
          preferredToneHint: sharp ? '赌气不耐烦' : '淡淡带点气',
          touchBucket: isColdShoulder ? 'cold_shoulder' : 'angry_mild',
          maxReplyLengthHint: 'short',
        };
      }
      if (kind === 'jealous' && intensity >= 0.45) {
        return {
          mode: 'jealous_sarcastic',
          promptHintZh: '当下行为倾向（仅私域桌宠/主人私聊生效，绝不带入微信群聊）：带点酸溜溜和阴阳怪气的小别扭，嘴硬心在意，配合【pout】与 <tone: 酸溜溜>。',
          promptHintEn: 'Current behavioral lean (private desktop/owner-DM only, never WeChat groups): slightly tart and jealous with playful denial; pair with [pout].',
          preferredExpression: 'pout',
          preferredToneHint: '酸溜溜',
          touchBucket: 'jealous',
          maxReplyLengthHint: 'short',
        };
      }
      if (kind === 'awkward' && intensity >= 0.4) {
        return {
          mode: 'shy_stutter',
          promptHintZh: '当下行为倾向：有点害羞炸毛、语无伦次或嘴硬岔开话题，配合【flustered】与 <tone: 害羞结巴>。',
          promptHintEn: 'Current behavioral lean: slightly flustered and stammering, trying to play it off; pair with [flustered].',
          preferredExpression: 'flustered',
          preferredToneHint: '害羞结巴',
          touchBucket: 'shy_stutter',
          maxReplyLengthHint: 'short',
        };
      }
      if ((kind === 'wronged' || kind === 'hurt' || kind === 'sad' || kind === 'lonely' || kind === 'afraid') && intensity >= 0.45) {
        const isColdShoulderHurt = kind === 'hurt' && ((intensity >= 0.65 && hasUnresolved) || sharp);
        return {
          mode: isColdShoulderHurt ? 'cold_shoulder' : 'wronged_soft',
          promptHintZh: '当下行为倾向（仅私域生效）：声音放轻带点委屈或低落，别强装没事，配合【sad】或【worried】与 <tone: 轻声委屈>。',
          promptHintEn: 'Current behavioral lean (private only): softer, slightly hurt or wistful without pretending everything is fine; pair with [sad]/[worried].',
          preferredExpression: kind === 'afraid' ? 'worried' : 'sad',
          preferredToneHint: '轻声委屈',
          touchBucket: isColdShoulderHurt ? 'cold_shoulder' : 'wronged_soft',
          maxReplyLengthHint: isColdShoulderHurt ? 'short' : 'normal',
        };
      }
      if ((kind === 'proud' || kind === 'excited' || kind === 'happy' || kind === 'grateful' || kind === 'hopeful') && intensity >= 0.45) {
        return {
          mode: 'playful_smug',
          promptHintZh: '当下行为倾向：语调轻快上扬、可以顺手小得意或俏皮接梗，配合【happy】或【smug】与 <tone: 轻快得意>。',
          promptHintEn: 'Current behavioral lean: upbeat and playful with light banter; pair with [happy] or [smug].',
          preferredExpression: kind === 'proud' ? 'smug' : 'happy',
          preferredToneHint: '轻快得意',
          touchBucket: 'happy_smug',
          maxReplyLengthHint: 'normal',
        };
      }
      if (kind === 'tired' && intensity >= 0.45) {
        return {
          mode: 'tired_drowsy',
          promptHintZh: '当下行为倾向：懒洋洋慢半拍、少说废话，配合【sleepy】与 <tone: 慵懒困倦>。',
          promptHintEn: 'Current behavioral lean: drowsy and unhurried with shorter replies; pair with [sleepy].',
          preferredExpression: 'sleepy',
          preferredToneHint: '慵懒困倦',
          touchBucket: 'tired',
          maxReplyLengthHint: 'short',
        };
      }
    }
    const baseline = this.decayBaseline(now);
    if (baseline.energy <= 0.3) {
      return {
        mode: 'tired_drowsy',
        promptHintZh: '当下行为倾向：有点困倦慢半拍，回复轻松简短，配合【sleepy】与 <tone: 慵懒>。',
        promptHintEn: 'Current behavioral lean: low energy and unhurried; pair with [sleepy].',
        preferredExpression: 'sleepy',
        preferredToneHint: '慵懒',
        touchBucket: 'tired',
        maxReplyLengthHint: 'short',
      };
    }
    return {
      mode: 'normal',
      promptHintZh: '',
      promptHintEn: '',
      preferredExpression: 'neutral',
      preferredToneHint: '',
      touchBucket: 'calm_neutral',
      maxReplyLengthHint: 'normal',
    };
  }

  /** Read-only touch-reaction mood bucket for real-time touch voice. Never leaks `private` emotions. */
  toTouchReactionMood(now = Date.now()): TouchReactionMoodBucket {
    const visible = this.activeEmotions(now).filter((x) => x.emotion.expression !== 'private' && x.currentIntensity >= 0.25);
    const sharp = this.isSharpTongueActive(now);
    const hasUnresolved = this.activeUnresolved(now).length > 0;
    if (visible.length > 0) {
      const top = visible[0]!;
      const { kind } = top.emotion;
      if ((kind === 'angry' || kind === 'hurt') && ((top.currentIntensity >= 0.65 && hasUnresolved) || sharp)) {
        return 'cold_shoulder';
      }
      if (kind === 'angry' || kind === 'disgusted' || kind === 'upset') return 'angry_mild';
      if (kind === 'jealous') return 'jealous';
      if (kind === 'awkward') return 'shy_stutter';
      if (kind === 'wronged' || kind === 'hurt' || kind === 'sad' || kind === 'lonely' || kind === 'afraid') return 'wronged_soft';
      if (kind === 'tired') return 'tired';
      if (kind === 'proud' || kind === 'happy' || kind === 'excited' || kind === 'grateful' || kind === 'hopeful') return 'happy_smug';
    }
    const baseline = this.decayBaseline(now);
    if (baseline.valence <= -0.4) return sharp ? 'cold_shoulder' : 'angry_mild';
    if (baseline.energy <= 0.28) return 'tired';
    if (baseline.valence >= 0.5) return 'happy_smug';
    return 'calm_neutral';
  }

  toPolicySummary(lang: 'zh' | 'en', now = Date.now()): string {
    const cfg = this.cfg();
    const baseLine = sensitivityPolicyLine(cfg.sensitivity, cfg.sharpTongueWhenUpset, this.isSharpTongueActive(now), lang);
    const directive = this.toBehaviorDirective(now);
    const hint = lang === 'en' ? directive.promptHintEn : directive.promptHintZh;
    return hint ? `${baseLine}\n${hint}` : baseLine;
  }

  /** Projection for Desktop Pet P3 ambient face. */
  toAmbientMoodHint(now = Date.now()): AmbientMoodHint {
    const live = this.activeEmotions(now).filter((x) => x.emotion.expression !== 'private' && x.currentIntensity >= 0.25);
    if (live.length > 0) {
      const top = live[0]!;
      return {
        expression: AMBIENT_EXPRESSION_MAP[top.emotion.kind] ?? 'neutral',
        mood: top.emotion.kind,
        intensity: top.currentIntensity,
      };
    }
    const baseline = this.decayBaseline(now);
    if (baseline.valence <= -0.4) {
      return { expression: 'pout', mood: 'upset', intensity: round3(Math.min(1, Math.abs(baseline.valence))) };
    }
    if (baseline.valence >= 0.55) {
      return { expression: 'happy', mood: 'happy', intensity: round3(baseline.valence) };
    }
    if (baseline.energy <= 0.25) {
      return { expression: 'sleepy', mood: 'tired', intensity: round3(1 - baseline.energy) };
    }
    return { expression: 'neutral', mood: 'neutral', intensity: 0 };
  }

  /** Channel-agnostic sanitized surface mood + energy projection for social worlds (never leaks UnresolvedIssue or private emotions). */
  toSocialAmbientMood(now = Date.now()): SocialAmbientMood {
    const hint = this.toAmbientMoodHint(now);
    const baseline = this.decayBaseline(now);
    return {
      expression: hint.expression,
      mood: hint.mood,
      intensity: hint.intensity,
      energy: round3(baseline.energy),
    };
  }

  /** Projection for Solis Voice layer 2.5 baseline fallback. Never leaks `private` or non-dialogue background emotions. */
  toVoiceBaseline(now = Date.now()): BaselineVoiceMood | null {
    const cfg = this.cfg();
    if (!cfg.linkVoiceBaseline) return null;
    const visible = this.activeEmotions(now).filter(
      (x) => x.emotion.expression !== 'private'
        && x.currentIntensity >= 0.45
        && x.emotion.source !== 'creator'
        && x.emotion.source !== 'explore'
        && x.emotion.source !== 'desktop',
    );
    if (visible.length === 0) return null;
    const top = visible[0]!;
    return {
      kind: top.emotion.kind,
      intensity: top.currentIntensity,
      sharpTongue: cfg.sharpTongueWhenUpset && this.isSharpTongueActive(now),
      source: top.emotion.source,
    };
  }

  /** Projection for pragmatic-lexicon tri-valence sampling bias. */
  toLexiconBias(now = Date.now()): LexiconMoodBias | null {
    if (!this.cfg().linkLexiconBias) return null;
    const baseline = this.decayBaseline(now);
    const live = this.activeEmotions(now);
    const top = live[0];
    const strongNeg = top && ['angry', 'wronged', 'hurt', 'disgusted', 'jealous', 'upset', 'sad'].includes(top.emotion.kind) && top.currentIntensity >= 0.45;
    const strongPos = top && ['happy', 'excited', 'proud', 'grateful', 'hopeful'].includes(top.emotion.kind) && top.currentIntensity >= 0.45;
    if (strongNeg || baseline.valence <= -0.3) {
      return { positive: 1, neutral: 2, negative: 6 };
    }
    if (strongPos || baseline.valence >= 0.45) {
      return { positive: 5, neutral: 3, negative: 1 };
    }
    return { positive: 3, neutral: 3, negative: 3 };
  }

  /** Projection for Proactive heartbeat & sanitized Autonomous Explore mood cue. */
  toProactiveSummary(now = Date.now()): AffectProactiveSummary | null {
    if (!this.cfg().linkProactive) return null;
    const live = this.activeEmotions(now);
    const open = this.activeUnresolved(now);
    const top = live[0] ?? null;
    const sharpTongueActive = this.isSharpTongueActive(now);

    // Strictly sanitized explore cue: only positive/curiosity/rest cues, never private venting or anger.
    let exploreMoodCue: string | null = null;
    if (top && ['excited', 'hopeful', 'happy', 'proud', 'grateful'].includes(top.emotion.kind)) {
      exploreMoodCue = '心情轻快好奇，适合刷点新鲜有趣的灵感和热点。';
    } else if (top && top.emotion.kind === 'lonely') {
      exploreMoodCue = '有点闲得发慌，想在网上找点有趣的话题或好玩的内容。';
    } else if (top && top.emotion.kind === 'tired') {
      exploreMoodCue = '精神头一般，轻松随便逛逛就好，不用太费神。';
    }

    return {
      privateSummary: this.toPromptSummary('zh', now),
      exploreMoodCue,
      dominantKind: top?.emotion.kind ?? null,
      dominantIntensity: top?.currentIntensity ?? 0,
      hasUnresolved: open.length > 0,
      sharpTongueActive,
    };
  }
}

const POSITIVE_REPLY_RE = /哈哈|嘿嘿|嘻嘻|太好了|开心|喜欢|谢啦|谢谢|没问题|搞定|不错|棒|可爱|抱抱|晚安|早安|么么|爱你|好的呀|嗯嗯|好耶|哈哈哈哈|yay|haha|hehe|love|thanks|awesome|great|nice/i;
const NEGATIVE_REPLY_RE = /生气|气死|讨厌|滚|烦死|懒得理|别碰|住手|哼|委屈|难过|哭|失望|闭嘴|少来|不理你|别烦|算了|angry|annoyed|stop it|leave me alone|hate/i;

/** Lightweight heuristic to classify Xi's own reply valence for natural emotion softening. */
export function classifyTurnReplyValence(text: string): 'positive' | 'neutral' | 'negative' {
  const clean = text
    .replace(/【[^】]*】/g, '')
    .replace(/[<＜][^<>＜＞\n]{1,64}[>＞]/g, '')
    .trim();
  if (!clean) return 'neutral';
  const neg = NEGATIVE_REPLY_RE.test(clean);
  const pos = POSITIVE_REPLY_RE.test(clean);
  if (neg && !pos) return 'negative';
  if (pos && !neg) return 'positive';
  return 'neutral';
}
