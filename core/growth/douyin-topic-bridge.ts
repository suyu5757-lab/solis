/**
 * Read-only Growth -> Douyin Companion Topic Bridge (Step 2 + v4 Phase 1):
 * - Enforces `assertGrowthDomainAllowed('self-growth')` (never reads `user-relationship`).
 * - Applies 5 deterministic hard filters (blocking Douyin topic pool only; never mutating InterestGraphStore):
 *   1. Consumption dedup (`reserved` / `published` under `douyin-companion`);
 *   2. Privacy sanitization & rejection (`wxid_`, `@chatroom`, emails, phones, `/Users/` paths);
 *   3. Coffee single-track isolation (blocks pour-over/coffee gear topics from Douyin);
 *   4. Domain/URL hard blacklist (encyclopedias, party/gov theory portals, weekly aggregators, GitHub releases/docs, API manuals);
 *   5. Non-story genre hard reject (hard science, dry changelogs/tutorials, pure dialogue/abstract essays, multi-aspect reviews, product announcements, tool roundups, paper surveys).
 * - Ranks candidates via UCB1 + MMR category diversity (`computeCategoryUcbScores`) with at most
 *   2 items per category per batch, returning soft auxiliary context without restricting Xi's creativity.
 */
import { assertGrowthDomainAllowed, assertReadOnlyExternalAction } from './constitution-lock.ts';
import { computeCategoryUcbScores, IDLE_LEARNING_DEFAULTS } from './idle-explorer.ts';
import type {
  DouyinStoryPoolItem,
  InterestCategory,
  InterestGraphStore,
  InterestNode,
  InterestStance,
  StoryPoolEraScope,
  StoryPoolLanguage,
  StoryPoolRegionScope,
} from './interest-graph.ts';
import { fetchDiscoveryPage, isPublicDiscoveryUrl, searchWebForDiscovery } from './web-discovery.ts';
import type { DouyinObservationPillar } from '../worlds/creator/shared/world-base.ts';

const DOUYIN_TRACK = 'douyin-companion';
const MAX_PER_CATEGORY_PER_BATCH = 2;
const DEFAULT_HYDRATE_TIMEOUT_MS = 12_000;
const HARD_MAX_HYDRATE_TIMEOUT_MS = 12_000;

const PRIVATE_CHAT_LEAK_RE = /wxid_[a-zA-Z0-9_-]+|\d+@chatroom/i;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const LOCAL_USER_PATH_RE = /\/Users\/[^\s,，。；;)"'”’]+/g;

