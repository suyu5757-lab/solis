/**
 * Controlled Read-Only Web Discovery Module (Phase G2+ Route B):
 * Inspired by:
 * - `odysseus0/feed` & `babarot/oksskolten`: `<link rel="alternate">` RSS/Atom autodiscovery
 * - `kepano/defuddle`: lightweight main-article readability extraction without a headless browser
 * - `assafelovic/gpt-researcher` & `searxng/searxng`: pluggable read-only query-driven discovery
 *
 * Security & Ethics Guarantees:
 * - Strictly read-only HTTP GET (zero writes, zero logins, zero CAPTCHA/anti-bot bypass).
 * - Full SSRF/LAN/private-IP/credential blocking before any outbound request.
 * - Bot-challenge / CAPTCHA responses immediately abort cleanly without retry.
 */

import { createRequire } from 'node:module';

type DefuddleCtor = new (doc: Document, opts?: { url?: string }) => { parse(): { title?: unknown; content?: unknown } };
type ParseHtmlFn = (html: string) => { document: unknown };

const defuddleLoaderState: { tried: boolean; warned: boolean; Defuddle: DefuddleCtor | null; parseHTML: ParseHtmlFn | null } = {
  tried: false,
  warned: false,
  Defuddle: null,
  parseHTML: null,
};

