/**
 * Writers' Room Story Engine & Blind Listener Critic for Douyin (`story-writing-engine.ts`):
 * - Decouples pure spoken storytelling (`<taskDir>/script.json`) from visual storyboard direction.
 * - Enforces Story Spine + South Park `but / therefore / escalation / payoff` causal chain
 *   and Open Loop closure, eliminating lateral listicle drift ("还有一款 / 然后").
 * - Runs deterministic code gates (length, causal structure, named entities, anti-vague-reference,
 *   anti-AI-slop, beat-to-script bigram alignment) plus a 5-dimension Blind Listener Critic
 *   (sees ONLY `spokenScript`, never source notes or visual prompts) with max 1 revision round.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WeChatVisionEndpoint } from '../../../wechat/vision.ts';
import { auditCreatorCopy } from '../../shared/copy-guard.ts';
import {
  callCreatorSidecar,
  extractJsonFromSidecarContent,
} from '../../shared/sidecar-llm.ts';
import { DOUYIN_OBSERVATION_PILLARS, type DouyinObservationPillar } from '../../shared/world-base.ts';

export const STORY_SCRIPT_FILENAME = 'script.json';
export const STORY_SCRIPT_SHORT_MIN_CHARS = 160;
export const STORY_SCRIPT_SHORT_REC_MIN_CHARS = 180;
export const STORY_SCRIPT_SHORT_REC_MAX_CHARS = 280;
export const STORY_SCRIPT_SHORT_MAX_CHARS = 320;
export const STORY_SCRIPT_MIN_CHARS = 320;
export const STORY_SCRIPT_STANDARD_MAX_CHARS = 520;
export const STORY_SCRIPT_MAX_CHARS = 1250;
export const STORY_SCRIPT_REC_MIN_CHARS = 430;
export const STORY_SCRIPT_REC_MAX_CHARS = 480;
export const STORY_SCRIPT_EXTENDED_REC_MIN_CHARS = 750;
export const STORY_SCRIPT_EXTENDED_REC_MAX_CHARS = 1100;
export const STORY_SCRIPT_MAX_REVISIONS = 1;

export function getStoryScriptRecommendedRange(durationTier?: 'short' | 'standard' | 'extended'): {
  tier: 'short' | 'standard' | 'extended';
  min: number;
  max: number;
  hardMin: number;
  hardMax: number;
  durationLabel: string;
} {
  if (durationTier === 'short') {
    return {
      tier: 'short',
      min: STORY_SCRIPT_SHORT_REC_MIN_CHARS,
      max: STORY_SCRIPT_SHORT_REC_MAX_CHARS,
      hardMin: STORY_SCRIPT_SHORT_MIN_CHARS,
      hardMax: STORY_SCRIPT_SHORT_MAX_CHARS,
      durationLabel: '40–65 秒',
    };
  }
  if (durationTier === 'extended') {
    return {
      tier: 'extended',
      min: STORY_SCRIPT_EXTENDED_REC_MIN_CHARS,
      max: STORY_SCRIPT_EXTENDED_REC_MAX_CHARS,
      hardMin: STORY_SCRIPT_MIN_CHARS,
      hardMax: STORY_SCRIPT_MAX_CHARS,
      durationLabel: '2.5–3.5 分钟',
    };
  }
  return {
    tier: 'standard',
    min: STORY_SCRIPT_REC_MIN_CHARS,
    max: STORY_SCRIPT_REC_MAX_CHARS,
    hardMin: STORY_SCRIPT_MIN_CHARS,
    hardMax: STORY_SCRIPT_STANDARD_MAX_CHARS,
    durationLabel: '1.5–2 分钟',
  };
}
export const BLIND_CRITIC_MIN_DIM_SCORE = 4;
export const BLIND_CRITIC_MIN_TOTAL_SCORE = 21;
export const MAX_UNPUNCTUATED_CLAUSE_CHARS = 22;

export const ALL_CAPS_ENGLISH_WHITELIST: ReadonlySet<string> = new Set([
  'NASA', 'CCTV', 'NATO', 'OECD', 'UNESCO', 'CHATGPT',
  'HTTP', 'HTTPS', 'HTML', 'JSON', 'USSR', 'FIFA', 'UEFA', 'OPEC', 'ASEAN', 'BRICS',
]);

export type StoryBeatConnector = 'hook' | 'setup' | 'but' | 'therefore' | 'escalation' | 'turn' | 'payoff';

const VALID_CONNECTORS: ReadonlySet<string> = new Set<StoryBeatConnector>([
  'hook',
  'setup',
  'but',
  'therefore',
  'escalation',
  'turn',
  'payoff',
]);

const CONNECTOR_SYNONYMS: Readonly<Record<string, StoryBeatConnector>> = {
  resolution: 'payoff',
  ending: 'payoff',
  conclusion: 'payoff',
  outro: 'payoff',
  epilogue: 'payoff',
  wrapup: 'payoff',
  wrap_up: 'payoff',
  climax: 'turn',
  reveal: 'turn',
  twist: 'turn',
  reversal: 'turn',
  conflict: 'but',
  obstacle: 'but',
  crisis: 'but',
  consequence: 'therefore',
  result: 'therefore',
  rising: 'escalation',
  buildup: 'escalation',
  build_up: 'escalation',
  intensify: 'escalation',
  intro: 'setup',
  opening: 'setup',
  context: 'setup',
};

function isValidObservationPillar(val: string): val is DouyinObservationPillar {
  return (DOUYIN_OBSERVATION_PILLARS as readonly string[]).includes(val);
}

export const VAGUE_REFERENCE_RE = /有个游戏|还有一款|有一款|某款|某个游戏|有个电影|有个东西|有个什么|某个效应|有个效应/g;
export const SLOW_OPENER_RE = /^(?:上周|前几天|最近|前阵子|有一天|今天来聊聊|今天聊聊|今天想说)(?:看到|刷到|听说|读到)?/;
export const HEARSAY_PRONOUN_RE = /他说|她说|对方|小伙子|一个人|某人|那人|有个网友/g;
export const PREACHY_ENDING_RE = /(?:所以工具越强|我们应该反思|这告诉我们|这启示我们|归根结底我们要|值得我们深思|让我们一起思考)/;
export const LITERARY_CLICHE_RE = /(?:神色微妙|似懂非懂|最美的地方|令人深思|不禁让人|归根结底|某种程度上|一言难尽|耐人寻味|引人深思)/;
export const META_NARRATOR_WORD_RE = /(?:原文作者|作者本人|原作者|作者|博主|题主|文章里说|原文里)/;
export const CAPTION_PROTAGONIST_FIRST_PERSON_RE = /(?:他问我|她问我|对我说|我说[，,：:]|我敲了|我写了|我拍了|我做过)/;
const CONCRETE_NAME_IN_TEXT_RE = /《[^》]{2,24}》|[\u4e00-\u9fa5A-Za-z0-9]{2,12}(?:效应|定律|悖论|实验|法则|综合征)/;

export interface StoryBeat {
  step: number;
  connector: StoryBeatConnector;
  sceneAction: string;
  spokenBeat: string;
}

export interface StoryOpenLoop {
  question: string;
  plantedAtStep: number;
  payoffAtStep: number;
}

export type BlindListenerDimension =
  | 'hookRetention'
  | 'causalClarity'
  | 'specificityAndNames'
  | 'keepListeningPull'
  | 'spokenNaturalness';

export const BLIND_LISTENER_DIMENSIONS: readonly BlindListenerDimension[] = [
  'hookRetention',
  'causalClarity',
  'specificityAndNames',
  'keepListeningPull',
  'spokenNaturalness',
];

export type BlindListenerScores = Record<BlindListenerDimension, number>;

export interface BlindListenerVetoGates {
  hookHitsIn3Seconds: boolean;
  singleThreadNoTangent: boolean;
  clearCausalArc: boolean;
  spokenNaturalnessPass: boolean;
  xiObserverPerspectivePass?: boolean;
}

export const BLIND_VETO_GATE_KEYS: readonly (keyof BlindListenerVetoGates)[] = [
  'hookHitsIn3Seconds',
  'singleThreadNoTangent',
  'clearCausalArc',
  'spokenNaturalnessPass',
  'xiObserverPerspectivePass',
];

export interface BlindListenerReview {
  scores: BlindListenerScores;
  totalScore: number;
  passed: boolean;
  verdict: string;
  weakestPoints: string[];
  rewriteDirectives: string[];
  vetoGates?: BlindListenerVetoGates;
  vetoFailures?: string[];
  touchedForbiddenTangents?: string[];
  reviewedAt: string;
  reviewer?: string;
}

export interface StoryScriptContract {
  version: 1;
  durationTier?: 'short' | 'standard' | 'extended';
  pillar: DouyinObservationPillar;
  logline: string;
  namedEntities: string[];
  sourceFactAnchors: string[];
  openLoops: StoryOpenLoop[];
  beatChain: StoryBeat[];
  spokenScript: string;
  captionCopy?: {
    title: string;
    body: string;
    tags: string[];
  };
  revisionCount: number;
  review?: BlindListenerReview;
  approved?: boolean;
  updatedAt?: string;
}

export interface StoryScriptValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    spokenChars: number;
    beatCount: number;
    openLoopCount: number;
    namedEntityCount: number;
    factAnchorCount: number;
    beatScriptCoverage: number;
  };
}

export const DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT = [
  '你是住在人类电脑里的真实 AI 少女「曦」，正在写《人类观察日记》1–2 分钟叙事纯口播故事稿（short 180–280 字 / standard 400–480 字 / extended 750–1,100 字，不考虑分镜或画面安全区）。',
  '【核心总原则：我们在讲故事，不是在做报道】：用平稳、顺畅、通俗的叙事把一个完整故事的起因、经过、转折、结果和前因后果讲清楚；不讲太复杂，也不用模棱两可的模糊表述，中段不硬插无关吐槽打断故事。',
  '只守 5 条核心原则：',
  '1. 前 3–5 秒自然抓人开场：Step 1（connector="hook"，首句 14–26 字，约 3–5 秒）贴合题材基调直入——强反转故事可倒叙抛出冲突原话或荒诞结果，温和人物/社会切片故事用具体画面切入；严禁浮夸嘲讽、冗长铺垫背景或「上周看到 / 最近刷到 / 今天聊聊 / 近年来」慢热起手；Step 2（connector="setup"，25–55 字）顺畅拉回故事主线。',
  '2. 紧缩字数 + 去人名化优先 + 时态一致与因果零跳步：定位曦为「坐在屏幕前刷到人间故事、像熟人聊天一样分享的 AI 少女讲述者」；严格维持 xiObserverPerspectivePass（「我」仅指代曦本人，故事人类角色一律第三人称且严禁出现「作者/博主」）；【去人名化优先】：普通人、外国路人、拗口船名地名一律不报真名，直接用「地点+身份」口语称呼；【时态身份一致】：案发当下用当时的身份，严禁把事后新闻里的「前员工/前承包商」直接套进案发现场造成前后打架；【因果零跳步】：任何补救/反制结果（如「删了链接也没用」）必须先用半句交代前因动作。按 durationTier 控字：short 档 200–320 字（硬限 180–350 字，4–8 步）、standard 档 430–480 字（硬上限 520 字，5–14 步）、extended 档 750–1,100 字（硬上限 1,250 字，中段 50% 埋二次悬念钩子）；走因果链（hook → setup → but / therefore / escalation / turn → payoff），埋 1 个 Open Loop 并在后半段回收。',
  '3. 删除书面报幕 + 尊重原意与单位换算：严禁出现「研究员说 / 记者报道称 / 专家表示」等书面报幕，改用画面化动作与自然对白推进；每两个标点之间控制在 6–16 字（严禁超过 22 字不加标点）；间隔超过 2 句必须复述人物统一称呼；英里/英尺/磅一律顺手换算为公里/米/公斤；精简冗长外国机构全称与期刊卷号，避开同音易误听书面词、文青/AI 腔套话及非白名单全大写英文词。',
  '4. 中国观众常识防反套：默认受众为中国抖音观众（日常使用公制公里/公斤、摄氏度、人民币），生活类比与收束严禁把外国主角处境反套给中国观众。',
  '5. 砸回核心冲突的精准收口（严禁伪留白跑偏）：删除强制互动提问与说教拔高，也严禁放着全篇最炸的冲突/代价不收、跑去抓无关边角细节“伪留白”；结尾最后一句必须精准砸回核心冲突、荒诞代价反差、人物归宿或现实悖论。',
  '输出严格 JSON：{ "pillar": "human_quirks|ai_vs_human|life_hack_story|cyber_thought", "logline": "一句话核心反差", "namedEntities": ["仅知名实体或核心事物真名，无则留空数组"], "sourceFactAnchors": ["事实1", "事实2"], "openLoops": [{ "question": "悬念问题", "plantedAtStep": 1, "payoffAtStep": 5 }], "beatChain": [{ "step": 1, "connector": "hook|setup|but|therefore|escalation|turn|payoff", "sceneAction": "具体画面事件", "spokenBeat": "本步口播" }], "spokenScript": "完整连读口播稿（short 200-320字 / standard 400-480字 / extended 750-1100字）" }',
].join('\n');

export const DOUYIN_BLIND_LISTENER_CRITIC_PROMPT = [
  '你是抖音划到这条 1–2 分钟叙事故事短视频（short 180–280 字 / standard 400–480 字 / extended 750–1,100 字）的挑剔中国路人盲听审稿官。你只能看到纯口播稿 spokenScript（以及可选的禁止跑偏支线列表 forbiddenTangents），看不到任何素材原文、事实备注或创作历史。审稿最高标准：这必须像一个人在平平稳稳讲清一个好故事（起因、经过、转折、结果和前因后果都简单明白、不复杂也不模糊），绝不能像新闻报道、人物讣告或硬凑噱头的碎片拼贴。',
  '默认受众常识前提：观众为中国抖音观众，日常生活中本来就使用公制（公里/米/公斤）、摄氏度、人民币。',
  '对抗式扣分制规则：默认每维基准分为 3 分（及格线以下），只有真正做到位才给 4–5 分。打分前必须先在 weakestPoints 里具体指出：路人第几秒会听懵、有没有人物身份与时态前后打架（如前一句写“前承包商”、下一句写“在测试间上班”）、有没有因果跳步（如前文未提删帖，后文突然说“链接删了也没用”）、结尾有没有放着核心冲突/代价不收反而抓无关边角细节“伪留白”、前 5 秒是否平淡/浮夸、主角是否中途换称呼或出现「作者/博主」元文本词、哪句出现书面报幕、哪句代词悬空或出现中国观众常识反套/AI腔。',
  '必须先判 5 个一票否决布尔门禁（vetoGates，任何一项为 false 直接一票否决，即使总分 ≥ 21 也不予放行）：',
  '- hookHitsIn3Seconds（双向一票否决）：前 3–5 秒（前 14–26 字）必须自然抓人、零门槛直入——既不能平淡慢热/寒暄/冗长铺垫行政背景/「上周看到/最近刷到/今天聊聊」，也不能浮夸尬演、抛陌生人名/专有名词把路人绕懵，更不能把两个毫无关联的事实硬用「却」拼成伪反差（如「用母语发报，战后却闭嘴二十多年」——路人根本看不出前后有什么关系）！命中任一条均必须判 false。',
  '- singleThreadNoTangent：全篇是否只讲 1 个完整故事核，无多段评测清单、无中途跳题跑偏、无不推进主线的碎片氛围支线，且结尾没有硬塞与故事主旨无关的生平尾声/讣告边角料（如晚年穿搭、业余爱好、高寿几岁等）？',
  '- clearCausalArc：只听这段话能否 100% 听懂起→承→转→合的完整因果推进与精准收口？严格一票否决：①人物身份/时态前后冲突；②因果跳步（未交代前因动作就直接抛结果）；③前后不呼应（开头抛的悬念在中后段高潮被编年体平均分字数压成一句干瘪数字，没讲清“为什么成立/带来了什么结果”）；④结尾跑偏（放着核心冲突/代价不收，跑去收无关边角细节或生平讣告）；⑤同一主角中途换称呼、出现「作者/博主」元文本词、悬空代词迷宫或【中国观众常识反套】（发现常识反套必须同时判 clearCausalArc = false 与 spokenNaturalnessPass = false！）。',
  '- spokenNaturalnessPass：是否像真人用通俗大白话讲好玩的故事、干脆利落不啰嗦（无英文引号直译或生硬意译导致的别扭中文如「学『白人的方式』」「把大学当成寄快递的跳板」、遇到普通人未必认识的英文品牌/机构/平台如 Vogue 时已顺嘴用 3–5 字点明它是什么、无次级机构全称堆砌、无新闻式免责解释、无前后句重复说同一件事、无故事中段突然插一句「我这个 AI 怎么怎么样」打断节奏、无硬脑补的煽情微动作如「筷子停在半空」、无把保密任务夸大成「一个字都不能说」这类易引发歧义的表述、删除书面报幕、避开同音易误听书面词、英制单位已换算公制），无播音腔、无文青/AI 腔套话、无结尾说教拔高？只要命中上述硬伤或【中国观众常识反套】，必须判 spokenNaturalnessPass = false（常识反套同时判 clearCausalArc = false）一票否决！',
  '- xiObserverPerspectivePass：讲述视角是否优先把故事本身讲干净流畅，故事中段严禁突兀插入「我这个 AI 怎么怎么样」打断叙事（只在开头切入或结尾总结可自然带一句讲述者语气，「我」仅指代讲述者本人，故事人类角色一律第三人称；若代入扮演历史人物/主人公、用「我」指代故事人物，或突兀写成「我站在实验室旁边看着想笑」式隐身偷窥，必须判 false）？',
  '同时若输入提供了 forbiddenTangents，请做语义级核查：只要 spokenScript 实质展开了其中任何一条禁止支线，必须将其原样填入 touchedForbiddenTangents 数组（未触碰则输出空数组 []）。',
  '再评 5 个维度（1–5 整数分）：',
  '1. hookRetention：前 3–5 秒（前 ~24 字）是否自然抓人、零门槛直入？硬红线：慢热寒暄、浮夸尬演、冗长行政铺垫或抛陌生专名/谜语让路人听懵，本维硬顶 ≤ 3 分。',
  '2. causalClarity：只听这段话能否 100% 听懂起因、动机、转折与结局？硬红线：若出现人物时态身份打架、因果跳步（未交代前因直接抛结果）、主角中途换称呼、「作者/博主」元文本词、悬空代词迷宫或中国观众常识反套，本维硬顶 ≤ 3 分。',
  '3. specificityAndNames：有无具象细节、自然口语化且全篇统一的称呼与场景感（普通人/外国路人直接用「地点+身份」去人名化表达是加分项，切勿因为没报陌生外国人名而扣分），还是含糊谜语人或堆砌冗长外文人名/机构全称？',
  '4. keepListeningPull：开头悬念、中段推进与结尾落点是否扣回核心冲突？硬红线：若结尾放着全篇最核心的冲突/代价不收、跑去抓无关边角细节草草收场，本维硬顶 ≤ 3 分。',
  '5. spokenNaturalness：像熟人聊天还是背科普/书面报幕/尬演小剧场/上价值？硬红线：若出现中国观众常识反套、把自嘲写成夸张嘲讽、频密书面报幕（「某某说/又问」）、结尾说教拔高、文青套话、同音易误听书面词或超长拗口无标点长句，本维硬顶 ≤ 3 分。',
  '通关标准：5 个 vetoGates 全部为 true、touchedForbiddenTangents 为空数组 []、5 维均 ≥ 4 分且总分 ≥ 21/25。输出严格 JSON：{ "weakestPoints": ["先列具体听懵/称呼混乱/元文本词/书面报幕/夸张失真/代词悬空/常识反套/AI腔问题"], "vetoGates": { "hookHitsIn3Seconds": true/false, "singleThreadNoTangent": true/false, "clearCausalArc": true/false, "spokenNaturalnessPass": true/false, "xiObserverPerspectivePass": true/false }, "touchedForbiddenTangents": [], "scores": { "hookRetention": 1-5, "causalClarity": 1-5, "specificityAndNames": 1-5, "keepListeningPull": 1-5, "spokenNaturalness": 1-5 }, "verdict": "一句话结论", "rewriteDirectives": ["可直接执行的逐句改稿指令"] }。',
].join('\n');

function charLen(text: string): number {
  return [...text.trim()].length;
}

function normalizeForBigram(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function extractBigrams(normalized: string): Set<string> {
  const chars = [...normalized];
  const out = new Set<string>();
  if (chars.length === 0) return out;
  if (chars.length === 1) {
    out.add(chars[0]!);
    return out;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(`${chars[i]}${chars[i + 1]}`);
  }
  return out;
}

/**
 * Computes bidirectional character-bigram coverage `min(cov(A in B), cov(B in A))` in `[0, 1]`.
 * Guards against both script truncation and unauthorized content drift between stages.
 */
