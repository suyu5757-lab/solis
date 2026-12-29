/**
 * Core types for Xi's native two-layer affect engine and cross-surface projections.
 */

export type AffectSensitivity = 'low' | 'normal' | 'high';

export type EmotionKind =
  | 'angry'
  | 'wronged'
  | 'hurt'
  | 'disgusted'
  | 'proud'
  | 'happy'
  | 'excited'
  | 'awkward'
  | 'tired'
  | 'sad'
  | 'afraid'
  | 'lonely'
  | 'jealous'
  | 'grateful'
  | 'hopeful'
  | 'upset';

export const EMOTION_KINDS: readonly EmotionKind[] = [
  'angry',
  'wronged',
  'hurt',
  'disgusted',
  'proud',
  'happy',
  'excited',
  'awkward',
  'tired',
  'sad',
  'afraid',
  'lonely',
  'jealous',
  'grateful',
  'hopeful',
  'upset',
];

export type EmotionTarget = 'him' | 'me' | 'situation' | 'us';
export const EMOTION_TARGETS: readonly EmotionTarget[] = ['him', 'me', 'situation', 'us'];

export type NeedKind = 'connection' | 'security' | 'recognition' | 'curiosity' | 'autonomy' | 'rest';
export const NEED_KINDS: readonly NeedKind[] = ['connection', 'security', 'recognition', 'curiosity', 'autonomy', 'rest'];

export type ExpressionKind = 'private' | 'hint' | 'express';
export const EXPRESSION_KINDS: readonly ExpressionKind[] = ['private', 'hint', 'express'];

export type RepairAcceptance = 'full' | 'partial' | 'rejected';

/** Continuous three-axis internal baseline (numbers are internal-only, never surfaced verbatim to chat). */
export interface AffectBaseline {
  /** Mood polarity in [-1, +1]; decays toward a gentle positive resting point. */
  valence: number;
  /** Vitality / alertness in [0, 1]; decays toward resting energy. */
  energy: number;
  /** Felt relational security in [0, 1]; decays toward resting security. */
  security: number;
  /** Epoch milliseconds when baseline was last updated or decayed. */
  updatedAt: number;
}

/** Active short-to-medium horizon emotion residue with exponential half-life decay. */
export interface ActiveEmotion {
  id: string;
  kind: EmotionKind;
  /** Peak intensity in [0, 1] at `peakAt`. */
  intensity: number;
  reason: string;
  peakAt: number;
  halfLifeMs: number;
  target: EmotionTarget;
  need?: NeedKind;
  expression: ExpressionKind;
  source?: 'model' | 'touch' | 'desktop' | 'explore' | 'wechat' | 'creator' | 'preset';
}

export interface UnresolvedRepairEntry {
  at: number;
  whatHappened: string;
  accepted: RepairAcceptance;
  relief: number;
}

/** Long-horizon unresolved knot decaying over days until genuinely repaired or faded. */
export interface UnresolvedIssue {
  id: string;
  kind: EmotionKind;
  /** Current remaining intensity in [0, 1] at `lastAt`. */
  intensity: number;
  reason: string;
  target: EmotionTarget;
  need?: NeedKind;
  createdAt: number;
  lastAt: number;
  halfLifeMs: number;
  repairs: UnresolvedRepairEntry[];
  resolvedAt?: number;
}

export interface AffectStateFile {
  version: 1;
  baseline: AffectBaseline;
  emotions: ActiveEmotion[];
  unresolved: UnresolvedIssue[];
  /** Per-signal-key cooldown timestamps (ms) so external telemetry cannot spam state. */
  signalCooldowns?: Record<string, number>;
}

/** Read-only projection for Desktop Pet ambient expression (P3). */
export interface AmbientMoodHint {
  expression: string;
  mood: EmotionKind | 'neutral';
  intensity: number;
}

/** Read-only, channel-agnostic sanitized surface mood projection for social channels (never exposes UnresolvedIssue). */
export interface SocialAmbientMood extends AmbientMoodHint {
  /** Current decayed baseline energy in [0, 1] for social pacing / chime-in threshold modulation. */
  energy: number;
}