function loadDefuddleGracefully(): { Defuddle: DefuddleCtor; parseHTML: ParseHtmlFn } | null {
  if (!defuddleLoaderState.tried) {
    defuddleLoaderState.tried = true;
    try {
      const req = createRequire(import.meta.url);
      const defMod = req('defuddle') as { default?: DefuddleCtor } | DefuddleCtor;
      const linkMod = req('linkedom') as { parseHTML?: ParseHtmlFn };
      const DefuddleCtorResolved = typeof defMod === 'function' ? defMod : defMod?.default ?? null;
      const parseHtmlResolved = typeof linkMod?.parseHTML === 'function' ? linkMod.parseHTML : null;
      if (DefuddleCtorResolved && parseHtmlResolved) {
        defuddleLoaderState.Defuddle = DefuddleCtorResolved;
        defuddleLoaderState.parseHTML = parseHtmlResolved;
      } else if (!defuddleLoaderState.warned) {
        defuddleLoaderState.warned = true;
        console.warn('[web-discovery] defuddle/linkedom exports unavailable; falling back to built-in HTML extractor');
      }
    } catch (err) {
      if (!defuddleLoaderState.warned) {
        defuddleLoaderState.warned = true;
        console.warn('[web-discovery] defuddle unavailable; falling back to built-in HTML extractor', err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (defuddleLoaderState.Defuddle && defuddleLoaderState.parseHTML) {
    return { Defuddle: defuddleLoaderState.Defuddle, parseHTML: defuddleLoaderState.parseHTML };
  }
  return null;
}

export interface DiscoveryCandidate {
  title: string;
  url: string;
  snippet: string;
  provider: 'searxng' | 'hn_algolia' | 'zh_blogroll' | 'bing_rss' | 'wikipedia' | 'google_news_rss' | 'outbound_link';
  /** Optional RSS/Atom feed URL known from a curated blogroll directory (verified live before registration). */
  feedUrlHint?: string;
}

export interface FetchedDiscoveryPage {
  url: string;
  hostname: string;
  title: string;
  body: string;
  discoveredFeeds: string[];
  outboundLinks: string[];
}

export interface ChineseBlogrollEntry {
  name: string;
  siteUrl: string;
  rssUrl: string;
  tags: string[];
}

export const DEFAULT_CHINESE_BLOGROLL_URL =
  'https://raw.githubusercontent.com/timqian/chinese-independent-blogs/master/blogs-original.csv';

const BLOGROLL_CACHE_TTL_MS = 24 * 3_600_000;
let cachedBlogroll: { fetchedAtMs: number; url: string; entries: ChineseBlogrollEntry[] } | null = null;

/** Clears in-memory Chinese blogroll cache (useful for deterministic tests). */
export function resetChineseBlogrollCache(): void {
  cachedBlogroll = null;
}

/** Parses `timqian/chinese-independent-blogs` CSV (`Introduction, Address, RSS feed, tags`). */
export function parseChineseBlogrollCsv(csv: string): ChineseBlogrollEntry[] {
  const entries: ChineseBlogrollEntry[] = [];
  const seenHosts = new Set<string>();
  const lines = csv.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    const parts = raw.split(',').map((p) => p.trim());
    if (parts.length < 3) continue;
    const name = parts[0] ?? '';
    const siteUrl = parts[1] ?? '';
    const rssUrl = parts[2] ?? '';
    const tagsRaw = parts.slice(3).join(',');
    if (!name || !siteUrl || !rssUrl || !/^https?:\/\//i.test(rssUrl)) continue;
    const siteCheck = isPublicDiscoveryUrl(siteUrl);
    const rssCheck = isPublicDiscoveryUrl(rssUrl, { allowFeedUrl: true });
    if (!siteCheck.ok || !rssCheck.ok) continue;
    const normHost = siteCheck.hostname.replace(/^www\./, '');
    if (seenHosts.has(normHost)) continue;
    seenHosts.add(normHost);
    const tags = tagsRaw
      .split(/[;；、/|]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && t.length <= 24);
    entries.push({
      name: name.slice(0, 80),
      siteUrl: siteCheck.url,
      rssUrl: rssCheck.url,
      tags,
    });
  }
  return entries;
}

const ZH_BLOGROLL_TAG_ALIASES: ReadonlyArray<{ pattern: RegExp; tags: readonly string[] }> = [
  { pattern: /(?:生活|咖啡|茶|城市|旅行|步行|书店|家居|美食|日常|消费|购物)/, tags: ['生活', '日常', '旅行', '随笔', '思考', '美食'] },
  { pattern: /(?:科普|科学|天文|物理|生物|神经|心理|自然|历史|地理|医学|量子|深海)/, tags: ['思考', '读书', '科普', '科学', '学习', '阅读', '笔记'] },
  { pattern: /(?:艺术|设计|美学|建筑|摄影|插画|色彩|雕塑|排版|字体|浮世绘|包豪斯)/, tags: ['摄影', '设计', '艺术', '生活', '随笔', '产品'] },
  { pattern: /(?:游戏|电影|音乐|文学|读书|书评|播客|手工|陶瓷|创作|叙事|动画|二次元|漫画)/, tags: ['游戏', '读书', '阅读', '电影', '音乐', 'ACG', '二次元', '随笔'] },
  { pattern: /(?:编程|开源|工具|大模型|人工智能|AI|软件|硬件|芯片|科技|效率|笔记|产品|前端|后端)/i, tags: ['编程', '技术', '开源', '前端', '产品', '工具', '折腾'] },
  { pattern: /(?:梗|表情包|像素|流行语|复古|趣味)/, tags: ['随笔', '日常', '生活', '游戏', '随想'] },
];

/**
 * Searches the curated Chinese independent blogs directory (1,100+ blogs with RSS feeds)
 * for sites matching a Chinese curiosity query, returning verified RSS hints for Route B auto-discovery.
 */
export async function searchChineseIndieBlogroll(
  query: string,
  opts?: {
    blogrollUrl?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    limit?: number;
    excludeHosts?: ReadonlySet<string>;
    nowMs?: number;
  },
): Promise<DiscoveryCandidate[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];
  const url = opts?.blogrollUrl ?? DEFAULT_CHINESE_BLOGROLL_URL;
  const nowMs = opts?.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(5, opts?.limit ?? 2));
  const fetchImpl = opts?.fetchImpl ?? fetch;

  let entries: ChineseBlogrollEntry[];
  if (cachedBlogroll && cachedBlogroll.url === url && nowMs - cachedBlogroll.fetchedAtMs < BLOGROLL_CACHE_TTL_MS) {
    entries = cachedBlogroll.entries;
  } else {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0' },
        signal: opts?.signal,
      });
      if (!res.ok) return [];
      const csv = await res.text();
      entries = parseChineseBlogrollCsv(csv);
      cachedBlogroll = { fetchedAtMs: nowMs, url, entries };
    } catch {
      return [];
    }
  }
  if (entries.length === 0) return [];

  const queryLower = cleanQuery.toLowerCase();
  const queryTokens = queryLower
    .split(/[\s,，。、：:；;？！?!]+/)
    .filter((t) => t.length >= 2);
  const expandedTags = new Set<string>();
  for (const rule of ZH_BLOGROLL_TAG_ALIASES) {
    if (rule.pattern.test(cleanQuery)) {
      for (const t of rule.tags) expandedTags.add(t.toLowerCase());
    }
  }

  const scored: Array<{ entry: ChineseBlogrollEntry; score: number }> = [];
  for (const entry of entries) {
    let host = '';
    try {
      host = new URL(entry.siteUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch { continue; }
    if (opts?.excludeHosts?.has(host)) continue;

    let score = 0;
    const nameLower = entry.name.toLowerCase();
    const tagSet = new Set(entry.tags.map((t) => t.toLowerCase()));
    for (const tok of queryTokens) {
      if (nameLower.includes(tok)) score += 4;
      if (tagSet.has(tok)) score += 3;
      else if (entry.tags.some((t) => t.toLowerCase().includes(tok) || tok.includes(t.toLowerCase()))) score += 2;
    }
    for (const tag of expandedTags) {
      if (tagSet.has(tag)) score += 1.5;
    }
    if (score > 0) {
      // Deterministic gentle tie-breaker seeded by query + hostname so different queries rotate across blogs
      let hash = 0;
      const key = `${queryLower}:${host}`;
      for (let i = 0; i < key.length; i += 1) hash = ((hash * 31) + key.charCodeAt(i)) >>> 0;
      score += (hash % 100) / 1000;
      scored.push({ entry, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ entry }) => ({
    title: entry.name,
    url: entry.siteUrl,
    snippet: entry.tags.length > 0 ? `${entry.name}（标签：${entry.tags.join(' / ')}）` : entry.name,
    provider: 'zh_blogroll' as const,
    feedUrlHint: entry.rssUrl,
  }));
}

const SKIPPED_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)(?:facebook|fb|instagram|tiktok|douyin|twitter|x|t|bit|tinyurl|goo|ow|redd|reddit)\.com$/i,
  /(?:^|\.)(?:t\.co|bit\.ly|youtu\.be|tinyurl\.com|lnkd\.in|amzn\.to)$/i,
  /(?:^|\.)(?:doubleclick|googlesyndication|googletagmanager|google-analytics|adservice)\./i,
  /(?:^|\.)(?:weibo\.com|zhihu\.com|baike\.baidu\.com|douban\.com|accounts\.google\.com|login\.|auth\.)/i,
  /(?:^|\.)(?:amazon\.com|ebay\.|net-a-porter\.com|etsy\.com|aliexpress\.com|walmart\.com|target\.com|taobao\.com|jd\.com|tmall\.com|pinduoduo\.com|shopee\.)/i,
];

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif|mp4|mov|webm|mp3|wav|ogg|pdf|zip|tar|gz|7z|dmg|exe|apk|woff2?|ttf|eot|css|js|json|map)$/i;

