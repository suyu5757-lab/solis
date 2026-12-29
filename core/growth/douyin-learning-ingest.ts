/**
 * Douyin Browse -> Growth Learning Ingest (M3).
 *
 * Closes the read-only learning loop from autonomous Douyin browsing and favorite syncing
 * into `self-growth` stores (`InterestGraphStore`, `OperationExperienceLog`, `PragmaticLexiconStore`)
 * while strictly preserving:
 * - `assertGrowthDomainAllowed('self-growth')` (never touches `user-relationship`)
 * - `assertReadOnlyExternalAction(...)`
 * - Privacy redaction of `wxid_*`, `*@chatroom`, phone numbers, emails, and local `/Users/...` paths.
 */
import { AUTONOMOUS_EXPLORE_PLATFORMS, AUTONOMOUS_EXPLORE_PLATFORM_META } from '../proactive/exploration-config.ts';
import { assertGrowthDomainAllowed, assertReadOnlyExternalAction } from './constitution-lock.ts';
import type { InterestCategory, InterestGraphStore, InterestStance } from './interest-graph.ts';
import type { OperationExperienceLog } from './operation-experience.ts';
import type {
  PragmaticLexiconCandidate,
  PragmaticLexiconStore,
  PragmaticRegister,
  PragmaticValence,
} from './pragmatic-lexicon.ts';

const VALID_CATEGORIES = new Set<InterestCategory>([
  'aesthetic',
  'anime',
  'life',
  'science',
  'creative',
  'light_tech',
  'meme',
]);

const VALID_STANCES = new Set<InterestStance>(['curious', 'fond', 'inspired', 'archived']);
const VALID_VALENCES = new Set<PragmaticValence>(['positive', 'neutral', 'negative']);
const VALID_REGISTERS = new Set<PragmaticRegister>(['casual', 'blunt', 'dry', 'teasing', 'warm']);

const WXID_RE = /\bwxid_[a-zA-Z0-9_-]{3,64}\b/gi;
const CHATROOM_RE = /\b[0-9a-zA-Z_-]{3,64}@chatroom\b/gi;
const CN_PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LOCAL_USER_PATH_RE = /\/(?:Users|home)\/[^\s"'`<>|]+/g;

export interface SanitizeResult {
  text: string;
  redacted: boolean;
}

/** Strips private identifiers and local filesystem paths before persisting Growth records. */
export function sanitizeDouyinLearningText(raw: string, maxLen = 800): SanitizeResult {
  const input = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!input) return { text: '', redacted: false };
  let out = input;
  out = out.replace(WXID_RE, '[redacted-wxid]');
  out = out.replace(CHATROOM_RE, '[redacted-chatroom]');
  out = out.replace(EMAIL_RE, '[redacted-email]');
  out = out.replace(CN_PHONE_RE, '[redacted-phone]');
  out = out.replace(LOCAL_USER_PATH_RE, '[redacted-path]');
  const redacted = out !== input;
  return { text: out.slice(0, maxLen).trim(), redacted };
}

export interface DouyinAestheticRecipeInput {
  title: string;
  lighting?: string;
  palette?: string;
  composition?: string;
  styleKeywords: readonly string[];
  negativeKeywords?: readonly string[];
  weight?: number;
}

export interface DouyinPragmaticExpressionInput {
  phrase: string;
  valence?: PragmaticValence;
  register?: PragmaticRegister;
  whenToUse?: string;
  avoidWhen?: string;
  example?: { context: string; reply: string };
  score?: number;
}

export type BrowseLearningPlatform = 'douyin' | 'bilibili' | 'xiaohongshu' | 'discord' | 'bluesky' | 'open_web';

const VALID_PLATFORMS = new Set<BrowseLearningPlatform>([
  ...AUTONOMOUS_EXPLORE_PLATFORMS,
  'open_web',
]);

export function inferBrowsePlatformFromUrl(rawUrl?: string): BrowseLearningPlatform {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return 'douyin';
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    for (const id of AUTONOMOUS_EXPLORE_PLATFORMS) {
      const domain = AUTONOMOUS_EXPLORE_PLATFORM_META[id].siteDomain;
      if (host === domain || host.endsWith(`.${domain}`)) return id;
    }
    return 'open_web';
  } catch {
    return 'douyin';
  }
}

export interface DouyinBrowseLearningInput {
  topic: string;
  category?: InterestCategory;
  summary: string;
  platform?: BrowseLearningPlatform;
  pageUrl?: string;
  stance?: string;
  importance?: number;
  videoUrl?: string;
  authorLabel?: string;
  transcriptExcerpt?: string;
  craftLessons?: readonly string[];
  aestheticRecipe?: DouyinAestheticRecipeInput | null;
  pragmaticExpressions?: readonly DouyinPragmaticExpressionInput[];
  quarantineUntil?: number | null;
}

