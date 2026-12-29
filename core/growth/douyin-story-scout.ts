/**
 * Step 0 Standalone Global/Historical Complete-Story Scout (`DouyinStoryScout`):
 *
 * Completely decoupled from `idle-explorer.ts` and `interest_nodes` (desktop-pet personal growth).
 * Fetches complete, untruncated stories across 4 zero-key channels (ancient & modern, China & global),
 * enforces `checkArticleLengthAndCompleteness` before insertion into `douyin_story_pool`, and runs
 * high-reasoning batch triage (`scout_triage`) via `callCreatorSidecar`.
 */
import { assertGrowthDomainAllowed, assertReadOnlyExternalAction } from './constitution-lock.ts';
import {
  isBlockedDouyinSourceUrl,
  isNonStoryGenreTopic,
} from './douyin-topic-bridge.ts';
import type {
  DouyinStoryPoolItem,
  InterestGraphStore,
  StoryPoolChannel,
  StoryPoolEraScope,
  StoryPoolLanguage,
  StoryPoolPillarHint,
  StoryPoolRegionScope,
} from './interest-graph.ts';
import {
  checkArticleLengthAndCompleteness,
  decodeHtmlEntitiesDeep,
  fetchDiscoveryPage,
  isPublicDiscoveryUrl,
} from './web-discovery.ts';
import {
  callCreatorSidecar,
  extractJsonFromSidecarContent,
  type CreatorSidecarEndpoint,
} from '../worlds/creator/shared/sidecar-llm.ts';

const COFFEE_SINGLE_TRACK_RE = /手冲咖啡|咖啡豆|滤杯|萃取|磨豆机|意式浓缩|冷萃|咖啡师|\bV60\b|pour.?over|espresso|coffee\s*bean/i;
const PRIVATE_LEAK_RE = /wxid_[a-zA-Z0-9_-]+|\d+@chatroom/i;
const COMMERCIAL_PR_RE = /(?:新车上市|正式上市|预售价|起售价|新品发布会|融资\d|季度财报|季度营收|全系标配|首销开启|限时优惠|官宣合作|汽车上市|SUV\s*上市|纯电.*上市|筹款|募捐|fundraiser|podcast\s+episode|subscribe\s+now|newsletter|opening\s+ceremony|import\s+expo)/i;

export interface ScoutFeedSpec {
  channel: StoryPoolChannel;
  name: string;
  url: string;
  language: StoryPoolLanguage;
  defaultEraScope: StoryPoolEraScope;
  defaultRegionScope: StoryPoolRegionScope;
  /** Optional parser kind (`rss` default, or `thepaper_hot_json` for The Paper public hot API). */
  kind?: 'rss' | 'thepaper_hot_json';
  /** Optional URL path filter to keep only narrative article links (e.g. Atlas Obscura `/articles/`). */
  urlMustMatch?: RegExp;
}

/**
 * Channel 1 (`global_story_rss`): 古今中外全球奇闻、现代反差与短篇历史奇事（全部替换为短中篇高命中故事源）.
 */
