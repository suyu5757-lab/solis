/**
 * Douyin Editorial Curator Sidecar (`editorial-curator.ts`, Phase 1 v4 Upgrade):
 * - Enforces single-article isolation and zero truncation (full untruncated article body sent to LLM).
 * - Uses unified `callCreatorSidecar('editorial_curator')` (`reasoning_effort: 'max'`, `max_tokens: 16384`,
 *   `timeoutMs: 120_000`, zero `'low'`).
 * - Evaluates with 6 strict boolean veto gates + `completenessAudit` deterministic reject:
 *   1. `hasSingleClearStory`
 *   2. `notReviewOrEncyclopedia`
 *   3. `hasVisualNarrativeArc`
 *   4. `fitsXiVoice`
 *   5. `hasCompleteSourceStory`
 *   6. `hasClearCausalMechanism`
 * - Distills approved single-thread stories into `<taskDir>/story_brief.json` (`CuratedStoryBrief`)
 *   with `allowedFacts` (5-8), `causalMechanism`, `keySceneMoments` (3-5), `originMeta`, and
 *   `narratorPerspectiveNote`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WeChatVisionEndpoint } from '../../../wechat/vision.ts';
import {
  classifyDouyinObservationPillar,
  isBlockedDouyinSourceUrl,
  isNonStoryGenreTopic,
  type StorySourcePack,
} from '../../../../growth/douyin-topic-bridge.ts';
import { checkArticleLengthAndCompleteness } from '../../../../growth/web-discovery.ts';
import { DOUYIN_OBSERVATION_PILLARS, type DouyinObservationPillar } from '../../shared/world-base.ts';
import { callCreatorSidecar, extractJsonFromSidecarContent } from '../../shared/sidecar-llm.ts';

export const STORY_BRIEF_FILENAME = 'story_brief.json';
export const CURATED_BRIEF_SHORT_MIN_FACTS = 4;
export const CURATED_BRIEF_MIN_FACTS = 6;
export const CURATED_BRIEF_MAX_FACTS = 12;
export const CURATED_BRIEF_SHORT_MIN_SCENES = 3;
export const CURATED_BRIEF_MIN_SCENES = 5;
export const CURATED_BRIEF_MAX_SCENES = 8;

const MULTI_TOPIC_COLLAGE_RE = /(?:还有一款|另外一款|盘点\s*\d+\s*款|推荐\s*\d+\s*个|Top\s*\d+|本周汇总|周报汇总|合集推荐|多款游戏|多款工具)/i;

export interface EditorialCuratorGate {
  hasSingleClearStory: boolean;
  notReviewOrEncyclopedia: boolean;
  hasVisualNarrativeArc: boolean;
  fitsXiVoice: boolean;
  hasCompleteSourceStory?: boolean;
  hasClearCausalMechanism?: boolean;
}

export interface EditorialCompletenessAudit {
  sourceSeemsComplete: boolean;
  missingEndingOrPaywalled: boolean;
  needsGuessingToFinish: boolean;
}

export interface CuratedStoryOriginMeta {
  era: 'ancient' | 'modern';
  region: 'china' | 'global';
  sourceLanguage: 'zh' | 'en';
}

export interface CuratedStoryFourBeatArc {
  setup: string;
  development: string;
  turn: string;
  resolution: string;
}

export type StoryDurationTier = 'short' | 'standard' | 'extended';
export type StoryArchetype = 'absurd_event' | 'eccentric_person' | 'extreme_action' | 'social_slice';

export const VALID_STORY_ARCHETYPES: ReadonlySet<string> = new Set<StoryArchetype>([
  'absurd_event',
  'eccentric_person',
  'extreme_action',
  'social_slice',
]);

export interface CuratedStoryBrief {
  version: 1 | 2;
  durationTier?: StoryDurationTier;
  storyArchetype?: StoryArchetype;
  coreStoryOneLine: string;
  threeSecondHookSeed: string;
  protagonistAndConflict: string;
  causalMechanism?: string;
  fourBeatArc: CuratedStoryFourBeatArc;
  allowedFacts: string[];
  keySceneMoments?: string[];
  forbiddenTangents: string[];
  originMeta?: CuratedStoryOriginMeta;
  narratorPerspectiveNote?: string;
  completenessAudit?: EditorialCompletenessAudit;
  pillar: DouyinObservationPillar;
  sourceNodeIds: string[];
  sourceUrls: string[];
  gate: EditorialCuratorGate;
  curatedBy: 'editorial_curator_sidecar' | 'manual_curated_brief';
  curatedAt: string;
}

export type EditorialCuratorResult =
  | {
      ok: true;
      verdict: 'APPROVED';
      gate: EditorialCuratorGate;
      completenessAudit: EditorialCompletenessAudit;
      brief: CuratedStoryBrief;
      briefPath?: string;
    }
  | {
      ok: false;
      verdict: 'NO_STORY_WORTHY_CANDIDATE';
      gate: EditorialCuratorGate;
      completenessAudit?: EditorialCompletenessAudit;
      reasons: string[];
    };

export interface EditorialCuratorCandidateInput {
  nodeId?: string;
  topic: string;
  summary: string;
  /** Full untruncated article body (preferred over `excerpt`; never sliced). */
  fullText?: string;
  excerpt?: string;
  sourceUrl?: string;
  sourceName?: string;
  language?: 'zh' | 'en';
  eraScope?: 'ancient' | 'modern';
  regionScope?: 'china' | 'global';
  keyFacts?: string[];
  visualDetails?: string[];
  fromStoryPool?: boolean;
}

