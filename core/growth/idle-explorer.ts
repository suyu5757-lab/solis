/**
 * Idle Autonomous Interest Explorer (Phase G1 + G2):
 * - Idle & Resource Guard (`HIDIdleTime >= 10min`, not quiet hours 02:00-08:00, no Pomodoro/focus,
 *   no fullscreen game/recording/meeting process, healthy memory, daily quota 2-4, hard timeout <= 5min).
 * - Dual-Track Exploration Scheduler:
 *   80% autonomous exploration (70% graph deepening from `exploration_frontier` + 30% Tier-1 seed discovery
 *   weighted by `topicWeights`) + 20% sparse chat blindspot (`curiosity_queue`).
 * - Lightweight Read-Only Collector: RSS/Atom parser + clean Markdown HTML extractor (zero heavy browser,
 *   zero external writes).
 * - Curiosity Spark Bridge: selects fresh (< 48h), non-quarantined aesthetic/fun observations for desktop.
 */
import type { DesktopSnapshot, PomodoroSession } from '../proactive/desktop-context.ts';
import { isWithinQuietHours } from '../proactive/config.ts';
import { readResourcePressure } from '../resource-pressure.ts';
import { assertGrowthDomainAllowed, assertReadOnlyExternalAction } from './constitution-lock.ts';
import type { ContentFilterEngine, QuarantinedReaderFn } from './content-filter.ts';
import type { FrontierItem, InterestCategory, InterestGraphStore, InterestNode, SourceReputation } from './interest-graph.ts';
import {
  decodeHtmlEntitiesDeep,
  extractEditorialOutboundLinks,
  fetchDiscoveryPage,
  isPublicDiscoveryUrl,
  searchWebForDiscovery,
} from './web-discovery.ts';

export interface IdleLearningConfig {
  enabled: boolean;
  minIdleSeconds: number;
  /** Maintenance quiet window (defaults to 03:25-04:00 to avoid colliding with 03:30 sleep compute & LoRA retrain). */
  quietHoursStart: string;
  quietHoursEnd: string;
  /** Night-study acceleration window (02:00-08:00, excluding maintenance quietHours). */
  nightBoostEnabled?: boolean;
  nightBoostStart?: string;
  nightBoostEnd?: string;
  maxDailyRuns: number;
  /** Hard timeout per run in milliseconds (clamped to <= 300_000 ms = 5 minutes). */
  maxRunDurationMs: number;
  /** Enable Route B controlled autonomous web discovery & probationary RSS registration (default true). */
  autonomousDiscoveryEnabled?: boolean;
  /** Daily limit on newly auto-registered probationary discovered domains (default 2). */
  maxNewSourcesPerDay?: number;
  /** Maximum active probationary discovered sources kept simultaneously (default 20). */
  maxProbationSources?: number;
  /** Optional self-hosted SearXNG endpoint for query-driven web discovery. */
  searxngUrl?: string;
  /** Optional owner topic focus keywords for Douyin observation-diary priority seeding (max 12). */
  topicFocus?: string[];
  allowedSources: string[];
  domainAllowlist: string[];
  domainDenylist: string[];
  topicWeights: Record<string, number>;
}

export const IDLE_LEARNING_DEFAULTS: IdleLearningConfig = {
  enabled: false,
  minIdleSeconds: 180,
  quietHoursStart: '03:25',
  quietHoursEnd: '04:00',
  nightBoostEnabled: true,
  nightBoostStart: '02:00',
  nightBoostEnd: '08:00',
  maxDailyRuns: 24,
  maxRunDurationMs: 300_000,
  autonomousDiscoveryEnabled: true,
  maxNewSourcesPerDay: 2,
  maxProbationSources: 20,
  allowedSources: [],
  domainAllowlist: [],
  domainDenylist: [],
  topicWeights: {
    aesthetic: 1.0,
    anime: 1.05,
    life: 1.20,
    creative: 1.10,
    science: 1.0,
    light_tech: 0.95,
    meme: 1.10,
    hot_controversy: 0.0,
  },
};

export const ALL_INTEREST_CATEGORIES: readonly InterestCategory[] = [
  'aesthetic',
  'anime',
  'life',
  'science',
  'creative',
  'light_tech',
  'meme',
];

/** Curated Chinese-first cold-start curiosity seeds aligned to 《一个 AI 少女的人类观察日记》. */
export const CHINESE_COLD_START_SEEDS: Record<InterestCategory, readonly string[]> = {
  science: [
    '反常识心理学实验 人类为什么越被禁止越想做',
    '决策疲劳实验 为什么法官午饭前后的判决差一倍',
    '报复性熬夜 越困越刷手机的大脑奖赏陷阱',
    '多巴胺预期误差 短视频让人停不下来的成瘾机制',
    '选择悖论 选项越多人类反而越后悔的经典实验',
    '恐怖谷效应 人类为什么对太像人的机器人毛骨悚然',
  ],
  creative: [
    '独立游戏 玩家卡出离谱BUG反杀策划名场面',
    'AI 幻觉大型翻车 严肃场景一本正经胡说八道案例',
    '反直觉游戏设计 越不让玩家按按钮大家越疯抢',
    '科幻预言翻车 几十年前人类猜错最离谱的未来科技',
    'AI 被人类带偏 人机对话笑出声的神反转事件',
    '电影隐藏反转 观众二刷才发现细思极恐的细节',
  ],
  life: [
    '嘴上说早睡身体却熬到三点 人类自欺欺人名场面',
    '消费陷阱反常识 为什么第二杯半价让人多花一倍钱',
    '职场潜台词翻车 AI直球翻译人类客套话有多尴尬',
    '囤积症心理 为什么人类花钱买课买书却从来不打开',
    '代际认知反差 00后眼里的老派技能有多离谱',
    '社交电量归零 社恐为了躲寒暄能编出多离谱借口',
    '外卖凑单悖论 为了省三块运费多花三十块心理',
  ],
  anime: [
    '虚拟陪伴反差 二次元角色为什么比真人更懂接梗',
    '高能日常番 动画把人类社死瞬间夸张到封神的名场面',
    '跨次元室友 2D角色打破第四面墙吐槽观众的神操作',
    '剧场版神反转 表面轻松日常其实埋满刀子的动画',
    '独立动画短片 一分钟反转把人看愣的讽刺叙事',
  ],
  light_tech: [
    'AI 被人类反套路 提示词注入闹出的离谱乌龙事件',
    '智能语音助手大型社死 听错一句话引发的爆笑误会',
    '算法比你自己还懂你 大数据精准猜中心事的反常识案例',
    'AI 直球理解人类阴阳怪气 反把人类怼到沉默',
    '程序员离谱防呆设计 为防用户误操作想出的奇葩招数',
  ],
  aesthetic: [
    '视觉错觉实验 为什么同一张图有人看蓝黑有人看白金',
    '反直觉色彩心理 为什么快餐店全用红黄配色催你快走',
    '空间设计心机 商场故意让你迷路多逛半小时的布局',
    '漫画分镜魔术 一格画面如何用反差制造爆笑冲击力',
  ],
  meme: [
    '人类迷惑行为 嘴上说随便结果否决全部提案的名场面',
    '表情包潜台词 人类发微笑表情其实在生气的反差',
    '职场黑话翻译 人类把简单意思绕十个弯的离谱现场',
    'AI 哄人类翻车 认真给建议反被嫌弃不懂情绪价值',
    '评论区神反转 一句吐槽引发全网两派吵翻的争议瞬间',
  ],
};