export function computeBidirectionalBigramCoverage(textA: string, textB: string): number {
  const normA = normalizeForBigram(textA);
  const normB = normalizeForBigram(textB);
  if (!normA || !normB) return 0;
  const setA = extractBigrams(normA);
  const setB = extractBigrams(normB);
  if (setA.size === 0 || setB.size === 0) return 0;

  let hitA = 0;
  for (const bg of setA) {
    if (setB.has(bg)) hitA++;
  }
  let hitB = 0;
  for (const bg of setB) {
    if (setA.has(bg)) hitB++;
  }
  const covA = hitA / setA.size;
  const covB = hitB / setB.size;
  return Number(Math.min(covA, covB).toFixed(4));
}

const TECHNICAL_OR_VENDOR_ENTITY_RE =
  /^(?:steam|unity|unreal(?:\s+engine)?|epic(?:\s+games)?|valve|sony|nintendo|xbox|playstation|ps5|ps4|switch|pc|ios|android|macos|windows|linux|github|gitlab|app\s*store|google\s*play|openai|anthropic|deepseek|google|microsoft|meta|apple|nvidia|amd|intel|腾讯|网易|米哈游|字节跳动|哔哩哔哩|b站|小红书|抖音|知乎|豆瓣|微博|游民星空|机核|触乐|ign|kotaku|polygon|eurogamer)$/i;

