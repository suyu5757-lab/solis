/**
 * Implicit Episodic Feedback Collector (Phase G0.5):
 * Captures privacy-safe implicit negative/positive interaction signals across Desktop & WeChat
 * without retaining raw wxid, chat_id, phone numbers, or private participant quotes.
 * Feeds desensitized bad-case candidates into `growth-feedback-candidates.json` and, upon
 * approval/canary pass, promotes them into `style-feedback.json` for 03:30 Style-Rewriter retraining.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { asRecord, readState, writeState } from '../state-file.ts';
import type { StyleFeedbackBadCase } from '../worlds/wechat/style-feedback.ts';

export type EpisodicSignalKind =
  | 'urgent_stop'
  | 'wechat_mute'
  | 'style_complaint'
  | 'proactive_ignored_10m'
  | 'curiosity_spark_dismissed'
  | 'quoted_laugh'
  | 'multi_turn_3plus'
  | 'curiosity_spark_followup'
  | 'anime_studio_saved';

export type EpisodicPolarity = 'negative' | 'positive';

export interface EpisodicFeedbackCandidate {
  id: string;
  kind: EpisodicSignalKind;
  polarity: EpisodicPolarity;
  surface: 'desktop' | 'wechat' | 'anime-studio';
  confidence: number;
  /** Strictly desensitized summary (zero wxid, chat_id, or private member quotes). */
  sanitizedContext: string;
  /** Optional desensitized Xi utterance that triggered the feedback. */
  badUtterance?: string;
  /** Optional suggested natural rewrite for Style-Rewriter bad-case queue. */
  suggestedRewrite?: string;
  /** Origin of `suggestedRewrite` (`user` vs nightly `sleep_compute` auto-draft). */
  draftedBy?: 'user' | 'sleep_compute';
  /** Optional style rule hint extracted from the signal. */
  styleRuleHint?: string;
  status: 'pending' | 'approved' | 'rejected' | 'promoted';
  createdAt: string;
  resolvedAt?: string;
}

interface CandidateStoreFile {
  version: 1;
  updatedAt: string;
  candidates: EpisodicFeedbackCandidate[];
}

const COMPLAINT_PATTERNS: readonly RegExp[] = [
  /好官方|太官方|像客服|客服腔/,
  /像人机|人机感|ai味|ai腔|太像ai/i,
  /别念经|少念经|太说教|别说教|像班主任/,
  /太负能量|别发负能量|好丧|太焦虑/,
  /太油腻|好油|烂梗/,
  /怎么这么啰[嗦唆]|太啰[嗦唆]|有点啰[嗦唆]|话太多|太话痨|有点太话痨|少说点|不用提醒那么多遍|提醒一下就行/,
];