export interface DouyinBrowseLearningResult {
  ok: boolean;
  domain: 'self-growth';
  platform: BrowseLearningPlatform;
  sourceId: string;
  interestAction: 'inserted' | 'superseded' | 'skipped';
  nodeId?: string;
  recipeId?: string;
  craftLessonsRecorded: number;
  pragmaticAccepted: number;
  sanitized: boolean;
}

export interface DouyinLearningIngestDeps {
  graph: InterestGraphStore;
  lexicon?: PragmaticLexiconStore | null;
  operationExperienceLog?: OperationExperienceLog | null;
  styleFeedbackFile?: string;
}

function normalizeCategory(raw?: string): InterestCategory {
  if (raw && VALID_CATEGORIES.has(raw as InterestCategory)) return raw as InterestCategory;
  return 'creative';
}

function platformLabelZh(platform: BrowseLearningPlatform): string {
  if (platform === 'open_web') return '开放网页';
  return AUTONOMOUS_EXPLORE_PLATFORM_META[platform].labelZh;
}

function defaultPlatformUrl(platform: BrowseLearningPlatform): string {
  if (platform === 'open_web') return 'https://about.blank/';
  return AUTONOMOUS_EXPLORE_PLATFORM_META[platform].entryUrl;
}

function resolvePlatform(input: Pick<DouyinBrowseLearningInput, 'platform' | 'pageUrl' | 'videoUrl'>): BrowseLearningPlatform {
  if (input.platform && VALID_PLATFORMS.has(input.platform)) return input.platform;
  const rawUrl = input.pageUrl?.trim() || input.videoUrl?.trim();
  return rawUrl ? inferBrowsePlatformFromUrl(rawUrl) : 'douyin';
}

function normalizeBrowseSourceUrl(raw: string | undefined, platform: BrowseLearningPlatform): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return defaultPlatformUrl(platform);
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return `${parsed.origin}${parsed.pathname}${parsed.search}`.slice(0, 400);
    }
  } catch {
    // ignore invalid URL
  }
  return defaultPlatformUrl(platform);
}