const COFFEE_SINGLE_TRACK_RE = /手冲咖啡|咖啡豆|滤杯|萃取|磨豆机|意式浓缩|冷萃|咖啡师|\bV60\b|pour.?over|espresso|coffee\s*bean/i;
const DIRTY_RECIPE_RE = /分区：|热门亮点：|百万播放|(?:…|\.\.\.)$|[：:、，,（(【\[]$/;

export const OFF_VERTICAL_HARD_SCIENCE_RE = /(?:中微子|暗物质|引力波|黑洞|星系|宇宙学|射电望远镜|冰下探测|南极冰下|寒武纪|三叶虫|古生物|化石|地层|板块构造|论文综述|学术论文|文献综述|\barXiv\b|白皮书|行业白皮书|参数基准|\bbenchmark\b|安装教程|配置教程|部署指南|源码解析|量子场论|粒子物理|超导材料|基因测序|核聚变|陶瓷烧制|古陶工艺)/i;

const PILLAR_HUMAN_QUIRKS_RE = /(?:人类|熬夜|刷手机|拖延|报复性|买书|囤积|随便吃什么|心理效应|蔡格尼克|多巴胺|决策疲劳|选择悖论|巴纳姆|聚光灯效应|社恐|社牛|摸鱼|强迫症|迷惑行为|怪癖|纠结|上头|嘴上说|再看一集|闹钟|购物车|已读不回|社交电量|周一综合征)/i;
const PILLAR_AI_VS_HUMAN_RE = /(?:AI|大模型|智能体|机器人|幻觉|恐怖谷|图灵|人机|算法|提示词|\bprompt\b|ChatGPT|Claude|Gemini|曼德鸭|越狱|念歪咒语|潜台词|直球|语音助手|AI\s*陪伴|AI\s*同行|训练数据|赛博)/i;
const PILLAR_LIFE_HACK_RE = /(?:避坑|踩坑|妙招|技巧|小招|省钱|沟通话术|怎么拒绝|高情商|效率|收纳|防坑|谈判|职场|怎么选|别再|反常识|实操|攻略|套路|省心|止损|时间管理)/i;
const PILLAR_CYBER_THOUGHT_RE = /(?:孤独|治愈|陪伴|深夜|晚安|发呆|温柔|记忆|意义|梦境|遗憾|慢下来|脑洞|存在|电子生命|窗外|室友|心事|情绪价值|被理解|数字世界)/i;

const STORY_HOOK_CUE_RE = /为什么|竟然|背后|真相|历史|故事|起源|传说|秘密|实验|设计|动画|心理|反转|冷知识|城市|人类|熬夜|拖延|避坑|反常识|潜台词|幻觉|恐怖谷|怪癖|翻车|乌龙/;
const HOOK_CONFLICT_CUE_RE = /翻车|反转|离谱|社死|被骗|当场|打脸|反常识|反直觉|陷阱|悖论|代沟|代际|争议|吵翻|站队|冲突|破防|乌龙|逼疯|反杀|套路|血亏|白花/;
const HOOK_EXTREME_DATA_CUE_RE = /(?:\d+(?:\.\d+)?(?:%|倍|万|亿)|零[元块分]|一半|翻倍|暴跌|暴涨|第一[次个]|唯一|全部|彻底)/;
const FLAT_ESSAY_CUE_RE = /(?:手记|随笔|感想|日常分享|漫谈|日常切片|小妙招|心得体会|生活感悟)/;
const DRY_CHANGELOG_CUE_RE = /(?:v?\d+\.\d+\.\d+|changelog|release\s*notes?|更新日志|版本号|配置教程|安装步骤|参数对比|周报汇总|工具合集|基准测试|benchmark|新手教程|入门指南|自托管|部署|故障排查|个人数字花园|立项书|规划)/i;
const CONCRETE_ENTITY_CUE_RE = /(?:\d{2,4}年|\d+(?:\.\d+)?%|《[^》]{1,20}》|[A-Z][a-z]{2,})/;
const SENSORY_VISUAL_CUE_RE = /光|影|色|红|蓝|金|白|黑|夜|雨|雾|海|山|街|窗|木|石|玻璃|灯|镜头|构图|画面|线条|细节|建筑|纹理|空间|海洋|星空|森林|书架|画/;
const VISUAL_ACTION_OBJECT_CUE_RE = /动作|举起|冲进|砸|贴|拆|改装|装扮|对比|现场|桌上|床头|地铁|便利店|屏幕|手机|闹钟|猫|狗|机器|按键|门|灯|纸箱|玩具|帽子|实验|变身|画面/;
export const PURE_DIALOGUE_OR_ABSTRACT_CUE_RE = /(?:访谈|对谈|圆桌|对话手记|观点随笔|思想漫谈|方法论|架构综述|参数对比|基准评测|技术综述|长文总结|播客纪要)/;
export const NON_STORY_REVIEW_OR_LISTICLE_RE = /(?:全面评测|深度评测|详细评测|综合评测|多维评测|横向对比|横评|上手评测|首发评测|开箱评测|性能实测|跑分实测|显卡评测|主机评测|游戏评测|优缺点汇总|值得买吗|选购指南|正式发布|全新发布|新品发布|发布会汇总|发布公告|正式上线公告|官方宣布推出|售价公布|起售价|工具合集|工具推荐|工具榜单|神器盘点|网站合集|插件推荐|资源汇总|开源项目推荐|精选合集|必看清单|年度榜单|Top\s*\d+|盘点\s*\d+\s*款|推荐\s*\d+\s*个|论文速读|预印本|技术白皮书|规格对比|参数表|配置对比|架构对比|词条|生平|首店|新亮相|直面会|S\d+赛季|公测评测)/i;

const BLOCKED_DOUYIN_EXACT_OR_SUFFIX_HOSTS: ReadonlyArray<{ suffix: string; reason: string }> = [
  { suffix: 'wikipedia.org', reason: 'encyclopedia_domain' },
  { suffix: 'baike.baidu.com', reason: 'encyclopedia_domain' },
  { suffix: 'moegirl.org.cn', reason: 'encyclopedia_domain' },
  { suffix: 'wikihow.com', reason: 'encyclopedia_domain' },
  { suffix: 'britannica.com', reason: 'encyclopedia_domain' },
  { suffix: 'qstheory.cn', reason: 'policy_theory_domain' },
  { suffix: 'gov.cn', reason: 'gov_portal_domain' },
  { suffix: 'ruanyifeng.com', reason: 'tech_weekly_aggregator' },
  { suffix: 'docs.github.com', reason: 'docs_domain' },
  { suffix: 'raw.githubusercontent.com', reason: 'raw_repo_domain' },
  { suffix: 'readthedocs.io', reason: 'api_docs_domain' },
  { suffix: 'readthedocs.org', reason: 'api_docs_domain' },
  { suffix: 'developer.mozilla.org', reason: 'api_docs_domain' },
  { suffix: 'pkg.go.dev', reason: 'api_docs_domain' },
  { suffix: 'npmjs.com', reason: 'package_registry_domain' },
  { suffix: 'pypi.org', reason: 'package_registry_domain' },
  { suffix: 'crates.io', reason: 'package_registry_domain' },
];

const BLOCKED_DOUYIN_DOC_HOST_PREFIX_RE = /^(?:docs|developer|developers|api|manual|man|reference|spec)\./i;
const BLOCKED_GITHUB_DOC_OR_RELEASE_PATH_RE = /^\/[^/]+\/[^/]+\/(?:releases(?:\/|$)|blob\/|tree\/|wiki(?:\/|$)|commits?\/|pull\/|issues\/)|(?:changelog|release[-_]?notes?|readme\.md)/i;
const BLOCKED_GENERIC_DOC_PATH_RE = /(?:\/api-docs\/|\/api-reference\/|\/reference\/api|\/changelog(?:\/|$|\.)|\/release-notes(?:\/|$))/i;

/**
 * Filter 4 (v4 Phase 1): Deterministic domain/URL hard blacklist for Douyin topic pool ONLY.
 * Never mutates InterestGraphStore; blocks encyclopedias, policy portals, weekly aggregators,
 * GitHub releases/changelogs/docs, and pure API/manual documentation sites.
 */
export function isBlockedDouyinSourceUrl(rawUrl?: string | null): { blocked: boolean; reason?: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return { blocked: false };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { blocked: false };
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  for (const rule of BLOCKED_DOUYIN_EXACT_OR_SUFFIX_HOSTS) {
    if (host === rule.suffix || host.endsWith(`.${rule.suffix}`)) {
      return { blocked: true, reason: `${rule.reason}:${rule.suffix}` };
    }
  }
  if (host === 'github.com' || host.endsWith('.github.com')) {
    if (BLOCKED_GITHUB_DOC_OR_RELEASE_PATH_RE.test(pathname)) {
      return { blocked: true, reason: 'github_release_or_docs' };
    }
  }
  if (BLOCKED_DOUYIN_DOC_HOST_PREFIX_RE.test(host)) {
    return { blocked: true, reason: `docs_subdomain:${host}` };
  }
  if (BLOCKED_GENERIC_DOC_PATH_RE.test(pathname)) {
    return { blocked: true, reason: 'api_or_changelog_path' };
  }
  return { blocked: false };
}

/**
 * Filter 5 (v4 Phase 1): Deterministic non-story genre hard reject for Douyin topic pool.
 * Rejects hard science, dry changelogs/tutorials, pure dialogue/abstract essays, multi-aspect
 * game/hardware reviews, new-product release announcements, tool roundups/rankings, and paper surveys.
 */
export function isNonStoryGenreTopic(topic: string, summary: string): { rejected: boolean; reason?: string } {
  const combined = `${topic} ${summary}`;
  if (OFF_VERTICAL_HARD_SCIENCE_RE.test(combined)) {
    return { rejected: true, reason: 'off_vertical_hard_science' };
  }
  if (DRY_CHANGELOG_CUE_RE.test(combined)) {
    return { rejected: true, reason: 'dry_changelog_or_tutorial' };
  }
  if (PURE_DIALOGUE_OR_ABSTRACT_CUE_RE.test(combined)) {
    return { rejected: true, reason: 'pure_dialogue_or_abstract_essay' };
  }
  if (NON_STORY_REVIEW_OR_LISTICLE_RE.test(combined)) {
    return { rejected: true, reason: 'non_story_review_or_listicle' };
  }
  return { rejected: false };
}

const OBSERVATION_PILLARS: readonly DouyinObservationPillar[] = [
  'human_quirks',
  'ai_vs_human',
  'life_hack_story',
  'cyber_thought',
];

const DEFAULT_PILLAR_WEIGHTS: Record<DouyinObservationPillar, number> = {
  human_quirks: 40,
  ai_vs_human: 30,
  life_hack_story: 20,
  cyber_thought: 10,
};

export interface DouyinGrowthTopicCandidate {
  nodeId: string;
  sourceType?: 'story_pool' | 'interest_node';
  category: InterestCategory;
  topic: string;
  summary: string;
  stance: InterestStance;
  importance: number;
  storyScore?: number;
  eraScope?: StoryPoolEraScope;
  regionScope?: StoryPoolRegionScope;
  hookAngle?: string;
  charCount?: number;
  language?: StoryPoolLanguage;
  storyPotential?: number;
  hookImpactScore?: number;
  visualizabilityScore?: number;
  visualizabilityReason?: string;
  recommendedPillar?: DouyinObservationPillar;
  verticalFitScore?: number;
  matchedFocus?: string;
  sourceName: string;
  sourceUrl?: string;
  createdAt: number;
  evolutionAngle?: string;
}

export interface DouyinGrowthCleanAestheticRecipe {
  id: string;
  title: string;
  lighting: string;
  palette: string;
  composition: string;
  styleKeywords: string[];
  weight: number;
}

export interface DouyinGrowthTopicBriefs {
  candidates: DouyinGrowthTopicCandidate[];
  recentPublishedCategories: Record<InterestCategory, number>;
  recentPublishedPillars?: Record<DouyinObservationPillar, number>;
  softDiversitySuggestion: string;
  reflectionClusters: Array<{ category: InterestCategory; topicCluster: string }>;
  cleanAestheticRecipes: DouyinGrowthCleanAestheticRecipe[];
}

export interface HydratedStorySourceItem {
  nodeId: string;
  category: InterestCategory;
  topic: string;
  summary: string;
  storyPotential: number;
  sourceName: string;
  sourceUrl?: string;
  sourceTitle?: string;
  hydrationMode: 'full_article' | 'web_search' | 'summary_only';
  keyFacts: string[];
  visualDetails: string[];
  excerpt: string;
}

export interface StorySourcePack {
  ok: boolean;
  items: HydratedStorySourceItem[];
  skippedNodeIds: Array<{ nodeId: string; reason: string }>;
  combinedFacts: string[];
  combinedVisualDetails: string[];
  elapsedMs: number;
  timedOut: boolean;
}

function sanitizeText(raw: string): string {
  return raw
    .replace(EMAIL_RE, '')
    .replace(PHONE_RE, '')
    .replace(LOCAL_USER_PATH_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,，。；;、:：-]+|[\s,，。；;、:：-]+$/g, '')
    .trim();
}

function hasSensitiveLeak(raw: string): boolean {
  return PRIVATE_CHAT_LEAK_RE.test(raw);
}

function isCoffeeSingleTrackTopic(topic: string, summary: string): boolean {
  return COFFEE_SINGLE_TRACK_RE.test(topic) || COFFEE_SINGLE_TRACK_RE.test(summary);
}

function isCleanRecipeField(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length < 3) return false;
  if (DIRTY_RECIPE_RE.test(trimmed)) return false;
  if (hasSensitiveLeak(trimmed) || EMAIL_RE.test(trimmed) || LOCAL_USER_PATH_RE.test(trimmed)) return false;
  EMAIL_RE.lastIndex = 0;
  LOCAL_USER_PATH_RE.lastIndex = 0;
  return true;
}

