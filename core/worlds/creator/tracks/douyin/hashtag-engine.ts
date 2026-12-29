/**
 * Douyin Content-Aware Real-Time Hashtag Volume Selection Engine (`hashtag-engine.ts`).
 *
 * Implements the 4-step hashtag selection pipeline:
 *   1. 3-route seed extraction from actual post content (named entities + domain/mood cues + visual/series anchors).
 *   2. 7-day TTL local volume cache (`hashtag-volume-cache.json`) merged with read-only live `challengesug` probes.
 *   3. 3-class waste filter (generic platform spam, <5M dead broad tags, synonym-cluster deduplication).
 *   4. 4-slot traffic funnel recommendation (2 high-volume relevant main pools + 1 mood/scene pool + 1 exact entity + <=1 series anchor).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DouyinObservationPillar } from '../../shared/world-base.ts';

export const HASHTAG_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_BROAD_TAG_VIEWS = 5_000_000;
export const MIN_ENTITY_TAG_VIEWS = 1_000_000;
export const MAX_SEED_KEYWORDS = 14;
export const MAX_PROBE_KEYWORDS = 12;

export type HashtagSlotBucket = 'main_domain' | 'main_visual' | 'mood_scene' | 'exact_entity' | 'series_anchor';

export interface HashtagVolumeEntry {
  tag: string;
  viewCount: number;
  fetchedAt: string;
  source: 'live' | 'baseline';
}

export interface HashtagVolumeCacheFile {
  version: 1;
  updatedAt: string;
  entries: Record<string, HashtagVolumeEntry>;
}

export interface HashtagProbeSuggestion {
  name: string;
  viewCount: number;
}

export interface HashtagProbeKeywordResult {
  keyword: string;
  suggestions: HashtagProbeSuggestion[];
}

export interface HashtagVolumeProbeResult {
  ok: boolean;
  queriedAt?: string;
  results?: HashtagProbeKeywordResult[];
  error?: string;
}

export interface HashtagSeedInput {
  title?: string;
  body?: string;
  spokenScript?: string;
  namedEntities?: readonly string[];
  contentPillar?: DouyinObservationPillar | string;
  existingTags?: readonly string[];
  seriesTag?: string;
  accountName?: string;
}

export interface ExtractedHashtagSeeds {
  seeds: string[];
  entityTags: string[];
  domainTags: string[];
  moodTags: string[];
  visualTags: string[];
  seriesTags: string[];
}

export interface RankedHashtagCandidate {
  tag: string;
  viewCount: number;
  viewsLabel: string;
  bucket: HashtagSlotBucket;
  source: 'live' | 'baseline';
  score: number;
}

export interface DroppedHashtagInfo {
  tag: string;
  viewCount: number | null;
  reason: 'generic_spam' | 'low_volume_broad' | 'synonym_duplicate' | 'irrelevant';
}

export interface HashtagRecommendationResult {
  recommendedTags: string[];
  topCandidates: RankedHashtagCandidate[];
  dropped: DroppedHashtagInfo[];
  auditWarnings: string[];
  liveProbedCount: number;
  cacheHitCount: number;
  usedFallbackBaseline: boolean;
}

/** Platform-injected generic spam hashtags that hurt audience precision and completion rate. */
export const GENERIC_SPAM_TAGS: ReadonlySet<string> = new Set([
  '热点',
  '热点新闻事件',
  '热点小助手',
  '热点知多少',
  '热点话题',
  '热点追踪',
  '高清视频',
  '达人',
  '上热门',
  '我要上热门',
  '抖音小助手',
  'dou+',
  'DOU+',
  'DOU+小助手',
  '远山黛',
  '机械臂',
  '热门',
  '推荐',
]);

/**
 * Verified Douyin Creator Center `challengesug` baseline play counts (measured 2026-12-05).
 * Used strictly as offline/cold-start fallback; live queries always overwrite these entries.
 */