export const GLOBAL_STORY_RSS_FEEDS: readonly ScoutFeedSpec[] = [
  {
    channel: 'global_story_rss',
    name: 'Mental Floss',
    url: 'https://www.mentalfloss.com/rss.xml',
    language: 'en',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
  {
    channel: 'global_story_rss',
    name: 'Smithsonian Smart News',
    url: 'https://www.smithsonianmag.com/rss/smart-news/',
    language: 'en',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
  {
    channel: 'global_story_rss',
    name: 'Smithsonian History',
    url: 'https://www.smithsonianmag.com/rss/history/',
    language: 'en',
    defaultEraScope: 'ancient',
    defaultRegionScope: 'global',
  },
  {
    channel: 'global_story_rss',
    name: 'Amusing Planet',
    url: 'https://www.amusingplanet.com/feeds/posts/default?alt=rss',
    language: 'en',
    defaultEraScope: 'ancient',
    defaultRegionScope: 'global',
  },
  {
    channel: 'global_story_rss',
    name: 'Damn Interesting',
    url: 'https://www.damninteresting.com/feed/',
    language: 'en',
    defaultEraScope: 'ancient',
    defaultRegionScope: 'global',
  },
  {
    channel: 'global_story_rss',
    name: 'Public Domain Review',
    url: 'https://publicdomainreview.org/rss.xml',
    language: 'en',
    defaultEraScope: 'ancient',
    defaultRegionScope: 'global',
  },
  {
    channel: 'global_story_rss',
    name: "All That's Interesting",
    url: 'https://allthatsinteresting.com/feed',
    language: 'en',
    defaultEraScope: 'ancient',
    defaultRegionScope: 'global',
  },
];

/**
 * Channel 2 (`zh_narrative_rss`): 当代/近现代中国与华语人间故事、亚文化与海外生活奇闻.
 */
export const ZH_NARRATIVE_RSS_FEEDS: readonly ScoutFeedSpec[] = [
  {
    channel: 'zh_narrative_rss',
    name: 'DQ 地球图辑队',
    url: 'https://dq.yam.com/rss.php',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
  {
    channel: 'zh_narrative_rss',
    name: '游研社',
    url: 'https://www.yystv.cn/rss/feed',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'china',
  },
  {
    channel: 'zh_narrative_rss',
    name: '机核 GCORES',
    url: 'https://www.gcores.com/rss',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'china',
  },
  {
    channel: 'zh_narrative_rss',
    name: '纽约时报中文',
    url: 'https://cn.nytimes.com/rss/',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
  {
    channel: 'zh_narrative_rss',
    name: 'BBC 中文',
    url: 'https://feeds.bbci.co.uk/zhongwen/simp/rss.xml',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
  {
    channel: 'zh_narrative_rss',
    name: '界面新闻',
    url: 'https://a.jiemian.com/index.php?m=article&a=rss',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'china',
  },
  {
    channel: 'zh_narrative_rss',
    name: '德国之声中文',
    url: 'https://rss.dw.com/rdf/rss-chi-all',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
];

/**
 * Channel 3 (`zh_hot_conflict`): 当代与近现代中国真实人物/社会热闻（中英文双视角）.
 */
export const ZH_HOT_CONFLICT_FEEDS: readonly ScoutFeedSpec[] = [
  {
    channel: 'zh_hot_conflict',
    name: 'Sixth Tone 第六声',
    url: 'https://www.sixthtone.com/rss',
    language: 'en',
    defaultEraScope: 'modern',
    defaultRegionScope: 'china',
  },
  {
    channel: 'zh_hot_conflict',
    name: '汉语世界 TWOC',
    url: 'https://www.theworldofchinese.com/feed/',
    language: 'en',
    defaultEraScope: 'modern',
    defaultRegionScope: 'china',
  },
  {
    channel: 'zh_hot_conflict',
    name: '澎湃新闻热榜',
    url: 'https://cache.thepaper.cn/contentapi/wwwIndex/rightSidebar',
    language: 'zh',
    defaultEraScope: 'modern',
    defaultRegionScope: 'china',
    kind: 'thepaper_hot_json',
  },
];

/**
 * Channel 4 (`hn_human_ai`): 全球人机碰撞、数字生活奇闻与古今冷门习俗故事.
 */
export const HUMAN_AI_CULTURE_FEEDS: readonly ScoutFeedSpec[] = [
  {
    channel: 'hn_human_ai',
    name: 'Rest of World',
    url: 'https://restofworld.org/feed/latest',
    language: 'en',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
  {
    channel: 'hn_human_ai',
    name: 'BBC News Stories',
    url: 'https://feeds.bbci.co.uk/news/stories/rss.xml',
    language: 'en',
    defaultEraScope: 'modern',
    defaultRegionScope: 'global',
  },
];

interface RawScoutLink {
  title: string;
  url: string;
  snippet: string;
  channel: StoryPoolChannel;
  sourceName: string;
  language: StoryPoolLanguage;
  defaultEraScope: StoryPoolEraScope;
  defaultRegionScope: StoryPoolRegionScope;
  /** Optional inline text (e.g. V2EX full post content when no separate article URL exists). */
  inlineText?: string;
}

export interface ScoutTriageDecision {
  id: string;
  pass: boolean;
  appearsComplete: boolean;
  fitsSingleShortVideo: boolean;
  storyScore: number;
  summaryZh: string;
  pillarHint: StoryPoolPillarHint;
  eraScope: StoryPoolEraScope;
  regionScope: StoryPoolRegionScope;
  hookAngle: string;
  rejectReason?: string;
}

export interface DouyinStoryScoutRunReport {
  ran: boolean;
  fetchedLinks: number;
  insertedNew: number;
  skippedLengthOrTruncated: Record<string, number>;
  skippedPrefilter: number;
  triagedCount: number;
  triagedPassCount: number;
  triagedRejectCount: number;
  readyPoolCount: number;
  channelInserted: Record<StoryPoolChannel, number>;
  elapsedMs: number;
  timedOut: boolean;
  error?: string;
}

function stripTags(raw: string): string {
  return decodeHtmlEntitiesDeep(
    raw
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssOrAtomItems(xml: string, limit = 6): Array<{ title: string; link: string; snippet: string }> {
  const items: Array<{ title: string; link: string; snippet: string }> = [];
  const rssBlocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const block of rssBlocks) {
    if (items.length >= limit) break;
    const title = stripTags(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const link = decodeHtmlEntitiesDeep(
      (block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
        .trim(),
    );
    const desc = stripTags(
      block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1]
      ?? block.match(/<content:encoded\b[^>]*>([\s\S]*?)<\/content:encoded>/i)?.[1]
      ?? '',
    );
    if (title && /^https?:\/\//i.test(link)) {
      items.push({ title: title.slice(0, 220), link, snippet: desc.slice(0, 320) });
    }
  }
  if (items.length > 0) return items;

  const atomBlocks = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  for (const block of atomBlocks) {
    if (items.length >= limit) break;
    const title = stripTags(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const href = decodeHtmlEntitiesDeep(
      block.match(/<link\b[^>]*\brel=["']alternate["'][^>]*\bhref=["']([^"']+)["']/i)?.[1]
      ?? block.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i)?.[1]
      ?? '',
    ).trim();
    const summary = stripTags(
      block.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1]
      ?? block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i)?.[1]
      ?? '',
    );
    if (title && /^https?:\/\//i.test(href)) {
      items.push({ title: title.slice(0, 220), link: href, snippet: summary.slice(0, 320) });
    }
  }
  return items;
}

function normalizePillar(raw: unknown): StoryPoolPillarHint {
  const s = String(raw ?? '').trim();
  if (s === 'human_quirks' || s === 'ai_vs_human' || s === 'life_hack_story' || s === 'cyber_thought') {
    return s;
  }
  return 'human_quirks';
}

function normalizeEra(raw: unknown, fallback: StoryPoolEraScope): StoryPoolEraScope {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'ancient' || s === 'modern') return s;
  return fallback;
}

function normalizeRegion(raw: unknown, fallback: StoryPoolRegionScope): StoryPoolRegionScope {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'china' || s === 'global') return s;
  return fallback;
}

function extractStoryBigrams(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\u4e00-\u9fff0-9a-z]+/g, '')
    .trim();
  const set = new Set<string>();
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    set.add(cleaned.slice(i, i + 2));
  }
  return set;
}

function computeStoryBigramOverlap(a: Set<string>, b: Set<string>): number {
  const minSize = Math.min(a.size, b.size);
  if (minSize < 6) return 0;
  let overlap = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const gram of smaller) {
    if (larger.has(gram)) overlap += 1;
  }
  return overlap / minSize;
}

export class DouyinStoryScout {
  private readonly graph: InterestGraphStore;
  private readonly fetchImpl: typeof fetch;
  private readonly getEndpoint: () => CreatorSidecarEndpoint | null;
  private readonly now: () => Date;
  private running = false;
  private hnQueryCursor = 0;

  constructor(opts: {
    graph: InterestGraphStore;
    getSidecarEndpoint: () => CreatorSidecarEndpoint | null;
    fetchImpl?: typeof fetch;
    now?: () => Date;
  }) {
    this.graph = opts.graph;
    this.getEndpoint = opts.getSidecarEndpoint;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  isRunning(): boolean {
    return this.running;
  }

  private async fetchWithPerRequestTimeout(url: string, parentSignal: AbortSignal, ms = 9_000): Promise<Response | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('scout_req_timeout')), ms);
    const onParent = () => ctrl.abort(parentSignal.reason);
    if (parentSignal.aborted) {
      clearTimeout(timer);
      return null;
    }
    parentSignal.addEventListener('abort', onParent, { once: true });
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'user-agent': 'Coopanion-StoryScout/1.0 (Read-Only RSS/Article Fetcher)',
          accept: 'application/rss+xml, application/atom+xml, application/xml, application/json, text/xml, text/html;q=0.9, */*;q=0.8',
        },
        redirect: 'follow',
        signal: ctrl.signal,
      });
      return res.ok ? res : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParent);
    }
  }

  private async collectChannelLinks(parentSignal: AbortSignal, targetPerRun: number): Promise<RawScoutLink[]> {
    const out: RawScoutLink[] = [];
    const seenUrls = new Set<string>();
    const pushLink = (link: RawScoutLink) => {
      const checked = isPublicDiscoveryUrl(link.url);
      if (!checked.ok || seenUrls.has(checked.url)) return;
      seenUrls.add(checked.url);
      out.push({ ...link, url: checked.url });
    };

    const feedTasks: Array<Promise<void>> = [];

    const allFeeds: readonly ScoutFeedSpec[] = [
      ...GLOBAL_STORY_RSS_FEEDS,
      ...ZH_NARRATIVE_RSS_FEEDS,
      ...ZH_HOT_CONFLICT_FEEDS,
      ...HUMAN_AI_CULTURE_FEEDS,
    ];

    for (const feed of allFeeds) {
      feedTasks.push((async () => {
        const res = await this.fetchWithPerRequestTimeout(feed.url, parentSignal, 8_000);
        if (!res) return;

        if (feed.kind === 'thepaper_hot_json') {
          const json = await res.json().catch(() => null) as {
            data?: { hotNews?: Array<{ name?: string; contId?: string; nodeInfo?: { name?: string } }> };
          } | null;
          const list = json?.data?.hotNews ?? [];
          let taken = 0;
          for (const item of list) {
            if (taken >= 5) break;
            const title = String(item.name ?? '').trim();
            const contId = String(item.contId ?? '').trim();
            if (!title || !contId) continue;
            if (COMMERCIAL_PR_RE.test(title)) continue;
            pushLink({
              title,
              url: `https://www.thepaper.cn/newsDetail_forward_${contId}`,
              snippet: String(item.nodeInfo?.name ?? title).trim(),
              channel: feed.channel,
              sourceName: feed.name,
              language: feed.language,
              defaultEraScope: feed.defaultEraScope,
              defaultRegionScope: feed.defaultRegionScope,
            });
            taken += 1;
          }
          return;
        }

        const xml = await res.text().catch(() => '');
        const items = parseRssOrAtomItems(xml, 6);
        let taken = 0;
        for (const it of items) {
          if (taken >= 4) break;
          if (feed.urlMustMatch && !feed.urlMustMatch.test(it.link)) continue;
          if (COMMERCIAL_PR_RE.test(it.title) || COMMERCIAL_PR_RE.test(it.snippet)) continue;
          pushLink({
            title: it.title,
            url: it.link,
            snippet: it.snippet,
            channel: feed.channel,
            sourceName: feed.name,
            language: feed.language,
            defaultEraScope: feed.defaultEraScope,
            defaultRegionScope: feed.defaultRegionScope,
          });
          taken += 1;
        }
      })());
    }

    await Promise.allSettled(feedTasks);

    // Round-robin interleave across the 4 channels so every run gets balanced ancient/modern & China/global candidates
    const byChannel: Record<StoryPoolChannel, RawScoutLink[]> = {
      global_story_rss: [],
      hn_human_ai: [],
      zh_narrative_rss: [],
      zh_hot_conflict: [],
    };
    for (const item of out) {
      byChannel[item.channel].push(item);
    }
    const order: StoryPoolChannel[] = ['zh_hot_conflict', 'zh_narrative_rss', 'global_story_rss', 'hn_human_ai'];
    const interleaved: RawScoutLink[] = [];
    const maxCandidates = Math.max(16, Math.min(48, targetPerRun * 4));
    let round = 0;
    while (interleaved.length < maxCandidates) {
      let addedThisRound = false;
      for (const ch of order) {
        const next = byChannel[ch][round];
        if (next) {
          interleaved.push(next);
          addedThisRound = true;
          if (interleaved.length >= maxCandidates) break;
        }
      }
      if (!addedThisRound) break;
      round += 1;
    }
    return interleaved;
  }

  /**
   * Batch-triages `status='new'` stories in `douyin_story_pool` using `scout_triage` (`reasoning_effort: 'high'`).
   * Passes `id + title + sourceName + char_count + first 900 chars + last 700 chars` (default 4 items/batch).
   */
  async triageNewStories(opts?: {
    batchSize?: number;
    signal?: AbortSignal;
  }): Promise<{ triaged: number; passed: number; rejected: number; error?: string }> {
    const endpoint = this.getEndpoint();
    if (!endpoint) {
      return { triaged: 0, passed: 0, rejected: 0, error: 'sidecar_endpoint_unavailable' };
    }
    const batchSize = Math.max(1, Math.min(8, opts?.batchSize ?? 4));
    const pending = this.graph.listStoryPoolItems({ status: 'new', limit: batchSize });
    if (pending.length === 0) {
      return { triaged: 0, passed: 0, rejected: 0 };
    }

    const payloadItems = pending.map((item) => {
      const full = item.full_text.trim();
      const head = full.slice(0, 900);
      const tail = full.length > 900 ? full.slice(-700) : '';
      return {
        id: item.id,
        title: item.title,
        sourceName: item.source_name,
        sourceChannel: item.source_channel,
        language: item.language,
        charCount: item.char_count,
        headExcerpt: head,
        ...(tail ? { tailExcerpt: tail } : {}),
      };
    });

    const systemPrompt = [
      '你是抖音《人类观察日记》的初筛编辑。古今中外皆可，但只放行 8.0 分以上、“够有趣、有亮点、用简单几句话就能讲明白、适合画成轻松漫画的完整真实故事”（适配 200–480 字短视频）。',
      '',
      '压缩版 4 条一票否决红线（命中任一条必须 pass=false）：',
      '1. 纯科普/讲原理/学术考据/时政政策/财报评测/榜单合集：不是在讲具体的人和事，直接淘汰。',
      '2. 支线过多或背景太重：需要大段历史/专业背景铺垫、或时间线碎片多到写进 450 字就会变成流水账作文的，直接淘汰。',
      '3. 平淡无钩子：前 3 秒抛不出反差、悬念、荒诞感或戳心亮点的普通新闻/日常流水，直接淘汰。',
      '4. 残文或无结局：正文截断、付费墙、未完待续或只有过程没有落点，直接淘汰。',
      '',
      'pillarHint 四选一：human_quirks（古今中外人间奇闻/反差/怪癖）| ai_vs_human（人机与算法反差）| life_hack_story（带反转故事的反常识生活事）| cyber_thought（有具体物件/事件的温柔观察）。',
      '只输出严格 JSON：',
      '{"results":[{"id":"story_xxx","pass":true,"appearsComplete":true,"fitsSingleShortVideo":true,"storyScore":8.4,"summaryZh":"1-2句中文核心事件摘要(<=100字)","pillarHint":"human_quirks","eraScope":"ancient|modern","regionScope":"china|global","hookAngle":"一句3秒抓人开场切口(<=40字)","rejectReason":""}]}',
    ].join('\n');

    const userPrompt = `请审查以下 ${payloadItems.length} 篇候选文章并逐条给出 JSON 判定：\n${JSON.stringify(payloadItems, null, 2)}`;

    const res = await callCreatorSidecar({
      profile: 'scout_triage',
      endpoint,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      jsonMode: true,
      fetchImpl: this.fetchImpl,
      signal: opts?.signal,
    });

    if (!res.ok) {
      return { triaged: 0, passed: 0, rejected: 0, error: res.error ?? 'scout_triage_call_failed' };
    }

    const jsonText = extractJsonFromSidecarContent(res.content);
    if (!jsonText) {
      return { triaged: 0, passed: 0, rejected: 0, error: 'scout_triage_invalid_json' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return { triaged: 0, passed: 0, rejected: 0, error: 'scout_triage_json_parse_error' };
    }

    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { results?: unknown }).results))
        ? (parsed as { results: unknown[] }).results
        : [];

    const byId = new Map<string, DouyinStoryPoolItem>(pending.map((item) => [item.id, item]));
    const existingPassedFingerprints: Array<Set<string>> = this.graph
      .listStoryPoolItems({ status: 'triaged_pass', limit: 60 })
      .map((existing) => extractStoryBigrams(`${existing.summary_zh ?? ''} ${existing.title}`));

    let triaged = 0;
    let passed = 0;
    let rejected = 0;

    for (const rawRow of rows) {
      if (!rawRow || typeof rawRow !== 'object') continue;
      const r = rawRow as Record<string, unknown>;
      const id = String(r.id ?? '').trim();
      const item = byId.get(id);
      if (!item) continue;

      const passFlag = r.pass === true;
      const appearsComplete = r.appearsComplete === true;
      const fitsSingleShortVideo = r.fitsSingleShortVideo === true;
      const rawScore = Number(r.storyScore ?? r.story_score ?? 0);
      const storyScore = Number.isFinite(rawScore) ? Math.max(0, Math.min(10, Number(rawScore.toFixed(2)))) : 0;
      const summaryZh = String(r.summaryZh ?? r.summary_zh ?? '').trim() || item.title;
      const hookAngle = String(r.hookAngle ?? r.hook_angle ?? '').trim();
      const pillarHint = normalizePillar(r.pillarHint ?? r.pillar_hint);
      const eraScope = normalizeEra(r.eraScope ?? r.era_scope, item.era_scope);
      const regionScope = normalizeRegion(r.regionScope ?? r.region_scope, item.region_scope);

      let finalPass = passFlag && appearsComplete && fitsSingleShortVideo && storyScore >= 8;
      let rejectReason = finalPass
        ? null
        : (
            String(r.rejectReason ?? r.reject_reason ?? '').trim()
            || (!appearsComplete ? 'triage_incomplete_story' : !fitsSingleShortVideo ? 'triage_scope_too_broad' : storyScore < 8 ? `triage_low_score_${storyScore}` : 'triage_rejected')
          );

      if (finalPass) {
        const candidateBigrams = extractStoryBigrams(`${summaryZh} ${item.title}`);
        const isCrossSourceDup = existingPassedFingerprints.some(
          (fp) => computeStoryBigramOverlap(candidateBigrams, fp) >= 0.42,
        );
        if (isCrossSourceDup) {
          finalPass = false;
          rejectReason = 'triage_duplicate_cross_source_event';
        } else {
          existingPassedFingerprints.push(candidateBigrams);
        }
      }

      this.graph.updateStoryPoolTriage({
        id,
        status: finalPass ? 'triaged_pass' : 'triaged_reject',
        summaryZh,
        pillarHint,
        eraScope,
        regionScope,
        storyScore,
        hookAngle,
        rejectReason,
      });
      triaged += 1;
      if (finalPass) passed += 1;
      else rejected += 1;
    }

    return { triaged, passed, rejected };
  }

  /**
   * Executes one full Step 0 scout cycle:
   * - Fetches 8-12 complete candidate articles across 4 zero-key channels
   * - Follows each article URL to extract full untruncated text via Defuddle + linkedom
   * - Enforces `checkArticleLengthAndCompleteness`
   * - Batch-triages newly inserted stories via `scout_triage` (`high`)
   * - Enforces a hard timeout (default 60s)
   */
  async runOnce(opts?: {
    targetInsertCount?: number;
    timeoutMs?: number;
    skipTriage?: boolean;
  }): Promise<DouyinStoryScoutRunReport> {
    assertGrowthDomainAllowed('self-growth');
    assertReadOnlyExternalAction('discover_web');

    const startedAt = this.now().getTime();
    const channelInserted: Record<StoryPoolChannel, number> = {
      global_story_rss: 0,
      hn_human_ai: 0,
      zh_narrative_rss: 0,
      zh_hot_conflict: 0,
    };

    if (this.running) {
      return {
        ran: false,
        fetchedLinks: 0,
        insertedNew: 0,
        skippedLengthOrTruncated: {},
        skippedPrefilter: 0,
        triagedCount: 0,
        triagedPassCount: 0,
        triagedRejectCount: 0,
        readyPoolCount: this.graph.countStoryPoolByStatus('triaged_pass'),
        channelInserted,
        elapsedMs: 0,
        timedOut: false,
        error: 'already_running',
      };
    }

    this.running = true;
    const targetInsertCount = Math.max(4, Math.min(12, opts?.targetInsertCount ?? 10));
    const timeoutMs = Math.max(10_000, Math.min(180_000, opts?.timeoutMs ?? 60_000));
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error(`douyin_story_scout_timeout_${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const skippedLengthOrTruncated: Record<string, number> = {};
    let fetchedLinks = 0;
    let insertedNew = 0;
    let skippedPrefilter = 0;
    let triagedCount = 0;
    let triagedPassCount = 0;
    let triagedRejectCount = 0;
    let triageError: string | undefined;

    try {
      const links = await this.collectChannelLinks(ctrl.signal, targetInsertCount);
      fetchedLinks = links.length;

      for (const candidate of links) {
        if (ctrl.signal.aborted || insertedNew >= targetInsertCount) break;
        if (this.graph.hasStoryPoolUrl(candidate.url)) continue;

        if (
          PRIVATE_LEAK_RE.test(candidate.title)
          || PRIVATE_LEAK_RE.test(candidate.snippet)
          || COFFEE_SINGLE_TRACK_RE.test(candidate.title)
          || COFFEE_SINGLE_TRACK_RE.test(candidate.snippet)
          || COMMERCIAL_PR_RE.test(candidate.title)
          || COMMERCIAL_PR_RE.test(candidate.snippet)
          || isBlockedDouyinSourceUrl(candidate.url).blocked
          || isNonStoryGenreTopic(candidate.title, candidate.snippet).rejected
        ) {
          skippedPrefilter += 1;
          continue;
        }

        let articleTitle = candidate.title;
        let fullText = '';
        let resolvedSourceUrl = candidate.url;

        if (candidate.channel === 'zh_hot_conflict' && candidate.inlineText && candidate.inlineText.trim().length >= 350) {
          // Prefer verified API inline body directly for V2EX hot/latest conflict posts
          fullText = candidate.inlineText.trim();
        } else {
          // Follow the original article URL to extract the full untruncated article body
          const fetched = await fetchDiscoveryPage(candidate.url, {
            fetchImpl: this.fetchImpl,
            signal: ctrl.signal,
            allowUnbounded: true,
            maxChars: Number.POSITIVE_INFINITY,
          }).catch(() => null);

          if (fetched && fetched.body.trim().length > 0) {
            articleTitle = fetched.title?.trim() || candidate.title;
            fullText = fetched.body.trim();
            resolvedSourceUrl = fetched.url || candidate.url;
          } else if (candidate.inlineText && candidate.inlineText.trim().length > 0) {
            fullText = candidate.inlineText.trim();
          }
        }

        if (!fullText) {
          skippedLengthOrTruncated.fetch_empty = (skippedLengthOrTruncated.fetch_empty ?? 0) + 1;
          continue;
        }
        if (
          PRIVATE_LEAK_RE.test(fullText)
          || COFFEE_SINGLE_TRACK_RE.test(fullText)
          || COMMERCIAL_PR_RE.test(articleTitle)
          || COMMERCIAL_PR_RE.test(fullText.slice(0, 400))
        ) {
          skippedPrefilter += 1;
          continue;
        }
        if (isNonStoryGenreTopic(articleTitle, fullText.slice(0, 500)).rejected) {
          skippedPrefilter += 1;
          continue;
        }

        const check = checkArticleLengthAndCompleteness(fullText, candidate.language);
        if (!check.ok) {
          const key = check.reason ?? 'invalid_completeness';
          skippedLengthOrTruncated[key] = (skippedLengthOrTruncated[key] ?? 0) + 1;
          continue;
        }

        const inserted = this.graph.insertStoryPoolCandidate({
          title: articleTitle,
          sourceChannel: candidate.channel,
          sourceName: candidate.sourceName,
          sourceUrl: resolvedSourceUrl,
          language: check.lang,
          fullText,
          charCount: check.charCount,
          eraScope: candidate.defaultEraScope,
          regionScope: candidate.defaultRegionScope,
          status: 'new',
        });

        if (inserted.inserted) {
          insertedNew += 1;
          channelInserted[candidate.channel] += 1;
        }
      }

      // Batch triage pending 'new' stories using high-reasoning scout_triage (up to 3 batches of 4)
      if (!opts?.skipTriage && !ctrl.signal.aborted) {
        for (let b = 0; b < 3; b += 1) {
          if (ctrl.signal.aborted) break;
          if (this.graph.countStoryPoolByStatus('new') === 0) break;
          const triageRes = await this.triageNewStories({
            batchSize: 4,
            signal: ctrl.signal,
          });
          triagedCount += triageRes.triaged;
          triagedPassCount += triageRes.passed;
          triagedRejectCount += triageRes.rejected;
          if (triageRes.error) {
            triageError = triageRes.error;
            break;
          }
          if (triageRes.triaged === 0) break;
        }
      }
    } finally {
      clearTimeout(timer);
      this.running = false;
    }

    return {
      ran: true,
      fetchedLinks,
      insertedNew,
      skippedLengthOrTruncated,
      skippedPrefilter,
      triagedCount,
      triagedPassCount,
      triagedRejectCount,
      readyPoolCount: this.graph.countStoryPoolByStatus('triaged_pass'),
      channelInserted,
      elapsedMs: this.now().getTime() - startedAt,
      timedOut,
      ...(triageError ? { error: triageError } : {}),
    };
  }
}
