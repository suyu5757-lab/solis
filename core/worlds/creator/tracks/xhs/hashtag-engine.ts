/**
 * Xiaohongshu Content-Aware Real-Time Hashtag Volume Selection Engine (`tracks/xhs/hashtag-engine.ts`).
 *
 * Mirrors the Douyin 4-step pipeline while specializing for Xiaohongshu search-driven distribution:
 *   1. 3-route seed extraction from post content (coffee bean/gear/origin entities + vertical coffee/lifestyle + scene/mood longtail).
 *   2. 7-day TTL local cache (`xhs-coffee/hashtag-volume-cache.json`) merged with read-only `xhs-hashtag-probe.py` live probes.
 *   3. 3-class waste filter (mutual-like/platform spam, dead low-volume broad tags, synonym-cluster deduplication).
 *   4. XHS 6-8 slot search-discovery funnel (2 high-volume vertical pools + 2-3 search longtail/scene tags + 1-2 exact entities + <=1 series anchor).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const XHS_HASHTAG_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const XHS_MIN_BROAD_TAG_VIEWS = 1_000_000;
export const XHS_MIN_ENTITY_TAG_VIEWS = 100_000;
export const MAX_XHS_SEED_KEYWORDS = 12;
export const MAX_XHS_PROBE_KEYWORDS = 12;

export type XhsHashtagSlotBucket = 'main_vertical' | 'search_longtail' | 'exact_entity' | 'series_anchor';

export interface XhsHashtagVolumeEntry {
  tag: string;
  viewCount: number;
  fetchedAt: string;
  source: 'live' | 'baseline';
}

export interface XhsHashtagVolumeCacheFile {
  version: 1;
  updatedAt: string;
  entries: Record<string, XhsHashtagVolumeEntry>;
}

export interface XhsHashtagProbeSuggestion {
  name: string;
  viewCount: number;
}

export interface XhsHashtagProbeKeywordResult {
  keyword: string;
  suggestions: XhsHashtagProbeSuggestion[];
}

export interface XhsHashtagVolumeProbeResult {
  ok: boolean;
  queriedAt?: string;
  results?: XhsHashtagProbeKeywordResult[];
  error?: string;
}

export interface XhsHashtagSeedInput {
  title?: string;
  body?: string;
  topic?: string;
  namedEntities?: readonly string[];
  existingTags?: readonly string[];
  seriesTag?: string;
  accountName?: string;
}

export interface ExtractedXhsHashtagSeeds {
  seeds: string[];
  entityTags: string[];
  verticalTags: string[];
  longtailTags: string[];
  seriesTags: string[];
}

export interface RankedXhsHashtagCandidate {
  tag: string;
  viewCount: number;
  viewsLabel: string;
  bucket: XhsHashtagSlotBucket;
  source: 'live' | 'baseline';
  score: number;
}

export interface DroppedXhsHashtagInfo {
  tag: string;
  viewCount: number | null;
  reason: 'generic_spam' | 'low_volume_broad' | 'synonym_duplicate' | 'irrelevant';
}

export interface XhsHashtagRecommendationResult {
  recommendedTags: string[];
  topCandidates: RankedXhsHashtagCandidate[];
  dropped: DroppedXhsHashtagInfo[];
  auditWarnings: string[];
  liveProbedCount: number;
  cacheHitCount: number;
  usedFallbackBaseline: boolean;
}

/** Platform traffic-bait / mutual-engagement spam tags that hurt Xiaohongshu search relevance. */
export const XHS_GENERIC_SPAM_TAGS: ReadonlySet<string> = new Set([
  '互赞',
  '互粉',
  '互关',
  '互暖',
  '涨粉',
  '求关注',
  '流量密码',
  '上热门',
  '我要上热门',
  '小红书助手',
  '小红书成长助手',
  '薯队长',
  '笔记灵感',
  '热门',
  '推荐',
  '热点',
  '小红书爆款',
  '爆款笔记',
]);