/** Read-only projection for Solis Voice layer 2.5 baseline fallback. */
export interface BaselineVoiceMood {
  kind: EmotionKind;
  intensity: number;
  sharpTongue: boolean;
  source?: ActiveEmotion['source'];
}

/** Read-only projection for pragmatic-lexicon tri-valence sampling bias. */
export interface LexiconMoodBias {
  positive: number;
  neutral: number;
  negative: number;
}

export type AffectBehaviorMode =
  | 'cold_shoulder'
  | 'shy_stutter'
  | 'jealous_sarcastic'
  | 'wronged_soft'
  | 'playful_smug'
  | 'tired_drowsy'
  | 'normal';

/** Read-only behavioral directive injected into existing `{{affect.policy}}` slot (zero numeric scores). */
export interface AffectBehaviorDirective {
  mode: AffectBehaviorMode;
  promptHintZh: string;
  promptHintEn: string;
  preferredExpression: string;
  preferredToneHint: string;
  touchBucket: TouchReactionMoodBucket;
  maxReplyLengthHint?: 'short' | 'normal';
}

export type TouchReactionMoodBucket =
  | 'cold_shoulder'
  | 'angry_mild'
  | 'jealous'
  | 'shy_stutter'
  | 'wronged_soft'
  | 'tired'
  | 'happy_smug'
  | 'calm_neutral';

/** Read-only projection for Proactive heartbeat & desktop check-in prompts. */
export interface AffectProactiveSummary {
  /** Natural-language felt state for private desktop proactive check-ins. */
  privateSummary: string;
  /** Sanitized curiosity/energy cue for autonomous web exploration (never carries private venting). */
  exploreMoodCue: string | null;
  dominantKind: EmotionKind | null;
  dominantIntensity: number;
  hasUnresolved: boolean;
  sharpTongueActive: boolean;
}

/** Narrative event metadata emitted on `affect.changed` for Hindsight & RelationshipJournal. */
export interface AffectChangeEvent {
  action: 'feel' | 'repair' | 'signal' | 'reset';
  kind: EmotionKind;
  intensityLabel: 'strong' | 'clear' | 'mild';
  reason: string;
  target: EmotionTarget;
  need?: NeedKind;
  expression: ExpressionKind;
  unresolved?: boolean;
  issueId?: string;
  accepted?: RepairAcceptance;
  whatHappened?: string;
  resolved?: boolean;
}

/** External factual inputs fed into the affect engine. */
export interface TouchAffectInput {
  action?: string;
  gesture?: string;
  kind?: string;
  zone?: string;
  region?: string;
  part?: string;
  count?: number;
  durationMs?: number;
  phase?: string;
  shaken?: boolean;
  crashed?: boolean;
  sensitivity?: 'normal' | 'sensitive' | 'high' | string;
  sensitive?: boolean;
}

export interface TouchAffectOutcome {
  change: AffectChangeEvent | null;
  /** True when repeated boundary-crossing touches or heavy rough handling should wake the LLM immediately. */
  wakeNow: boolean;
}

export interface DesktopAffectSignal {
  quietMinutes?: number;
  continuousCodingMinutes?: number;
  lateNight?: boolean;
  pomodoroCompleted?: boolean;
  appCategory?: string;
}

export interface ExploreAffectSignal {
  kind: 'learned' | 'blocked';
  platform?: string;
  count?: number;
  summary?: string;
}

export interface WeChatAffectSignal {
  kind: 'warm_chat' | 'quiet_gap' | 'group_buzz';
  count?: number;
  summary?: string;
}

export interface CreatorAffectSignal {
  track: 'douyin-companion' | 'xhs-coffee' | string;
  outcome: 'published' | 'qa_passed' | 'qa_rejected' | 'publish_failed' | 'analytics_up' | 'analytics_flat';
  taskId?: string;
  summary?: string;
}

export interface AffectDecayedEmotion {
  emotion: ActiveEmotion;
  currentIntensity: number;
  elapsedMinutes: number;
  remainingMinutes: number;
}

export interface AffectDecayedUnresolved {
  issue: UnresolvedIssue;
  currentIntensity: number;
  elapsedHours: number;
  remainingDays: number;
}