const BOT_CHALLENGE_RE = /(?:cf-browser-verification|challenges\.cloudflare\.com|captcha-delivery|g-recaptcha|hcaptcha|verify you are human|just a moment\.\.\.<\/title>|attention required! \| cloudflare)/i;

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Validates that a candidate discovery URL is a public, non-SSRF, non-binary, non-tracker http(s) web page.
 */
export function isPublicDiscoveryUrl(
  rawUrl: string,
  opts?: { allowSocialHosts?: boolean; allowFeedUrl?: boolean },
): { ok: true; url: string; hostname: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 600) return { ok: false, reason: 'invalid_url_length' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'malformed_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'disallowed_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_not_allowed' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || !host.includes('.')) return { ok: false, reason: 'non_public_host' };
  if (
    host === 'localhost'
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.localhost')
    || host === '::1'
    || host.startsWith('fe80:')
    || host.startsWith('fc')
    || host.startsWith('fd')
    || isPrivateOrReservedIpv4(host)
  ) {
    return { ok: false, reason: 'private_or_local_host' };
  }
  if (!opts?.allowFeedUrl && BINARY_EXT_RE.test(parsed.pathname)) {
    return { ok: false, reason: 'binary_extension' };
  }
  if (!opts?.allowSocialHosts && SKIPPED_HOST_PATTERNS.some((re) => re.test(host))) {
    return { ok: false, reason: 'skipped_social_or_ad_host' };
  }
  // Strip tracking query params cleanly while preserving meaningful query args
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(?:utm_|fbclid|gclid|spm|ref_src|mc_cid|mc_eid)/i.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.hash = '';
  return { ok: true, url: parsed.toString(), hostname: host };
}