function hasDirtyRecipeKeywords(keywords: readonly string[]): boolean {
  return keywords.some((kw) => {
    const trimmed = String(kw ?? '').trim();
    if (!trimmed) return false;
    return DIRTY_RECIPE_RE.test(trimmed) || hasSensitiveLeak(trimmed);
  });
}

/**
 * Scores a growth node's storytelling potential for short narrated Douyin story videos.
 * Bounded strictly in `[0.80, 1.35]` so narrative-rich topics surface first without starving other categories.
 */
export function computeStoryPotentialScore(
  node: Pick<InterestNode, 'topic' | 'summary' | 'category'>,
): number {
  const combined = `${node.topic} ${node.summary}`;
  let score = 1.0;

  if (STORY_HOOK_CUE_RE.test(combined)) score += 0.15;
  if (node.category === 'science' || node.category === 'creative' || node.category === 'anime' || node.category === 'life' || node.category === 'aesthetic') {
    score += 0.08;
  }
  if (node.summary.trim().length >= 45) score += 0.07;
  if (CONCRETE_ENTITY_CUE_RE.test(combined)) score += 0.05;

  if (DRY_CHANGELOG_CUE_RE.test(combined)) score -= 0.18;
  if (node.category === 'light_tech' && !STORY_HOOK_CUE_RE.test(combined)) score -= 0.08;

  return Number(Math.max(0.80, Math.min(1.35, score)).toFixed(3));
}

/**
 * Scores a node's 3-second Douyin hook impact & debate pull, bounded in `[0.70, 1.55]`.
 * Rewards sharp contrast, blunders, extreme data, and debate cues; penalizes flat essay topics lacking conflict.
 */