export const DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT = [
  '你是《人类观察日记》抖音 1–2 分钟叙事短视频（short 180–280 字 / standard 400–480 字、硬上限 520 字 / extended 750–1,100 字）的「总编审稿官（Editorial Curator）」。',
  '【核心总原则：我们在讲故事，不是在做新闻报道】：我们的目标是用平稳、通俗、不复杂也不模糊的叙事，把【一个完整故事】的起因、经过、转折、结果和前因后果讲清楚。每次只审【单篇完整原文】，剥离新闻报道腔、讣告琐事、纯科普与复杂支线，筛掉残文/没结局/散文流水账，把合格素材提纯为一份起承转合清晰、因果干净的《单主线故事立项简报》（story_brief.json）。',
  '',
  '【第一步：原文完整性与肉量硬审计（completenessAudit）】',
  '先判断收到的原文是否完整闭环，并剥离原文里的科普背景、凑字数旧案与学者泛评后评估主线干货：',
  '- sourceSeemsComplete：原文是否有完整起因、经过与结局/落点？',
  '- missingEndingOrPaywalled：原文是否疑似付费墙截断、半截残文、或缺少结局？',
  '- needsGuessingToFinish：如果要讲完这个故事，是否需要脑补原文里没写的关键结果或转折？',
  '铁律：只要 sourceSeemsComplete=false 或 missingEndingOrPaywalled=true 或 needsGuessingToFinish=true，或砍掉凑字数科普后核心事件连 180 字都撑不住，必须直接拒稿 verdict="NO_STORY_WORTHY_CANDIDATE"，严禁脑补补全！',
  '',
  '【第二步：6 项布尔硬门禁（任意一项为 false 必须直接拒稿）】',
  '1. hasSingleClearStory：是否只围绕【1 个】有明确事件推进、荒诞反差或社会切片核心展开？多主题拼盘、合集盘点、散装科普知识点，或缺乏冲突的个人散文流水账必须判为 false！',
  '2. notReviewOrEncyclopedia：是否明显【不是】纯科普/百科词条、政论通稿、游戏/硬件评测、新品发布公告、工具榜单、更新日志、技术教程或论文综述？',
  '3. hasVisualNarrativeArc：能否浓缩进 3–5 个核心推进场景，拍出「起（setup）→ 承（development）→ 转（turn）→ 合（resolution）」四个有具象画面动作与情绪递进的阶段（砍掉无关履历、行政流程、专家泛评与凑字旧案）？',
  '4. fitsXiVoice：是否契合《人类观察日记》古今中外真实人间奇事的视角（human_quirks / ai_vs_human / life_hack_story / cyber_thought），能以熟人聊天口吻讲得自然抓人、不浮夸也不说教？',
  '5. hasCompleteSourceStory：原文是否完整提供故事的起承转合和明确结局，不需要任何外部脑补？',
  '6. hasClearCausalMechanism：故事里为什么会发生反转/反差/心理触动，原文是否给出了清晰的人物动机、因果逻辑或荒诞细节？',
  '',
  '【第三步：通过后先判原型、定档位，再输出严格 JSON 简报（严禁编造细节，严禁污染下游盲源编剧）】',
  '- storyArchetype（4 选 1，决定叙事打法）：',
  '  · "absurd_event"（荒诞事件/反转局）：奇葩开局或离谱规则 → 意外加码/翻车 → 意想不到的结局。',
  '  · "eccentric_person"（怪人/极致执念）：反常行为定格画面 → 为什么偏要这么干 → 坚持到底后的反差结局。',
  '  · "extreme_action"（绝境/极限行动）：常规路子彻底走不通的死局 → 疯子般的土办法 → 一步步硬扛的具象细节 → 生死落定。',
  '  · "social_slice"（当代现象/人性切片）：严禁宏观新闻腔！挑最具体荒诞的切口进场 → 拆解反差细节 → 现实悖论或沉默细节收口。',
  '- durationTier（按真实转折轮数选档，宁短勿水，绝不为凑字数把简单奇闻拉长）：',
  '  · "short"（180–280 字，40–65 秒）：只有 1 次核心转折/翻车的快节奏奇闻（如偷轮子挂二手被同事刷到抓获）或无单一主角的社会切片（如纸质霸总短剧）。讲完核心事就收，绝不注水！',
  '  · "standard"（430–480 字、硬上限 520 字，1.5–2.5 分钟）：必须具备至少 2–3 轮递进反转或跨年多阶段推进的扎实单主线故事（如十年生娃大赛、牛津街举牌25年、全村扛艇翻山救18人）。',
  '  · "extended"（750–1,100 字，2.5–3.5 分钟）：仅限跨时代/多条时间线/多轮大反转的厚重长线故事，中段 50% 处埋 1 个二次悬念钩子。',
  '- 【去非核心专名 + 砍免责解释 + 时态一致 + 单位公制化】：',
  '  1. 普通人、外国陌生路人、拗口船名/小镇名以及次级机构全称（如「休斯敦约翰逊航天中心」直接简化为「NASA 测试间」）【一律不保留】！直接用「地点+身份」自然口语称呼，只在观众一听就懂的名人（如罗丹、撒切尔夫人）或顶级机构/事物名（如 NASA、ChatGPT、珍珠港）上保留真名。',
  '  2. 砍掉所有不推进冲突的新闻式免责解释与边角细节（如「不是最终飞天硬件只是测试件」「具体宣判日期」「轮轴上少了一只」），更要彻底砍掉与核心主旨无关的生平尾声与讣告边角料（如晚年穿搭、唱什么歌、业余爱好、高寿几岁、身后追悼等），绝不放进 allowedFacts 或 resolution，只留推动因果和制造反差的硬骨头。',
  '  3. 描述故事发生时的主角身份必须与案发时间线一致（例如原文事后新闻标题写「前承包商」，但故事里是在职偷东西，简报里必须写清「在 NASA 测试间干活的 28 岁外包员工」），避免下游编剧写出前后矛盾；英里/英尺/磅等英制单位一律换算为公里/米/公斤。',
  '  4. 整份简报严禁出现「作者 / 博主 / 原文 / 题主 / 原作者」等元文本词，也严禁保留原文第一人称「我」指代人类主角！同一主角全篇锁死【唯一、自然的第三人称口语称呼】，严禁中途换称呼。',
  '  5. 尊重原意、不扭曲自嘲：若原文是当事人克制自嘲或内心独白，如实保留体感，严禁改成居高临下的夸张嘲讽。',
  '- coreStoryOneLine：一句话说清本期唯一核心故事反差或情感落点（<= 50 字）。',
  '- threeSecondHookSeed：前 3–5 秒自然抓人的零门槛切口（14–26 字，前后两半必须自带路人 1 秒看懂的直接因果或真反差，严禁把两个毫无关联的事实硬用「却」拼成伪反差，严禁「我被…」「作者」「最近看到/今天聊聊/近年来」）。',
  '- protagonistAndConflict：唯一口语称呼（去陌生人名）+ 人物动机 + 核心冲突（<= 90 字）。',
  '- causalMechanism：用 2–3 句话讲透反转或情绪触动背后的因果逻辑（<= 140 字）。',
  '- fourBeatArc：{ "setup": "起（简洁背景与人物动机）", "development": "承（核心互动与反差升级）", "turn": "转（关键转折或点破瞬间）", "resolution": "合（明确结局与克制余味）" }。',
  '- allowedFacts：short 档 4–8 条 / standard 与 extended 档 6–12 条来自原文的真实硬事实（精准数字、年份、动作、原话；按主线重要性排序，已去陌生人名并译为自然中文）。',
  '- keySceneMoments：short 档 3–6 条 / standard 与 extended 档 5–8 条可直接画成 2D 故事插画的具象画面瞬间（紧扣主线动作与转折）。',
  '- forbiddenTangents：1–4 条必须砍掉的支线/凑字科普/无关旧案/学者泛评/早年履历。',
  '- originMeta：{ "era": "ancient|modern", "region": "china|global", "sourceLanguage": "zh|en" }。',
  '- narratorPerspectiveNote：说明讲述者「曦」应以熟人讲奇事的口吻切入，定准基调（幽默/紧张/温情/荒诞），不端着说教。',
  '- pillar：human_quirks | ai_vs_human | life_hack_story | cyber_thought。',
  '',
  '输出严格 JSON：',
  '{ "verdict": "APPROVED|NO_STORY_WORTHY_CANDIDATE", "completenessAudit": { "sourceSeemsComplete": true/false, "missingEndingOrPaywalled": true/false, "needsGuessingToFinish": true/false }, "gate": { "hasSingleClearStory": true/false, "notReviewOrEncyclopedia": true/false, "hasVisualNarrativeArc": true/false, "fitsXiVoice": true/false, "hasCompleteSourceStory": true/false, "hasClearCausalMechanism": true/false }, "reasons": ["拒绝原因（仅拒绝时必填）"], "brief": { "storyArchetype": "absurd_event|eccentric_person|extreme_action|social_slice", "durationTier": "short|standard|extended", "coreStoryOneLine": "...", "threeSecondHookSeed": "...", "protagonistAndConflict": "...", "causalMechanism": "...", "fourBeatArc": { "setup": "...", "development": "...", "turn": "...", "resolution": "..." }, "allowedFacts": ["事实1", "事实2", "事实3", "事实4"], "keySceneMoments": ["画面1", "画面2", "画面3"], "forbiddenTangents": ["必须砍掉的支线1"], "originMeta": { "era": "modern", "region": "global", "sourceLanguage": "en" }, "narratorPerspectiveNote": "...", "pillar": "human_quirks" } }',
].join('\n');