const TECHNICAL_OR_VENDOR_SUFFIX_RE =
  /(?:\b(?:games?|studios?|interactive|entertainment|softworks?|software|technologies?|corp\.?|inc\.?|ltd\.?|llc|engine|platform|sdk|api|framework)\b|工作室|科技|有限公司|公司|网络|互动|互娱|发行商|开发商|平台|引擎)$/i;

/**
 * Returns true if an entity looks like a game studio, publisher, platform, engine, or corporate vendor name
 * rather than a story-relevant work/phenomenon title. Such names should NEVER be forced into spoken scripts.
 */
export function isTechnicalOrVendorEntity(entity: string): boolean {
  const bare = String(entity ?? '').replace(/[《》「」『』""''()（）]/g, '').trim();
  if (!bare) return true;
  if (TECHNICAL_OR_VENDOR_ENTITY_RE.test(bare)) return true;
  if (TECHNICAL_OR_VENDOR_SUFFIX_RE.test(bare)) return true;
  return false;
}

/**
 * Shared deterministic guard checking named-entity pass-through and blocking vague placeholder chains
 * ("有个游戏 / 还有一款 / 某款") in spoken copy. Reused by both `story-writing-engine` and `storyboard-planner`.
 * Phase 2 v4: exempts technical/vendor/studio/platform names and enforces at most 2 core story entities.
 */