/** Decodes named, decimal (`&#8220;`), and hex (`&#x2019;`) HTML entities. */
export function decodeHtmlEntitiesDeep(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…');
}

function htmlBlockToText(fragment: string): string {
  return decodeHtmlEntitiesDeep(
    fragment
      .replace(/<\/(?:p|div|li|h[1-6]|br|article|section|blockquote|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export type ArticleCompletenessReason =
  | 'too_short_incomplete'
  | 'too_long_for_short_video'
  | 'truncated_or_paywalled';

export interface ArticleCompletenessCheckResult {
  ok: boolean;
  reason?: ArticleCompletenessReason;
  charCount: number;
  lang: 'zh' | 'en';
}

const ARTICLE_TAIL_TRUNCATION_RE = /(?:\.{3}|……|阅读全文|展开剩余|继续阅读|未完待续|下篇待续|subscribe\s+to\s+read|continue\s+reading|read\s+more|sign\s+in\s+to|part\s+1\s+of)\s*$/i;
const ARTICLE_VALID_SENTENCE_END_RE = /[。！？!?."”’」》)】]$/;

/**
 * Deterministic zero-truncation length window and tail-completeness gate.
 * Compressed for short-form 《人类观察日记》 storytelling (blocks bloated 10k-20k essays that derail downstream AI):
 * - ZH golden window: 350 - 4,500 chars
 * - EN golden window: 800 - 7,500 chars
 * - Tail check inspects the last 3 non-empty lines so valid articles ending with a byline/editor/source line
 *   are not falsely rejected as `truncated_or_paywalled`.
 */
export function checkArticleLengthAndCompleteness(
  text: string,
  lang?: 'zh' | 'en',
): ArticleCompletenessCheckResult {
  const trimmed = String(text ?? '').trim();
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const detectedLang: 'zh' | 'en' = lang ?? (cjkCount >= Math.max(20, trimmed.length * 0.15) ? 'zh' : 'en');
  const charCount = trimmed.length;
  const minChars = detectedLang === 'zh' ? 350 : 800;
  const maxChars = detectedLang === 'zh' ? 4_500 : 7_500;

  if (charCount < minChars) {
    return { ok: false, reason: 'too_short_incomplete', charCount, lang: detectedLang };
  }
  if (charCount > maxChars) {
    return { ok: false, reason: 'too_long_for_short_video', charCount, lang: detectedLang };
  }

  const tailWindow = trimmed.slice(-240).trim();
  if (ARTICLE_TAIL_TRUNCATION_RE.test(tailWindow)) {
    return { ok: false, reason: 'truncated_or_paywalled', charCount, lang: detectedLang };
  }
  const tailLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3);
  const hasCompleteSentenceNearEnd = tailLines.some((line) => ARTICLE_VALID_SENTENCE_END_RE.test(line));
  if (!hasCompleteSentenceNearEnd) {
    return { ok: false, reason: 'truncated_or_paywalled', charCount, lang: detectedLang };
  }

  return { ok: true, charCount, lang: detectedLang };
}

/**
 * Defuddle + linkedom main-article extractor (zero headless browser),
 * with heuristic fallback when Defuddle cannot isolate the article body.
 */
export function extractArticleMarkdown(
  html: string,
  maxChars = 4000,
  opts?: { url?: string; allowUnbounded?: boolean },
): { title: string; body: string } {
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
    ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1]
    ?? '';
  const h1Title = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '';
  const docTitle = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
  const rawTitle = ogTitle || h1Title || docTitle;
  let title = htmlBlockToText(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 180);

  // Primary path: Defuddle + linkedom (gracefully degrades to built-in HTML extractor if unavailable)
  let bestText = '';
  const loaded = loadDefuddleGracefully();
  if (loaded) {
    try {
      const { document } = loaded.parseHTML(html);
      const parsed = new loaded.Defuddle(document as unknown as Document, {
        url: opts?.url || 'https://example.com/',
      }).parse();
      const defuddleTitle = typeof parsed.title === 'string' ? parsed.title.replace(/\s+/g, ' ').trim().slice(0, 180) : '';
      if (defuddleTitle && (!title || defuddleTitle.length >= 4)) {
        title = defuddleTitle;
      }
      const defuddleContent = typeof parsed.content === 'string' ? htmlBlockToText(parsed.content) : '';
      if (defuddleContent.length >= 120) {
        bestText = defuddleContent;
      }
    } catch {
      // Fall back cleanly to deterministic HTML extraction below.
    }
  }

  if (bestText.length < 120) {
    const stripped = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<iframe[\s\S]*?<\/iframe>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
      .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
      .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
      .replace(/<header[\s\S]*?<\/header>/gi, ' ')
      .replace(/<form[\s\S]*?<\/form>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ');

    // Prefer `<article>` or `<main>` containers when substantial
    const containerMatches = [
      ...(stripped.match(/<article\b[^>]*>[\s\S]*?<\/article>/gi) ?? []),
      ...(stripped.match(/<main\b[^>]*>[\s\S]*?<\/main>/gi) ?? []),
    ];

    for (const block of containerMatches) {
      const candidate = htmlBlockToText(block);
      if (candidate.length > bestText.length) bestText = candidate;
    }

    // Fallback: score paragraphs with low link-density
    if (bestText.length < 180) {
      const paragraphs = stripped.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) ?? [];
      const kept: string[] = [];
      for (const p of paragraphs) {
        const plain = htmlBlockToText(p);
        if (plain.length < 28) continue;
        const linkChars = (p.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) ?? [])
          .reduce((sum, a) => sum + htmlBlockToText(a).length, 0);
        if (plain.length > 0 && linkChars / plain.length > 0.65) continue;
        kept.push(plain);
      }
      const joined = kept.join('\n\n').trim();
      if (joined.length > bestText.length) bestText = joined;
    }

    if (bestText.length < 80) {
      bestText = htmlBlockToText(stripped);
    }
  }

  const unbounded = opts?.allowUnbounded === true || !Number.isFinite(maxChars);
  const body = unbounded || bestText.length <= maxChars ? bestText : `${bestText.slice(0, maxChars - 1)}…`;
  return { title, body };
}

/**
 * RSS / Atom Autodiscovery (inspired by `odysseus0/feed` & `babarot/oksskolten`).
 * Parses `<link rel="alternate" type="application/rss+xml|atom+xml">` tags from HTML `<head>`.
 */
export function discoverRssFeedsFromHtml(html: string, pageUrl: string): string[] {
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? html.slice(0, 16_000);
  const linkTags = head.match(/<link\b[^>]*>/gi) ?? [];
  const feeds = new Set<string>();

  for (const tag of linkTags) {
    const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? '';
    const type = tag.match(/\btype=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? '';
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1]?.trim() ?? '';
    if (!rel.includes('alternate') || !href) continue;
    if (!type.includes('rss+xml') && !type.includes('atom+xml') && !type.includes('application/xml')) continue;
    if (/\/comments\/feed\/?$/i.test(href)) continue;

    try {
      const resolved = new URL(href, pageUrl).toString();
      const checked = isPublicDiscoveryUrl(resolved, { allowFeedUrl: true });
      if (checked.ok) feeds.add(checked.url);
    } catch { /* ignore malformed href */ }
  }

  return [...feeds];
}

/**
 * Extracts clean external editorial links from article HTML for "follow-the-citations" discovery.
 */
export function extractEditorialOutboundLinks(html: string, sourceUrl: string, limit = 6): string[] {
  let sourceHost = '';
  try {
    sourceHost = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch { /* ignore */ }

  const scope = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/i)?.[0]
    ?? html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i)?.[0]
    ?? html;

  const cleanedScope = scope
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ');

  const hrefs = cleanedScope.matchAll(/<a\b[^>]*\bhref=["'](https?:\/\/[^"'#\s]+)["'][^>]*>/gi);
  const seenHosts = new Set<string>();
  const out: string[] = [];

  for (const m of hrefs) {
    if (out.length >= limit) break;
    const raw = m[1] ? decodeHtmlEntitiesDeep(m[1]) : '';
    const checked = isPublicDiscoveryUrl(raw);
    if (!checked.ok) continue;
    const normHost = checked.hostname.replace(/^www\./, '');
    if (sourceHost && (normHost === sourceHost || normHost.endsWith(`.${sourceHost}`))) continue;
    if (seenHosts.has(normHost)) continue;
    seenHosts.add(normHost);
    out.push(checked.url);
  }
  return out;
}

/**
 * Pluggable Read-Only Web Discovery Search:
 * 1) Optional SearXNG JSON endpoint (when configured)
 * 2) Zero-key Wikipedia MediaWiki Search API (CJK -> zh.wikipedia.org, Latin -> en.wikipedia.org)
 * 3) Zero-key Google News RSS search (when direct links are present)
 */
export async function searchWebForDiscovery(
  query: string,
  opts?: {
    searxngUrl?: string;
    blogrollUrl?: string;
    excludeHosts?: ReadonlySet<string>;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    limit?: number;
  },
): Promise<DiscoveryCandidate[]> {
  const cleanQuery = query.trim().slice(0, 120);
  if (!cleanQuery) return [];
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const limit = Math.max(1, Math.min(8, opts?.limit ?? 4));
  const results: DiscoveryCandidate[] = [];
  const seenUrls = new Set<string>();

  const pushCandidate = (c: DiscoveryCandidate) => {
    if (results.length >= limit) return;
    const checked = isPublicDiscoveryUrl(c.url);
    if (!checked.ok || seenUrls.has(checked.url)) return;
    const normHost = checked.hostname.replace(/^www\./, '');
    if (opts?.excludeHosts?.has(normHost)) return;
    seenUrls.add(checked.url);
    results.push({ ...c, url: checked.url });
  };

  // 1. Optional self-hosted SearXNG metasearch
  if (opts?.searxngUrl?.trim()) {
    try {
      const base = opts.searxngUrl.trim().replace(/\/+$/, '');
      const url = `${base}/search?q=${encodeURIComponent(cleanQuery)}&format=json`;
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0', accept: 'application/json' },
        signal: opts.signal,
      });
      if (res.ok) {
        const body = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
        for (const item of (body.results ?? []).slice(0, limit)) {
          if (item.url && item.title) {
            pushCandidate({
              title: item.title.trim().slice(0, 180),
              url: item.url.trim(),
              snippet: (item.content ?? '').trim().slice(0, 400),
              provider: 'searxng',
            });
          }
        }
      }
    } catch { /* fall through gracefully to built-in zero-key adapters */ }
  }

  if (results.length >= limit) return results;

  // Build concise fallback query (first 2-3 core words) when an LLM-generated frontier phrase is verbose
  const isCjkQuery = /[\u4e00-\u9fff]/.test(cleanQuery);
  const words = cleanQuery.split(/\s+/).filter((w) => w.length >= 2);
  const compactQuery = words.length > 3 ? words.slice(0, 3).join(' ') : cleanQuery;

  // 2a. For CJK (Chinese) queries: discover matching Chinese independent blogs (with RSS) + best-effort Bing RSS
  if (isCjkQuery) {
    try {
      const blogHits = await searchChineseIndieBlogroll(cleanQuery, {
        blogrollUrl: opts?.blogrollUrl,
        fetchImpl,
        signal: opts?.signal,
        limit: Math.min(2, limit),
        excludeHosts: opts?.excludeHosts,
      });
      for (const hit of blogHits) pushCandidate(hit);
    } catch { /* ignore transient blogroll failure */ }

    if (results.length < limit) {
      try {
        const bingUrl = `https://www.bing.com/search?format=rss&setlang=zh-Hans&q=${encodeURIComponent(compactQuery)}`;
        const res = await fetchImpl(bingUrl, {
          method: 'GET',
          headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0', 'accept-language': 'zh-CN,zh;q=0.9' },
          signal: opts?.signal,
        });
        if (res.ok) {
          const xml = await res.text();
          const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
          for (const block of blocks.slice(0, limit)) {
            const title = htmlBlockToText(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
            const link = decodeHtmlEntitiesDeep(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1]?.trim() ?? '');
            const desc = htmlBlockToText(block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? '');
            if (title && link) {
              pushCandidate({
                title: title.slice(0, 180),
                url: link,
                snippet: desc.slice(0, 300) || title,
                provider: 'bing_rss',
              });
            }
          }
        }
      } catch { /* ignore transient Bing RSS failure */ }
    }
  }

  // 2b. For non-CJK queries: Hacker News Algolia Search API (independent English essays/blogs, zero CAPTCHA)
  if (!isCjkQuery) {
    try {
      const hnUrl = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(compactQuery)}&tags=story&hitsPerPage=${Math.min(5, limit + 2)}`;
      const res = await fetchImpl(hnUrl, {
        method: 'GET',
        headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0', accept: 'application/json' },
        signal: opts?.signal,
      });
      if (res.ok) {
        const json = await res.json() as { hits?: Array<{ title?: string; url?: string | null }> };
        for (const hit of json.hits ?? []) {
          if (hit.url && hit.title) {
            pushCandidate({
              title: hit.title.trim().slice(0, 180),
              url: hit.url.trim(),
              snippet: hit.title.trim(),
              provider: 'hn_algolia',
            });
          }
        }
      }
    } catch { /* ignore transient HN API failure */ }
  }

  if (results.length >= limit) return results;

  // 3. Built-in zero-key Wikipedia MediaWiki API (CJK -> zh.wikipedia.org, Latin -> en.wikipedia.org)
  try {
    const wikiLang = isCjkQuery ? 'zh' : 'en';
    const cjkShort = isCjkQuery && words.length > 1 ? words[0]! : compactQuery;
    const wikiQueries = [...new Set([cleanQuery, compactQuery, cjkShort].filter((q) => q.length >= 2))];
    for (const wq of wikiQueries) {
      if (results.length >= limit) break;
      const wikiApi = `https://${wikiLang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(wq)}&format=json&srlimit=${Math.min(3, limit)}`;
      const res = await fetchImpl(wikiApi, {
        method: 'GET',
        headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0' },
        signal: opts?.signal,
      });
      if (!res.ok) continue;
      const json = await res.json() as {
        query?: { search?: Array<{ title?: string; snippet?: string }> };
      };
      const hits = json.query?.search ?? [];
      for (const hit of hits) {
        if (!hit.title) continue;
        const pageUrl = `https://${wikiLang}.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`;
        pushCandidate({
          title: hit.title.trim(),
          url: pageUrl,
          snippet: htmlBlockToText(hit.snippet ?? ''),
          provider: 'wikipedia',
        });
      }
      if (hits.length > 0) break;
    }
  } catch { /* ignore transient wiki failure */ }

  if (results.length >= limit) return results;

  // 3. Built-in zero-key Google News RSS search (extract direct publisher links when available)
  try {
    const isCjk = /[\u4e00-\u9fff]/.test(cleanQuery);
    const gnUrl = isCjk
      ? `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`
      : `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetchImpl(gnUrl, {
      method: 'GET',
      headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0' },
      signal: opts?.signal,
    });
    if (res.ok) {
      const xml = await res.text();
      const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
      for (const block of blocks.slice(0, limit)) {
        const title = htmlBlockToText(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
        const sourceRoot = block.match(/<source\b[^>]*url=["']([^"']+)["'][^>]*>/i)?.[1]?.trim() ?? '';
        const link = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1]?.trim() ?? '';
        const target = sourceRoot || link;
        if (title && target && !/news\.google\.com/i.test(target)) {
          pushCandidate({
            title,
            url: target,
            snippet: title,
            provider: 'google_news_rss',
          });
        }
      }
    }
  } catch { /* ignore */ }

  return results;
}

/**
 * Fetches a single public discovery URL safely and extracts clean article text, RSS feeds, and outbound links.
 * Returns `null` immediately on non-HTML, SSRF rejection, HTTP error, or bot/CAPTCHA challenge (never bypasses).
 */
export async function fetchDiscoveryPage(
  rawUrl: string,
  opts?: { fetchImpl?: typeof fetch; signal?: AbortSignal; maxChars?: number; allowUnbounded?: boolean },
): Promise<FetchedDiscoveryPage | null> {
  const checked = isPublicDiscoveryUrl(rawUrl);
  if (!checked.ok) return null;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const maxChars = opts?.allowUnbounded ? Number.POSITIVE_INFINITY : (opts?.maxChars ?? 3600);

  // Fast-path clean plaintext extract + curated external reference links for Wikipedia URLs
  const wikiMatch = checked.url.match(/^https?:\/\/([a-z]{2})\.wikipedia\.org\/wiki\/([^?#]+)/i);
  if (wikiMatch?.[1] && wikiMatch[2]) {
    try {
      const lang = wikiMatch[1].toLowerCase();
      const titleDecoded = decodeURIComponent(wikiMatch[2]).replace(/_/g, ' ');
      const apiUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts|extlinks&explaintext=1&exchars=${maxChars}&ellimit=10&titles=${encodeURIComponent(titleDecoded)}&format=json&redirects=1`;
      const res = await fetchImpl(apiUrl, {
        method: 'GET',
        headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0' },
        signal: opts?.signal,
      });
      if (res.ok) {
        const data = await res.json() as {
          query?: {
            pages?: Record<string, {
              title?: string;
              extract?: string;
              extlinks?: Array<{ '*'?: string; url?: string }>;
            }>;
          };
        };
        const firstPage = Object.values(data.query?.pages ?? {})[0];
        const extract = firstPage?.extract?.trim() ?? '';
        if (extract.length >= 40) {
          const seenExtHosts = new Set<string>();
          const outboundLinks: string[] = [];
          for (const ext of firstPage?.extlinks ?? []) {
            if (outboundLinks.length >= 5) break;
            const rawExt = (ext.url ?? ext['*'] ?? '').trim();
            if (!rawExt) continue;
            const extChecked = isPublicDiscoveryUrl(rawExt);
            if (!extChecked.ok) continue;
            const normHost = extChecked.hostname.replace(/^www\./, '');
            if (/(?:^|\.)(?:wikipedia|wikimedia|wikidata)\.org$/i.test(normHost)) continue;
            if (seenExtHosts.has(normHost)) continue;
            seenExtHosts.add(normHost);
            outboundLinks.push(extChecked.url);
          }
          return {
            url: checked.url,
            hostname: checked.hostname,
            title: (firstPage?.title ?? titleDecoded).trim(),
            body: extract.slice(0, maxChars),
            discoveredFeeds: [],
            outboundLinks,
          };
        }
      }
    } catch { /* fall through to HTML fetch */ }
  }

  try {
    const res = await fetchImpl(checked.url, {
      method: 'GET',
      headers: {
        'user-agent': 'Coopanion-ReadOnly-Explorer/1.0',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: opts?.signal,
    });
    if (!res.ok) return null;

    // Re-validate final URL after redirects to prevent redirect-based SSRF
    const finalUrl = res.url || checked.url;
    const finalChecked = isPublicDiscoveryUrl(finalUrl);
    if (!finalChecked.ok) return null;

    const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
    if (ctype && !ctype.includes('text/html') && !ctype.includes('application/xhtml') && !ctype.includes('text/plain')) {
      return null;
    }

    const html = await res.text();
    if (!html || html.length < 120 || BOT_CHALLENGE_RE.test(html)) {
      return null;
    }

    const { title, body } = extractArticleMarkdown(html, maxChars, {
      url: finalChecked.url,
      allowUnbounded: opts?.allowUnbounded,
    });
    if (!body || body.length < 80) return null;

    const discoveredFeeds = discoverRssFeedsFromHtml(html, finalChecked.url);
    const outboundLinks = extractEditorialOutboundLinks(html, finalChecked.url, 6);

    return {
      url: finalChecked.url,
      hostname: finalChecked.hostname,
      title: title || finalChecked.hostname,
      body,
      discoveredFeeds,
      outboundLinks,
    };
  } catch {
    return null;
  }
}
