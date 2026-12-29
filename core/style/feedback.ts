/**
 * Shared Dual-Surface Style Feedback & Empirical Rules Store:
 * - Hot-reloads `<socialDataDir>/style-feedback.json` (user-captured awkward phrases & bad->good pairs)
 *   and `<socialDataDir>/style-rules.json` (empirical group speech rhythm stats & rules) on mtime change.
 * - Consumed by all three channels (WeChat social, WeChat owner DM, Desktop pet_say) with zero restart
 *   needed for WeChat and automatic pick-up on Desktop prefix rebuild / muted-mode rewrite guard.
 * - Gracefully no-ops when files are absent or malformed so missing local data never breaks replies.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface StyleFeedbackBadCase {
  id?: string;
  bad: string;
  good: string;
  note?: string;
  surface?: 'desktop' | 'wechat' | 'all' | string;
  addedAt?: string;
  trained?: boolean;
}

export interface StyleFeedbackSnapshot {
  bannedPhrases: string[];
  badCases: StyleFeedbackBadCase[];
  rules: string[];
  medianChars?: number;
  trailingPeriodPct?: number;
  untrainedCount: number;
}

interface RawFeedbackFile {
  version?: number;
  bannedPhrases?: unknown;
  badCases?: unknown;
  lastTrainedAt?: unknown;
}

interface RawStyleRulesFile {
  version?: number;
  metrics?: {
    p50_bubble_chars?: unknown;
    trailing_period_pct?: unknown;
  };
  rewriter_rules?: unknown;
}

export class WeChatStyleFeedbackStore {
  private readonly feedbackPath: string;
  private readonly rulesPath: string;

  private feedbackMtimeMs = -1;
  private rulesMtimeMs = -1;

  private bannedPhrases: string[] = [];
  private badCases: StyleFeedbackBadCase[] = [];
  private rules: string[] = [];
  private medianChars: number | undefined;
  private trailingPeriodPct: number | undefined;

  constructor(dirPath: string) {
    this.feedbackPath = join(dirPath, 'style-feedback.json');
    this.rulesPath = join(dirPath, 'style-rules.json');
  }

  private reloadFeedbackIfNeeded(): void {
    if (!existsSync(this.feedbackPath)) {
      this.feedbackMtimeMs = -1;
      this.bannedPhrases = [];
      this.badCases = [];
      return;
    }
    try {
      const mtime = statSync(this.feedbackPath).mtimeMs;
      if (mtime === this.feedbackMtimeMs) return;
      const raw = JSON.parse(readFileSync(this.feedbackPath, 'utf8')) as RawFeedbackFile;
      this.bannedPhrases = Array.isArray(raw.bannedPhrases)
        ? raw.bannedPhrases
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
            .slice(0, 120)
        : [];
      this.badCases = Array.isArray(raw.badCases)
        ? raw.badCases
            .filter(
              (x): x is StyleFeedbackBadCase =>
                Boolean(x)
                && typeof x === 'object'
                && typeof (x as StyleFeedbackBadCase).bad === 'string'
                && typeof (x as StyleFeedbackBadCase).good === 'string'
                && (x as StyleFeedbackBadCase).bad.trim().length > 0
                && (x as StyleFeedbackBadCase).good.trim().length > 0,
            )
            .map((x) => ({
              ...(typeof x.id === 'string' && x.id.trim() ? { id: x.id.trim() } : {}),
              bad: x.bad.trim(),
              good: x.good.trim(),
              ...(typeof x.note === 'string' && x.note.trim() ? { note: x.note.trim() } : {}),
              ...(typeof x.surface === 'string' && x.surface.trim() ? { surface: x.surface.trim() } : {}),
              ...(typeof x.addedAt === 'string' && x.addedAt.trim() ? { addedAt: x.addedAt.trim() } : {}),
              trained: x.trained === true,
            }))
        : [];
      this.feedbackMtimeMs = mtime;
    } catch {
      this.bannedPhrases = [];
      this.badCases = [];
    }
  }

  private reloadRulesIfNeeded(): void {
    if (!existsSync(this.rulesPath)) {
      this.rulesMtimeMs = -1;
      this.rules = [];
      this.medianChars = undefined;
      this.trailingPeriodPct = undefined;
      return;
    }
    try {
      const mtime = statSync(this.rulesPath).mtimeMs;
      if (mtime === this.rulesMtimeMs) return;
      const raw = JSON.parse(readFileSync(this.rulesPath, 'utf8')) as RawStyleRulesFile;
      this.rules = Array.isArray(raw.rewriter_rules)
        ? raw.rewriter_rules
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
            .slice(0, 10)
        : [];
      const p50 = raw.metrics?.p50_bubble_chars;
      this.medianChars = typeof p50 === 'number' && Number.isFinite(p50) ? p50 : undefined;
      const periodPct = raw.metrics?.trailing_period_pct;
      this.trailingPeriodPct = typeof periodPct === 'number' && Number.isFinite(periodPct) ? periodPct : undefined;
      this.rulesMtimeMs = mtime;
    } catch {
      this.rules = [];
      this.medianChars = undefined;
      this.trailingPeriodPct = undefined;
    }
  }

  snapshot(): StyleFeedbackSnapshot | null {
    this.reloadFeedbackIfNeeded();
    this.reloadRulesIfNeeded();
    if (this.bannedPhrases.length === 0 && this.badCases.length === 0 && this.rules.length === 0) {
      return null;
    }
    const untrainedCount = this.badCases.filter((item) => item.trained !== true).length;
    return {
      bannedPhrases: [...this.bannedPhrases],
      badCases: this.badCases.map((item) => ({ ...item })),
      rules: [...this.rules],
      ...(this.medianChars !== undefined ? { medianChars: this.medianChars } : {}),
      ...(this.trailingPeriodPct !== undefined ? { trailingPeriodPct: this.trailingPeriodPct } : {}),
      untrainedCount,
    };
  }
}