export function computeHookImpactScore(
  node: Pick<InterestNode, 'topic' | 'summary' | 'category'>,
): number {
  const combined = `${node.topic} ${node.summary}`;
  const conflictHits = countMatches(combined, HOOK_CONFLICT_CUE_RE);
  const extremeHits = countMatches(combined, HOOK_EXTREME_DATA_CUE_RE);
  const hasFlatEssay = FLAT_ESSAY_CUE_RE.test(combined);

  let score = 1.0;
  if (conflictHits >= 1) score += Math.min(0.32, 0.18 + (conflictHits - 1) * 0.07);
  if (extremeHits >= 1) score += Math.min(0.18, 0.10 + (extremeHits - 1) * 0.04);
  if (CONCRETE_ENTITY_CUE_RE.test(combined)) score += 0.05;

  if (hasFlatEssay && conflictHits === 0 && extremeHits === 0) {
    score -= 0.22;
  }
  if (DRY_CHANGELOG_CUE_RE.test(combined)) {
    score -= 0.20;
  }

  return Number(Math.max(0.70, Math.min(1.55, score)).toFixed(3));
}

/**
 * Scores how shootable/visualizable a topic is for a 10-14 frame 2D animated short story.
 * Bounded in `[0.65, 1.35]`: rewards concrete actions/objects/space contrast; penalizes
 * pure multi-turn dialogue notes, abstract opinion essays, and technical parameter reviews.
 */
export function computeVisualizabilityScore(
  node: Pick<InterestNode, 'topic' | 'summary' | 'category'>,
): { score: number; reason?: string } {
  const combined = `${node.topic} ${node.summary}`;
  const actionHits = countMatches(combined, VISUAL_ACTION_OBJECT_CUE_RE);
  const sensoryHits = countMatches(combined, SENSORY_VISUAL_CUE_RE);
  const abstractHits = countMatches(combined, PURE_DIALOGUE_OR_ABSTRACT_CUE_RE);
  const dryTechHits = countMatches(combined, DRY_CHANGELOG_CUE_RE);

  let score = 1.0;
  const reasons: string[] = [];
  if (actionHits >= 1) score += Math.min(0.22, 0.12 + (actionHits - 1) * 0.05);
  if (sensoryHits >= 1) score += Math.min(0.13, 0.07 + (sensoryHits - 1) * 0.03);
  if (abstractHits >= 1) {
    score -= Math.min(0.28, 0.20 + (abstractHits - 1) * 0.08);
    reasons.push('pure_dialogue_or_abstract_essay');
  }
  if (dryTechHits >= 1) {
    score -= 0.15;
    reasons.push('dry_technical_spec');
  }
  if (actionHits === 0 && sensoryHits === 0 && (FLAT_ESSAY_CUE_RE.test(combined) || node.summary.trim().length < 25)) {
    score -= 0.12;
    reasons.push('low_visual_concreteness');
  }

  return {
    score: Number(Math.max(0.65, Math.min(1.35, score)).toFixed(3)),
    ...(reasons.length ? { reason: reasons.join(',') } : {}),
  };
}

function countMatches(text: string, re: RegExp): number {
  const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return (text.match(globalRe) ?? []).length;
}

/**
 * Classifies a growth node into one of the 4 vertical observation pillars
 * for 《一个 AI 少女的人类观察日记》.
 */
export function classifyDouyinObservationPillar(
  node: Pick<InterestNode, 'topic' | 'summary' | 'category'>,
): DouyinObservationPillar {
  const combined = `${node.topic} ${node.summary}`;
  const scores: Record<DouyinObservationPillar, number> = {
    human_quirks: countMatches(combined, PILLAR_HUMAN_QUIRKS_RE) * 1.1,
    ai_vs_human: countMatches(combined, PILLAR_AI_VS_HUMAN_RE) * 1.25,
    life_hack_story: countMatches(combined, PILLAR_LIFE_HACK_RE) * 1.15,
    cyber_thought: countMatches(combined, PILLAR_CYBER_THOUGHT_RE) * 1.05,
  };

  if (node.category === 'light_tech' && scores.ai_vs_human > 0) scores.ai_vs_human += 0.35;
  if (node.category === 'life' && scores.life_hack_story > 0) scores.life_hack_story += 0.2;
  if (node.category === 'aesthetic' && scores.cyber_thought > 0) scores.cyber_thought += 0.2;

  let best: DouyinObservationPillar = 'human_quirks';
  let bestScore = scores.human_quirks;
  for (const pillar of OBSERVATION_PILLARS) {
    if (scores[pillar] > bestScore) {
      best = pillar;
      bestScore = scores[pillar];
    }
  }
  return best;
}

/**
 * Scores how closely a growth node fits the 《一个 AI 少女的人类观察日记》 vertical.
 * Applies strong penalty (-0.30) to off-vertical hard science/academic/tutorial topics,
 * and a 1.35x boost when matching owner `topicFocus` keywords.
 */
export function computeVerticalFitScore(
  node: Pick<InterestNode, 'topic' | 'summary' | 'category'>,
  topicFocus?: readonly string[],
): { score: number; matchedFocus?: string } {
  const combined = `${node.topic} ${node.summary}`;
  let score = 1.0;

  const hasQuirks = PILLAR_HUMAN_QUIRKS_RE.test(combined);
  const hasAiVsHuman = PILLAR_AI_VS_HUMAN_RE.test(combined);
  const hasLifeHack = PILLAR_LIFE_HACK_RE.test(combined);
  const hasCyberThought = PILLAR_CYBER_THOUGHT_RE.test(combined);

  if (hasQuirks) score += 0.18;
  if (hasAiVsHuman) score += 0.18;
  if (hasLifeHack) score += 0.14;
  if (hasCyberThought) score += 0.10;

  if (OFF_VERTICAL_HARD_SCIENCE_RE.test(combined)) score -= 0.30;
  if (DRY_CHANGELOG_CUE_RE.test(combined)) score -= 0.18;

  score = Math.max(0.50, Math.min(1.35, score));

  let matchedFocus: string | undefined;
  if (topicFocus && topicFocus.length > 0) {
    const lowerCombined = combined.toLowerCase();
    for (const rawTerm of topicFocus) {
      const term = String(rawTerm ?? '').trim();
      if (term.length < 2) continue;
      if (lowerCombined.includes(term.toLowerCase())) {
        matchedFocus = term;
        score *= 1.35;
        break;
      }
    }
  }

  return {
    score: Number(Math.max(0.45, Math.min(1.85, score)).toFixed(3)),
    ...(matchedFocus ? { matchedFocus } : {}),
  };
}