export const VERIFIED_BASELINE_HASHTAG_VOLUMES: Readonly<Record<string, number>> = {
  二次元: 1_472_022_451_695,
  动漫: 807_283_860_373,
  治愈系: 370_240_728_974,
  治愈: 234_724_767_927,
  读书: 188_413_594_512,
  人间清醒: 139_845_571_979,
  二次元原创: 105_842_765_061,
  好书推荐: 48_348_767_497,
  哲学: 38_452_762_526,
  文学: 32_046_564_673,
  读书成长: 25_524_784_790,
  读书分享: 14_445_508_195,
  二次元少女: 12_591_458_497,
  睡前故事: 11_881_488_678,
  人类观察日记: 94_067_186,
  博尔赫斯: 79_250_859,
  AI少女: 19_498_765,
  冷门好书: 3_686_169,
};

const SYNONYM_CLUSTERS: readonly (readonly string[])[] = [
  ['读书', '好书推荐', '读书分享', '读书成长', '读书点亮人生', '读书之美', '冷门好书'],
  ['二次元原创', '二次元', '二次元动漫', '二次元少女', '动漫', '动漫解说', '动漫推荐', '动漫系列'],
  ['治愈系', '治愈', '治愈系风景', '治愈系笑容'],
  ['人间清醒', '人间清醒语录', '人间清醒时刻'],
  ['睡前故事', '睡前故事推荐', '睡前故事短篇', '睡前故事大全'],
  ['哲学', '哲学人生', '哲学思维', '哲学家'],
  ['文学', '文学常识', '文学经典', '文学品读'],
  ['涨知识', '冷知识', '科普', '知识分享'],
  ['人类观察日记', '人类迷惑行为'],
];

/** Visual tags where precision matters more than raw generic traffic when viewCount >= 10B. */
const PRECISION_PREFERRED_VISUAL_TAGS: ReadonlySet<string> = new Set(['二次元原创', '二次元少女']);

const DOMAIN_CUE_RULES: ReadonlyArray<{ re: RegExp; domain: string[]; mood: string[] }> = [
  {
    re: /书评|原著|读书笔记|好书推荐|翻开这本书|小说|作者|诗|阿莱夫|文学|读书|读完|读到|合上书|作家/i,
    domain: ['读书', '好书推荐', '文学'],
    mood: ['睡前故事', '人间清醒'],
  },
  {
    re: /永生|哲学|存在|意义|时间|悖论|思考|执念|荒诞|清醒/i,
    domain: ['哲学'],
    mood: ['人间清醒', '治愈系'],
  },
  {
    re: /心理|效应|定律|实验|大脑|拖延|焦虑|行为|习惯|错觉/i,
    domain: ['心理学', '涨知识', '冷知识'],
    mood: ['人间清醒'],
  },
  {
    re: /科学|宇宙|物理|南极|中微子|天文|量子|技术|算法|AI|人工智能/i,
    domain: ['科普', '涨知识', '冷知识'],
    mood: ['奇闻异事'],
  },
  {
    re: /游戏|玩家|关卡|漏洞|NPC|通关|剧本/i,
    domain: ['游戏', '涨知识'],
    mood: ['人类迷惑行为'],
  },
  {
    re: /深夜|夜晚|晚安|台灯|失眠|温暖|温柔|陪伴/i,
    domain: [],
    mood: ['睡前故事', '治愈系'],
  },
];

const PILLAR_DEFAULT_SEEDS: Readonly<Record<string, { domain: string[]; mood: string[] }>> = {
  human_quirks: { domain: ['涨知识', '心理学'], mood: ['人间清醒', '人类迷惑行为'] },
  ai_vs_human: { domain: ['涨知识', '科普'], mood: ['人间清醒', 'AI少女'] },
  life_hack_story: { domain: ['冷知识', '涨知识'], mood: ['人间清醒'] },
  cyber_thought: { domain: ['哲学', '文学'], mood: ['人间清醒', '治愈系'] },
};

export function normalizeTagName(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^#+/, '')
    .replace(/[《》「」『』""''【】\s]+/g, '')
    .trim();
}