/**
 * Offline cold-start baseline view counts for Xiaohongshu coffee & lifestyle vertical tags.
 * Live creator-platform probes always overwrite cached entries.
 */
export const VERIFIED_XHS_BASELINE_VOLUMES: Readonly<Record<string, number>> = {
  咖啡: 8_600_000_000,
  咖啡日常: 3_420_000_000,
  手冲咖啡: 1_950_000_000,
  居家咖啡: 980_000_000,
  每天一杯咖啡: 860_000_000,
  咖啡控: 740_000_000,
  咖啡豆推荐: 620_000_000,
  手冲咖啡教程: 540_000_000,
  生活仪式感: 4_100_000_000,
  氛围感日常: 1_680_000_000,
  桌面美学: 1_240_000_000,
  周末日常: 2_300_000_000,
  咖啡器具: 310_000_000,
  单品咖啡: 245_000_000,
  冰手冲: 198_000_000,
  冷萃咖啡: 320_000_000,
  自制咖啡: 640_000_000,
  咖啡角: 480_000_000,
  拿铁拉花: 410_000_000,
  浅烘咖啡: 142_000_000,
  中深烘咖啡: 88_000_000,
  耶加雪菲: 165_000_000,
  瑰夏咖啡: 138_000_000,
  V60手冲: 92_000_000,
  挂耳咖啡: 280_000_000,
  早C日常: 176_000_000,
  深夜咖啡: 74_000_000,
};

const XHS_SYNONYM_CLUSTERS: readonly (readonly string[])[] = [
  ['咖啡日常', '每天一杯咖啡', '每日一杯咖啡', '早C日常'],
  ['手冲咖啡', '手冲咖啡日常', '手冲日记'],
  ['居家咖啡', '在家做咖啡', '自制咖啡'],
  ['咖啡豆推荐', '咖啡豆测评', '口粮豆推荐'],
  ['手冲咖啡教程', '手冲参数', '手冲冲煮'],
  ['氛围感日常', '生活仪式感', '治愈系日常'],
  ['耶加雪菲', '埃塞俄比亚咖啡'],
  ['瑰夏咖啡', '瑰夏'],
];

const XHS_ENTITY_LEXICON: readonly { re: RegExp; tag: string }[] = [
  { re: /耶加雪菲|yirgacheffe/i, tag: '耶加雪菲' },
  { re: /瑰夏|geisha|gesha/i, tag: '瑰夏咖啡' },
  { re: /v60/i, tag: 'V60手冲' },
  { re: /冰手冲|冰滴/i, tag: '冰手冲' },
  { re: /冷萃/i, tag: '冷萃咖啡' },
  { re: /拉花|拿铁|奶泡/i, tag: '拿铁拉花' },
  { re: /挂耳/i, tag: '挂耳咖啡' },
  { re: /浅烘/i, tag: '浅烘咖啡' },
  { re: /深烘|中深烘/i, tag: '中深烘咖啡' },
  { re: /摩卡壶/i, tag: '摩卡壶' },
  { re: /手摇磨豆机|磨豆机|电子秤|滤杯|手冲壶/i, tag: '咖啡器具' },
];

const XHS_CUE_RULES: ReadonlyArray<{ re: RegExp; vertical: string[]; longtail: string[] }> = [
  {
    re: /手冲|闷蒸|水温|粉水比|注水|滤杯|冲煮/i,
    vertical: ['手冲咖啡', '咖啡日常'],
    longtail: ['手冲咖啡教程', '居家咖啡', '单品咖啡'],
  },
  {
    re: /冷萃|冰滴|冰咖|冷泡/i,
    vertical: ['冷萃咖啡', '咖啡日常'],
    longtail: ['居家咖啡', '自制咖啡', '咖啡角'],
  },
  {
    re: /豆子|咖啡豆|产地|花香|果酸|烘焙|水洗|日晒/i,
    vertical: ['咖啡日常', '单品咖啡'],
    longtail: ['咖啡豆推荐', '手冲咖啡教程'],
  },
  {
    re: /桌面|阳光|窗边|木桌|氛围|治愈|仪式感|晨光/i,
    vertical: ['咖啡日常'],
    longtail: ['氛围感日常', '桌面美学', '生活仪式感'],
  },
  {
    re: /周末|清晨|早上|午后|下雨|宅家/i,
    vertical: ['居家咖啡', '咖啡日常'],
    longtail: ['周末日常', '生活仪式感'],
  },
  {
    re: /深夜|夜晚|加班|台灯/i,
    vertical: ['咖啡日常'],
    longtail: ['深夜咖啡', '氛围感日常'],
  },
];