function normalizePillarTargets(
  raw?: Partial<Record<DouyinObservationPillar, number>>,
): Record<DouyinObservationPillar, number> {
  const out: Record<DouyinObservationPillar, number> = { ...DEFAULT_PILLAR_WEIGHTS };
  if (raw && typeof raw === 'object') {
    for (const p of OBSERVATION_PILLARS) {
      const v = raw[p];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) { out[p] = v; }
    }
  }
  const sum = OBSERVATION_PILLARS.reduce((acc, p) => acc + out[p], 0);
  if (sum <= 0) return { ...DEFAULT_PILLAR_WEIGHTS };
  return out;
}

const CAUSAL_MECHANISM_CUE_RE = /(?:因为|所以|原来|发现|原理|机制|通过|导致|结果|首次|第一次|\d{4}年|\d+%)/;

function sanitizeMultilineText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(EMAIL_RE, '')
    .replace(PHONE_RE, '')
    .replace(LOCAL_USER_PATH_RE, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractFactAndVisualBullets(rawText: string, fallbackSummary: string): {
  keyFacts: string[];
  visualDetails: string[];
} {
  const cleaned = sanitizeMultilineText(rawText);
  const sentences = cleaned
    .split(/[\n。！？!?]+/)
    .map((s) => sanitizeText(s))
    .filter((s) => s.length >= 12 && s.length <= 180 && !hasSensitiveLeak(s) && !COFFEE_SINGLE_TRACK_RE.test(s));

  const prioritized = [
    ...sentences.filter((s) => CAUSAL_MECHANISM_CUE_RE.test(s)),
    ...sentences.filter((s) => !CAUSAL_MECHANISM_CUE_RE.test(s)),
  ];

  const keyFacts: string[] = [];
  const seenFacts = new Set<string>();
  for (const s of prioritized) {
    if (keyFacts.length >= 8) break;
    const norm = s.toLowerCase();
    if (seenFacts.has(norm)) continue;
    seenFacts.add(norm);
    keyFacts.push(s);
  }
  if (keyFacts.length === 0 && fallbackSummary.trim()) {
    keyFacts.push(fallbackSummary.trim().slice(0, 180));
  }

  const visualDetails: string[] = [];
  const seenVisuals = new Set<string>();
  for (const s of sentences) {
    if (visualDetails.length >= 4) break;
    if (!SENSORY_VISUAL_CUE_RE.test(s)) continue;
    const norm = s.toLowerCase();
    if (seenVisuals.has(norm)) continue;
    seenVisuals.add(norm);
    visualDetails.push(s);
  }
  if (visualDetails.length === 0 && keyFacts[0]) {
    visualDetails.push(keyFacts[0]);
  }

  return { keyFacts, visualDetails };
}

/**
 * Read-only on-demand hydrator that expands 1-2 selected Growth interest nodes into a rich `StorySourcePack`
 * (fetching `source_url` or fallback read-only web discovery within <= 12s, gracefully degrading to `summary_only`).
 */
export async function hydrateStorySourcePack(
  graph: InterestGraphStore,
  nodeIds: string | readonly string[],
  opts?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    nowMs?: number;
  },
): Promise<StorySourcePack> {
  assertGrowthDomainAllowed('self-growth');
  assertReadOnlyExternalAction('discover_web');

  const startedMs = Date.now();
  const nowMs = opts?.nowMs ?? startedMs;
  const timeoutMs = Math.max(500, Math.min(HARD_MAX_HYDRATE_TIMEOUT_MS, Math.round(opts?.timeoutMs ?? DEFAULT_HYDRATE_TIMEOUT_MS)));
  const rawIds = (Array.isArray(nodeIds) ? nodeIds : [nodeIds])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean);
  const uniqueIds = [...new Set(rawIds)].slice(0, 2);

  const sourceNames = new Map(graph.listSources().map((s) => [s.source_id, s.name]));
  const items: HydratedStorySourceItem[] = [];
  const skippedNodeIds: Array<{ nodeId: string; reason: string }> = [];

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    for (const nodeId of uniqueIds) {
      const node = graph.getNode(nodeId);
      if (!node) {
        skippedNodeIds.push({ nodeId, reason: 'not_found' });
        continue;
      }
      if (node.valid_until !== null) {
        skippedNodeIds.push({ nodeId, reason: 'archived' });
        continue;
      }
      if (node.quarantine_until !== null && node.quarantine_until > nowMs) {
        skippedNodeIds.push({ nodeId, reason: 'quarantined' });
        continue;
      }
      if (hasSensitiveLeak(node.topic) || hasSensitiveLeak(node.summary)) {
        skippedNodeIds.push({ nodeId, reason: 'privacy_blocked' });
        continue;
      }
      const cleanTopic = sanitizeText(node.topic);
      const cleanSummary = sanitizeText(node.summary);
      if (isCoffeeSingleTrackTopic(cleanTopic, cleanSummary)) {
        skippedNodeIds.push({ nodeId, reason: 'coffee_single_track_isolated' });
        continue;
      }
      const urlBlock = isBlockedDouyinSourceUrl(node.source_url);
      if (urlBlock.blocked) {
        skippedNodeIds.push({ nodeId, reason: `blocked_source_url:${urlBlock.reason}` });
        continue;
      }
      const genreReject = isNonStoryGenreTopic(cleanTopic, cleanSummary);
      if (genreReject.rejected) {
        skippedNodeIds.push({ nodeId, reason: `non_story_genre:${genreReject.reason}` });
        continue;
      }

      const storyPotential = computeStoryPotentialScore({
        topic: cleanTopic,
        summary: cleanSummary,
        category: node.category,
      });
      const sourceName = sourceNames.get(node.source_id) ?? node.source_id;
      const directUrlCheck = node.source_url ? isPublicDiscoveryUrl(node.source_url) : { ok: false as const, reason: 'missing' };

      let hydrationMode: HydratedStorySourceItem['hydrationMode'] = 'summary_only';
      let resolvedUrl = directUrlCheck.ok ? directUrlCheck.url : undefined;
      let sourceTitle: string | undefined;
      let articleBody = '';

      if (!ctrl.signal.aborted && directUrlCheck.ok) {
        const fetched = await fetchDiscoveryPage(directUrlCheck.url, {
          fetchImpl: opts?.fetchImpl,
          signal: ctrl.signal,
          maxChars: 2800,
        }).catch(() => null);
        if (fetched && fetched.body.trim().length >= 80 && !hasSensitiveLeak(fetched.body) && !COFFEE_SINGLE_TRACK_RE.test(fetched.body)) {
          hydrationMode = 'full_article';
          resolvedUrl = fetched.url;
          sourceTitle = sanitizeText(fetched.title);
          articleBody = sanitizeMultilineText(fetched.body);
        }
      }

      if (!ctrl.signal.aborted && hydrationMode === 'summary_only') {
        const hits = await searchWebForDiscovery(cleanTopic, {
          fetchImpl: opts?.fetchImpl,
          signal: ctrl.signal,
          limit: 2,
        }).catch(() => []);
        const topHit = hits.find((h) => !hasSensitiveLeak(h.title) && !COFFEE_SINGLE_TRACK_RE.test(h.title));
        if (topHit && !ctrl.signal.aborted) {
          const fetched = await fetchDiscoveryPage(topHit.url, {
            fetchImpl: opts?.fetchImpl,
            signal: ctrl.signal,
            maxChars: 2400,
          }).catch(() => null);
          if (fetched && fetched.body.trim().length >= 80 && !hasSensitiveLeak(fetched.body) && !COFFEE_SINGLE_TRACK_RE.test(fetched.body)) {
            hydrationMode = 'web_search';
            resolvedUrl = fetched.url;
            sourceTitle = sanitizeText(fetched.title || topHit.title);
            articleBody = sanitizeMultilineText(fetched.body);
          }
        }
      }

      const combinedRaw = articleBody ? `${cleanSummary}\n${articleBody}` : cleanSummary;
      const { keyFacts, visualDetails } = extractFactAndVisualBullets(combinedRaw, cleanSummary);
      const excerpt = (articleBody || cleanSummary).slice(0, 1600);

      items.push({
        nodeId: node.id,
        category: node.category,
        topic: cleanTopic,
        summary: cleanSummary,
        storyPotential,
        sourceName,
        ...(resolvedUrl ? { sourceUrl: resolvedUrl } : {}),
        ...(sourceTitle ? { sourceTitle } : {}),
        hydrationMode,
        keyFacts,
        visualDetails,
        excerpt,
      });
    }
  } finally {
    clearTimeout(timer);
  }

  const combinedFacts = [...new Set(items.flatMap((it) => it.keyFacts))].slice(0, 12);
  const combinedVisualDetails = [...new Set(items.flatMap((it) => it.visualDetails))].slice(0, 6);

  return {
    ok: items.length > 0,
    items,
    skippedNodeIds,
    combinedFacts,
    combinedVisualDetails,
    elapsedMs: Date.now() - startedMs,
    timedOut,
  };
}