export function formatViewCountZh(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '未知';
  if (count >= 100_000_000) return `${(count / 100_000_000).toFixed(1)}亿`;
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万`;
  return String(Math.round(count));
}

export function isGenericSpamTag(rawTag: string): boolean {
  const norm = normalizeTagName(rawTag);
  if (!norm) return true;
  if (GENERIC_SPAM_TAGS.has(norm) || GENERIC_SPAM_TAGS.has(norm.toLowerCase())) return true;
  return /^(?:热点|热门|上热门|抖音小助手|dou\+)/i.test(norm);
}

/**
 * Extracts 3-route candidate hashtag seeds directly from the current post's actual content.
 */
export function extractHashtagSeeds(input: HashtagSeedInput): ExtractedHashtagSeeds {
  const combinedText = [input.title ?? '', input.spokenScript ?? '', input.body ?? ''].join('\n');
  const entitySet = new Set<string>();
  const domainSet = new Set<string>();
  const moodSet = new Set<string>();
  const visualSet = new Set<string>(['二次元原创', '二次元少女']);
  const seriesSet = new Set<string>(['人类观察日记']);

  // Route 1: Named entities & book/work titles in 《...》
  for (const rawEntity of input.namedEntities ?? []) {
    const clean = normalizeTagName(rawEntity);
    if (clean.length >= 2 && clean.length <= 12 && !isGenericSpamTag(clean)) {
      entitySet.add(clean);
    }
  }
  for (const m of combinedText.matchAll(/《([^》]{2,12})》/g)) {
    const clean = normalizeTagName(m[1] ?? '');
    if (clean.length >= 2 && clean.length <= 12 && !isGenericSpamTag(clean)) {
      entitySet.add(clean);
    }
  }

  // Route 2: Domain & mood/scene cues derived from actual content text
  for (const rule of DOMAIN_CUE_RULES) {
    if (rule.re.test(combinedText)) {
      for (const d of rule.domain) domainSet.add(d);
      for (const m of rule.mood) moodSet.add(m);
    }
  }
  const pillarDefaults = input.contentPillar ? PILLAR_DEFAULT_SEEDS[input.contentPillar] : undefined;
  if (pillarDefaults && domainSet.size < 2) {
    for (const d of pillarDefaults.domain) domainSet.add(d);
  }
  if (pillarDefaults && moodSet.size < 2) {
    for (const m of pillarDefaults.mood) moodSet.add(m);
  }

  // Route 3: Existing tags + series/account anchor
  const cleanSeries = normalizeTagName(input.seriesTag ?? '');
  if (cleanSeries.length >= 2 && cleanSeries.length <= 14 && !isGenericSpamTag(cleanSeries)) {
    seriesSet.add(cleanSeries);
  }
  const cleanAccount = normalizeTagName((input.accountName ?? '').replace(/^@+/, ''));
  if (cleanAccount.length >= 2 && cleanAccount.length <= 14 && !isGenericSpamTag(cleanAccount)) {
    seriesSet.add(cleanAccount);
  }
  for (const rawExisting of input.existingTags ?? []) {
    const clean = normalizeTagName(rawExisting);
    if (clean.length < 2 || clean.length > 14 || isGenericSpamTag(clean)) continue;
    if (!domainSet.has(clean) && !moodSet.has(clean) && !visualSet.has(clean) && !seriesSet.has(clean)) {
      entitySet.add(clean);
    }
  }

  // Merge in priority order up to MAX_SEED_KEYWORDS
  const ordered: string[] = [];
  const pushUnique = (items: Iterable<string>, limit?: number) => {
    let added = 0;
    for (const item of items) {
      if (ordered.length >= MAX_SEED_KEYWORDS) break;
      if (limit !== undefined && added >= limit) break;
      if (!ordered.includes(item)) {
        ordered.push(item);
        added += 1;
      }
    }
  };
  pushUnique(domainSet, 4);
  pushUnique(moodSet, 3);
  pushUnique(entitySet, 4);
  pushUnique(visualSet, 2);
  pushUnique(seriesSet, 2);

  return {
    seeds: ordered,
    entityTags: [...entitySet],
    domainTags: [...domainSet],
    moodTags: [...moodSet],
    visualTags: [...visualSet],
    seriesTags: [...seriesSet],
  };
}

/**
 * Persistent 7-day TTL cache of Douyin hashtag view counts (`hashtag-volume-cache.json`).
 */
export class HashtagVolumeCache {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private data: HashtagVolumeCacheFile;

  constructor(filePath: string, ttlMs = HASHTAG_CACHE_TTL_MS) {
    this.filePath = filePath;
    this.ttlMs = Math.max(60_000, ttlMs);
    this.data = this.load();
  }

  private load(): HashtagVolumeCacheFile {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<HashtagVolumeCacheFile>;
        if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
          return {
            version: 1,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
            entries: { ...parsed.entries },
          };
        }
      }
    } catch {
      // ignore corrupted cache and rebuild cleanly
    }
    return {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      entries: {},
    };
  }

  save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.data.updatedAt = new Date().toISOString();
    writeFileSync(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
  }

  getFresh(tag: string, nowMs = Date.now()): HashtagVolumeEntry | null {
    const clean = normalizeTagName(tag);
    if (!clean) return null;
    const entry = this.data.entries[clean];
    if (!entry || !Number.isFinite(entry.viewCount) || entry.viewCount <= 0) return null;
    const ts = Date.parse(entry.fetchedAt);
    if (!Number.isFinite(ts) || nowMs - ts > this.ttlMs) return null;
    return entry;
  }

  getAny(tag: string): HashtagVolumeEntry | null {
    const clean = normalizeTagName(tag);
    if (!clean) return null;
    const cached = this.data.entries[clean];
    if (cached && Number.isFinite(cached.viewCount) && cached.viewCount > 0) return cached;
    const baseline = VERIFIED_BASELINE_HASHTAG_VOLUMES[clean];
    if (typeof baseline === 'number' && baseline > 0) {
      return {
        tag: clean,
        viewCount: baseline,
        fetchedAt: '2026-12-05T07:31:00.000Z',
        source: 'baseline',
      };
    }
    return null;
  }

  upsertLive(tag: string, viewCount: number, fetchedAt = new Date().toISOString()): void {
    const clean = normalizeTagName(tag);
    if (!clean || !Number.isFinite(viewCount) || viewCount <= 0 || isGenericSpamTag(clean)) return;
    this.data.entries[clean] = {
      tag: clean,
      viewCount: Math.round(viewCount),
      fetchedAt,
      source: 'live',
    };
  }

  findMissingOrStale(keywords: readonly string[], nowMs = Date.now()): string[] {
    const missing: string[] = [];
    for (const kw of keywords) {
      const clean = normalizeTagName(kw);
      if (!clean || isGenericSpamTag(clean)) continue;
      if (!this.getFresh(clean, nowMs)) {
        missing.push(clean);
      }
    }
    return missing.slice(0, MAX_PROBE_KEYWORDS);
  }
}

function synonymClusterKey(tag: string): string {
  for (let i = 0; i < SYNONYM_CLUSTERS.length; i++) {
    const cluster = SYNONYM_CLUSTERS[i]!;
    if (cluster.includes(tag)) return `cluster:${i}`;
  }
  for (let i = 0; i < SYNONYM_CLUSTERS.length; i++) {
    const cluster = SYNONYM_CLUSTERS[i]!;
    if (cluster.some((member) => tag.startsWith(member) || member.startsWith(tag))) {
      return `cluster:${i}`;
    }
  }
  return `self:${tag}`;
}

function classifyBucket(
  tag: string,
  seeds: ExtractedHashtagSeeds,
  parentSeed?: string,
): HashtagSlotBucket | null {
  if (seeds.seriesTags.includes(tag)) return 'series_anchor';
  if (seeds.visualTags.includes(tag) || /^(?:二次元|动漫)/.test(tag)) return 'main_visual';
  if (seeds.entityTags.includes(tag)) return 'exact_entity';
  if (seeds.domainTags.includes(tag)) return 'main_domain';
  if (seeds.moodTags.includes(tag)) return 'mood_scene';

  if (parentSeed) {
    if (seeds.visualTags.includes(parentSeed)) return 'main_visual';
    if (seeds.domainTags.includes(parentSeed)) return 'main_domain';
    if (seeds.moodTags.includes(parentSeed)) return 'mood_scene';
    if (seeds.entityTags.includes(parentSeed) && tag.includes(parentSeed)) return 'exact_entity';
  }
  return null;
}

function computeRelevanceVolumeScore(
  tag: string,
  viewCount: number,
  bucket: HashtagSlotBucket,
  isExactSeed: boolean,
): number {
  const logVol = Math.log10(Math.max(10, viewCount));
  let bonus = isExactSeed ? 1.2 : 0.4;
  if (bucket === 'main_visual' && PRECISION_PREFERRED_VISUAL_TAGS.has(tag) && viewCount >= 10_000_000_000) {
    // Prefer high-precision original anime pools (e.g. 二次元原创 1058亿) over ultra-broad 二次元 (14720亿).
    bonus += 3.0;
  }
  if (tag.length > 8) bonus -= 0.8;
  return Number((logVol + bonus).toFixed(3));
}

/**
 * Runs 3-class waste filtering and 4-slot funnel selection over candidate hashtag records.
 */
export function filterAndRankHashtags(params: {
  seeds: ExtractedHashtagSeeds;
  volumeMap: ReadonlyMap<string, { viewCount: number; source: 'live' | 'baseline'; parentSeed?: string }>;
  existingTags?: readonly string[];
  liveProbedCount?: number;
  cacheHitCount?: number;
  usedFallbackBaseline?: boolean;
}): HashtagRecommendationResult {
  const { seeds, volumeMap } = params;
  const dropped: DroppedHashtagInfo[] = [];
  const seedSet = new Set(seeds.seeds);
  const entitySet = new Set(seeds.entityTags);
  const seriesSet = new Set(seeds.seriesTags);

  const accepted: RankedHashtagCandidate[] = [];

  for (const [rawTag, info] of volumeMap.entries()) {
    const tag = normalizeTagName(rawTag);
    if (!tag || tag.length < 2 || tag.length > 14) continue;

    // Filter 1: Generic platform spam
    if (isGenericSpamTag(tag)) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'generic_spam' });
      continue;
    }

    const bucket = classifyBucket(tag, seeds, info.parentSeed);
    if (!bucket) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'irrelevant' });
      continue;
    }

    // Filter 2: Dead low-volume broad tags (<5M); exact entities relax to >=1M, series anchor always kept
    const isEntity = bucket === 'exact_entity' || entitySet.has(tag);
    const isSeries = bucket === 'series_anchor' || seriesSet.has(tag);
    if (!isSeries && !isEntity && info.viewCount < MIN_BROAD_TAG_VIEWS) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'low_volume_broad' });
      continue;
    }
    if (isEntity && !isSeries && info.viewCount < MIN_ENTITY_TAG_VIEWS) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'low_volume_broad' });
      continue;
    }

    const score = computeRelevanceVolumeScore(tag, info.viewCount, bucket, seedSet.has(tag));
    accepted.push({
      tag,
      viewCount: info.viewCount,
      viewsLabel: formatViewCountZh(info.viewCount),
      bucket,
      source: info.source,
      score,
    });
  }

  // Filter 3: Synonym-cluster deduplication (keep best score per cluster)
  accepted.sort((a, b) => b.score - a.score || b.viewCount - a.viewCount);
  const deduped: RankedHashtagCandidate[] = [];
  const seenClusters = new Set<string>();
  for (const cand of accepted) {
    const clusterKey = synonymClusterKey(cand.tag);
    if (seenClusters.has(clusterKey)) {
      dropped.push({ tag: cand.tag, viewCount: cand.viewCount, reason: 'synonym_duplicate' });
      continue;
    }
    seenClusters.add(clusterKey);
    deduped.push(cand);
  }

  // 4-slot funnel selection (target 4–5 tags)
  const picked: RankedHashtagCandidate[] = [];
  const pickedTags = new Set<string>();
  const pickOne = (pred: (c: RankedHashtagCandidate) => boolean) => {
    const match = deduped.find((c) => !pickedTags.has(c.tag) && pred(c));
    if (match) {
      picked.push(match);
      pickedTags.add(match.tag);
    }
  };

  // Slot 1: Best high-volume content-domain main pool
  pickOne((c) => c.bucket === 'main_domain');
  // Slot 2: Best high-volume visual identity pool (e.g., 二次元原创)
  pickOne((c) => c.bucket === 'main_visual');
  // Slot 3: Best mood/scene pool (e.g., 人间清醒 / 睡前故事)
  pickOne((c) => c.bucket === 'mood_scene');
  // Slot 4: Best exact content entity (e.g., 博尔赫斯)
  pickOne((c) => c.bucket === 'exact_entity');
  // Slot 5: At most 1 series/brand anchor (prefer existing volume like 人类观察日记)
  pickOne((c) => c.bucket === 'series_anchor');

  // Top up to at least 4 tags if any slot was empty
  for (const cand of deduped) {
    if (picked.length >= 4) break;
    if (pickedTags.has(cand.tag)) continue;
    if (cand.bucket === 'series_anchor' && picked.some((p) => p.bucket === 'series_anchor')) continue;
    picked.push(cand);
    pickedTags.add(cand.tag);
  }

  // Audit caller's existing/submitted tags against real play counts
  const auditWarnings: string[] = [];
  const topHighVolumeSuggestion = picked
    .filter((p) => p.bucket !== 'series_anchor')
    .slice(0, 3)
    .map((p) => `#${p.tag}(${p.viewsLabel})`)
    .join(' / ');

  for (const rawExisting of params.existingTags ?? []) {
    const clean = normalizeTagName(rawExisting);
    if (!clean) continue;
    if (isGenericSpamTag(clean)) {
      auditWarnings.push(`标签「#${clean}」属于无关泛热词，易拉低完播率；建议替换为高相关高播池（如 ${topHighVolumeSuggestion}）`);
      continue;
    }
    const vol = volumeMap.get(clean)?.viewCount ?? VERIFIED_BASELINE_HASHTAG_VOLUMES[clean];
    const isEntity = entitySet.has(clean);
    const isSeries = seriesSet.has(clean);
    if (typeof vol === 'number' && !isSeries && !isEntity && vol < MIN_BROAD_TAG_VIEWS) {
      auditWarnings.push(
        `标签「#${clean}」实测播放量偏低（仅 ${formatViewCountZh(vol)} < 500万），建议替换为同题材高播放主池（如 ${topHighVolumeSuggestion}）`,
      );
    }
  }

  return {
    recommendedTags: picked.map((p) => p.tag),
    topCandidates: deduped.slice(0, 12),
    dropped: dropped.slice(0, 20),
    auditWarnings,
    liveProbedCount: params.liveProbedCount ?? 0,
    cacheHitCount: params.cacheHitCount ?? 0,
    usedFallbackBaseline: params.usedFallbackBaseline ?? false,
  };
}

/**
 * Formats a compact, <= 550-char summary safe for inclusion inside CreatorWorld tool receipts
 * (respecting the 7,500-char C1-0 tool receipt ceiling).
 */
export function buildCompactHashtagReceipt(result: HashtagRecommendationResult): {
  recommendedTags: string[];
  candidates: string[];
  auditWarnings?: string[];
  source: 'live+cache' | 'cache' | 'baseline';
} {
  const candidates = result.topCandidates
    .slice(0, 8)
    .map((c) => `#${c.tag}(${c.viewsLabel})`);
  const source: 'live+cache' | 'cache' | 'baseline' = result.liveProbedCount > 0
    ? 'live+cache'
    : (result.cacheHitCount > 0 && !result.usedFallbackBaseline ? 'cache' : 'baseline');
  return {
    recommendedTags: result.recommendedTags,
    candidates,
    ...(result.auditWarnings.length > 0 ? { auditWarnings: result.auditWarnings.slice(0, 3) } : {}),
    source,
  };
}