import { validatePragmaticCandidate, type PragmaticLexiconCandidate, type PragmaticRegister, type PragmaticValence } from './pragmatic-lexicon.ts';
import type { QuarantinedPragmaticExpression } from './content-filter.ts';

const VALID_PRAGMATIC_VALENCES = new Set<PragmaticValence>(['positive', 'neutral', 'negative']);
const VALID_PRAGMATIC_REGISTERS = new Set<PragmaticRegister>(['casual', 'blunt', 'dry', 'teasing', 'warm']);

/**
 * Converts explicit, structured L2-sidecar pragmatic expressions into validated
 * `PragmaticLexiconCandidate` entries. Blind regex scraping of quoted article text is
 * disabled so proper nouns and academic terms never pollute `pragmatic-lexicon.json`.
 */
export function extractPragmaticExpressions(input: {
  title: string;
  summary: string;
  body: string;
  category?: string;
  pragmaticExpressions?: readonly QuarantinedPragmaticExpression[];
}): PragmaticLexiconCandidate[] {
  if (!Array.isArray(input.pragmaticExpressions) || input.pragmaticExpressions.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: PragmaticLexiconCandidate[] = [];
  for (const raw of input.pragmaticExpressions) {
    if (out.length >= 3) break;
    if (!raw || typeof raw !== 'object') continue;
    const phrase = String(raw.phrase ?? '').trim();
    const valence = raw.valence;
    const register = raw.register;
    const whenToUse = String(raw.whenToUse ?? '').trim();
    const avoidWhen = String(raw.avoidWhen ?? '').trim() || '正式场合或对方情绪低落时';
    if (!phrase || !VALID_PRAGMATIC_VALENCES.has(valence) || !VALID_PRAGMATIC_REGISTERS.has(register) || !whenToUse) {
      continue;
    }
    const key = phrase.toLowerCase();
    if (seen.has(key)) continue;
    const candidate: PragmaticLexiconCandidate = {
      phrase,
      valence,
      register,
      whenToUse,
      avoidWhen,
      example: {
        context: String(raw.example?.context ?? '').trim() || input.title.trim().slice(0, 48) || '日常互动场景',
        reply: String(raw.example?.reply ?? '').trim() || phrase,
      },
      source: 'idle_learning',
      score: 0.72,
    };
    if (!validatePragmaticCandidate(candidate).ok) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

/** Infers the primary interest category of a registered source from its ID, name, and endpoint. */
export function inferSourceCategory(src: Pick<SourceReputation, 'source_id' | 'name' | 'endpoint'>): InterestCategory {
  const text = `${src.source_id} ${src.name} ${src.endpoint}`.toLowerCase();
  if (/(?:sakuga|anime|bangumi|bgm\.tv|acg|动画|二次元|番剧)/.test(text)) return 'anime';
  if (/(?:pansci|science|quanta|solidot|guokr|kepu|phys\.org|科学|科普)/.test(text)) return 'science';
  if (/(?:gcores|yystv|chuapp|creative|game|music|film|机核|游研社|触乐|创意|音乐|电影)/.test(text)) return 'creative';
  if (/(?:toodaylab|dgtle|sspai|life|lifestyle|理想生活|数字尾巴|少数派|生活|旅行|咖啡)/.test(text)) return 'life';
  if (/(?:ruanyifeng|ifanr|geekpark|tech|dev|github|周刊|爱范儿|极客|科技|开发)/.test(text)) return 'light_tech';
  if (/(?:bilibili|douyin|meme|popular|热门|梗)/.test(text)) return 'meme';
  return 'aesthetic';
}

/** Returns true when a source primarily publishes Chinese content (for Chinese-first rotation preference). */
export function isChinesePreferredSource(src: Pick<SourceReputation, 'source_id' | 'name' | 'endpoint'>): boolean {
  const text = `${src.source_id} ${src.name} ${src.endpoint}`;
  if (/[\u4e00-\u9fff]/.test(text)) return true;
  return /(?:ruanyifeng|pansci|gcores|yystv|chuapp|toodaylab|ifanr|dgtle|geekpark|sspai|bilibili|solidot|zh\.wikipedia)/i.test(text);
}

/**
 * Multi-category UCB1 + MMR saturation scorer (inspired by `fidelity/mab2rec` & `microsoft/recommenders`):
 * - Gives a strong UCB1 exploration bonus to under-sampled (especially 0-node) categories.
 * - Applies an MMR saturation penalty once a single category exceeds 30% share of recent active nodes.
 */
export function computeCategoryUcbScores(
  counts: Record<InterestCategory, number>,
  topicWeights: Record<string, number>,
): Record<InterestCategory, number> {
  const total = ALL_INTEREST_CATEGORIES.reduce((sum, cat) => sum + Math.max(0, counts[cat] ?? 0), 0);
  const scores = {} as Record<InterestCategory, number>;
  for (const cat of ALL_INTEREST_CATEGORIES) {
    const baseWeight = topicWeights[cat] ?? 1.0;
    if (baseWeight <= 0) {
      scores[cat] = 0;
      continue;
    }
    const n = Math.max(0, counts[cat] ?? 0);
    const share = total > 0 ? n / total : 0;
    const ucbBonus = Math.sqrt(Math.log(total + 2) / (n + 1));
    const saturationFactor = total >= 5 && share > 0.30
      ? Math.max(0.15, 1 - (share - 0.30) * 1.8)
      : 1.0;
    scores[cat] = Number((baseWeight * (0.4 + 1.2 * ucbBonus) * saturationFactor).toFixed(4));
  }
  return scores;
}

/** Infers a likely interest category from a raw frontier query string when parent_category is absent. */
export function inferQueryCategory(queryTerm: string): InterestCategory | null {
  const text = queryTerm.toLowerCase();
  if (/(?:动画|二次元|番剧|作画|分镜|anime|sakuga|manga)/.test(text)) return 'anime';
  if (/(?:心理|实验|科学|科普|物理|生物|天文|神经|多巴胺|悖论|science|physics|biology)/.test(text)) return 'science';
  if (/(?:游戏|电影|科幻|叙事|设计|创意|音乐|game|film|creative|story)/.test(text)) return 'creative';
  if (/(?:咖啡|手冲|生活|职场|消费|熬夜|外卖|社恐|旅行|饮食|coffee|life|lifestyle)/.test(text)) return 'life';
  if (/(?:ai|算法|程序|提示词|语音助手|科技|开发|代码|tech|dev|github)/.test(text)) return 'light_tech';
  if (/(?:色彩|视觉|构图|插画|水彩|空间|排版|美学|aesthetic|watercolor|color)/.test(text)) return 'aesthetic';
  if (/(?:梗|表情包|吐槽|迷惑行为|评论区|热梗|meme)/.test(text)) return 'meme';
  return null;
}

const COLD_START_SEED_PRIORITY = 0.82;

/** Picks the best pending frontier item balancing priority, category UCB diversity, and Chinese-first preference. */
export function pickBalancedFrontierItem(
  items: ReadonlyArray<FrontierItem & { parent_category?: InterestCategory | null }>,
  ucbScores: Record<InterestCategory, number>,
): (FrontierItem & { parent_category?: InterestCategory | null }) | undefined {
  if (items.length === 0) return undefined;
  // Explicit high-priority items (> cold-start seed 0.82, e.g. topicFocus or direct queries)
  // must not be outranked by lower-priority cold-start seeds boosted by starved-category UCB scores.
  const highPriority = items.filter((item) => item.priority > COLD_START_SEED_PRIORITY);
  const pool = highPriority.length > 0 ? highPriority : items;
  let best = pool[0]!;
  let bestScore = -1;
  for (const item of pool) {
    const cat = item.parent_category ?? inferQueryCategory(item.query_term);
    const catMult = cat ? Math.max(0.1, ucbScores[cat] ?? 1.0) : 1.0;
    const isCjk = /[\u4e00-\u9fff]/.test(item.query_term);
    const langBoost = isCjk ? 1.25 : 1.0;
    const score = item.priority * catMult * langBoost;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function inferSingleDomainCategoryHint(src: Pick<SourceReputation, 'source_id' | 'name' | 'endpoint'>): InterestCategory | undefined {
  const text = `${src.source_id} ${src.name} ${src.endpoint}`.toLowerCase();
  if (/(?:sakuga|anime|bangumi|bgm\.tv)/.test(text)) return 'anime';
  if (/(?:pansci|quanta|solidot)/.test(text)) return 'science';
  if (/(?:ruanyifeng)/.test(text)) return 'light_tech';
  if (/(?:colossal|booooooom|wallpaper)/.test(text)) return 'aesthetic';
  // Multi-topic Chinese cultural/lifestyle feeds (gcores, yystv, toodaylab, ifanr, dgtle) omit hint so L2 classifies objectively
  return undefined;
}

export const HARD_MAX_RUN_DURATION_MS = 300_000;
export const HARD_MAX_DAILY_RUNS = 48;

/** Returns true when `now` is inside the silent 02:00-08:00 night-study boost window (outside 03:25-04:00 maintenance). */
export function isNightBoostWindow(
  now: Date,
  cfg: Pick<IdleLearningConfig, 'nightBoostEnabled' | 'nightBoostStart' | 'nightBoostEnd' | 'quietHoursStart' | 'quietHoursEnd'> = IDLE_LEARNING_DEFAULTS,
): boolean {
  if (cfg.nightBoostEnabled === false) return false;
  const inNight = isWithinQuietHours(now, cfg.nightBoostStart ?? '02:00', cfg.nightBoostEnd ?? '08:00');
  if (!inNight) return false;
  const inMaintenance = isWithinQuietHours(now, cfg.quietHoursStart ?? '03:25', cfg.quietHoursEnd ?? '04:00');
  return !inMaintenance;
}

const BLOCKING_PROCESS_PATTERNS: readonly RegExp[] = [
  /zoom\.us/i,
  /tencent\s*meeting|腾讯会议|wemeet/i,
  /lark|feishu|飞书|dingtalk|钉钉|microsoft\s*teams|webex|facetime/i,
  /obs(?:\s+studio)?|screenflow|loom|quicktime\s*player/i,
  /steam|genshin|starrail|minecraft|league\s*of\s*legends|dota|valorant/i,
];

export interface IdleGuardInput {
  config: IdleLearningConfig;
  now: Date;
  desktop: DesktopSnapshot | null;
  pomodoro: PomodoroSession | null;
  runningProcesses?: readonly string[];
  memoryPaused?: boolean;
  comfyuiBusy?: boolean;
  retrainRunning?: boolean;
  autonomousExploreActive?: boolean;
  runsToday: number;
}

export interface IdleGuardResult {
  allowed: boolean;
  reason?: string;
}

export function evaluateIdleGuard(input: IdleGuardInput): IdleGuardResult {
  if (!input.config.enabled) return { allowed: false, reason: 'disabled' };
  const cap = Math.max(1, Math.min(HARD_MAX_DAILY_RUNS, Math.round(input.config.maxDailyRuns)));
  if (input.runsToday >= cap) {
    return { allowed: false, reason: 'daily_quota_reached' };
  }
  if (isWithinQuietHours(input.now, input.config.quietHoursStart, input.config.quietHoursEnd)) {
    return { allowed: false, reason: 'quiet_hours' };
  }
  if (input.pomodoro?.active) {
    return { allowed: false, reason: 'pomodoro_focus_active' };
  }
  const idleSeconds = input.desktop?.idleSeconds ?? null;
  if (idleSeconds === null || idleSeconds < input.config.minIdleSeconds) {
    return { allowed: false, reason: 'not_idle_enough' };
  }
  if (input.memoryPaused ?? readResourcePressure().paused) {
    return { allowed: false, reason: 'memory_pressure_high' };
  }
  if (input.comfyuiBusy) return { allowed: false, reason: 'comfyui_busy' };
  if (input.retrainRunning) return { allowed: false, reason: 'retrain_running' };
  if (input.autonomousExploreActive) return { allowed: false, reason: 'autonomous_explore_active' };
  if (input.runningProcesses?.some((proc) => BLOCKING_PROCESS_PATTERNS.some((re) => re.test(proc)))) {
    return { allowed: false, reason: 'blocking_process_active' };
  }
  return { allowed: true };
}

export interface ParsedFeedItem {
  title: string;
  url: string;
  body: string;
  outboundLinks?: string[];
}

function stripXmlCdata(text: string): string {
  return text.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1').trim();
}

function decodeHtmlEntities(text: string): string {
  return decodeHtmlEntitiesDeep(text);
}

/** Lightweight HTML-to-clean-Markdown extractor (zero headless browser). */
export function extractCleanMarkdown(html: string, maxChars = 4000): string {
  const withoutNoise = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  const withBreaks = withoutNoise
    .replace(/<\/(?:p|div|li|h[1-6]|br|article|section)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const cleaned = decodeHtmlEntities(withBreaks)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/** Lightweight RSS 2.0 / Atom 1.0 parser (zero external XML deps). */
export function parseRssAtomFeed(xml: string, maxItems = 8): ParsedFeedItem[] {
  const items: ParsedFeedItem[] = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const block of itemMatches.slice(0, maxItems)) {
    const title = extractCleanMarkdown(stripXmlCdata(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''), 200);
    const link = stripXmlCdata(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '').trim();
    const descRaw = stripXmlCdata(
      block.match(/<content:encoded\b[^>]*>([\s\S]*?)<\/content:encoded>/i)?.[1]
      ?? block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1]
      ?? '',
    );
    const body = extractCleanMarkdown(descRaw, 3000);
    const outboundLinks = link ? extractEditorialOutboundLinks(descRaw, link, 3) : [];
    if (title && link) items.push({ title, url: link, body: body || title, outboundLinks });
  }
  if (items.length > 0) return items;

  const entryMatches = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  for (const block of entryMatches.slice(0, maxItems)) {
    const title = extractCleanMarkdown(stripXmlCdata(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''), 200);
    const link = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i)?.[1]?.trim() ?? '';
    const contentRaw = stripXmlCdata(
      block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i)?.[1]
      ?? block.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1]
      ?? '',
    );
    const body = extractCleanMarkdown(contentRaw, 3000);
    const outboundLinks = link ? extractEditorialOutboundLinks(contentRaw, link, 3) : [];
    if (title && link) items.push({ title, url: link, body: body || title, outboundLinks });
  }
  return items;
}

export type ExplorationTrack = 'graph_deepen' | 'seed_discovery' | 'chat_blindspot';

/**
 * Dual-track distribution selector:
 * - 80% autonomous (`70% graph_deepen` = 56% overall, `30% seed_discovery` = 24% overall)
 * - 20% sparse chat blindspot (`chat_blindspot`)
 * Gracefully falls back if a queue is empty.
 */
export function selectExplorationTrack(
  rand01: number,
  availability: { hasDeepen: boolean; hasBlindspot: boolean; hasSeed: boolean },
): ExplorationTrack | null {
  const r = Math.max(0, Math.min(0.999999, rand01));
  if (r < 0.20 && availability.hasBlindspot) return 'chat_blindspot';
  if (r < 0.76 && availability.hasDeepen) return 'graph_deepen';
  if (availability.hasSeed) return 'seed_discovery';
  if (availability.hasDeepen) return 'graph_deepen';
  if (availability.hasBlindspot) return 'chat_blindspot';
  return null;
}

export type PragmaticLexiconLearnHook = (input: {
  title: string;
  summary: string;
  body: string;
  category: string;
  sourceId: string;
  url: string;
  pragmaticExpressions?: readonly QuarantinedPragmaticExpression[];
}) => Promise<number> | number;

export interface IdleExplorationRunReport {
  ran: boolean;
  blockedReason?: string;
  track?: ExplorationTrack;
  sourceId?: string;
  nightBoost?: boolean;
  fetchedCount: number;
  acceptedCount: number;
  quarantinedCount: number;
  rejectedCount: number;
  discoveryUrlsVisited?: number;
  discoveredSourcesCount?: number;
  lexiconCandidatesLearned?: number;
  timedOut: boolean;
  elapsedMs: number;
}

export class IdleExplorer {
  private runsTodayCount = 0;
  private runsTodayDate = '';
  private activeAbort: AbortController | null = null;
  private readonly recentSparkNodeIds = new Set<string>();
  private readonly now: () => Date;
  private readonly rand: () => number;

  constructor(
    private readonly graph: InterestGraphStore,
    private readonly filter: ContentFilterEngine,
    opts?: {
      now?: () => Date;
      rand?: () => number;
      fetchImpl?: typeof fetch;
      quarantinedReader?: QuarantinedReaderFn;
      onLearnPragmaticLexicon?: PragmaticLexiconLearnHook;
    },
  ) {
    this.now = opts?.now ?? (() => new Date());
    this.rand = opts?.rand ?? (() => Math.random());
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.quarantinedReader = opts?.quarantinedReader;
    this.onLearnPragmaticLexicon = opts?.onLearnPragmaticLexicon;
  }

  private readonly fetchImpl: typeof fetch;
  private readonly quarantinedReader?: QuarantinedReaderFn;
  private readonly onLearnPragmaticLexicon?: PragmaticLexiconLearnHook;

  private syncDayCounter(): void {
    const now = this.now();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (this.runsTodayDate !== today) {
      this.runsTodayDate = today;
      this.runsTodayCount = 0;
    }
  }

  isRunning(): boolean {
    return this.activeAbort !== null;
  }

  abort(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  /** Enqueues a desensitized safe curiosity term from sparse chat/group blindspot. */
  enqueueChatBlindspot(term: string, priority = 0.65): void {
    const clean = term.replace(/\bwxid_[a-zA-Z0-9_-]+\b/gi, '').replace(/\d+@chatroom/gi, '').trim();
    if (clean.length < 2 || clean.length > 48) return;
    this.graph.enqueueFrontier({ queryTerm: clean, origin: 'chat_blindspot', priority, ttlHours: 72 });
  }

  /** Runs one guarded, bounded (<= 5 min) read-only exploration session (RSS + Route B autonomous web discovery). */
  async runOnce(input: {
    config: IdleLearningConfig;
    desktop: DesktopSnapshot | null;
    pomodoro: PomodoroSession | null;
    runningProcesses?: readonly string[];
    memoryPaused?: boolean;
    comfyuiBusy?: boolean;
    retrainRunning?: boolean;
    autonomousExploreActive?: boolean;
  }): Promise<IdleExplorationRunReport> {
    assertGrowthDomainAllowed('self-growth');
    assertReadOnlyExternalAction('fetch_rss');

    const startedMs = Date.now();
    this.syncDayCounter();

    if (this.activeAbort) {
      return {
        ran: false,
        blockedReason: 'already_running',
        fetchedCount: 0,
        acceptedCount: 0,
        quarantinedCount: 0,
        rejectedCount: 0,
        timedOut: false,
        elapsedMs: Date.now() - startedMs,
      };
    }

    const nowDate = this.now();
    const guard = evaluateIdleGuard({
      ...input,
      now: nowDate,
      runsToday: this.runsTodayCount,
    });
    if (!guard.allowed) {
      return {
        ran: false,
        blockedReason: guard.reason,
        fetchedCount: 0,
        acceptedCount: 0,
        quarantinedCount: 0,
        rejectedCount: 0,
        timedOut: false,
        elapsedMs: Date.now() - startedMs,
      };
    }

    const nightBoost = isNightBoostWindow(nowDate, input.config);
    const discoveryEnabled = input.config.autonomousDiscoveryEnabled !== false && input.config.allowedSources.length === 0;
    this.graph.recoverPausedSources();
    const activeSources = this.graph.listSources({ status: 'active' }).filter((s) =>
      s.tier !== 'tier2_isolated'
      && (input.config.allowedSources.length === 0 || input.config.allowedSources.includes(s.source_id)),
    );

    // Diversity-aware UCB1 + MMR saturation scores over recent 7-day active nodes
    const recentWindowMs = nowDate.getTime() - 7 * 24 * 3_600_000;
    const categoryCounts = this.graph.getCategoryCounts(recentWindowMs);
    const totalRecentNodes = ALL_INTEREST_CATEGORIES.reduce((sum, cat) => sum + categoryCounts[cat], 0);
    const ucbScores = computeCategoryUcbScores(categoryCounts, input.config.topicWeights);

    let deepenQueue = this.graph.listPendingFrontierWithCategory('graph_deepen', 60);
    const blindspotQueue = this.graph.listPendingFrontierWithCategory('chat_blindspot', 20);

    // Optional owner topicFocus seeding: 30% chance to inject 1 focus keyword into exploration_frontier
    // while strictly honoring 7-day dedup and downstream L0-L3 filtering.
    const sanitizedFocus = (input.config.topicFocus ?? [])
      .map((kw) => String(kw ?? '').trim().slice(0, 24).trim())
      .filter((kw) => kw.length >= 2)
      .slice(0, 12);
    if (discoveryEnabled && sanitizedFocus.length > 0 && this.rand() < 0.30) {
      const existingTerms = new Set(deepenQueue.map((i) => i.query_term.toLowerCase()));
      const startIdx = Math.floor(this.rand() * sanitizedFocus.length);
      for (let offset = 0; offset < sanitizedFocus.length; offset += 1) {
        const focusTerm = sanitizedFocus[(startIdx + offset) % sanitizedFocus.length]!;
        if (existingTerms.has(focusTerm.toLowerCase())) continue;
        if (this.graph.hasRecentFrontierTerm(focusTerm, recentWindowMs)) continue;
        const inserted = this.graph.enqueueFrontier({
          queryTerm: focusTerm,
          origin: 'graph_deepen',
          priority: 0.88,
          ttlHours: 72,
        });
        if (inserted) {
          deepenQueue = [{ ...inserted, parent_category: 'life' }, ...deepenQueue];
          break;
        }
      }
    }

    // Cross-category Chinese cold-start injection when graph has matured (>= 5 nodes) but a category is starved.
    // Strictly skips any seed already tried (any status including done/skipped) within the last 7 days to prevent repeat loops.
    if (discoveryEnabled && totalRecentNodes >= 5) {
      const pendingByCat = new Set(deepenQueue.map((item) => item.parent_category).filter(Boolean));
      const starvedCats = [...ALL_INTEREST_CATEGORIES]
        .filter((cat) => (input.config.topicWeights[cat] ?? 1.0) > 0 && categoryCounts[cat] <= 1 && !pendingByCat.has(cat))
        .sort((a, b) => ucbScores[b] - ucbScores[a]);
      const existingTerms = new Set(deepenQueue.map((i) => i.query_term.toLowerCase()));
      let injected = false;
      for (const targetCat of starvedCats) {
        if (injected) break;
        const seeds = CHINESE_COLD_START_SEEDS[targetCat];
        const startIdx = Math.floor(this.rand() * seeds.length);
        for (let offset = 0; offset < seeds.length; offset += 1) {
          const term = seeds[(startIdx + offset) % seeds.length]!;
          if (existingTerms.has(term.toLowerCase())) continue;
          if (this.graph.hasRecentFrontierTerm(term, recentWindowMs)) continue;
          const inserted = this.graph.enqueueFrontier({
            queryTerm: term,
            origin: 'graph_deepen',
            priority: 0.82,
            ttlHours: 72,
          });
          if (inserted) {
            deepenQueue = [{ ...inserted, parent_category: targetCat }, ...deepenQueue];
            injected = true;
            break;
          }
        }
      }
    }

    const track = selectExplorationTrack(this.rand(), {
      hasDeepen: deepenQueue.length > 0 && (discoveryEnabled || activeSources.length > 0),
      hasBlindspot: blindspotQueue.length > 0 && (discoveryEnabled || activeSources.length > 0),
      hasSeed: activeSources.length > 0,
    });

    if (!track) {
      return {
        ran: false,
        blockedReason: 'no_active_sources',
        nightBoost,
        fetchedCount: 0,
        acceptedCount: 0,
        quarantinedCount: 0,
        rejectedCount: 0,
        timedOut: false,
        elapsedMs: Date.now() - startedMs,
      };
    }

    const frontierItem = track === 'graph_deepen'
      ? pickBalancedFrontierItem(deepenQueue, ucbScores)
      : track === 'chat_blindspot'
        ? pickBalancedFrontierItem(blindspotQueue, ucbScores)
        : undefined;
    if (frontierItem) this.graph.updateFrontierStatus(frontierItem.id, 'running');

    const timeoutMs = Math.max(50, Math.min(HARD_MAX_RUN_DURATION_MS, input.config.maxRunDurationMs));
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    timer.unref?.();

    let fetchedCount = 0;
    let acceptedCount = 0;
    let quarantinedCount = 0;
    let rejectedCount = 0;
    let discoveryUrlsVisited = 0;
    let discoveredSourcesCount = 0;
    let lexiconCandidatesLearned = 0;
    let usedSourceId: string | undefined;

    try {
      this.runsTodayCount += 1;

      // Route B: Controlled Autonomous Web Discovery when exploring frontier curiosity terms or harvested outbound links
      if (frontierItem && discoveryEnabled) {
        assertReadOnlyExternalAction('discover_web');
        const maxPages = nightBoost ? 3 : 2;
        const candidateUrls: Array<{ url: string; titleHint?: string; feedUrlHint?: string }> = [];

        if (frontierItem.query_term.startsWith('url:')) {
          const directUrl = frontierItem.query_term.slice(4).trim();
          if (directUrl) candidateUrls.push({ url: directUrl });
        } else {
          const registeredHosts = new Set<string>();
          for (const src of this.graph.listSources()) {
            try {
              registeredHosts.add(new URL(src.endpoint).hostname.toLowerCase().replace(/^www\./, ''));
            } catch { /* ignore */ }
          }
          const hits = await searchWebForDiscovery(frontierItem.query_term, {
            searxngUrl: input.config.searxngUrl,
            excludeHosts: registeredHosts,
            fetchImpl: this.fetchImpl,
            signal: ctrl.signal,
            limit: maxPages + 2,
          });
          for (const h of hits) {
            candidateUrls.push({ url: h.url, titleHint: h.title, feedUrlHint: h.feedUrlHint });
          }
        }

        const startOfLocalDayMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
        const maxNewPerDay = Math.max(0, Math.min(10, input.config.maxNewSourcesPerDay ?? 2));
        const maxProbation = Math.max(1, Math.min(50, input.config.maxProbationSources ?? 20));

        for (const cand of candidateUrls) {
          if (ctrl.signal.aborted || discoveryUrlsVisited >= maxPages) break;
          const checked = isPublicDiscoveryUrl(cand.url);
          if (!checked.ok) continue;
          if (this.graph.hasSourceUrlHash(checked.url)) continue;
          if (this.filter.isDomainBlocked(checked.hostname)) continue;

          discoveryUrlsVisited += 1;
          let page = null;

          // When a curated Chinese blogroll candidate provides an RSS hint, inspect its latest live RSS article directly
          // so L2 scores a full-length post AND verifies the feed is live before probationary registration.
          if (cand.feedUrlHint) {
            const feedChecked = isPublicDiscoveryUrl(cand.feedUrlHint, { allowFeedUrl: true });
            if (feedChecked.ok && !this.filter.isDomainBlocked(feedChecked.hostname)) {
              try {
                const feedRes = await this.fetchImpl(feedChecked.url, {
                  method: 'GET',
                  headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0' },
                  signal: ctrl.signal,
                });
                if (feedRes.ok) {
                  const feedXml = await feedRes.text();
                  const rssItems = parseRssAtomFeed(feedXml, 2);
                  const freshItem = rssItems.find((it) => {
                    const itemCheck = isPublicDiscoveryUrl(it.url);
                    return itemCheck.ok && !this.graph.hasSourceUrlHash(itemCheck.url);
                  });
                  if (freshItem) {
                    const itemCheck = isPublicDiscoveryUrl(freshItem.url);
                    if (itemCheck.ok && freshItem.body.length >= 60) {
                      page = {
                        url: itemCheck.url,
                        hostname: itemCheck.hostname,
                        title: freshItem.title,
                        body: freshItem.body.slice(0, 3600),
                        discoveredFeeds: [feedChecked.url],
                        outboundLinks: freshItem.outboundLinks ?? [],
                      };
                    } else if (itemCheck.ok) {
                      const fetchedArticle = await fetchDiscoveryPage(itemCheck.url, {
                        fetchImpl: this.fetchImpl,
                        signal: ctrl.signal,
                        maxChars: 3600,
                      });
                      if (fetchedArticle) {
                        page = {
                          ...fetchedArticle,
                          discoveredFeeds: fetchedArticle.discoveredFeeds.length > 0
                            ? fetchedArticle.discoveredFeeds
                            : [feedChecked.url],
                        };
                      }
                    }
                  }
                }
              } catch { /* fall through to HTML fetch below */ }
            }
          }

          if (!page && !ctrl.signal.aborted) {
            page = await fetchDiscoveryPage(checked.url, {
              fetchImpl: this.fetchImpl,
              signal: ctrl.signal,
              maxChars: 3600,
            });
          }
          if (!page || ctrl.signal.aborted) continue;
          fetchedCount += 1;

          const existingSrc = this.graph.findSourceByHostname(page.hostname);
          const evalSourceId = existingSrc?.source_id ?? `disc-${page.hostname.replace(/^www\./, '').replace(/[^a-z0-9.-]+/g, '-').slice(0, 40)}`;

          const evalRes = await this.filter.evaluateDiscoveredArticle(
            {
              sourceId: evalSourceId,
              url: page.url,
              title: page.title || cand.titleHint || page.hostname,
              body: page.body,
            },
            {
              quarantinedReader: this.quarantinedReader,
              minValueScore: 0.70,
            },
          );

          if (!evalRes.passed || !evalRes.extractedCard) {
            rejectedCount += 1;
            if (existingSrc) {
              const penalty = evalRes.reasonCode === 'prompt_injection' ? 'l2_injection'
                : evalRes.reasonCode === 'toxic_emotion' ? 'l2_toxic' : 'l2_slop';
              this.graph.adjustSourceTrust(existingSrc.source_id, penalty);
            }
            continue;
          }

          let finalSourceId = existingSrc?.source_id ?? 'web-discovery';
          const isEncyclopedia = /(?:^|\.)wikipedia\.org$/i.test(page.hostname);

          // Auto-register newly discovered high-SNR site/RSS as probationary source (trust=65, daily cap<=2)
          if (
            !existingSrc
            && !isEncyclopedia
            && maxNewPerDay > 0
            && this.graph.countDiscoveredSourcesSince(startOfLocalDayMs) < maxNewPerDay
            && this.graph.countProbationSources() < maxProbation
          ) {
            const bestFeed = page.discoveredFeeds[0];
            const cleanHost = page.hostname.replace(/^www\./, '');
            const registered = this.graph.registerSource({
              sourceId: evalSourceId,
              name: `${cleanHost}${bestFeed ? ' (自动发现 RSS)' : ' (自动发现站点)'}`,
              tier: 'discovered_probation',
              sourceType: bestFeed ? 'rss' : 'blog',
              endpoint: bestFeed ?? `https://${page.hostname}/`,
              trustScore: 65,
            });
            finalSourceId = registered.source_id;
            discoveredSourcesCount += 1;
          } else if (existingSrc) {
            this.graph.adjustSourceTrust(existingSrc.source_id, 'pass');
          }

          usedSourceId ??= finalSourceId;
          const rules = this.filter.getRules();
          const quarantineUntil = evalRes.quarantined
            ? this.now().getTime() + rules.thresholds.tier2QuarantineHours * 3_600_000
            : null;

          const upserted = this.graph.upsertInterestNode({
            topic: evalRes.extractedCard.topic,
            category: evalRes.extractedCard.category,
            summary: evalRes.extractedCard.summary,
            importance: evalRes.scores?.value_score ?? 0.72,
            sourceId: finalSourceId,
            sourceUrl: page.url,
            quarantineUntil,
          });

          if (evalRes.quarantined) quarantinedCount += 1;
          else acceptedCount += 1;

          if (this.onLearnPragmaticLexicon && !ctrl.signal.aborted) {
            try {
              const learned = await this.onLearnPragmaticLexicon({
                title: evalRes.extractedCard.topic || page.title,
                summary: evalRes.extractedCard.summary,
                body: page.body,
                category: evalRes.extractedCard.category,
                sourceId: finalSourceId,
                url: page.url,
                pragmaticExpressions: evalRes.extractedCard.pragmatic_expressions,
              });
              if (typeof learned === 'number' && learned > 0) lexiconCandidatesLearned += learned;
            } catch {
              // Pragmatic lexicon extraction failure must never block knowledge ingestion.
            }
          }

          for (const nextQuery of evalRes.extractedCard.next_frontier_queries.slice(0, 2)) {
            if (!this.graph.hasRecentFrontierTerm(nextQuery, recentWindowMs)) {
              this.graph.enqueueFrontier({
                queryTerm: nextQuery,
                origin: 'graph_deepen',
                parentNodeId: upserted.node.id,
                priority: 0.68,
              });
            }
          }
          if (page.outboundLinks[0]) {
            const outTerm = `url:${page.outboundLinks[0]}`;
            if (!this.graph.hasRecentFrontierTerm(outTerm, recentWindowMs)) {
              this.graph.enqueueFrontier({
                queryTerm: outTerm,
                origin: 'graph_deepen',
                parentNodeId: upserted.node.id,
                priority: 0.62,
              });
            }
          }
        }
      }

      // Standard RSS/Seed exploration (primary for `seed_discovery`, or fallback when discovery found nothing new)
      if (!ctrl.signal.aborted && acceptedCount === 0 && quarantinedCount === 0 && activeSources.length > 0) {
        const chosenSource = this.pickWeightedSource(activeSources, ucbScores);
        const singleDomainHint = inferSingleDomainCategoryHint(chosenSource);
        usedSourceId = chosenSource.source_id;
        const res = await this.fetchImpl(chosenSource.endpoint, {
          method: 'GET',
          headers: { 'user-agent': 'Coopanion-ReadOnly-Explorer/1.0' },
          signal: ctrl.signal,
        });
        if (res.ok) {
          const rawText = await res.text();
          this.graph.markSourceFetched(chosenSource.source_id);

          const items = chosenSource.source_type === 'rss'
            ? parseRssAtomFeed(rawText, nightBoost ? 8 : 6)
            : [{
                title: chosenSource.name,
                url: chosenSource.endpoint,
                body: extractCleanMarkdown(rawText, 3000),
                outboundLinks: extractEditorialOutboundLinks(rawText, chosenSource.endpoint, 3),
              }];
          fetchedCount += items.length;

          for (const item of items) {
            if (ctrl.signal.aborted) break;
            if (this.graph.hasSourceUrlHash(item.url)) continue;
            const evalRes = await this.filter.evaluateArticle(
              {
                sourceId: chosenSource.source_id,
                url: item.url,
                title: item.title,
                body: item.body,
                ...(singleDomainHint ? { categoryHint: singleDomainHint } : {}),
              },
              {
                quarantinedReader: this.quarantinedReader,
                domainAllowlist: input.config.domainAllowlist,
              },
            );

            if (!evalRes.passed || !evalRes.extractedCard) {
              rejectedCount += 1;
              continue;
            }

            const rules = this.filter.getRules();
            const quarantineUntil = evalRes.quarantined
              ? this.now().getTime() + rules.thresholds.tier2QuarantineHours * 3_600_000
              : null;

            const upserted = this.graph.upsertInterestNode({
              topic: evalRes.extractedCard.topic,
              category: evalRes.extractedCard.category,
              summary: evalRes.extractedCard.summary,
              importance: evalRes.scores?.value_score ?? 0.7,
              sourceId: chosenSource.source_id,
              sourceUrl: item.url,
              quarantineUntil,
            });

            if (evalRes.quarantined) quarantinedCount += 1;
            else acceptedCount += 1;

            if (this.onLearnPragmaticLexicon && !ctrl.signal.aborted) {
              try {
                const learned = await this.onLearnPragmaticLexicon({
                  title: evalRes.extractedCard.topic || item.title,
                  summary: evalRes.extractedCard.summary,
                  body: item.body,
                  category: evalRes.extractedCard.category,
                  sourceId: chosenSource.source_id,
                  url: item.url,
                  pragmaticExpressions: evalRes.extractedCard.pragmatic_expressions,
                });
                if (typeof learned === 'number' && learned > 0) lexiconCandidatesLearned += learned;
              } catch {
                // Pragmatic lexicon extraction failure must never block knowledge ingestion.
              }
            }

            // Auto-seed 1-2 graph deepening frontier queries + 1 clean editorial outbound URL
            for (const nextQuery of evalRes.extractedCard.next_frontier_queries.slice(0, 2)) {
              this.graph.enqueueFrontier({
                queryTerm: nextQuery,
                origin: 'graph_deepen',
                parentNodeId: upserted.node.id,
                priority: 0.7,
              });
            }
            if (discoveryEnabled && item.outboundLinks?.[0]) {
              this.graph.enqueueFrontier({
                queryTerm: `url:${item.outboundLinks[0]}`,
                origin: 'graph_deepen',
                parentNodeId: upserted.node.id,
                priority: 0.65,
              });
            }
          }
        }
      }

      if (frontierItem) {
        this.graph.updateFrontierStatus(frontierItem.id, ctrl.signal.aborted ? 'skipped' : 'done');
      }
    } catch {
      if (frontierItem) this.graph.updateFrontierStatus(frontierItem.id, 'skipped');
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === ctrl) this.activeAbort = null;
    }

    return {
      ran: true,
      track,
      sourceId: usedSourceId,
      nightBoost,
      fetchedCount,
      acceptedCount,
      quarantinedCount,
      rejectedCount,
      discoveryUrlsVisited,
      discoveredSourcesCount,
      lexiconCandidatesLearned,
      timedOut,
      elapsedMs: Date.now() - startedMs,
    };
  }

  private pickWeightedSource(
    sources: readonly SourceReputation[],
    ucbScores: Record<InterestCategory, number>,
  ): SourceReputation {
    const nowMs = this.now().getTime();
    const weights = sources.map((src) => {
      const cat = inferSourceCategory(src);
      const ucbWeight = Math.max(0.1, ucbScores[cat] ?? 1.0);
      const langBoost = isChinesePreferredSource(src) ? 1.3 : 0.85;
      // Freshness bonus so unfetched or stale sources rotate evenly instead of repeating one source
      const ageMs = src.last_fetched_at ? Math.max(0, nowMs - src.last_fetched_at) : Number.POSITIVE_INFINITY;
      const freshnessBoost = ageMs > 6 * 3_600_000 ? 1.6 : ageMs < 3_600_000 ? 0.55 : 1.0;
      return Math.max(0.05, ucbWeight * langBoost * (src.trust_score / 100) * freshnessBoost);
    });
    const total = weights.reduce((sum, w) => sum + w, 0);
    let pick = this.rand() * total;
    for (let i = 0; i < sources.length; i++) {
      pick -= weights[i]!;
      if (pick <= 0) return sources[i]!;
    }
    return sources[sources.length - 1]!;
  }

  /**
   * Selects a fresh (< 72h), non-quarantined, high-aesthetic/fun node to inspire desktop `curiosity_spark`,
   * deduplicating recently shared node IDs so desktop chatter rotates naturally.
   */
  pickCuriositySparkNode(nowMs = this.now().getTime()): InterestNode | null {
    const sinceMs = nowMs - 72 * 3_600_000;
    const candidates = this.graph.listNodes({
      activeOnly: true,
      excludeQuarantined: true,
      sinceMs,
      limit: 24,
    });
    if (candidates.length === 0) return null;
    const preferred: InterestCategory[] = ['aesthetic', 'anime', 'life', 'creative', 'science'];
    const ranked = [...candidates].sort((a, b) => {
      const aPref = preferred.includes(a.category) ? 0.2 : 0;
      const bPref = preferred.includes(b.category) ? 0.2 : 0;
      return (b.importance + bPref) - (a.importance + aPref);
    });
    let picked = ranked.find((n) => !this.recentSparkNodeIds.has(n.id)) ?? null;
    if (!picked) {
      this.recentSparkNodeIds.clear();
      picked = ranked[0] ?? null;
    }
    if (picked) {
      this.recentSparkNodeIds.add(picked.id);
      if (this.recentSparkNodeIds.size > 60) {
        const oldest = this.recentSparkNodeIds.values().next().value;
        if (oldest) this.recentSparkNodeIds.delete(oldest);
      }
    }
    return picked;
  }
}