function isValidObservationPillar(val: string): val is DouyinObservationPillar {
  return (DOUYIN_OBSERVATION_PILLARS as readonly string[]).includes(val);
}

function emptyFailGate(): EditorialCuratorGate {
  return {
    hasSingleClearStory: false,
    notReviewOrEncyclopedia: false,
    hasVisualNarrativeArc: false,
    fitsXiVoice: false,
    hasCompleteSourceStory: false,
    hasClearCausalMechanism: false,
  };
}

export function normalizeCandidatesFromSourcePack(pack: StorySourcePack): EditorialCuratorCandidateInput[] {
  return (pack.items ?? []).map((it) => ({
    nodeId: it.nodeId,
    topic: it.topic,
    summary: it.summary,
    excerpt: it.excerpt,
    ...(it.sourceUrl ? { sourceUrl: it.sourceUrl } : {}),
    sourceName: it.sourceName,
    keyFacts: it.keyFacts,
    visualDetails: it.visualDetails,
  }));
}

/**
 * Deterministic pre-filter before calling the Editorial Curator LLM sidecar.
 * Catches Filter 4 URL blacklists, Filter 5 non-story genres, multi-topic collages,
 * and incomplete/truncated `fullText` articles at zero token cost.
 */
export function runDeterministicCuratorPrecheck(
  candidates: readonly EditorialCuratorCandidateInput[],
): { ok: true; passingCandidates: EditorialCuratorCandidateInput[] } | { ok: false; gate: EditorialCuratorGate; reasons: string[] } {
  if (!candidates.length) {
    return {
      ok: false,
      gate: {
        hasSingleClearStory: false,
        notReviewOrEncyclopedia: true,
        hasVisualNarrativeArc: false,
        fitsXiVoice: false,
        hasCompleteSourceStory: false,
        hasClearCausalMechanism: false,
      },
      reasons: ['no_candidates_provided'],
    };
  }

  const passing: EditorialCuratorCandidateInput[] = [];
  const reasons: string[] = [];
  let hasReviewOrEncyclopedia = false;
  let hasMultiTopicCollage = false;
  let hasIncompleteSource = false;

  for (const cand of candidates) {
    const label = cand.topic.slice(0, 32) || cand.nodeId || 'candidate';
    const urlCheck = isBlockedDouyinSourceUrl(cand.sourceUrl);
    if (urlCheck.blocked) {
      hasReviewOrEncyclopedia = true;
      reasons.push(`${label}: blocked_source_url (${urlCheck.reason})`);
      continue;
    }
    const bodyText = cand.fullText ?? cand.excerpt ?? '';
    const genreCheck = isNonStoryGenreTopic(cand.topic, `${cand.summary} ${bodyText.slice(0, 400)}`);
    if (genreCheck.rejected) {
      hasReviewOrEncyclopedia = true;
      reasons.push(`${label}: non_story_genre (${genreCheck.reason})`);
      continue;
    }
    const collageText = `${cand.topic} ${cand.summary}`;
    if (MULTI_TOPIC_COLLAGE_RE.test(collageText)) {
      hasMultiTopicCollage = true;
      reasons.push(`${label}: multi_topic_collage_detected`);
      continue;
    }
    if (cand.fullText && cand.fullText.trim().length > 0) {
      const lang: 'zh' | 'en' = cand.language ?? (/[\u4e00-\u9fff]/.test(cand.fullText.slice(0, 300)) ? 'zh' : 'en');
      const completeness = checkArticleLengthAndCompleteness(cand.fullText, lang);
      if (!completeness.ok) {
        hasIncompleteSource = true;
        reasons.push(`${label}: source_completeness_failed (${completeness.reason})`);
        continue;
      }
    }
    passing.push(cand);
  }

  if (passing.length === 0) {
    return {
      ok: false,
      gate: {
        hasSingleClearStory: !hasMultiTopicCollage,
        notReviewOrEncyclopedia: !hasReviewOrEncyclopedia,
        hasVisualNarrativeArc: false,
        fitsXiVoice: false,
        hasCompleteSourceStory: !hasIncompleteSource,
        hasClearCausalMechanism: false,
      },
      reasons: reasons.length ? reasons : ['all_candidates_filtered_out'],
    };
  }

  return { ok: true, passingCandidates: passing };
}