export function normalizeXhsTagName(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^#+/, '')
    .replace(/[《》「」『』""''【】\s]+/g, '')
    .trim();
}

export function formatXhsViewCountZh(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '未知';
  if (count >= 100_000_000) return `${(count / 100_000_000).toFixed(1)}亿`;
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万`;
  return String(Math.round(count));
}

export function isXhsGenericSpamTag(rawTag: string): boolean {
  const norm = normalizeXhsTagName(rawTag);
  if (!norm) return true;
  if (XHS_GENERIC_SPAM_TAGS.has(norm) || XHS_GENERIC_SPAM_TAGS.has(norm.toLowerCase())) return true;
  return /^(?:互赞|互粉|互关|涨粉|上热门|小红书助手|薯队长|流量密码)/i.test(norm);
}

/**
 * Extracts 3-route candidate hashtag seeds for Xiaohongshu coffee/lifestyle posts (<= 12 seeds).
 */
export function extractXhsHashtagSeeds(input: XhsHashtagSeedInput): ExtractedXhsHashtagSeeds {
  const combinedText = [input.title ?? '', input.topic ?? '', input.body ?? ''].join('\n');
  const entitySet = new Set<string>();
  const verticalSet = new Set<string>(['咖啡日常']);
  const longtailSet = new Set<string>(['居家咖啡', '氛围感日常']);
  const seriesSet = new Set<string>();

  // Route 1: Explicit named entities, 《...》 works, and coffee bean/gear lexicon
  for (const rawEntity of input.namedEntities ?? []) {
    const clean = normalizeXhsTagName(rawEntity);
    if (clean.length >= 2 && clean.length <= 12 && !isXhsGenericSpamTag(clean)) {
      entitySet.add(clean);
    }
  }
  for (const m of combinedText.matchAll(/《([^》]{2,12})》/g)) {
    const clean = normalizeXhsTagName(m[1] ?? '');
    if (clean.length >= 2 && clean.length <= 12 && !isXhsGenericSpamTag(clean)) {
      entitySet.add(clean);
    }
  }
  for (const item of XHS_ENTITY_LEXICON) {
    if (item.re.test(combinedText)) entitySet.add(item.tag);
  }

  // Route 2: Vertical coffee & search-longtail scene cues
  for (const rule of XHS_CUE_RULES) {
    if (rule.re.test(combinedText)) {
      for (const v of rule.vertical) verticalSet.add(v);
      for (const l of rule.longtail) longtailSet.add(l);
    }
  }

  // Route 3: Series/account anchor & existing tags
  const cleanSeries = normalizeXhsTagName(input.seriesTag ?? '');
  if (cleanSeries.length >= 2 && cleanSeries.length <= 14 && !isXhsGenericSpamTag(cleanSeries)) {
    seriesSet.add(cleanSeries);
  }
  const cleanAccount = normalizeXhsTagName((input.accountName ?? '').replace(/^@+/, ''));
  if (cleanAccount.length >= 2 && cleanAccount.length <= 14 && !isXhsGenericSpamTag(cleanAccount)) {
    seriesSet.add(cleanAccount);
  }
  for (const rawExisting of input.existingTags ?? []) {
    const clean = normalizeXhsTagName(rawExisting);
    if (clean.length < 2 || clean.length > 14 || isXhsGenericSpamTag(clean)) continue;
    if (!verticalSet.has(clean) && !longtailSet.has(clean) && !seriesSet.has(clean)) {
      entitySet.add(clean);
    }
  }

  const ordered: string[] = [];
  const pushUnique = (items: Iterable<string>, limit?: number) => {
    let added = 0;
    for (const item of items) {
      if (ordered.length >= MAX_XHS_SEED_KEYWORDS) break;
      if (limit !== undefined && added >= limit) break;
      if (!ordered.includes(item)) {
        ordered.push(item);
        added += 1;
      }
    }
  };

  pushUnique(verticalSet, 3);
  pushUnique(longtailSet, 4);
  pushUnique(entitySet, 4);
  pushUnique(seriesSet, 1);

  return {
    seeds: ordered,
    entityTags: [...entitySet],
    verticalTags: [...verticalSet],
    longtailTags: [...longtailSet],
    seriesTags: [...seriesSet],
  };
}

/**
 * Persistent 7-day TTL cache of Xiaohongshu topic view counts (`xhs-coffee/hashtag-volume-cache.json`).
 */
export class XhsHashtagVolumeCache {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private data: XhsHashtagVolumeCacheFile;

  constructor(filePath: string, ttlMs = XHS_HASHTAG_CACHE_TTL_MS) {
    this.filePath = filePath;
    this.ttlMs = Math.max(60_000, ttlMs);
    this.data = this.load();
  }

  private load(): XhsHashtagVolumeCacheFile {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<XhsHashtagVolumeCacheFile>;
        if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
          return {
            version: 1,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
            entries: { ...parsed.entries },
          };
        }
      }
    } catch {
      // Rebuild cleanly on corrupt cache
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

  getFresh(tag: string, nowMs = Date.now()): XhsHashtagVolumeEntry | null {
    const clean = normalizeXhsTagName(tag);
    if (!clean) return null;
    const entry = this.data.entries[clean];
    if (!entry || !Number.isFinite(entry.viewCount) || entry.viewCount <= 0) return null;
    const ts = Date.parse(entry.fetchedAt);
    if (!Number.isFinite(ts) || nowMs - ts > this.ttlMs) return null;
    return entry;
  }

  getAny(tag: string): XhsHashtagVolumeEntry | null {
    const clean = normalizeXhsTagName(tag);
    if (!clean) return null;
    const cached = this.data.entries[clean];
    if (cached && Number.isFinite(cached.viewCount) && cached.viewCount > 0) return cached;
    const baseline = VERIFIED_XHS_BASELINE_VOLUMES[clean];
    if (typeof baseline === 'number' && baseline > 0) {
      return {
        tag: clean,
        viewCount: baseline,
        fetchedAt: '2026-12-05T08:00:00.000Z',
        source: 'baseline',
      };
    }
    return null;
  }

  upsertLive(tag: string, viewCount: number, fetchedAt = new Date().toISOString()): void {
    const clean = normalizeXhsTagName(tag);
    if (!clean || !Number.isFinite(viewCount) || viewCount <= 0 || isXhsGenericSpamTag(clean)) return;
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
      const clean = normalizeXhsTagName(kw);
      if (!clean || isXhsGenericSpamTag(clean)) continue;
      if (!this.getFresh(clean, nowMs)) {
        missing.push(clean);
      }
    }
    return missing.slice(0, MAX_XHS_PROBE_KEYWORDS);
  }
}

function synonymClusterKey(tag: string): string {
  for (let i = 0; i < XHS_SYNONYM_CLUSTERS.length; i++) {
    const cluster = XHS_SYNONYM_CLUSTERS[i]!;
    if (cluster.includes(tag)) return `cluster:${i}`;
  }
  return `self:${tag}`;
}

function classifyXhsBucket(
  tag: string,
  seeds: ExtractedXhsHashtagSeeds,
  parentSeed?: string,
): XhsHashtagSlotBucket | null {
  if (seeds.seriesTags.includes(tag)) return 'series_anchor';
  if (seeds.entityTags.includes(tag)) return 'exact_entity';
  if (seeds.verticalTags.includes(tag)) return 'main_vertical';
  if (seeds.longtailTags.includes(tag)) return 'search_longtail';

  if (parentSeed) {
    if (seeds.verticalTags.includes(parentSeed)) return 'main_vertical';
    if (seeds.longtailTags.includes(parentSeed)) return 'search_longtail';
    if (seeds.entityTags.includes(parentSeed) && tag.includes(parentSeed)) return 'exact_entity';
  }
  return null;
}

function computeXhsScore(
  tag: string,
  viewCount: number,
  bucket: XhsHashtagSlotBucket,
  isExactSeed: boolean,
): number {
  const logVol = Math.log10(Math.max(10, viewCount));
  let bonus = isExactSeed ? 1.2 : 0.4;
  if (bucket === 'search_longtail' && tag.length >= 4 && tag.length <= 7) bonus += 0.6;
  if (tag.length > 9) bonus -= 0.7;
  return Number((logVol + bonus).toFixed(3));
}

/**
 * Runs 3-class waste filtering and Xiaohongshu 6-8 slot search-discovery funnel selection.
 */
export function filterAndRankXhsHashtags(params: {
  seeds: ExtractedXhsHashtagSeeds;
  volumeMap: ReadonlyMap<string, { viewCount: number; source: 'live' | 'baseline'; parentSeed?: string }>;
  existingTags?: readonly string[];
  liveProbedCount?: number;
  cacheHitCount?: number;
  usedFallbackBaseline?: boolean;
}): XhsHashtagRecommendationResult {
  const { seeds, volumeMap } = params;
  const dropped: DroppedXhsHashtagInfo[] = [];
  const seedSet = new Set(seeds.seeds);
  const entitySet = new Set(seeds.entityTags);
  const seriesSet = new Set(seeds.seriesTags);
  const accepted: RankedXhsHashtagCandidate[] = [];

  for (const [rawTag, info] of volumeMap.entries()) {
    const tag = normalizeXhsTagName(rawTag);
    if (!tag || tag.length < 2 || tag.length > 14) continue;

    if (isXhsGenericSpamTag(tag)) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'generic_spam' });
      continue;
    }

    const bucket = classifyXhsBucket(tag, seeds, info.parentSeed);
    if (!bucket) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'irrelevant' });
      continue;
    }

    const isEntity = bucket === 'exact_entity' || entitySet.has(tag);
    const isSeries = bucket === 'series_anchor' || seriesSet.has(tag);
    if (!isSeries && !isEntity && info.viewCount < XHS_MIN_BROAD_TAG_VIEWS) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'low_volume_broad' });
      continue;
    }
    if (isEntity && !isSeries && info.viewCount < XHS_MIN_ENTITY_TAG_VIEWS) {
      dropped.push({ tag, viewCount: info.viewCount, reason: 'low_volume_broad' });
      continue;
    }

    const score = computeXhsScore(tag, info.viewCount, bucket, seedSet.has(tag));
    accepted.push({
      tag,
      viewCount: info.viewCount,
      viewsLabel: formatXhsViewCountZh(info.viewCount),
      bucket,
      source: info.source,
      score,
    });
  }

  // Filter 3: Synonym-cluster deduplication
  accepted.sort((a, b) => b.score - a.score || b.viewCount - a.viewCount);
  const deduped: RankedXhsHashtagCandidate[] = [];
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

  // XHS 6-8 slot search funnel:
  //   - up to 2 high-volume vertical main pools
  //   - up to 3 search longtail / scene tags
  //   - up to 2 exact content entity tags
  //   - at most 1 series anchor
  const picked: RankedXhsHashtagCandidate[] = [];
  const pickedTags = new Set<string>();
  const pickUpTo = (bucket: XhsHashtagSlotBucket, maxCount: number) => {
    let added = 0;
    for (const cand of deduped) {
      if (added >= maxCount || picked.length >= 8) break;
      if (pickedTags.has(cand.tag) || cand.bucket !== bucket) continue;
      picked.push(cand);
      pickedTags.add(cand.tag);
      added += 1;
    }
  };

  pickUpTo('main_vertical', 2);
  pickUpTo('search_longtail', 3);
  pickUpTo('exact_entity', 2);
  pickUpTo('series_anchor', 1);

  // Top up to 6 tags if available
  for (const cand of deduped) {
    if (picked.length >= 6) break;
    if (pickedTags.has(cand.tag)) continue;
    if (cand.bucket === 'series_anchor' && picked.some((p) => p.bucket === 'series_anchor')) continue;
    picked.push(cand);
    pickedTags.add(cand.tag);
  }

  const auditWarnings: string[] = [];
  const topSuggestion = picked
    .filter((p) => p.bucket !== 'series_anchor')
    .slice(0, 3)
    .map((p) => `#${p.tag}(${p.viewsLabel})`)
    .join('/');

  for (const rawExisting of params.existingTags ?? []) {
    const clean = normalizeXhsTagName(rawExisting);
    if (!clean) continue;
    if (isXhsGenericSpamTag(clean)) {
      auditWarnings.push(`「#${clean}」属引流/泛热废词，建议替换为 ${topSuggestion || '垂类热词'}`);
      continue;
    }
    const vol = volumeMap.get(clean)?.viewCount ?? VERIFIED_XHS_BASELINE_VOLUMES[clean];
    const isEntity = entitySet.has(clean);
    const isSeries = seriesSet.has(clean);
    if (typeof vol === 'number' && !isSeries && !isEntity && vol < XHS_MIN_BROAD_TAG_VIEWS) {
      auditWarnings.push(`「#${clean}」浏览量偏低(${formatXhsViewCountZh(vol)}<100万)，建议换高热词`);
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
 * Formats a compact, strictly <= 600-char summary safe for inclusion inside `creator_prepare_review` receipts
 * (respecting the 7,500-char C1-0 tool receipt ceiling).
 */
export function buildCompactXhsHashtagReceipt(result: XhsHashtagRecommendationResult): {
  recommendedTags: string[];
  candidates: string[];
  auditWarnings?: string[];
  source: 'live+cache' | 'cache' | 'baseline';
} {
  const source: 'live+cache' | 'cache' | 'baseline' = result.liveProbedCount > 0
    ? 'live+cache'
    : (result.cacheHitCount > 0 && !result.usedFallbackBaseline ? 'cache' : 'baseline');

  const receipt: {
    recommendedTags: string[];
    candidates: string[];
    auditWarnings?: string[];
    source: 'live+cache' | 'cache' | 'baseline';
  } = {
    recommendedTags: result.recommendedTags.slice(0, 8),
    candidates: result.topCandidates.slice(0, 8).map((c) => `#${c.tag}(${c.viewsLabel})`),
    ...(result.auditWarnings.length > 0
      ? { auditWarnings: result.auditWarnings.slice(0, 2).map((w) => w.slice(0, 90)) }
      : {}),
    source,
  };

  // Guarantee strict <= 600 char serialized ceiling
  while (JSON.stringify(receipt).length > 600 && receipt.candidates.length > 3) {
    receipt.candidates.pop();
  }
  if (JSON.stringify(receipt).length > 600 && receipt.auditWarnings && receipt.auditWarnings.length > 1) {
    receipt.auditWarnings = receipt.auditWarnings.slice(0, 1);
  }
  if (JSON.stringify(receipt).length > 600 && receipt.auditWarnings) {
    receipt.auditWarnings = [receipt.auditWarnings[0]!.slice(0, 48)];
  }
  return receipt;
}