export function recordDouyinBrowseLearning(
  deps: DouyinLearningIngestDeps,
  input: DouyinBrowseLearningInput,
): DouyinBrowseLearningResult {
  assertGrowthDomainAllowed('self-growth');
  assertReadOnlyExternalAction('douyin_browse_study');

  const platform = resolvePlatform(input);
  const sourceId = `${platform}-browse`;
  const sourceTag = `${platform}_browse`;
  const labelZh = platformLabelZh(platform);

  let sanitized = false;
  const cleanTopic = sanitizeDouyinLearningText(input.topic, 120);
  sanitized ||= cleanTopic.redacted;
  const cleanSummary = sanitizeDouyinLearningText(input.summary, 600);
  sanitized ||= cleanSummary.redacted;
  const cleanStance = input.stance ? sanitizeDouyinLearningText(input.stance, 180) : { text: '', redacted: false };
  sanitized ||= cleanStance.redacted;
  const cleanAuthor = input.authorLabel ? sanitizeDouyinLearningText(input.authorLabel, 80) : { text: '', redacted: false };
  sanitized ||= cleanAuthor.redacted;
  const cleanTranscript = input.transcriptExcerpt
    ? sanitizeDouyinLearningText(input.transcriptExcerpt, 400)
    : { text: '', redacted: false };
  sanitized ||= cleanTranscript.redacted;

  if (!cleanTopic.text || !cleanSummary.text) {
    return {
      ok: false,
      domain: 'self-growth',
      platform,
      sourceId,
      interestAction: 'skipped',
      craftLessonsRecorded: 0,
      pragmaticAccepted: 0,
      sanitized,
    };
  }

  const category = normalizeCategory(input.category);
  const sourceUrl = normalizeBrowseSourceUrl(input.pageUrl ?? input.videoUrl, platform);
  const normalizedStance = cleanStance.text && VALID_STANCES.has(cleanStance.text as InterestStance)
    ? (cleanStance.text as InterestStance)
    : undefined;
  const composedSummary = [
    cleanSummary.text,
    cleanStance.text && !normalizedStance ? `观点：${cleanStance.text}` : '',
    cleanAuthor.text ? `参考作者：${cleanAuthor.text}` : '',
    cleanTranscript.text ? `文案摘录：${cleanTranscript.text.slice(0, 180)}` : '',
  ].filter(Boolean).join('｜').slice(0, 650);

  const upserted = deps.graph.upsertInterestNode({
    topic: cleanTopic.text,
    category,
    summary: composedSummary,
    ...(normalizedStance ? { stance: normalizedStance } : {}),
    ...(typeof input.importance === 'number' && Number.isFinite(input.importance)
      ? { importance: Math.max(0.1, Math.min(1, input.importance)) }
      : { importance: 0.65 }),
    sourceId,
    sourceUrl,
    ...(input.quarantineUntil !== undefined ? { quarantineUntil: input.quarantineUntil } : {}),
  });

  let recipeId: string | undefined;
  if (input.aestheticRecipe?.title && input.aestheticRecipe.styleKeywords?.length) {
    const cleanRecipeTitle = sanitizeDouyinLearningText(input.aestheticRecipe.title, 120);
    const cleanLighting = sanitizeDouyinLearningText(input.aestheticRecipe.lighting ?? '自然光', 120);
    const cleanPalette = sanitizeDouyinLearningText(input.aestheticRecipe.palette ?? '柔和通透', 120);
    const cleanComposition = sanitizeDouyinLearningText(input.aestheticRecipe.composition ?? '竖屏主体居中', 120);
    sanitized ||= cleanRecipeTitle.redacted || cleanLighting.redacted || cleanPalette.redacted || cleanComposition.redacted;
    const styleKeywords = input.aestheticRecipe.styleKeywords
      .map((kw) => sanitizeDouyinLearningText(kw, 48))
      .filter((r) => {
        sanitized ||= r.redacted;
        return r.text.length > 0;
      })
      .map((r) => r.text)
      .slice(0, 12);
    const negativeKeywords = (input.aestheticRecipe.negativeKeywords ?? [])
      .map((kw) => sanitizeDouyinLearningText(kw, 48))
      .filter((r) => {
        sanitized ||= r.redacted;
        return r.text.length > 0;
      })
      .map((r) => r.text)
      .slice(0, 8);
    if (cleanRecipeTitle.text && styleKeywords.length > 0) {
      const saved = deps.graph.saveAestheticRecipe({
        title: cleanRecipeTitle.text,
        lighting: cleanLighting.text || '自然光',
        palette: cleanPalette.text || '柔和通透',
        composition: cleanComposition.text || '竖屏主体居中',
        styleKeywords,
        negativeKeywords,
        sourceId,
        sourceTag,
        ...(typeof input.aestheticRecipe.weight === 'number' ? { weight: input.aestheticRecipe.weight } : {}),
      });
      recipeId = saved.id;
    }
  }

  let craftLessonsRecorded = 0;
  if (deps.operationExperienceLog && input.craftLessons?.length) {
    const expCategory = platform === 'douyin' ? 'douyin_craft_study' : 'web_browse_study';
    for (const rawLesson of input.craftLessons.slice(0, 5)) {
      const cleanLesson = sanitizeDouyinLearningText(rawLesson, 360);
      sanitized ||= cleanLesson.redacted;
      if (!cleanLesson.text) continue;
      deps.operationExperienceLog.record({
        category: expCategory,
        provider: platform,
        domain: 'skill-methods',
        tags: [category, sourceTag],
        summary: `${labelZh}拆解笔记：${cleanTopic.text}`,
        lesson: cleanLesson.text,
        outcome: 'verified',
        url: sourceUrl,
      });
      craftLessonsRecorded += 1;
    }
  }

  let pragmaticAccepted = 0;
  if (deps.lexicon && input.pragmaticExpressions?.length) {
    const candidates: PragmaticLexiconCandidate[] = [];
    for (const expr of input.pragmaticExpressions.slice(0, 8)) {
      const cleanPhrase = sanitizeDouyinLearningText(expr.phrase, 16);
      sanitized ||= cleanPhrase.redacted;
      if (cleanPhrase.text.length < 2 || cleanPhrase.text.length > 16) continue;
      const cleanWhen = sanitizeDouyinLearningText(expr.whenToUse ?? `${labelZh}评论或日常聊到「${cleanTopic.text}」时`, 120);
      const cleanAvoid = sanitizeDouyinLearningText(expr.avoidWhen ?? '严肃或需要精确说明的场合', 120);
      const cleanCtx = sanitizeDouyinLearningText(expr.example?.context ?? cleanTopic.text, 120);
      const cleanReply = sanitizeDouyinLearningText(expr.example?.reply ?? cleanPhrase.text, 120);
      sanitized ||= cleanWhen.redacted || cleanAvoid.redacted || cleanCtx.redacted || cleanReply.redacted;
      const valence: PragmaticValence = expr.valence && VALID_VALENCES.has(expr.valence) ? expr.valence : 'positive';
      const register: PragmaticRegister = expr.register && VALID_REGISTERS.has(expr.register) ? expr.register : 'casual';
      candidates.push({
        phrase: cleanPhrase.text,
        valence,
        register,
        whenToUse: cleanWhen.text,
        avoidWhen: cleanAvoid.text,
        example: { context: cleanCtx.text, reply: cleanReply.text },
        source: 'douyin_browse',
        ...(typeof expr.score === 'number' ? { score: expr.score } : {}),
      });
    }
    if (candidates.length > 0) {
      const res = deps.lexicon.ingestCandidates(candidates, {
        ...(deps.styleFeedbackFile ? { styleFeedbackFile: deps.styleFeedbackFile } : {}),
      });
      pragmaticAccepted = res.accepted;
    }
  }

  const interestAction: DouyinBrowseLearningResult['interestAction'] =
    upserted.action === 'INVALIDATE' || upserted.action === 'UPDATE'
      ? 'superseded'
      : upserted.action === 'NOOP'
        ? 'skipped'
        : 'inserted';

  return {
    ok: true,
    domain: 'self-growth',
    platform,
    sourceId,
    interestAction,
    nodeId: upserted.node.id,
    ...(recipeId ? { recipeId } : {}),
    craftLessonsRecorded,
    pragmaticAccepted,
    sanitized,
  };
}