export function buildDouyinGrowthTopicBriefs(
  graph: InterestGraphStore,
  opts?: {
    limit?: number;
    lookbackDays?: number;
    nowMs?: number;
    observationPillars?: Partial<Record<DouyinObservationPillar, number>>;
    topicFocus?: readonly string[];
  },
): DouyinGrowthTopicBriefs {
  assertGrowthDomainAllowed('self-growth');
  const nowMs = opts?.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(10, Math.round(opts?.limit ?? 6)));
  const lookbackDays = Math.max(1, Math.min(90, Math.round(opts?.lookbackDays ?? 21)));
  const lookbackMs = lookbackDays * 86_400_000;

  const nodes = graph.listNodes({
    activeOnly: true,
    excludeQuarantined: true,
    sinceMs: nowMs - lookbackMs,
    limit: 120,
  });

  const consumedIds = new Set(
    graph.listConsumedGrowthNodeIds({
      track: DOUYIN_TRACK,
      statuses: ['reserved', 'published'],
    }),
  );

  const sourceNames = new Map(graph.listSources().map((s) => [s.source_id, s.name]));
  const consumedCounts14d = graph.getRecentConsumedCategoryCounts(DOUYIN_TRACK, nowMs - 14 * 86_400_000);
  const perfMultipliers = graph.getCategoryEngagementMultipliers(DOUYIN_TRACK, nowMs - 30 * 86_400_000);
  const effectiveTopicWeights: Partial<Record<InterestCategory, number>> = {};
  for (const [cat, baseWeight] of Object.entries(IDLE_LEARNING_DEFAULTS.topicWeights) as Array<[InterestCategory, number]>) {
    effectiveTopicWeights[cat] = baseWeight <= 0
      ? baseWeight
      : Number((baseWeight * (perfMultipliers[cat] ?? 1.0)).toFixed(4));
  }
  const ucbScores = computeCategoryUcbScores(consumedCounts14d, effectiveTopicWeights);

  // 4-pillar Target Share Deficit + pillar engagement multiplier
  const pillarTargets = normalizePillarTargets(opts?.observationPillars);
  const pillarTargetSum = OBSERVATION_PILLARS.reduce((acc, p) => acc + pillarTargets[p], 0);
  const rawPillarCounts14d: Partial<Record<DouyinObservationPillar, number>> = typeof graph.getRecentConsumedPillarCounts === 'function'
    ? graph.getRecentConsumedPillarCounts(DOUYIN_TRACK, nowMs - 14 * 86_400_000)
    : {};
  const rawPillarPerf: Partial<Record<DouyinObservationPillar, number>> = typeof graph.getPillarEngagementMultipliers === 'function'
    ? graph.getPillarEngagementMultipliers(DOUYIN_TRACK, nowMs - 30 * 86_400_000)
    : {};
  const totalConsumedPillars = OBSERVATION_PILLARS.reduce((acc, p) => acc + (rawPillarCounts14d[p] ?? 0), 0);
  const pillarMultipliers: Record<DouyinObservationPillar, number> = {
    human_quirks: 1.0,
    ai_vs_human: 1.0,
    life_hack_story: 1.0,
    cyber_thought: 1.0,
  };
  for (const p of OBSERVATION_PILLARS) {
    const targetShare = pillarTargets[p] / pillarTargetSum;
    const actualShare = totalConsumedPillars > 0 ? (rawPillarCounts14d[p] ?? 0) / totalConsumedPillars : targetShare;
    const deficit = targetShare - actualShare;
    const deficitMult = Math.max(0.65, Math.min(1.55, 1.0 + deficit * 1.2 + targetShare * 0.25));
    const perfMult = typeof rawPillarPerf[p] === 'number' && Number.isFinite(rawPillarPerf[p]) ? rawPillarPerf[p]! : 1.0;
    pillarMultipliers[p] = Number((deficitMult * perfMult).toFixed(4));
  }

  const normalizedFocus = (opts?.topicFocus ?? [])
    .map((s) => String(s ?? '').trim())
    .filter((s) => s.length >= 2)
    .slice(0, 12);

  const pillarToCategory = (pillar: DouyinObservationPillar): InterestCategory => {
    if (pillar === 'ai_vs_human') return 'light_tech';
    if (pillar === 'cyber_thought') return 'aesthetic';
    return 'life';
  };

  // Phase 1 Step 1: Prefer complete-story pool (`douyin_story_pool` with `status='triaged_pass'`).
  const poolItems: DouyinStoryPoolItem[] = typeof graph.listStoryPoolItems === 'function'
    ? graph.listStoryPoolItems({ status: 'triaged_pass', limit: 60 })
    : [];
  const recentConsumedPool: DouyinStoryPoolItem[] = typeof graph.listRecentConsumedStoryPoolItems === 'function'
    ? graph.listRecentConsumedStoryPoolItems(3)
    : [];

  const poolScored: Array<{ candidate: DouyinGrowthTopicCandidate; score: number }> = [];
  for (const item of poolItems) {
    if (consumedIds.has(item.id)) continue;
    const rawTopic = item.title;
    const rawSummary = item.summary_zh || item.hook_angle || item.title;
    if (hasSensitiveLeak(rawTopic) || hasSensitiveLeak(rawSummary)) continue;
    const cleanTopic = sanitizeText(rawTopic);
    const cleanSummary = sanitizeText(rawSummary);
    if (cleanTopic.length < 2 || cleanSummary.length < 4) continue;
    if (isCoffeeSingleTrackTopic(cleanTopic, cleanSummary)) continue;
    if (isBlockedDouyinSourceUrl(item.source_url).blocked) continue;
    if (isNonStoryGenreTopic(cleanTopic, cleanSummary).rejected) continue;

    const recommendedPillar: DouyinObservationPillar = item.pillar_hint
      ?? classifyDouyinObservationPillar({ topic: cleanTopic, summary: cleanSummary, category: 'life' });
    const category = pillarToCategory(recommendedPillar);
    const pillarMult = pillarMultipliers[recommendedPillar];
    const ageDays = Math.max(0, (nowMs - item.created_at) / 86_400_000);
    const freshness = Math.max(0.35, 1 - ageDays / Math.max(lookbackDays, 14));
    const normStoryScore = Math.max(0, Math.min(1, item.story_score / 10));

    // Era / region diversity vs. last 3 consumed story-pool items
    let eraRegionDiversityMult = 1.0;
    if (recentConsumedPool.length > 0) {
      const sameEraCount = recentConsumedPool.filter((r) => r.era_scope === item.era_scope).length;
      const sameRegionCount = recentConsumedPool.filter((r) => r.region_scope === item.region_scope).length;
      if (sameEraCount === 0) eraRegionDiversityMult += 0.12;
      else if (sameEraCount >= 2) eraRegionDiversityMult -= 0.10;
      if (sameRegionCount === 0) eraRegionDiversityMult += 0.12;
      else if (sameRegionCount >= 2) eraRegionDiversityMult -= 0.10;
    }

    let matchedFocus: string | undefined;
    let focusBoost = 1.0;
    if (normalizedFocus.length > 0) {
      const lowerCombined = `${cleanTopic} ${cleanSummary} ${item.hook_angle}`.toLowerCase();
      for (const term of normalizedFocus) {
        if (lowerCombined.includes(term.toLowerCase())) {
          matchedFocus = term;
          focusBoost = 1.25;
          break;
        }
      }
    }

    const score = pillarMult * (0.4 + 0.6 * normStoryScore) * freshness * eraRegionDiversityMult * focusBoost;
    const checkedUrl = isPublicDiscoveryUrl(item.source_url);

    poolScored.push({
      score,
      candidate: {
        nodeId: item.id,
        sourceType: 'story_pool',
        category,
        topic: cleanTopic,
        summary: cleanSummary,
        stance: 'curious',
        importance: Number(Math.max(0.5, Math.min(1, normStoryScore)).toFixed(3)),
        storyScore: item.story_score,
        eraScope: item.era_scope,
        regionScope: item.region_scope,
        ...(item.hook_angle ? { hookAngle: sanitizeText(item.hook_angle) } : {}),
        charCount: item.char_count,
        language: item.language,
        storyPotential: Number((0.8 + 0.55 * normStoryScore).toFixed(3)),
        hookImpactScore: Number((0.85 + 0.65 * normStoryScore).toFixed(3)),
        recommendedPillar,
        verticalFitScore: Number((0.9 + 0.45 * normStoryScore).toFixed(3)),
        ...(matchedFocus ? { matchedFocus } : {}),
        sourceName: item.source_name,
        ...(checkedUrl.ok ? { sourceUrl: checkedUrl.url } : {}),
        createdAt: item.created_at,
      },
    });
  }

  poolScored.sort((a, b) => b.score - a.score || b.candidate.createdAt - a.candidate.createdAt);

  const candidates: DouyinGrowthTopicCandidate[] = [];
  const pickedPerCat = new Map<InterestCategory, number>();
  for (const item of poolScored) {
    if (candidates.length >= limit) break;
    candidates.push(item.candidate);
  }

  // Backfill remaining slots from legacy `interest_nodes` ONLY when `douyin_story_pool` has < limit candidates.
  if (candidates.length < limit) {
    const scored: Array<{ candidate: DouyinGrowthTopicCandidate; score: number }> = [];
    for (const node of nodes) {
      if (consumedIds.has(node.id)) continue;
      if (hasSensitiveLeak(node.topic) || hasSensitiveLeak(node.summary)) continue;
      const cleanTopic = sanitizeText(node.topic);
      const cleanSummary = sanitizeText(node.summary);
      if (cleanTopic.length < 2 || cleanSummary.length < 4) continue;
      if (isCoffeeSingleTrackTopic(cleanTopic, cleanSummary)) continue;
      if (isBlockedDouyinSourceUrl(node.source_url).blocked) continue;
      if (isNonStoryGenreTopic(cleanTopic, cleanSummary).rejected) continue;

      const ageDays = Math.max(0, (nowMs - node.created_at) / 86_400_000);
      const freshness = Math.max(0.2, 1 - ageDays / lookbackDays);
      const catUcb = ucbScores[node.category] ?? 1.0;
      const storyPotential = computeStoryPotentialScore({
        topic: cleanTopic,
        summary: cleanSummary,
        category: node.category,
      });
      const hookImpactScore = computeHookImpactScore({
        topic: cleanTopic,
        summary: cleanSummary,
        category: node.category,
      });
      const recommendedPillar = classifyDouyinObservationPillar({
        topic: cleanTopic,
        summary: cleanSummary,
        category: node.category,
      });
      const verticalFit = computeVerticalFitScore(
        { topic: cleanTopic, summary: cleanSummary, category: node.category },
        normalizedFocus,
      );
      const visualizability = computeVisualizabilityScore({
        topic: cleanTopic,
        summary: cleanSummary,
        category: node.category,
      });
      const pillarMult = pillarMultipliers[recommendedPillar];
      const score = catUcb * pillarMult * (0.55 + 0.35 * node.importance + 0.20 * freshness) * storyPotential * hookImpactScore * verticalFit.score * visualizability.score;

      const chain = graph.getEvolutionChain(node.id);
      const prevTopic = chain.length > 1 ? sanitizeText(chain[1]!.topic) : '';
      const checkedUrl = node.source_url ? isPublicDiscoveryUrl(node.source_url) : null;

      scored.push({
        score,
        candidate: {
          nodeId: node.id,
          sourceType: 'interest_node',
          category: node.category,
          topic: cleanTopic,
          summary: cleanSummary,
          stance: node.stance,
          importance: node.importance,
          storyPotential,
          hookImpactScore,
          visualizabilityScore: visualizability.score,
          ...(visualizability.reason ? { visualizabilityReason: visualizability.reason } : {}),
          recommendedPillar,
          verticalFitScore: verticalFit.score,
          ...(verticalFit.matchedFocus ? { matchedFocus: verticalFit.matchedFocus } : {}),
          sourceName: sourceNames.get(node.source_id) ?? node.source_id,
          ...(checkedUrl?.ok ? { sourceUrl: checkedUrl.url } : {}),
          createdAt: node.created_at,
          ...(prevTopic ? { evolutionAngle: prevTopic } : {}),
        },
      });
    }

    scored.sort((a, b) => b.score - a.score || b.candidate.createdAt - a.candidate.createdAt);

    const maxFocusSlots = limit > 1 && normalizedFocus.length > 0 ? limit - 1 : limit;
    let pickedFocusCount = candidates.filter((c) => Boolean(c.matchedFocus)).length;
    const deferredFocus: Array<{ candidate: DouyinGrowthTopicCandidate; score: number }> = [];
    for (const item of scored) {
      if (candidates.length >= limit) break;
      const count = pickedPerCat.get(item.candidate.category) ?? 0;
      if (count >= MAX_PER_CATEGORY_PER_BATCH) continue;
      if (item.candidate.matchedFocus && pickedFocusCount >= maxFocusSlots) {
        deferredFocus.push(item);
        continue;
      }
      pickedPerCat.set(item.candidate.category, count + 1);
      if (item.candidate.matchedFocus) pickedFocusCount += 1;
      candidates.push(item.candidate);
    }
    if (candidates.length < limit && deferredFocus.length > 0) {
      for (const item of deferredFocus) {
        if (candidates.length >= limit) break;
        const count = pickedPerCat.get(item.candidate.category) ?? 0;
        if (count >= MAX_PER_CATEGORY_PER_BATCH) continue;
        pickedPerCat.set(item.candidate.category, count + 1);
        candidates.push(item.candidate);
      }
    }
  }

  const recentPublishedCategories = graph.getRecentConsumedCategoryCounts(DOUYIN_TRACK, nowMs - 7 * 86_400_000);
  const rawPillar7d: Partial<Record<DouyinObservationPillar, number>> = typeof graph.getRecentConsumedPillarCounts === 'function'
    ? graph.getRecentConsumedPillarCounts(DOUYIN_TRACK, nowMs - 7 * 86_400_000)
    : {};
  const recentPublishedPillars: Record<DouyinObservationPillar, number> = {
    human_quirks: rawPillar7d.human_quirks ?? 0,
    ai_vs_human: rawPillar7d.ai_vs_human ?? 0,
    life_hack_story: rawPillar7d.life_hack_story ?? 0,
    cyber_thought: rawPillar7d.cyber_thought ?? 0,
  };

  const reflectionClusters = graph
    .listReflections(10)
    .filter((r) => !hasSensitiveLeak(r.topic_cluster) && !COFFEE_SINGLE_TRACK_RE.test(r.topic_cluster))
    .slice(0, 3)
    .map((r) => ({
      category: r.category,
      topicCluster: sanitizeText(r.topic_cluster),
    }))
    .filter((r) => r.topicCluster.length > 0);

  const cleanAestheticRecipes = graph
    .listAestheticRecipes(10)
    .filter(
      (r) =>
        r.weight >= 1.0
        && isCleanRecipeField(r.title)
        && isCleanRecipeField(r.lighting)
        && isCleanRecipeField(r.palette)
        && isCleanRecipeField(r.composition)
        && !hasDirtyRecipeKeywords(r.style_keywords),
    )
    .slice(0, 2)
    .map((r) => ({
      id: r.id,
      title: r.title.trim(),
      lighting: r.lighting.trim(),
      palette: r.palette.trim(),
      composition: r.composition.trim(),
      styleKeywords: r.style_keywords.slice(0, 6),
      weight: r.weight,
    }));

  return {
    candidates,
    recentPublishedCategories,
    recentPublishedPillars,
    softDiversitySuggestion: '以上候选已优先从完整故事池（douyin_story_pool）按 4 子栏欠配度、故事分、新鲜度与古今中外轮换排序（附 recommendedPillar）。推荐直接对看中的候选调用 creator_storyboard(action="curate_story_brief", nodeIds=[...]) 完成单篇全文立项与自动顺延，再走 produce_script → produce_storyboard v4 编剧分镜流程。',
    reflectionClusters,
    cleanAestheticRecipes,
  };
}