export function parseEditorialCuratorResponse(
  raw: string | Record<string, unknown>,
  meta: {
    sourceNodeIds: string[];
    sourceUrls: string[];
    fallbackPillar: DouyinObservationPillar;
    fallbackOriginMeta?: CuratedStoryOriginMeta;
    curatedBy: 'editorial_curator_sidecar' | 'manual_curated_brief';
  },
): EditorialCuratorResult {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const jsonStr = extractJsonFromSidecarContent(raw);
    if (!jsonStr) {
      return {
        ok: false,
        verdict: 'NO_STORY_WORTHY_CANDIDATE',
        gate: emptyFailGate(),
        reasons: ['curator_json_parse_error: empty_or_no_json_object'],
      };
    }
    try {
      obj = JSON.parse(jsonStr);
    } catch (err) {
      return {
        ok: false,
        verdict: 'NO_STORY_WORTHY_CANDIDATE',
        gate: emptyFailGate(),
        reasons: [`curator_json_parse_error: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return {
      ok: false,
      verdict: 'NO_STORY_WORTHY_CANDIDATE',
      gate: emptyFailGate(),
      reasons: ['curator_response_not_object'],
    };
  }

  const rec = obj as Record<string, unknown>;
  const rawGate = (rec.gate && typeof rec.gate === 'object' && !Array.isArray(rec.gate))
    ? (rec.gate as Record<string, unknown>)
    : rec;

  const rawAudit = (rec.completenessAudit && typeof rec.completenessAudit === 'object' && !Array.isArray(rec.completenessAudit))
    ? (rec.completenessAudit as Record<string, unknown>)
    : null;
  const completenessAudit: EditorialCompletenessAudit = {
    sourceSeemsComplete: rawAudit ? rawAudit.sourceSeemsComplete === true : rawGate.hasCompleteSourceStory === true,
    missingEndingOrPaywalled: rawAudit ? rawAudit.missingEndingOrPaywalled === true : false,
    needsGuessingToFinish: rawAudit ? rawAudit.needsGuessingToFinish === true : false,
  };

  const gate: EditorialCuratorGate = {
    hasSingleClearStory: rawGate.hasSingleClearStory === true,
    notReviewOrEncyclopedia: rawGate.notReviewOrEncyclopedia === true,
    hasVisualNarrativeArc: rawGate.hasVisualNarrativeArc === true,
    fitsXiVoice: rawGate.fitsXiVoice === true,
    hasCompleteSourceStory: rawGate.hasCompleteSourceStory === true,
    hasClearCausalMechanism: rawGate.hasClearCausalMechanism === true,
  };

  const rawVerdict = String(rec.verdict ?? '').trim().toUpperCase();
  const reasons: string[] = Array.isArray(rec.reasons)
    ? rec.reasons.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];

  const completenessFailed = !completenessAudit.sourceSeemsComplete
    || completenessAudit.missingEndingOrPaywalled
    || completenessAudit.needsGuessingToFinish;

  const allGatesPass = gate.hasSingleClearStory
    && gate.notReviewOrEncyclopedia
    && gate.hasVisualNarrativeArc
    && gate.fitsXiVoice
    && gate.hasCompleteSourceStory
    && gate.hasClearCausalMechanism;

  if (rawVerdict === 'NO_STORY_WORTHY_CANDIDATE' || completenessFailed || !allGatesPass) {
    if (!completenessAudit.sourceSeemsComplete) reasons.push('completeness_failed:sourceSeemsComplete=false');
    if (completenessAudit.missingEndingOrPaywalled) reasons.push('completeness_failed:missingEndingOrPaywalled=true');
    if (completenessAudit.needsGuessingToFinish) reasons.push('completeness_failed:needsGuessingToFinish=true');
    if (!gate.hasSingleClearStory) reasons.push('gate_failed:hasSingleClearStory');
    if (!gate.notReviewOrEncyclopedia) reasons.push('gate_failed:notReviewOrEncyclopedia');
    if (!gate.hasVisualNarrativeArc) reasons.push('gate_failed:hasVisualNarrativeArc');
    if (!gate.fitsXiVoice) reasons.push('gate_failed:fitsXiVoice');
    if (!gate.hasCompleteSourceStory) reasons.push('gate_failed:hasCompleteSourceStory');
    if (!gate.hasClearCausalMechanism) reasons.push('gate_failed:hasClearCausalMechanism');
    return {
      ok: false,
      verdict: 'NO_STORY_WORTHY_CANDIDATE',
      gate,
      completenessAudit,
      reasons: [...new Set(reasons.length ? reasons : ['curator_rejected_candidate'])],
    };
  }

  const rawBrief = (rec.brief && typeof rec.brief === 'object' && !Array.isArray(rec.brief))
    ? (rec.brief as Record<string, unknown>)
    : rec;

  const durationTier: StoryDurationTier = rawBrief.durationTier === 'extended'
    ? 'extended'
    : rawBrief.durationTier === 'short'
      ? 'short'
      : 'standard';
  const rawArchetype = String(rawBrief.storyArchetype ?? '').trim();
  const storyArchetype: StoryArchetype | undefined = VALID_STORY_ARCHETYPES.has(rawArchetype)
    ? (rawArchetype as StoryArchetype)
    : undefined;
  const coreStoryOneLine = String(rawBrief.coreStoryOneLine ?? '').trim();
  const threeSecondHookSeed = String(rawBrief.threeSecondHookSeed ?? '').trim();
  const protagonistAndConflict = String(rawBrief.protagonistAndConflict ?? '').trim();
  const causalMechanism = String(rawBrief.causalMechanism ?? '').trim();
  const narratorPerspectiveNote = String(rawBrief.narratorPerspectiveNote ?? '').trim()
    || '以住在电脑里的 AI 少女「曦」的熟人聊天口吻切入，像发现一件人类怪事/奇闻一样分享，不要端着说教。';

  const rawArc = (rawBrief.fourBeatArc && typeof rawBrief.fourBeatArc === 'object' && !Array.isArray(rawBrief.fourBeatArc))
    ? (rawBrief.fourBeatArc as Record<string, unknown>)
    : {};
  const fourBeatArc: CuratedStoryFourBeatArc = {
    setup: String(rawArc.setup ?? '').trim(),
    development: String(rawArc.development ?? '').trim(),
    turn: String(rawArc.turn ?? '').trim(),
    resolution: String(rawArc.resolution ?? '').trim(),
  };

  const allowedFacts = Array.isArray(rawBrief.allowedFacts)
    ? [...new Set(rawBrief.allowedFacts.map((f) => String(f ?? '').trim()).filter(Boolean))].slice(0, CURATED_BRIEF_MAX_FACTS)
    : [];
  const keySceneMoments = Array.isArray(rawBrief.keySceneMoments)
    ? [...new Set(rawBrief.keySceneMoments.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, CURATED_BRIEF_MAX_SCENES)
    : [];
  const forbiddenTangents = Array.isArray(rawBrief.forbiddenTangents)
    ? [...new Set(rawBrief.forbiddenTangents.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 6)
    : [];

  const rawOrigin = (rawBrief.originMeta && typeof rawBrief.originMeta === 'object' && !Array.isArray(rawBrief.originMeta))
    ? (rawBrief.originMeta as Record<string, unknown>)
    : {};
  const fallbackOrigin = meta.fallbackOriginMeta ?? { era: 'modern', region: 'china', sourceLanguage: 'zh' };
  const originMeta: CuratedStoryOriginMeta = {
    era: rawOrigin.era === 'ancient' || rawOrigin.era === 'modern' ? rawOrigin.era : fallbackOrigin.era,
    region: rawOrigin.region === 'china' || rawOrigin.region === 'global' ? rawOrigin.region : fallbackOrigin.region,
    sourceLanguage: rawOrigin.sourceLanguage === 'zh' || rawOrigin.sourceLanguage === 'en'
      ? rawOrigin.sourceLanguage
      : fallbackOrigin.sourceLanguage,
  };

  const rawPillar = String(rawBrief.pillar ?? '').trim();
  const pillar: DouyinObservationPillar = isValidObservationPillar(rawPillar) ? rawPillar : meta.fallbackPillar;

  const missingFields: string[] = [];
  if (coreStoryOneLine.length < 6) missingFields.push('coreStoryOneLine');
  if (threeSecondHookSeed.length < 6) missingFields.push('threeSecondHookSeed');
  if (protagonistAndConflict.length < 6) missingFields.push('protagonistAndConflict');
  if (causalMechanism.length < 6) missingFields.push('causalMechanism');
  if (fourBeatArc.setup.length < 4) missingFields.push('fourBeatArc.setup');
  if (fourBeatArc.development.length < 4) missingFields.push('fourBeatArc.development');
  if (fourBeatArc.turn.length < 4) missingFields.push('fourBeatArc.turn');
  if (fourBeatArc.resolution.length < 4) missingFields.push('fourBeatArc.resolution');
  const minFacts = durationTier === 'short' ? CURATED_BRIEF_SHORT_MIN_FACTS : CURATED_BRIEF_MIN_FACTS;
  const minScenes = durationTier === 'short' ? CURATED_BRIEF_SHORT_MIN_SCENES : CURATED_BRIEF_MIN_SCENES;
  if (allowedFacts.length < minFacts) {
    missingFields.push(`allowedFacts (got ${allowedFacts.length}, need ${minFacts}-${CURATED_BRIEF_MAX_FACTS})`);
  }
  if (keySceneMoments.length < minScenes) {
    missingFields.push(`keySceneMoments (got ${keySceneMoments.length}, need ${minScenes}-${CURATED_BRIEF_MAX_SCENES})`);
  }

  if (missingFields.length > 0) {
    return {
      ok: false,
      verdict: 'NO_STORY_WORTHY_CANDIDATE',
      gate,
      completenessAudit,
      reasons: [`incomplete_curated_brief: missing or too short: ${missingFields.join(', ')}`],
    };
  }

  const brief: CuratedStoryBrief = {
    version: 2,
    durationTier,
    ...(storyArchetype ? { storyArchetype } : {}),
    coreStoryOneLine,
    threeSecondHookSeed,
    protagonistAndConflict,
    causalMechanism,
    fourBeatArc,
    allowedFacts,
    keySceneMoments,
    forbiddenTangents,
    originMeta,
    narratorPerspectiveNote,
    completenessAudit,
    pillar,
    sourceNodeIds: [...new Set(meta.sourceNodeIds.filter(Boolean))],
    sourceUrls: [...new Set(meta.sourceUrls.filter(Boolean))],
    gate,
    curatedBy: meta.curatedBy,
    curatedAt: new Date().toISOString(),
  };

  return {
    ok: true,
    verdict: 'APPROVED',
    gate,
    completenessAudit,
    brief,
  };
}

export interface CurateStoryBriefOptions {
  candidates: readonly EditorialCuratorCandidateInput[];
  endpoint?: WeChatVisionEndpoint | null;
  manualBriefJson?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Runs the full Editorial Curator pipeline on a SINGLE isolated article:
 * 1. Deterministic Filter 4 (URL blacklist) + Filter 5 (non-story genre) + collage + completeness precheck.
 * 2. Unified `callCreatorSidecar('editorial_curator')` (`reasoning_effort: 'max'`, `max_tokens: 16384`,
 *    zero truncation of `fullText`/`excerpt`).
 * 3. Strict 6-boolean gate + `completenessAudit` + `CuratedStoryBrief` schema validation.
 */
export async function curateStoryBrief(opts: CurateStoryBriefOptions): Promise<EditorialCuratorResult> {
  // Single-article isolation: only evaluate the primary candidate per call (rollover happens in handlers.ts).
  const singleCandidateList = opts.candidates.length > 0 ? [opts.candidates[0]!] : [];
  const precheck = runDeterministicCuratorPrecheck(singleCandidateList);
  if (!precheck.ok) {
    return {
      ok: false,
      verdict: 'NO_STORY_WORTHY_CANDIDATE',
      gate: precheck.gate,
      reasons: precheck.reasons,
    };
  }

  const primary = precheck.passingCandidates[0]!;
  const sourceNodeIds = primary.nodeId ? [primary.nodeId] : [];
  const sourceUrls = primary.sourceUrl ? [primary.sourceUrl] : [];
  const fallbackPillar = classifyDouyinObservationPillar({
    topic: primary.topic,
    summary: primary.summary,
    category: 'life',
  });
  const fullArticleText = primary.fullText ?? primary.excerpt ?? '';
  const detectedLang: 'zh' | 'en' = primary.language
    ?? (/[\u4e00-\u9fff]/.test(`${primary.topic} ${fullArticleText.slice(0, 300)}`) ? 'zh' : 'en');
  const fallbackOriginMeta: CuratedStoryOriginMeta = {
    era: primary.eraScope ?? 'modern',
    region: primary.regionScope ?? (detectedLang === 'en' ? 'global' : 'china'),
    sourceLanguage: detectedLang,
  };

  if (opts.endpoint) {
    const baseUrl = String(opts.endpoint.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!baseUrl) {
      return {
        ok: false,
        verdict: 'NO_STORY_WORTHY_CANDIDATE',
        gate: emptyFailGate(),
        reasons: ['editorial_curator_endpoint_missing_baseUrl'],
      };
    }

    const userPayload = {
      article: {
        ...(primary.nodeId ? { nodeId: primary.nodeId } : {}),
        topic: primary.topic,
        summary: primary.summary,
        ...(primary.sourceName ? { sourceName: primary.sourceName } : {}),
        ...(primary.sourceUrl ? { sourceUrl: primary.sourceUrl } : {}),
        language: fallbackOriginMeta.sourceLanguage,
        eraScope: fallbackOriginMeta.era,
        regionScope: fallbackOriginMeta.region,
        ...(primary.keyFacts?.length ? { keyFacts: primary.keyFacts.slice(0, 12) } : {}),
        ...(primary.visualDetails?.length ? { visualDetails: primary.visualDetails.slice(0, 6) } : {}),
        // Zero truncation: pass the complete untruncated article body verbatim.
        ...(fullArticleText ? { fullText: fullArticleText } : {}),
      },
    };

    const res = await callCreatorSidecar({
      profile: 'editorial_curator',
      endpoint: opts.endpoint,
      messages: [
        { role: 'system', content: DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(userPayload) },
      ],
      jsonMode: true,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });

    if (!res.ok) {
      return {
        ok: false,
        verdict: 'NO_STORY_WORTHY_CANDIDATE',
        gate: emptyFailGate(),
        reasons: [`editorial_curator_failed: ${res.error ?? 'unknown'}`],
      };
    }

    return parseEditorialCuratorResponse(res.content, {
      sourceNodeIds,
      sourceUrls,
      fallbackPillar,
      fallbackOriginMeta,
      curatedBy: 'editorial_curator_sidecar',
    });
  }

  if (opts.manualBriefJson && opts.manualBriefJson.trim()) {
    return parseEditorialCuratorResponse(opts.manualBriefJson, {
      sourceNodeIds,
      sourceUrls,
      fallbackPillar,
      fallbackOriginMeta,
      curatedBy: 'manual_curated_brief',
    });
  }

  return {
    ok: false,
    verdict: 'NO_STORY_WORTHY_CANDIDATE',
    gate: {
      hasSingleClearStory: false,
      notReviewOrEncyclopedia: true,
      hasVisualNarrativeArc: false,
      fitsXiVoice: false,
      hasCompleteSourceStory: false,
      hasClearCausalMechanism: false,
    },
    reasons: ['editorial_curator_sidecar_unavailable_and_no_briefJson'],
  };
}

export function saveCuratedStoryBrief(taskDir: string, brief: CuratedStoryBrief): string {
  mkdirSync(taskDir, { recursive: true });
  const filePath = join(taskDir, STORY_BRIEF_FILENAME);
  writeFileSync(filePath, `${JSON.stringify(brief, null, 2)}\n`, 'utf8');
  return filePath;
}

export function loadCuratedStoryBrief(taskDir: string): CuratedStoryBrief | null {
  const filePath = join(taskDir, STORY_BRIEF_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<CuratedStoryBrief>;
    if (!raw || typeof raw !== 'object' || typeof raw.coreStoryOneLine !== 'string') return null;
    return raw as CuratedStoryBrief;
  } catch {
    return null;
  }
}