export interface DouyinFavoriteVideoItem {
  itemId?: string;
  title?: string;
  url?: string;
  author?: string;
  category?: InterestCategory;
  note?: string;
}

export interface DouyinFavoriteSyncInput {
  favorites: readonly DouyinFavoriteVideoItem[];
  extractVideoText?: (videoUrl: string) => Promise<{ ok: boolean; text?: string; title?: string; error?: string }>;
  maxItems?: number;
}

export interface DouyinFavoriteSyncResult {
  ok: boolean;
  domain: 'self-growth';
  processed: number;
  recorded: number;
  transcriptHits: number;
  skipped: number;
  nodeIds: string[];
}

export async function syncDouyinFavoritesToLearning(
  deps: DouyinLearningIngestDeps,
  input: DouyinFavoriteSyncInput,
): Promise<DouyinFavoriteSyncResult> {
  assertGrowthDomainAllowed('self-growth');
  assertReadOnlyExternalAction('douyin_bookmarks_read');

  const limit = Math.max(1, Math.min(20, input.maxItems ?? 10));
  const items = (input.favorites ?? []).slice(0, limit);
  let processed = 0;
  let recorded = 0;
  let transcriptHits = 0;
  let skipped = 0;
  const nodeIds: string[] = [];

  for (const item of items) {
    processed += 1;
    const url = item.url?.trim() || (item.itemId ? `https://www.douyin.com/video/${item.itemId.trim()}` : '');
    let transcriptText = '';
    let resolvedTitle = item.title?.trim() || '';

    if (url && input.extractVideoText) {
      try {
        const extracted = await input.extractVideoText(url);
        if (extracted?.ok && extracted.text?.trim()) {
          transcriptText = extracted.text.trim();
          transcriptHits += 1;
        }
        if (!resolvedTitle && extracted?.title?.trim()) {
          resolvedTitle = extracted.title.trim();
        }
      } catch {
        // Read-only transcript extraction failure never aborts the rest of favorite syncing.
      }
    }

    const topic = resolvedTitle || (item.itemId ? `抖音收藏作品 ${item.itemId}` : '');
    const summary = [item.note?.trim(), transcriptText ? transcriptText.slice(0, 260) : resolvedTitle]
      .filter(Boolean)
      .join('｜');
    if (!topic || !summary) {
      skipped += 1;
      continue;
    }

    const res = recordDouyinBrowseLearning(deps, {
      topic,
      category: item.category ?? 'creative',
      summary,
      ...(url ? { videoUrl: url } : {}),
      ...(item.author ? { authorLabel: item.author } : {}),
      ...(transcriptText ? { transcriptExcerpt: transcriptText.slice(0, 400) } : {}),
      ...(transcriptText
        ? { craftLessons: [`收藏视频口播/文案参考（${topic.slice(0, 40)}）：${transcriptText.slice(0, 180)}`] }
        : {}),
    });
    if (res.ok && res.nodeId) {
      recorded += 1;
      nodeIds.push(res.nodeId);
    } else {
      skipped += 1;
    }
  }

  return {
    ok: true,
    domain: 'self-growth',
    processed,
    recorded,
    transcriptHits,
    skipped,
    nodeIds,
  };
}