const WXID_RE = /\bwxid_[a-zA-Z0-9_-]+\b/gi;
const CHATROOM_RE = /\b\d{6,}@chatroom\b/gi;
const MENTION_RE = /@[\p{L}\p{N}_.-]{1,32}/gu;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const QUOTE_RE = /[「『“"][^」』”"]{8,}[」』”"]/g;
const SPEAKER_PREFIX_RE = /(?:^|\n)\s*[\p{L}\p{N}_.-]{1,20}\s*[:：]\s*/gu;

/**
 * Strips all personal identifiers (`wxid`, `chat_id`, phone, email, @mentions) and long verbatim
 * participant quotes so episodic feedback records never leak private social conversations.
 */
export function sanitizeEpisodicText(raw: string, maxChars = 160): string {
  const cleaned = raw
    .replace(WXID_RE, '[id]')
    .replace(CHATROOM_RE, '[group]')
    .replace(EMAIL_RE, '[email]')
    .replace(PHONE_RE, '[phone]')
    .replace(MENTION_RE, '@member')
    .replace(QUOTE_RE, '[quote]')
    .replace(SPEAKER_PREFIX_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/** Detects whether a user/member message contains a style complaint about Xi's tone. */
export function detectStyleComplaint(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160) return false;
  return COMPLAINT_PATTERNS.some((re) => re.test(trimmed));
}

export interface RecordEpisodicSignalInput {
  kind: EpisodicSignalKind;
  surface: 'desktop' | 'wechat' | 'anime-studio';
  confidence?: number;
  rawContext?: string;
  xiLastUtterance?: string;
  suggestedRewrite?: string;
  styleRuleHint?: string;
}

const NEGATIVE_KINDS = new Set<EpisodicSignalKind>([
  'urgent_stop',
  'wechat_mute',
  'style_complaint',
  'proactive_ignored_10m',
  'curiosity_spark_dismissed',
]);

const DEFAULT_CONFIDENCE: Record<EpisodicSignalKind, number> = {
  urgent_stop: 0.95,
  wechat_mute: 0.92,
  style_complaint: 0.90,
  proactive_ignored_10m: 0.55,
  curiosity_spark_dismissed: 0.65,
  quoted_laugh: 0.90,
  multi_turn_3plus: 0.85,
  curiosity_spark_followup: 0.88,
  anime_studio_saved: 0.92,
};

export class EpisodicFeedbackCollector {
  private readonly now: () => Date;

  constructor(
    private readonly storeFile: string,
    opts?: { now?: () => Date },
  ) {
    this.now = opts?.now ?? (() => new Date());
  }

  private load(): CandidateStoreFile {
    return readState(this.storeFile, (raw) => {
      const rec = asRecord(raw);
      if (rec.version !== 1 || !Array.isArray(rec.candidates)) {
        throw new Error('invalid episodic feedback store');
      }
      return rec as unknown as CandidateStoreFile;
    }) ?? {
      version: 1,
      updatedAt: this.now().toISOString(),
      candidates: [],
    };
  }

  private save(store: CandidateStoreFile): void {
    mkdirSync(dirname(this.storeFile), { recursive: true });
    writeState(this.storeFile, `${JSON.stringify(store, null, 2)}\n`);
  }

  recordSignal(input: RecordEpisodicSignalInput): EpisodicFeedbackCandidate {
    const polarity: EpisodicPolarity = NEGATIVE_KINDS.has(input.kind) ? 'negative' : 'positive';
    const confidence = Math.max(0, Math.min(1, input.confidence ?? DEFAULT_CONFIDENCE[input.kind]));
    const sanitizedContext = sanitizeEpisodicText(input.rawContext ?? input.kind, 160) || input.kind;
    const badUtterance = polarity === 'negative' && input.xiLastUtterance
      ? sanitizeEpisodicText(input.xiLastUtterance, 140)
      : undefined;
    const suggestedRewrite = input.suggestedRewrite
      ? sanitizeEpisodicText(input.suggestedRewrite, 140)
      : undefined;
    const styleRuleHint = input.styleRuleHint
      ? sanitizeEpisodicText(input.styleRuleHint, 120)
      : this.inferDefaultStyleHint(input.kind);

    const candidate: EpisodicFeedbackCandidate = {
      id: `ep_${randomUUID().slice(0, 12)}`,
      kind: input.kind,
      polarity,
      surface: input.surface,
      confidence,
      sanitizedContext,
      ...(badUtterance ? { badUtterance } : {}),
      ...(suggestedRewrite ? { suggestedRewrite } : {}),
      ...(styleRuleHint ? { styleRuleHint } : {}),
      status: 'pending',
      createdAt: this.now().toISOString(),
    };

    const store = this.load();
    store.candidates.push(candidate);
    if (store.candidates.length > 500) {
      store.candidates = store.candidates.slice(-500);
    }
    store.updatedAt = this.now().toISOString();
    this.save(store);
    return candidate;
  }

  private inferDefaultStyleHint(kind: EpisodicSignalKind): string | undefined {
    switch (kind) {
      case 'urgent_stop':
      case 'wechat_mute':
        return '触发急停或静音，后续需降低主动插话频率并缩短单轮气泡。';
      case 'style_complaint':
        return '表达被指出偏官方或说教，需保持自然简短口语。';
      case 'proactive_ignored_10m':
        return '主动冒泡后无人回应，降低同类低共鸣开场白权重。';
      case 'curiosity_spark_dismissed':
        return '桌面轻分享被快速关闭，调整话题轻松度与时机。';
      case 'quoted_laugh':
      case 'multi_turn_3plus':
        return '自然接茬引发正向互动，保留该节奏与轻松度。';
      default:
        return undefined;
    }
  }

  list(filter?: { status?: EpisodicFeedbackCandidate['status']; polarity?: EpisodicPolarity; sinceIso?: string }): EpisodicFeedbackCandidate[] {
    const store = this.load();
    return store.candidates.filter((item) => {
      if (filter?.status && item.status !== filter.status) return false;
      if (filter?.polarity && item.polarity !== filter.polarity) return false;
      if (filter?.sinceIso && item.createdAt < filter.sinceIso) return false;
      return true;
    });
  }

  resolve(id: string, status: 'approved' | 'rejected'): EpisodicFeedbackCandidate | null {
    const store = this.load();
    const target = store.candidates.find((c) => c.id === id);
    if (!target) return null;
    target.status = status;
    target.resolvedAt = this.now().toISOString();
    store.updatedAt = this.now().toISOString();
    this.save(store);
    return { ...target };
  }

  /**
   * Phase 3.1: Auto-drafts strictly desensitized `suggestedRewrite` entries during 03:05 sleep-compute
   * for high-confidence pending negative signals that have `badUtterance` but lack a rewrite.
   * Marks drafted entries with `draftedBy: 'sleep_compute'` (status remains `pending` until approved
   * or canary-promoted).
   */
  async autoDraftPendingRewrites(opts?: {
    minConfidence?: number;
    maxDrafts?: number;
    rewriter?: (candidate: EpisodicFeedbackCandidate) => Promise<string | null>;
  }): Promise<{ drafted: number; candidates: EpisodicFeedbackCandidate[] }> {
    const store = this.load();
    const minConfidence = opts?.minConfidence ?? 0.85;
    const maxDrafts = Math.max(1, Math.min(20, opts?.maxDrafts ?? 8));
    const targets = store.candidates
      .filter((c) => c.status === 'pending' && c.polarity === 'negative' && c.confidence >= minConfidence && Boolean(c.badUtterance?.trim()) && !c.suggestedRewrite?.trim())
      .slice(0, maxDrafts);
    if (targets.length === 0) return { drafted: 0, candidates: [] };

    const draftedList: EpisodicFeedbackCandidate[] = [];
    for (const item of targets) {
      let rewrite = '';
      if (opts?.rewriter) {
        try {
          const out = await opts.rewriter({ ...item });
          if (out?.trim()) rewrite = sanitizeEpisodicText(out, 100);
        } catch {
          // Fall back to deterministic concise rewrite below
        }
      }
      if (!rewrite) {
        const stripped = (item.badUtterance ?? '')
          .replace(/^(?:好的[，,。！!]?|收到[，,。！!]?|明白了[，,。！!]?|我理解[你您]的[^，。！？]*[，,。！!]?|作为(?:一个)?AI[^，。！？]*[，,。！!]?|首先|其次|最后|总的来说|综上所述)/gi, '')
          .replace(/(?:请问还有什么(?:可以|能)帮[你您]的吗[？?]?|如有需要请随时告诉我[。！!]?|希望(?:这|以上)对[你您]有所帮助[。！!]?)$/gi, '')
          .trim();
        rewrite = sanitizeEpisodicText(stripped && stripped !== item.badUtterance ? stripped : '行，我知道啦，下次不这么说咯', 80);
      }
      if (!rewrite) continue;
      item.suggestedRewrite = rewrite;
      item.draftedBy = 'sleep_compute';
      draftedList.push({ ...item });
    }

    if (draftedList.length > 0) {
      store.updatedAt = this.now().toISOString();
      this.save(store);
    }
    return { drafted: draftedList.length, candidates: draftedList };
  }

  /**
   * Promotes approved negative bad-cases (with both `badUtterance` and `suggestedRewrite`)
   * into `style-feedback.json` so the 03:30 `auto_retrain_rewriter.py` pipeline picks them up.
   */
  promoteApprovedToStyleFeedback(styleFeedbackFile: string): { promoted: number; totalUntrained: number } {
    const store = this.load();
    const eligible = store.candidates.filter(
      (c) => c.status === 'approved' && c.polarity === 'negative' && c.badUtterance && c.suggestedRewrite,
    );
    let existing: { version: number; bannedPhrases: string[]; badCases: StyleFeedbackBadCase[]; lastTrainedAt?: string } = {
      version: 1,
      bannedPhrases: [],
      badCases: [],
    };
    if (existsSync(styleFeedbackFile)) {
      try {
        const parsed = JSON.parse(readFileSync(styleFeedbackFile, 'utf8')) as Record<string, unknown>;
        existing = {
          version: typeof parsed.version === 'number' ? parsed.version : 1,
          bannedPhrases: Array.isArray(parsed.bannedPhrases) ? parsed.bannedPhrases.filter((x): x is string => typeof x === 'string') : [],
          badCases: Array.isArray(parsed.badCases) ? (parsed.badCases as StyleFeedbackBadCase[]) : [],
          ...(typeof parsed.lastTrainedAt === 'string' ? { lastTrainedAt: parsed.lastTrainedAt } : {}),
        };
      } catch { /* start clean if unreadable */ }
    }

    const existingIds = new Set(existing.badCases.map((b) => b.id).filter(Boolean));
    let promoted = 0;
    const nowIso = this.now().toISOString();
    for (const item of eligible) {
      if (existingIds.has(item.id)) {
        item.status = 'promoted';
        continue;
      }
      existing.badCases.push({
        id: item.id,
        bad: item.badUtterance!,
        good: item.suggestedRewrite!,
        note: item.styleRuleHint ?? item.kind,
        surface: item.surface === 'anime-studio' ? 'desktop' : item.surface,
        addedAt: nowIso,
        trained: false,
      });
      item.status = 'promoted';
      item.resolvedAt = nowIso;
      promoted += 1;
    }

    if (promoted > 0) {
      mkdirSync(dirname(styleFeedbackFile), { recursive: true });
      writeState(styleFeedbackFile, `${JSON.stringify(existing, null, 2)}\n`);
      store.updatedAt = nowIso;
      this.save(store);
    }

    const totalUntrained = existing.badCases.filter((b) => b.trained !== true).length;
    return { promoted, totalUntrained };
  }
}