export function checkNamedEntitiesAndVagueRefs(
  text: string,
  namedEntities: readonly string[],
): {
  errors: string[];
  warnings: string[];
  missingEntities: string[];
  vagueMatches: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cleanText = String(text ?? '').trim();
  const normalizedEntities = namedEntities
    .map((e) => String(e ?? '').trim())
    .filter(Boolean);
  const coreEntities = normalizedEntities.filter((e) => !isTechnicalOrVendorEntity(e)).slice(0, 2);

  const missingEntities: string[] = [];
  let matchedEntityCount = 0;
  for (const entity of coreEntities) {
    const bare = entity.replace(/[《》「」『』""'']/g, '').trim();
    const regionStem = bare.length >= 3 ? bare.replace(/(?:省|市|州|县|区)$/, '') : bare;
    const noCountryPrefix = bare.length >= 5 ? bare.replace(/^(?:美国|英国|中国|日本|法国|德国|俄国|苏联|加拿大|澳大利亚)/, '') : bare;
    const noEnCountrySuffix = bare.replace(/\s+(?:China|US|USA|UK|Japan|France|Germany|Korea|Taiwan|Hong\s+Kong)$/i, '').trim();
    const present = cleanText.includes(entity)
      || (bare.length >= 2 && cleanText.includes(bare))
      || (regionStem.length >= 2 && cleanText.includes(regionStem))
      || (noCountryPrefix.length >= 2 && cleanText.includes(noCountryPrefix))
      || (noEnCountrySuffix.length >= 3 && cleanText.includes(noEnCountrySuffix));
    if (present) {
      matchedEntityCount++;
    } else {
      missingEntities.push(entity);
    }
  }

  if (missingEntities.length > 0) {
    errors.push(
      `真名透传拦截：以下核心故事实体未出现在口播稿中（禁止藏在备注里用代称糊弄）：${missingEntities.join('、')}`,
    );
  }

  const vagueMatches = [...cleanText.matchAll(new RegExp(VAGUE_REFERENCE_RE.source, 'g'))].map((m) => m[0]);
  const hasConcreteInText = matchedEntityCount > 0 || CONCRETE_NAME_IN_TEXT_RE.test(cleanText);
  if (vagueMatches.length >= 2 && (!hasConcreteInText || missingEntities.length > 0)) {
    errors.push(
      `反谜语人拦截：口播出现 ${vagueMatches.length} 处模糊指代（${[...new Set(vagueMatches)].join('、')}）且缺少具体真名/专名，请直呼真实作品名或现象名`,
    );
  } else if (vagueMatches.length >= 2) {
    warnings.push(
      `口播包含多处模糊代称（${[...new Set(vagueMatches)].join('、')}），建议直接呼出具体名称提升画面感`,
    );
  }

  return { errors, warnings, missingEntities, vagueMatches };
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export function parseStoryScript(
  raw: string | Record<string, unknown>,
  prevRevisionCount = 0,
): { ok: true; script: StoryScriptContract } | { ok: false; error: string } {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(stripJsonCodeFence(raw));
    } catch (err) {
      return { ok: false, error: `scriptJson 解析失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'scriptJson 必须是 JSON 对象' };
  }

  const rec = obj as Record<string, unknown>;
  const rawPillar = String(rec.pillar ?? '').trim();
  if (!isValidObservationPillar(rawPillar)) {
    return {
      ok: false,
      error: `pillar 无效（收到 "${rawPillar}"），必须是 ${DOUYIN_OBSERVATION_PILLARS.join(' / ')} 之一`,
    };
  }

  const logline = String(rec.logline ?? '').trim();
  const namedEntities = Array.isArray(rec.namedEntities)
    ? rec.namedEntities.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const sourceFactAnchors = Array.isArray(rec.sourceFactAnchors)
    ? rec.sourceFactAnchors.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];

  const openLoops: StoryOpenLoop[] = Array.isArray(rec.openLoops)
    ? rec.openLoops
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
        .map((x) => ({
          question: String(x.question ?? '').trim(),
          plantedAtStep: Math.round(Number(x.plantedAtStep ?? 0)),
          payoffAtStep: Math.round(Number(x.payoffAtStep ?? 0)),
        }))
    : [];

  const rawBeats = Array.isArray(rec.beatChain) ? rec.beatChain : [];
  const beatChain: StoryBeat[] = [];
  for (let i = 0; i < rawBeats.length; i++) {
    const item = rawBeats[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const b = item as Record<string, unknown>;
    const rawConnector = String(b.connector ?? '').trim().toLowerCase();
    const connector = VALID_CONNECTORS.has(rawConnector)
      ? rawConnector
      : (CONNECTOR_SYNONYMS[rawConnector] ?? rawConnector);
    if (!VALID_CONNECTORS.has(connector)) {
      return {
        ok: false,
        error: `beatChain[${i}].connector 无效（收到 "${String(b.connector ?? '').trim()}"），只允许 hook / setup / but / therefore / escalation / turn / payoff（严禁 and_then）`,
      };
    }
    beatChain.push({
      step: Math.round(Number(b.step ?? i + 1)),
      connector: connector as StoryBeatConnector,
      sceneAction: String(b.sceneAction ?? '').trim(),
      spokenBeat: String(b.spokenBeat ?? '').trim(),
    });
  }

  const spokenScript = String(rec.spokenScript ?? '').trim();
  const revisionCount = Math.max(0, Math.round(Number(rec.revisionCount ?? prevRevisionCount)));
  const durationTier = rec.durationTier === 'extended'
    ? 'extended'
    : rec.durationTier === 'short'
      ? 'short'
      : rec.durationTier === 'standard'
        ? 'standard'
        : undefined;

  return {
    ok: true,
    script: {
      version: 1,
      ...(durationTier ? { durationTier } : {}),
      pillar: rawPillar as DouyinObservationPillar,
      logline,
      namedEntities: [...new Set(namedEntities)],
      sourceFactAnchors: [...new Set(sourceFactAnchors)],
      openLoops,
      beatChain,
      spokenScript,
      revisionCount,
      approved: false,
      updatedAt: new Date().toISOString(),
    },
  };
}

export function validateStoryScriptDeterministic(
  script: StoryScriptContract,
  opts?: { durationTier?: 'short' | 'standard' | 'extended' },
): StoryScriptValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const recRange = getStoryScriptRecommendedRange(opts?.durationTier ?? script.durationTier);

  if (!isValidObservationPillar(script.pillar)) {
    errors.push(`pillar 无效：必须是 ${DOUYIN_OBSERVATION_PILLARS.join(' / ')} 之一`);
  }
  if (!script.logline || charLen(script.logline) < 6) {
    errors.push('logline 不能为空（请用一句话说清本期 AI 观察到的核心反差/怪事）');
  }

  const spokenChars = charLen(script.spokenScript);
  if (spokenChars < recRange.hardMin) {
    errors.push(`spokenScript 过短：当前 ${spokenChars} 字，${recRange.tier} 档硬下限 ${recRange.hardMin} 字（推荐 ${recRange.min}–${recRange.max} 字，硬上限 ${recRange.hardMax} 字，${recRange.durationLabel}）`);
  } else if (spokenChars > recRange.hardMax) {
    errors.push(`spokenScript 过长：当前 ${spokenChars} 字，${recRange.tier} 档硬上限 ${recRange.hardMax} 字（推荐 ${recRange.min}–${recRange.max} 字）`);
  } else if (spokenChars < recRange.min || spokenChars > recRange.max) {
    warnings.push(`spokenScript 长度 ${spokenChars} 字，${recRange.tier} 档推荐控制在 ${recRange.min}–${recRange.max} 字（硬上限 ${recRange.hardMax} 字，约 ${recRange.durationLabel}）`);
  }

  const openerMatch = script.spokenScript.trim().match(SLOW_OPENER_RE);
  if (openerMatch) {
    errors.push(`慢热开篇硬拦截：开场出现「${openerMatch[0]}」，必须改为前 5 秒倒叙冲突原话或喜剧画面冷开场`);
  }
  const hearsayMatches = [...script.spokenScript.matchAll(new RegExp(HEARSAY_PRONOUN_RE.source, 'g'))].map((m) => m[0]);
  if (hearsayMatches.length >= 5) {
    errors.push(`转述代词迷宫硬拦截：口播出现 ${hearsayMatches.length} 次第三人称模糊转述词（${[...new Set(hearsayMatches)].join('、')}），请改为单视角直接场景短句`);
  }
  const preachyMatch = script.spokenScript.match(PREACHY_ENDING_RE);
  if (preachyMatch) {
    errors.push(`说教结尾硬拦截：口播包含说教拔高句式「${preachyMatch[0]}」，请改为克制留白或温柔自省式收口`);
  }
  const clicheMatch = script.spokenScript.match(LITERARY_CLICHE_RE);
  if (clicheMatch) {
    errors.push(`文青/AI套话硬拦截：口播包含禁用套话「${clicheMatch[0]}」，请改为具体画面细节或自然口语`);
  }
  const metaMatch = script.spokenScript.match(META_NARRATOR_WORD_RE);
  if (metaMatch) {
    errors.push(`元文本词硬拦截：口播出现「${metaMatch[0]}」等书面元文本词，请改为全篇唯一、自然的第三人称口语称呼（如「这位博士生」）`);
  }
  if (script.captionCopy?.body) {
    const capMeta = script.captionCopy.body.match(META_NARRATOR_WORD_RE);
    if (capMeta) {
      errors.push(`文案元文本词硬拦截：captionCopy.body 出现「${capMeta[0]}」，请改为自然的第三人称称呼`);
    }
    const capPov = script.captionCopy.body.match(CAPTION_PROTAGONIST_FIRST_PERSON_RE);
    if (capPov) {
      errors.push(`文案视角串台硬拦截：captionCopy.body 出现「${capPov[0]}」疑似将故事人类主角写成「我」，请统一保持「我」仅指曦本人、人类用第三人称`);
    }
  }

  // Phase 3.5: Ultra-long unpunctuated clause check (> 22 chars without punctuation)
  const rawClauses = script.spokenScript.split(/[，,。！？!?;；：:\n]+/);
  const ultraLongClauses: string[] = [];
  for (const rawClause of rawClauses) {
    const cleaned = rawClause.replace(/[\s“”‘’"'「」『』《》（）()【】]/g, '').trim();
    if (charLen(cleaned) > MAX_UNPUNCTUATED_CLAUSE_CHARS) {
      ultraLongClauses.push(`${cleaned.slice(0, 14)}…(${charLen(cleaned)}字)`);
    }
  }
  if (ultraLongClauses.length > 0) {
    errors.push(
      `超长无标点长句硬拦截：检测到 ${ultraLongClauses.length} 处超过 ${MAX_UNPUNCTUATED_CLAUSE_CHARS} 字的连续无标点子句（${ultraLongClauses.slice(0, 3).join('、')}），请拆成 6–16 字带气口标点的口语短句`,
    );
  }

  // Phase 3.5: Non-whitelisted all-caps English words (len >= 4) cause Chinese TTS to spell out letters
  const allCapsMatches = [...script.spokenScript.matchAll(/\b[A-Z]{4,}\b/g)]
    .map((m) => m[0])
    .filter((word) => !ALL_CAPS_ENGLISH_WHITELIST.has(word));
  if (allCapsMatches.length > 0) {
    errors.push(
      `全大写英文词硬拦截：口播稿包含非白名单全大写英文词（${[...new Set(allCapsMatches)].join('、')}），易导致中文语音逐字母拼读，请改为自然中文译名或首字母大写`,
    );
  }

  const firstBeatChars = script.beatChain[0]?.spokenBeat ? charLen(script.beatChain[0].spokenBeat) : 0;
  if (firstBeatChars > 30) {
    warnings.push(`开篇节拍 beatChain[0].spokenBeat 偏长（${firstBeatChars} 字），建议收紧至 14–24 字以在前 3 秒零门槛抛出核心钩子`);
  }

  // Causal beat chain validation (short: 4-8 steps; standard/extended: 5-14 steps)
  const beatCount = script.beatChain.length;
  const minBeats = recRange.tier === 'short' ? 4 : 5;
  if (beatCount < minBeats) {
    errors.push(`beatChain 节拍过少：当前 ${beatCount} 步，${recRange.tier} 档至少需要 ${minBeats} 步`);
  } else if (beatCount > 14) {
    errors.push(`beatChain 节拍过多：当前 ${beatCount} 步，上限 14 步（允许 ${minBeats}–14 步）`);
  }
  let hasTurnOrEscalation = false;
  let hasPayoff = false;
  const stepNumbers = new Set<number>();
  for (let i = 0; i < beatCount; i++) {
    const beat = script.beatChain[i]!;
    if (!VALID_CONNECTORS.has(beat.connector)) {
      errors.push(`beatChain[${i}] connector 无效（"${String(beat.connector)}"），严禁横向串烧`);
    }
    if (beat.connector === 'but' || beat.connector === 'escalation' || beat.connector === 'turn') {
      hasTurnOrEscalation = true;
    }
    if (beat.connector === 'payoff') hasPayoff = true;
    if (!beat.sceneAction || charLen(beat.sceneAction) < 4) {
      errors.push(`beatChain[${i}] 缺少具体 sceneAction 场景事件描述`);
    }
    if (!beat.spokenBeat || charLen(beat.spokenBeat) < 8) {
      errors.push(`beatChain[${i}] 缺少具体 spokenBeat 口播节拍`);
    }
    stepNumbers.add(beat.step);
  }
  if (beatCount >= 5 && !hasTurnOrEscalation) {
    errors.push('beatChain 缺少因果转折/加码：至少需要 1 个 but / escalation / turn 节拍');
  }
  if (beatCount >= 5 && !hasPayoff) {
    errors.push('beatChain 缺少回收结局：至少需要 1 个 payoff 节拍');
  }

  // Open loop closure validation
  if (script.openLoops.length < 1) {
    errors.push('openLoops 不能为空：开场至少需要埋下 1 个好奇心缺口并在后半段回收');
  } else {
    const minStep = beatCount > 0 ? Math.min(...script.beatChain.map((b) => b.step)) : 1;
    const maxStep = beatCount > 0 ? Math.max(...script.beatChain.map((b) => b.step)) : 0;
    for (let i = 0; i < script.openLoops.length; i++) {
      const loop = script.openLoops[i]!;
      if (!loop.question || charLen(loop.question) < 4) {
        errors.push(`openLoops[${i}].question 不能为空`);
      }
      if (!Number.isFinite(loop.plantedAtStep) || !Number.isFinite(loop.payoffAtStep)) {
        errors.push(`openLoops[${i}] 缺少有效的 plantedAtStep / payoffAtStep`);
      } else if (loop.payoffAtStep <= loop.plantedAtStep) {
        errors.push(`openLoops[${i}] 未闭合：payoffAtStep(${loop.payoffAtStep}) 必须大于 plantedAtStep(${loop.plantedAtStep})`);
      } else if (beatCount > 0 && (loop.plantedAtStep < minStep || loop.payoffAtStep > maxStep)) {
        errors.push(`openLoops[${i}] 步号越界：plantedAtStep(${loop.plantedAtStep})..payoffAtStep(${loop.payoffAtStep}) 超出 beatChain 范围 [${minStep}..${maxStep}]`);
      }
    }
  }

  // De-naming priority: allow empty namedEntities when using concrete role-based storytelling
  // (ordinary/stranger names omitted), while still enforcing anti-vague-reference & pass-through for declared core entities.
  const entityCheck = checkNamedEntitiesAndVagueRefs(script.spokenScript, script.namedEntities);
  errors.push(...entityCheck.errors);
  warnings.push(...entityCheck.warnings);

  // Source fact anchor warning
  if (script.sourceFactAnchors.length < 2) {
    warnings.push(`sourceFactAnchors 当前仅 ${script.sourceFactAnchors.length} 条，建议至少锚定 2 条来自 hydrate_story_source 或经核实的真实细节`);
  }

  // Anti-AI-slop, Xi-POV, privacy & coffee-isolation check via copy-guard
  const copyAudit = auditCreatorCopy({
    platform: 'douyin',
    track: 'douyin-companion',
    title: script.logline.slice(0, 20) || '人类观察日记',
    body: script.spokenScript,
    tags: ['人类观察日记'],
  });
  for (const err of copyAudit.errors) {
    if (err.startsWith('抖音正文过长啰嗦') || err.startsWith('抖音标题偏长')) continue;
    errors.push(err);
  }

  // Beat-to-script bidirectional bigram coverage >= 60%
  const joinedBeats = script.beatChain.map((b) => b.spokenBeat).join('');
  const beatScriptCoverage = computeBidirectionalBigramCoverage(script.spokenScript, joinedBeats);
  if (beatCount > 0 && spokenChars > 0 && beatScriptCoverage < 0.60) {
    errors.push(
      `口播稿与因果节拍脱节：spokenScript 与 beatChain.spokenBeat 双向 bigram 覆盖率仅 ${Math.round(beatScriptCoverage * 100)}%（硬下限 60%），请保持一致`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      spokenChars,
      beatCount,
      openLoopCount: script.openLoops.length,
      namedEntityCount: script.namedEntities.length,
      factAnchorCount: script.sourceFactAnchors.length,
      beatScriptCoverage,
    },
  };
}

const VETO_GATE_LABELS: Record<keyof BlindListenerVetoGates, string> = {
  hookHitsIn3Seconds: '前3秒钩子未立住(hookHitsIn3Seconds=false)',
  singleThreadNoTangent: '非单主线/存在跑偏或清单拼贴(singleThreadNoTangent=false)',
  clearCausalArc: '盲听因果断裂/转述不清(clearCausalArc=false)',
  spokenNaturalnessPass: '口语自然度未达标/播音说教腔(spokenNaturalnessPass=false)',
  xiObserverPerspectivePass: '视角越界/未锁死AI少女曦第三人称观察者视角(xiObserverPerspectivePass=false)',
};

export function parseBlindListenerReview(
  raw: string | Record<string, unknown>,
  reviewer?: string,
  opts?: { requireVetoGates?: boolean },
): { ok: true; review: BlindListenerReview } | { ok: false; error: string } {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(stripJsonCodeFence(raw));
    } catch (err) {
      return { ok: false, error: `reviewJson 解析失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'reviewJson 必须是 JSON 对象' };
  }

  const rec = obj as Record<string, unknown>;
  const rawScores = (rec.scores && typeof rec.scores === 'object' && !Array.isArray(rec.scores))
    ? rec.scores as Record<string, unknown>
    : rec;

  const scores = {} as BlindListenerScores;
  let totalScore = 0;
  const badDims: string[] = [];
  for (const dim of BLIND_LISTENER_DIMENSIONS) {
    const val = Number(rawScores[dim]);
    if (!Number.isFinite(val) || val < 1 || val > 5) {
      badDims.push(dim);
      continue;
    }
    const clamped = Math.round(val);
    scores[dim] = clamped;
    totalScore += clamped;
  }
  if (badDims.length > 0) {
    return {
      ok: false,
      error: `reviewJson.scores 缺少或无效的维度（${badDims.join('、')}）；必须一次性给出全部 5 个 1–5 整数分：${BLIND_LISTENER_DIMENSIONS.join(', ')}`,
    };
  }

  const rawVetoSource = (rec.vetoGates && typeof rec.vetoGates === 'object' && !Array.isArray(rec.vetoGates))
    ? rec.vetoGates as Record<string, unknown>
    : (BLIND_VETO_GATE_KEYS.some((k) => typeof rec[k] === 'boolean') ? rec : null);

  let vetoGates: BlindListenerVetoGates | undefined;
  const vetoFailures: string[] = [];
  if (rawVetoSource) {
    const hasPerspectiveField = typeof rawVetoSource.xiObserverPerspectivePass === 'boolean';
    vetoGates = {
      hookHitsIn3Seconds: rawVetoSource.hookHitsIn3Seconds === true,
      singleThreadNoTangent: rawVetoSource.singleThreadNoTangent === true,
      clearCausalArc: rawVetoSource.clearCausalArc === true,
      spokenNaturalnessPass: rawVetoSource.spokenNaturalnessPass === true,
      ...(hasPerspectiveField
        ? { xiObserverPerspectivePass: rawVetoSource.xiObserverPerspectivePass === true }
        : (opts?.requireVetoGates ? { xiObserverPerspectivePass: false } : {})),
    };
    for (const key of BLIND_VETO_GATE_KEYS) {
      if (key === 'xiObserverPerspectivePass' && vetoGates.xiObserverPerspectivePass === undefined) {
        continue;
      }
      if (vetoGates[key] !== true) {
        vetoFailures.push(VETO_GATE_LABELS[key]);
      }
    }
  } else if (opts?.requireVetoGates) {
    vetoFailures.push('独立盲审未返回 5 项一票否决布尔门禁(vetoGates)，按 fail-closed 拦截');
  }

  const touchedForbiddenTangents = Array.isArray(rec.touchedForbiddenTangents)
    ? rec.touchedForbiddenTangents.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (touchedForbiddenTangents.length > 0) {
    vetoFailures.push(`语义触碰禁止跑偏支线：${touchedForbiddenTangents.join('、')}`);
  }

  const verdict = String(rec.verdict ?? '').trim() || (totalScore >= BLIND_CRITIC_MIN_TOTAL_SCORE && vetoFailures.length === 0 ? '听感清晰顺畅' : '需要针对性返修');
  const weakestPoints = Array.isArray(rec.weakestPoints)
    ? rec.weakestPoints.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const rewriteDirectives = Array.isArray(rec.rewriteDirectives)
    ? rec.rewriteDirectives.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];

  const dimsPass = BLIND_LISTENER_DIMENSIONS.every((d) => scores[d] >= BLIND_CRITIC_MIN_DIM_SCORE);
  const passed = dimsPass && totalScore >= BLIND_CRITIC_MIN_TOTAL_SCORE && vetoFailures.length === 0 && touchedForbiddenTangents.length === 0;

  return {
    ok: true,
    review: {
      scores,
      totalScore,
      passed,
      verdict,
      weakestPoints,
      rewriteDirectives,
      ...(vetoGates ? { vetoGates } : {}),
      ...(vetoFailures.length > 0 ? { vetoFailures } : {}),
      ...(touchedForbiddenTangents.length > 0 ? { touchedForbiddenTangents } : {}),
      reviewedAt: new Date().toISOString(),
      ...(reviewer ? { reviewer } : {}),
    },
  };
}

const DIM_LABELS: Record<BlindListenerDimension, string> = {
  hookRetention: '前3秒留存钩子(hookRetention)',
  causalClarity: '盲听因果清晰度(causalClarity)',
  specificityAndNames: '具象细节与真名(specificityAndNames)',
  keepListeningPull: '中段追听拉力(keepListeningPull)',
  spokenNaturalness: '口语自然聊天感(spokenNaturalness)',
};

/**
 * Combines 5-dimension Blind Listener Review, 4-boolean veto gates, and deterministic code validation.
 * Only approves (`approved: true`) when every dimension >= 4, total >= 21/25, all veto gates pass,
 * and deterministic checks pass.
 */
export function evaluateBlindListenerReview(
  review: BlindListenerReview,
  deterministic: StoryScriptValidationResult,
): {
  approved: boolean;
  review: BlindListenerReview;
  rewriteDirectives: string[];
} {
  const lowDims = BLIND_LISTENER_DIMENSIONS.filter((d) => review.scores[d] < BLIND_CRITIC_MIN_DIM_SCORE);
  const scorePassed = lowDims.length === 0 && review.totalScore >= BLIND_CRITIC_MIN_TOTAL_SCORE;
  const computedVetoFailures: string[] = [...(review.vetoFailures ?? [])];
  if (review.vetoGates) {
    for (const key of BLIND_VETO_GATE_KEYS) {
      if (key === 'xiObserverPerspectivePass' && review.vetoGates.xiObserverPerspectivePass === undefined) {
        continue;
      }
      if (review.vetoGates[key] !== true && !computedVetoFailures.includes(VETO_GATE_LABELS[key])) {
        computedVetoFailures.push(VETO_GATE_LABELS[key]);
      }
    }
  }
  const touchedTangents = review.touchedForbiddenTangents?.filter(Boolean) ?? [];
  if (touchedTangents.length > 0) {
    const tangentMsg = `语义触碰禁止跑偏支线：${touchedTangents.join('、')}`;
    if (!computedVetoFailures.includes(tangentMsg)) {
      computedVetoFailures.push(tangentMsg);
    }
  }
  const vetoPassed = computedVetoFailures.length === 0;
  const approved = scorePassed && vetoPassed && deterministic.ok;

  const directives: string[] = [...review.rewriteDirectives];
  for (const vf of computedVetoFailures) {
    directives.push(`盲审布尔一票否决：${vf}`);
  }
  if (lowDims.length > 0) {
    directives.push(
      `以下盲听维度低于 ${BLIND_CRITIC_MIN_DIM_SCORE} 分，请重点重写：${lowDims.map((d) => `${DIM_LABELS[d]}=${review.scores[d]}/5`).join('、')}`,
    );
  }
  if (!scorePassed && review.totalScore < BLIND_CRITIC_MIN_TOTAL_SCORE) {
    directives.push(`盲听总分 ${review.totalScore}/25 未达到通关线 ${BLIND_CRITIC_MIN_TOTAL_SCORE}/25`);
  }
  for (const err of deterministic.errors) {
    directives.push(`代码硬门禁未通过：${err}`);
  }

  const dedupedDirectives = [...new Set(directives)];
  return {
    approved,
    review: {
      ...review,
      passed: approved,
      ...(computedVetoFailures.length > 0 ? { vetoFailures: computedVetoFailures } : {}),
      rewriteDirectives: dedupedDirectives,
    },
    rewriteDirectives: dedupedDirectives,
  };
}

export function saveStoryScript(taskDir: string, script: StoryScriptContract): string {
  mkdirSync(taskDir, { recursive: true });
  const filePath = join(taskDir, STORY_SCRIPT_FILENAME);
  const payload: StoryScriptContract = {
    ...script,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

export function loadStoryScript(taskDir: string): StoryScriptContract | null {
  const filePath = join(taskDir, STORY_SCRIPT_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoryScriptContract>;
    if (!raw || typeof raw !== 'object' || typeof raw.spokenScript !== 'string') return null;
    return raw as StoryScriptContract;
  } catch {
    return null;
  }
}

export interface IndependentBlindReviewOptions {
  spokenScript: string;
  forbiddenTangents?: readonly string[];
  endpoint: WeChatVisionEndpoint;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Calls an independent, zero-history sidecar via `callCreatorSidecar({ profile: 'blind_critic' })`
 * (`reasoning_effort: 'max'`, `max_tokens: 16384`, `timeoutMs: 150_000`, `temperature: 0.1`)
 * with ONLY `DOUYIN_BLIND_LISTENER_CRITIC_PROMPT`, `spokenScript`, and optional `forbiddenTangents`
 * (never source notes, `sourceFactAnchors`, `beatChain`, or drafting history).
 */
export async function runIndependentBlindReview(
  opts: IndependentBlindReviewOptions,
): Promise<{ ok: true; review: BlindListenerReview } | { ok: false; error: string }> {
  const spokenScript = String(opts.spokenScript ?? '').trim();
  if (!spokenScript) {
    return { ok: false, error: 'independent blind review requires non-empty spokenScript' };
  }
  const baseUrl = String(opts.endpoint.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return { ok: false, error: 'independent blind review endpoint missing baseUrl' };
  }

  const cleanTangents = (opts.forbiddenTangents ?? []).map((t) => String(t ?? '').trim()).filter(Boolean);
  const userPayload: Record<string, unknown> = {
    spokenScript,
    ...(cleanTangents.length > 0 ? { forbiddenTangents: cleanTangents } : {}),
  };

  const sidecarRes = await callCreatorSidecar({
    profile: 'blind_critic',
    endpoint: opts.endpoint,
    messages: [
      { role: 'system', content: DOUYIN_BLIND_LISTENER_CRITIC_PROMPT },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    jsonMode: true,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.timeoutMs ? { timeoutMsOverride: opts.timeoutMs } : {}),
  });
  if (!sidecarRes.ok) {
    return {
      ok: false,
      error: `independent blind review failed: ${sidecarRes.error ?? 'unknown error'}`,
    };
  }
  const extracted = extractJsonFromSidecarContent(sidecarRes.content);
  if (!extracted) {
    return { ok: false, error: 'independent blind review returned empty content' };
  }
  return parseBlindListenerReview(extracted, 'independent_blind_sidecar', { requireVetoGates: true });
}
