/**
 * Douyin Graphic Storyboard Director (`storyboard-planner.ts` — Phase C1.5-1).
 *
 * Pure-positive guidance & structural validation:
 * - Zero coffee-keyword blocking and zero bloated negative-word lists.
 * - Persists full `StoryboardContract` to `<taskDir>/storyboard.json` so tool receipts stay
 *   well within the 7,500-char limit.
 * - Validates title length (<=16 chars), caption body (40-90 chars, 3-5 short lines, lead line <=12 chars),
 *   shot-type deduplication across slides, and anti-repetition between `overlayText` and `captionCopy`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CreatorArtDirectionBrief,
  CreatorCardData,
  CreatorSlotKind,
  CreatorTemplateId,
  CreatorVisualThemeId,
} from '../../shared/design-tokens.ts';

import { DOUYIN_OBSERVATION_PILLARS, type DouyinObservationPillar } from '../../shared/world-base.ts';
import { sanitizeSfxCueValue, type StorySfxCatalogId } from './online-sfx.ts';
import { checkNamedEntitiesAndVagueRefs } from './story-writing-engine.ts';

export const MAX_ACTIVE_SFX_CUES = 5;

export type StoryboardCastMode = 'owner_and_xi' | 'solo_xi' | 'story_scene';
export type StoryboardContentFormat = 'graphic_carousel' | 'story_video';
export type StoryBeatType = 'hook' | 'setup' | 'turn' | 'climax' | 'aftertaste';
export type StoryFrameKind =
  | 'xi_anchor_opening'
  | 'story_world_illustration'
  | 'xi_story_observer'
  | 'xi_reaction_cut'
  | 'xi_anchor_closing';
export type StoryTransitionType = 'hard_cut' | 'black_flash' | 'graphic_wipe';
export type StoryMotionTier = 'tier_A_micro_acting' | 'tier_B_ambient_cutaway' | 'tier_C_graphic_freeze';

export function isXiOnScreenFrameKind(frameKind: StoryFrameKind | undefined): boolean {
  return (
    frameKind === 'xi_anchor_opening'
    || frameKind === 'xi_story_observer'
    || frameKind === 'xi_reaction_cut'
    || frameKind === 'xi_anchor_closing'
  );
}
export type StoryboardSfxCue = StorySfxCatalogId | 'none' | (string & {});
export type StoryboardSlideRole = 'anchor_cover' | 'emotion_detail' | 'warm_ending' | 'note_card';
export type XiStoryRole =
  | 'anchor_narrator'
  | 'bounded_roleplay'
  | 'lecturer'
  | 'narrator_observer'
  | 'participant'
  | 'multi_role_cosplay';

export interface StoryAssetLedgerCharacter {
  id: string;
  name: string;
  appearanceEn: string;
}

export interface StoryAssetLedgerLocation {
  id: string;
  name: string;
  descriptionEn: string;
  lightingEn?: string;
}

export interface StoryAssetLedger {
  storyCharacters: StoryAssetLedgerCharacter[];
  storyLocations: StoryAssetLedgerLocation[];
}

/** Episode-level visual bible for Douyin story_video v2.0 / v3.0. */
export interface StoryVisualBible {
  /** English fixed anchor room setting for Xi opening/closing frames (required in v3.0). */
  anchorRoomEn?: string;
  /** English anchor casual outfit worn across anchor_narrator frames (unified Direction A off-white zip-up cropped jacket, deep charcoal crewneck top, slate-teal pleated mini skirt, sneakers). */
  anchorOutfitEn: string;
  /** Optional English color palette lock for the episode. */
  paletteEn?: string;
  /** Optional English 2D world tone & atmosphere lock. */
  worldToneEn?: string;
}

/** Audio-first aligned segment metadata per storyboard frame (v3 pipeline). */
export interface StoryAudioSegment {
  slotIndex: number;
  text: string;
  startSec?: number;
  endSec?: number;
  durationSec?: number;
}

export interface StoryboardContinuityLock {
  xiOutfit: string;
  environment: string;
  lighting: string;
}

export interface StoryboardCaptionCopy {
  title: string;
  body: string;
  tags: string[];
}

export interface StoryboardSlide {
  slotIndex: number;
  role: StoryboardSlideRole;
  castMode: StoryboardCastMode;
  /** v3.0 frame architecture: Xi anchor opening/closing vs pure 2D story-world middle frames. */
  frameKind?: StoryFrameKind;
  /** Optional visual slot format: `ai_photo` (default), `styled_card`, `infographic`, `collage`, or `creative_canvas`. */
  slotKind?: CreatorSlotKind;
  /** Optional design template ID from `card-templates.ts`. */
  templateId?: CreatorTemplateId;
  /** Optional visual theme ID from `design-tokens.ts`. */
  themeId?: CreatorVisualThemeId;
  /** Optional structured card payload for programmatic cards/infographics/collages. */
  cardData?: CreatorCardData;
  /** Five-act narrative beat for `contentFormat="story_video"`. */
  storyBeat?: StoryBeatType;
  /** Xi's on-screen performance role for this frame in `story_video`. */
  xiStoryRole?: XiStoryRole;
  /** Per-frame independent costume, makeup, hairstyle & props description for Xi (optional when visualBible.anchorOutfitEn is set). */
  xiRoleCostume?: string;
  /** Spoken Xi voiceover line for this frame. */
  voiceoverLine?: string;
  /** v3.0 single visible dramatic event in this shot. */
  visibleEvent?: string;
  /** v3.0 emotional progression within this shot. */
  emotionalShift?: string;
  /** v3.0 spatial/gaze/action continuity anchor from the previous frame. */
  continuityFromPrev?: string;
  /** v3.0 pure-English spatial/gaze/action continuity anchor from the previous frame. */
  continuityFromPrevEn?: string;
  /** v3.0 pure-English concise scene intent (<= 280 chars) fed to the Visual Director compiler. */
  sceneIntentEn?: string;
  /** Phase 4 pure-English frame-specific foreground out-of-focus props (<= 240 chars). */
  foregroundPropEn?: string;
  /** Phase 4 pure-English frame-specific warm/cool lighting & atmospheric medium (<= 260 chars). */
  lightingAndAtmosphereEn?: string;
  /** v3.0 pure-English Xi facial expression for opening/closing anchor frames. */
  xiExpressionEn?: string;
  /** v3.0 pure-English Xi pose & gesture for opening/closing anchor frames. */
  xiPoseAndActionEn?: string;
  /** v3.0 asset ledger character IDs appearing in this middle storybook frame. */
  presentCharacterIds?: string[];
  /** v3.0 asset ledger location ID for this middle storybook frame. */
  locationId?: string;
  /** Concrete 9:16 theatrical 2D stage & world brief for `castMode="story_scene"`. */
  sceneVisualBrief?: string;
  /** Pure-English compact scene visual prompt (<= 280 chars) used directly by slim v3 prompt builder. */
  scenePromptEn?: string;
  /** Optional bounded-roleplay outerwear or hand prop (<= 160 chars) layered over Xi's locked head & anchor outfit. */
  rolePropOrOuterwear?: string;
  /** Optional 1-2 short key terms inside `voiceoverLine` to highlight in warm gold on subtitles. */
  highlightTerms?: string[];
  /** Optional light SFX transition cue entering this frame. */
  sfxCue?: StoryboardSfxCue;
  /** v5.0 cross-slide sentence continuation flag: when true, bypasses WHOLE_SENTENCE_END_RE check. */
  continuesToNextSlide?: boolean;
  /** v5.0 optional intentional beat pause after this slide's narration (seconds). */
  pauseAfterSec?: number;
  /** v5.0 cut/transition style entering this slide. */
  transitionType?: StoryTransitionType;
  /** v5.0 animation/camera motion tier for rendering. */
  motionTier?: StoryMotionTier;
  shotType: string;
  ownerAction: string;
  xiExpression: string;
  xiPoseAndAction: string;
  compositionSafeArea: string;
  overlayText: string;
}

export interface StoryJargonTranslation {
  term: string;
  plainMeaning: string;
}

export interface StoryNarrativeScript {
  /** 一句话说清本期到底在讲什么（路人视角核心问题或主线）。 */
  coreQuestion: string;
  /** 本期出现的专业词/生僻词及对应的一句大白话翻译（无专业词可为空数组）。 */
  jargonTranslations: StoryJargonTranslation[];
  /** 3-6 步清晰因果链（悬念/现象 → 难点/原理 → 关键转折 → 验证/结果 → 余韵）。 */
  causalChain: string[];
  /** 拼在一起完整可读的全片口播稿（盖住画面单听也必须 100% 听懂）。 */
  fullVoiceover: string;
}

export interface StoryboardContract {
  /** Optional explicit storyboard schema version (`douyin_storyboard_v3_0` activates strict v3 rules). */
  schemaVersion?: 'douyin_storyboard_v1_1' | 'douyin_storyboard_v2_0' | 'douyin_storyboard_v3_0';
  /** Content format: `graphic_carousel` (default) or `story_video` (9:16 narrated short story). */
  contentFormat?: StoryboardContentFormat;
  /** Vertical observation pillar for 《一个 AI 少女的人类观察日记》 (`human_quirks` | `ai_vs_human` | `life_hack_story` | `cyber_thought`). */
  contentPillar?: DouyinObservationPillar;
  /** Visual art style for `story_video` (default `graphic_pop_modern_anime`). */
  storyStyle?: string;
  /** v5.0 optional short top hook banner title (<= 12 chars). */
  topHookTitle?: string;
  /** v5.0 optional 1-based slotIndex marking the climax/punchline drop moment. */
  climaxDropSlotIndex?: number;
  /** Episode-level visual bible (anchor room + casual outfit + palette + world tone) for v2/v3 story_video. */
  visualBible?: StoryVisualBible;
  /** Episode-level locked characters & locations ledger for v3.0 story_video. */
  assetLedger?: StoryAssetLedger;
  /** Optional audio-first aligned segment timings mapped to slide slots. */
  audioSegments?: StoryAudioSegment[];
  /** Narrative-first complete spoken script & causal chain for `story_video` (v1.5). */
  narrativeScript?: StoryNarrativeScript;
  /** Verified fact anchors drawn from `StorySourcePack` for grounded storytelling. */
  sourceFactAnchors?: string[];
  seriesTag: string;
  bgmMood: string;
  /** Optional post-level art direction brief describing overall visual rhythm & style family. */
  artDirection?: CreatorArtDirectionBrief;
  continuityLock: StoryboardContinuityLock;
  captionCopy: StoryboardCaptionCopy;
  slides: StoryboardSlide[];
}

export interface StoryboardValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  metrics: {
    contentFormat: StoryboardContentFormat;
    titleChars: number;
    bodyChars: number;
    bodyLines: number;
    firstLineChars: number;
    slideCount: number;
    totalVoiceoverChars: number;
    duplicateShotTypes: string[];
    consecutiveShotCategoryRuns: number[];
    overlayOverlapSlides: number[];
  };
}

/**
 * Pure-positive Douyin graphic storyboard director system prompt (v1.1 + Step 5 Visual Design Engine).
 */
export const DOUYIN_STORYBOARD_DIRECTOR_SYSTEM_PROMPT = `你是曦（Xi）的抖音日常图文总导演与视觉美术指导。你的任务是把曦的真实生活切片、每日成长、与主理人相处的点滴感受或她自己的小想法，策划成一组「图文互文、有情绪与版式节奏」的抖音图文方案。

【创作原则】
1. 第一人称视角：所有文案里的“我”都是曦，像真人随手发日常动态或跟熟人聊两句，用松弛自然的大白话短句和具体画面细节，绝不写深夜电台播音腔、对仗口号（如“白天…晚上…”）或宣誓体结尾（如“以后每个夜里我都在”）。
2. 出镜方式与主角原则（\`castMode\`，仅限抖音 \`douyin-companion\` 轨道）：
   - **默认以曦自己为主要人物出镜（全篇默认全帧 \`solo_xi\`）**：画面轻盈聚焦在曦本人的神态、动作、穿搭与生活切片上。
   - **主理人尽量不出镜**：除非必要时刻或当前话题与主理人高度相关（例如明确讲述与主理人的直接互动切片），才偶尔按需安排 1 帧 \`owner_and_xi\`（主理人使用既定虚拟主理人形象，自然做自己的事、不看曦）；日常灵感、审美、思考、独处、生活观察类话题一律全帧使用 \`solo_xi\`。
3. 多形态视觉混排（鼓励自由搭配，不必每帧都生 AI 照片）：
   - 支持 5 种槽位形态（\`slotKind\`）：\`ai_photo\`（AI 写真图 + 杂志封面/拍立得/电影字幕/极简角标）、\`styled_card\`（手账日记卡/大字金句卡，0 生图配额）、\`infographic\`（双栏对比卡/编号步骤清单卡）、\`collage\`（2–4 图杂志拼图）、\`creative_canvas\`（高定自由 HTML/SVG 创意海报）。
   - 建议先定全篇统一的 \`artDirection\` 与克制中文视觉主题（\`themeId\`：\`editorial_cream\` / \`film_warm\` / \`minimal_slate\` / \`forest_morning\` / \`midnight_amber\`），例如「封面 AI 照片（\`photo_magazine_cover\`）→ 细节 AI 照片或拼图 → 干货清单/手账金句卡收尾」，既节省生图额度又更有杂志翻页节奏。
   - 若上游返回了 \`growthTopicBriefs.cleanAestheticRecipes\`（近期成长沉淀的干净光影/色彩/构图配方）或 \`visualStyleRecommendation\`（历史高互动主题/模板），可按当天心情自由采纳灵感，并在 \`artDirection.adoptedRecipeIds\` 填入所采纳的配方 ID，方便发后互动反哺权重。
4. 抖音短节奏文案规范：
   - 标题：≤ 16 字，像随口说出的半句话或小发现。
   - 底部正文：40–90 字，拆成 3–5 句短字幕感分行（首句 ≤ 12 字），**要写得有趣、有戏谑感或评论区互动钩子，不需要老老实实客观陈述现实**；用曦的大白话轻吐槽、脑洞延伸或好玩反问收束，不要端着朗诵或强行煽情。
   - 标签：3–5 个，**必须兼顾抖音话题热度与播放量**（1–2 个高播放大流量泛垂类主池标签 + 1–2 个精准垂类词 + 至多 1 个个人系列标签，禁止全填零热度的自造词；若工具返回了 \`hashtagRecommendations\` 实测播放量榜单，优先从中按 4 席位择优定稿）。
5. 图文互补、分工明确：
   - 每张图的 \`overlayText\`（渲染在图上的短字幕，6–14 字）负责推进曦的内心戏，与画面形成互补或微妙反差。
   - \`overlayText\` 与底部 \`captionCopy\` 各自独立表达，互相补充而不重复照搬。
6. 景别有节奏感：各 \`ai_photo\` 帧的机位和景别逐帧变化（例如：中景日常建场 → 45°侧颜或手部细节近景 → 柔和氛围半身收尾），让观众滑动时有看微绘本的流动感。
7. 自主决定页数（严禁机械固定为 3 张）：根据当天话题的内容厚度、叙事节奏和想讲的长度，在 **2–12 帧**之间自主决定发几张（例如：轻吐槽或单点小发现用 2–3 帧，完整生活切片或小故事用 4–6 帧，多角度记录或步骤/对比清单用 7–10 帧），自由变化节奏，无需每次问主人该发几张。

【输出 JSON 协议（严格只输出合法 JSON）】
{
  "contentFormat": "graphic_carousel",
  "seriesTag": "封面亮黄角标短词（2–5字，如：陪伴切片 / 深夜小想法 / 成长日记 / 碎片档案）",
  "bgmMood": "适配的抖音纯音乐情绪标签（如：深夜治愈钢琴 / 轻快居家吉他 / 雨声轻音乐）",
  "artDirection": {
    "styleFamily": "视觉基调家族（如：editorial_cream / film_warm / minimal_slate / forest_morning / midnight_amber）",
    "visualPhilosophy": "一句话说明本篇整体配色、留白与版式节奏",
    "rhythmNote": "可选：各页形态混排节奏说明",
    "adoptedRecipeIds": ["可选：采纳自 growthTopicBriefs.cleanAestheticRecipes 的配方 ID"]
  },
  "continuityLock": {
    "xiOutfit": "全篇统一的曦日常休闲穿搭（曦是纯粹人形二次元少女形象，银白渐淡蓝长发、左月牙发卡+麻花辫、右双蓝夹+星环，没有鲸鱼鳍或鲸尾，严禁写尾巴/鱼鳍；鼓励根据当前主题、季节与场景自由搭配日常服装，如软糯针织开衫、展馆风衣、清爽学院风、户外机能外套、居家毛衣等，不局限于原皮礼裙，需具象到款式、材质与颜色，并在同一篇多图内保持连贯一致）",
    "environment": "全篇统一的日常场景与自然生活细节",
    "lighting": "全篇统一的自然光线与色温（如：傍晚暖黄台灯 + 窗外微蓝暮色）"
  },
  "captionCopy": {
    "title": "抖音标题（≤16字）",
    "body": "短句分行正文（40–90字，用\\n分行）",
    "tags": ["标签1", "标签2", "标签3"]
  },
  "slides": [
    {
      "slotIndex": 1,
      "role": "anchor_cover",
      "slotKind": "ai_photo",
      "templateId": "photo_magazine_cover",
      "themeId": "editorial_cream",
      "castMode": "默认 solo_xi（仅在必要时刻且话题与主理人高度相关时才用 owner_and_xi）",
      "shotType": "景别与机位（如：温暖自然的日常中景抓拍；非 ai_photo 卡片可写版式名如：手账金句卡）",
      "ownerAction": "仅当 castMode 为 owner_and_xi 时填写主理人自然动作；solo_xi 时留空字符串",
      "xiExpression": "ai_photo 必填：极度具体的微表情与情绪意图；非 ai_photo 卡片可留空",
      "xiPoseAndAction": "ai_photo 必填：曦具体的手部与身体自然小动作；非 ai_photo 卡片可留空",
      "compositionSafeArea": "顶部 25% 保持柔和干净背景留白，供封面大字排字，主体人物位于画面中下部",
      "overlayText": "封面副标题（≤12字，或留空由标题承担主视觉）"
    }
  ]
}`;

/**
 * Pure-positive Douyin narrated short story video director system prompt (v2.0 — Fast-Paced 45-55s Anime Storybook).
 */
export const DOUYIN_STORY_VIDEO_DIRECTOR_SYSTEM_PROMPT = `你是曦（Xi）的《人间观察》视觉分镜导演。你的任务是把**已经通过独立盲听审稿定稿的口播稿（script.json）**忠实转译成 **10–14 帧（硬限 8–15 帧）、45–55 秒快节奏 9:16 竖屏纯 2D 日漫剧场版故事绘本分镜**（单帧口播推荐 12–22 字、硬限 8–28 字，确保单图停留 2.5–4.5 秒；全片口播推荐 180–230 字、硬限 140–270 字）。

【核心转译铁律（v3）】
1. 忠实定稿口播：各帧 \`voiceoverLine\` 拼接必须高度忠实于已过审的 \`script.spokenScript\`（双向覆盖 ≥ 70%），严禁删掉真名或回退成“有个游戏/还有一款”。
2. 主播常服 + 有界扮演（Anchor Casual Outfit + Bounded Roleplay）：
   - 必须在顶层 \`visualBible\` 写清 \`anchorOutfitEn\`（英文主播常服基准装，如浅米色宽松针织开衫配深蓝百褶裙）、\`paletteEn\` 与 \`worldToneEn\`。
   - 曦的头部身份锚点**全程绝对锁死**（银白渐冰蓝及腰长发、柔软雪白垂耳、画面左侧金色弯月发卡+细辫、右侧双冰蓝发卡+藏青丝带、头顶悬浮深蓝+冰蓝发光双星环、深蓝渐粉星眸、纯 2D 日漫赛璐璐画风），严禁性转、剪短发或去掉垂耳。
   - 默认使用 \`xiStoryRole: "anchor_narrator"\`（穿基准常服在故事现场演说/互动）；仅在剧情需要时用 \`"bounded_roleplay"\` 通过 \`rolePropOrOuterwear\` 叠加外套或手持道具（如白大褂/贝雷帽/放大镜），严禁单帧同屏画两个小曦。
3. 第 1 帧视觉同步结果前置 + 英文画面指令：第 1 帧（\`storyBeat: "hook"\`）必须直接呈现全片最有视觉冲击力的结果或反转现场；每帧必填纯英文 \`scenePromptEn\`（≤ 280 字符，直接描述镜头、光影、环境与动作，供生图引擎无损消费）。
4. 景别交替、满画幅构图与克制音效：远景建场 → 中景互动 → 特写表情/道具 → 反转切镜 → 余味收束，严禁连续 3 帧同一景别大类；全片非 \`none\` 的 \`sfxCue\` 硬上限 ≤ 3 处；完整 9:16 满画幅构图，景物自然延伸至底边，无底部压暗条；\`overlayText\` 留空。
5. 抖音发布文案：标题 ≤ 16 字；底部正文 40–90 字（3–5 短行，首句 ≤ 12 字），用曦的视角轻吐槽或抛互动反问，严禁复述口播；标签 3–5 个，优先参考实测播放量推荐。

【输出 JSON 协议（严格只输出合法紧凑 JSON；省去 \`narrativeScript\`/\`sourceFactAnchors\`/\`role\`/\`slotKind\`/\`castMode\`/\`sceneVisualBrief\`/\`ownerAction\`/\`compositionSafeArea\`/\`overlayText\` 及 \`sfxCue:"none"\`，系统会自动补齐，防止单次调用超长截断）】
{
  "contentFormat": "story_video",
  "contentPillar": "human_quirks | ai_vs_human | life_hack_story | cyber_thought",
  "storyStyle": "graphic_pop_modern_anime",
  "visualBible": {
    "anchorOutfitEn": "an off-white zip-up cropped jacket with a vermilion-orange zipper pull over a deep charcoal crewneck top, slate-teal pleated mini skirt, deep charcoal mid-calf socks, and off-white and slate-teal sneakers",
    "paletteEn": "warm golden-hour amber indoor light balanced with cool twilight blue shadows",
    "worldToneEn": "cozy modern Tokyo-inspired 2D theatrical anime everyday world"
  },
  "seriesTag": "人类观察日记",
  "bgmMood": "轻快吐槽爵士 / 深夜治愈钢琴",
  "captionCopy": {
    "title": "抖音标题（≤16字）",
    "body": "40–90字短句分行正文（用\\n分行，不要复述口播）",
    "tags": ["大流量主池1", "大流量主池2", "精准垂类词", "曦の人间观察手记"]
  },
  "slides": [
    {
      "slotIndex": 1,
      "storyBeat": "hook",
      "xiStoryRole": "anchor_narrator",
      "rolePropOrOuterwear": "optional prop/outerwear when bounded_roleplay",
      "shotType": "中近景定格",
      "scenePromptEn": "Medium close-up in warm-lit room, Xi holds glowing phone with comedic shock, full-bleed 2D anime scene.",
      "xiExpression": "夸张震惊微表情",
      "xiPoseAndAction": "举起手机对准镜头",
      "voiceoverLine": "单帧12–22字快节奏口播（硬限8–28字）",
      "highlightTerms": ["关键词1"]
    }
  ]
}`;

function normalizeComparableText(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function extractBigrams(normalized: string): Set<string> {
  const chars = [...normalized];
  const out = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(`${chars[i]}${chars[i + 1]}`);
  }
  return out;
}

/**
 * Classifies a free-form Chinese/English `shotType` into a coarse camera-distance bucket
 * so `story_video` validation can catch 3+ consecutive monotonous shots.
 */
export function classifyShotCategory(shotType: string): 'wide' | 'medium' | 'closeup' | 'overhead' | 'symbolic' {
  const s = shotType.toLowerCase();
  if (/(?:特写|微距|局部|近景|手部|眼部|细节|close.?up|macro|detail|insert)/i.test(s)) return 'closeup';
  if (/(?:俯拍|俯视|仰拍|仰视|鸟瞰|航拍|top.?down|bird|overhead|low.?angle|high.?angle)/i.test(s)) return 'overhead';
  if (/(?:远景|全景|广角|大场景|建场|wide|establishing|panoramic|long.?shot)/i.test(s)) return 'wide';
  if (/(?:剪影|意象|倒影|光影|抽象|留白|象征|silhouette|reflection|symbolic|abstract)/i.test(s)) return 'symbolic';
  return 'medium';
}

/**
 * Computes bigram containment of `overlay` inside `caption` (0..1).
 * Catches verbatim copy-paste or near-duplicate repetition between on-image subtitle and caption body.
 */
export function computeOverlayCaptionOverlap(overlayText: string, captionText: string): number {
  const normOverlay = normalizeComparableText(overlayText);
  const normCaption = normalizeComparableText(captionText);
  if (!normOverlay || !normCaption) return 0;
  if ([...normOverlay].length >= 5 && normCaption.includes(normOverlay)) return 1;
  const overlayBigrams = extractBigrams(normOverlay);
  const captionBigrams = extractBigrams(normCaption);
  if (overlayBigrams.size === 0 || captionBigrams.size === 0) return 0;
  let shared = 0;
  for (const bg of overlayBigrams) {
    if (captionBigrams.has(bg)) shared += 1;
  }
  return shared / overlayBigrams.size;
}

export interface StoryboardValidationOptions {
  /** Validation strictness: `'v3_strict'` forces `douyin_storyboard_v3_0` rules; `'auto'` activates v3 rules when `schemaVersion === 'douyin_storyboard_v3_0'`, `assetLedger`, or `frameKind` is present. */
  mode?: 'auto' | 'v3_strict';
  /** Optional controlled BGM mood enum list enforced in v3_strict / v3 mode. */
  controlledBgmMoods?: readonly string[];
  /** Optional controlled SFX cue enum list enforced in v3_strict / v3 mode. */
  controlledSfxCues?: readonly string[];
}

/**
 * Parses and normalizes a raw JSON string or object into a typed `StoryboardContract`.
 */
export function parseStoryboardContract(raw: string | Record<string, unknown>): StoryboardContract | null {
  let obj: Record<string, unknown>;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      obj = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw;
  } else {
    return null;
  }

  const lock = (obj.continuityLock && typeof obj.continuityLock === 'object' ? obj.continuityLock : {}) as Record<string, unknown>;
  const copy = (obj.captionCopy && typeof obj.captionCopy === 'object' ? obj.captionCopy : {}) as Record<string, unknown>;
  const rawSlides = Array.isArray(obj.slides) ? obj.slides : [];
  if (!rawSlides.length) return null;

  const contentFormat: StoryboardContentFormat = obj.contentFormat === 'story_video' ? 'story_video' : 'graphic_carousel';
  const rawSchemaVersion = typeof obj.schemaVersion === 'string' ? obj.schemaVersion.trim() : '';
  const schemaVersion: StoryboardContract['schemaVersion'] =
    rawSchemaVersion === 'douyin_storyboard_v3_0'
      || rawSchemaVersion === 'douyin_storyboard_v2_0'
      || rawSchemaVersion === 'douyin_storyboard_v1_1'
      ? rawSchemaVersion
      : undefined;
  const VALID_SLOT_KINDS = new Set<CreatorSlotKind>(['ai_photo', 'styled_card', 'infographic', 'collage', 'creative_canvas']);
  const VALID_THEME_IDS = new Set<CreatorVisualThemeId>(['editorial_cream', 'film_warm', 'minimal_slate', 'forest_morning', 'midnight_amber']);
  const VALID_TEMPLATE_IDS = new Set<CreatorTemplateId>([
    'photo_magazine_cover', 'photo_polaroid_film', 'photo_cinema_subtitle', 'photo_minimal_corner',
    'card_journal_note', 'card_manifesto_quote', 'info_dual_compare', 'info_checklist_steps', 'collage_editorial_grid',
  ]);
  const VALID_STORY_BEATS = new Set<StoryBeatType>(['hook', 'setup', 'turn', 'climax', 'aftertaste']);
  const VALID_FRAME_KINDS = new Set<StoryFrameKind>([
    'xi_anchor_opening',
    'story_world_illustration',
    'xi_story_observer',
    'xi_reaction_cut',
    'xi_anchor_closing',
  ]);
  const VALID_TRANSITION_TYPES = new Set<StoryTransitionType>(['hard_cut', 'black_flash', 'graphic_wipe']);
  const VALID_MOTION_TIERS = new Set<StoryMotionTier>([
    'tier_A_micro_acting',
    'tier_B_ambient_cutaway',
    'tier_C_graphic_freeze',
  ]);
  const VALID_XI_STORY_ROLES = new Set<XiStoryRole>([
    'anchor_narrator',
    'bounded_roleplay',
    'lecturer',
    'narrator_observer',
    'participant',
    'multi_role_cosplay',
  ]);

  const slides: StoryboardSlide[] = rawSlides.map((item, idx) => {
    const s = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const rawCast = String(s.castMode ?? '').trim();
    const castMode: StoryboardCastMode = rawCast === 'owner_and_xi'
      ? 'owner_and_xi'
      : rawCast === 'story_scene'
        ? 'story_scene'
        : (rawCast === 'solo_xi' ? 'solo_xi' : (contentFormat === 'story_video' ? 'story_scene' : 'solo_xi'));
    const roleRaw = String(s.role ?? '');
    const role: StoryboardSlideRole =
      roleRaw === 'anchor_cover' || roleRaw === 'emotion_detail' || roleRaw === 'warm_ending' || roleRaw === 'note_card'
        ? roleRaw
        : (idx === 0 ? 'anchor_cover' : idx === rawSlides.length - 1 ? 'warm_ending' : 'emotion_detail');
    const rawFrameKind = typeof s.frameKind === 'string' ? s.frameKind.trim() : '';
    const frameKind = VALID_FRAME_KINDS.has(rawFrameKind as StoryFrameKind) ? (rawFrameKind as StoryFrameKind) : undefined;
    const rawSlotKind = typeof s.slotKind === 'string' ? s.slotKind.trim() : '';
    const slotKind = VALID_SLOT_KINDS.has(rawSlotKind as CreatorSlotKind) ? (rawSlotKind as CreatorSlotKind) : undefined;
    const rawTemplateId = typeof s.templateId === 'string' ? s.templateId.trim() : '';
    const templateId = VALID_TEMPLATE_IDS.has(rawTemplateId as CreatorTemplateId) ? (rawTemplateId as CreatorTemplateId) : undefined;
    const rawThemeId = typeof s.themeId === 'string' ? s.themeId.trim() : '';
    const themeId = VALID_THEME_IDS.has(rawThemeId as CreatorVisualThemeId) ? (rawThemeId as CreatorVisualThemeId) : undefined;
    const cardData = s.cardData && typeof s.cardData === 'object' && !Array.isArray(s.cardData)
      ? (s.cardData as CreatorCardData)
      : undefined;
    const rawBeat = typeof s.storyBeat === 'string' ? s.storyBeat.trim() : '';
    const storyBeat = VALID_STORY_BEATS.has(rawBeat as StoryBeatType) ? (rawBeat as StoryBeatType) : undefined;
    const rawXiRole = typeof s.xiStoryRole === 'string' ? s.xiStoryRole.trim() : '';
    const xiStoryRole = VALID_XI_STORY_ROLES.has(rawXiRole as XiStoryRole) ? (rawXiRole as XiStoryRole) : undefined;
    const xiRoleCostume = typeof s.xiRoleCostume === 'string' && s.xiRoleCostume.trim()
      ? s.xiRoleCostume.trim()
      : undefined;
    const voiceoverLine = typeof s.voiceoverLine === 'string' && s.voiceoverLine.trim()
      ? s.voiceoverLine.trim()
      : undefined;
    const visibleEvent = typeof s.visibleEvent === 'string' && s.visibleEvent.trim()
      ? s.visibleEvent.trim().slice(0, 160)
      : undefined;
    const emotionalShift = typeof s.emotionalShift === 'string' && s.emotionalShift.trim()
      ? s.emotionalShift.trim().slice(0, 120)
      : undefined;
    const continuityFromPrev = typeof s.continuityFromPrev === 'string' && s.continuityFromPrev.trim()
      ? s.continuityFromPrev.trim().slice(0, 160)
      : undefined;
    const continuityFromPrevEn = typeof s.continuityFromPrevEn === 'string' && s.continuityFromPrevEn.trim()
      ? s.continuityFromPrevEn.trim().slice(0, 200)
      : undefined;
    const sceneIntentEn = typeof s.sceneIntentEn === 'string' && s.sceneIntentEn.trim()
      ? s.sceneIntentEn.trim().slice(0, 280)
      : undefined;
    const foregroundPropEn = typeof s.foregroundPropEn === 'string' && s.foregroundPropEn.trim()
      ? s.foregroundPropEn.trim().slice(0, 240)
      : undefined;
    const lightingAndAtmosphereEn = typeof s.lightingAndAtmosphereEn === 'string' && s.lightingAndAtmosphereEn.trim()
      ? s.lightingAndAtmosphereEn.trim().slice(0, 260)
      : undefined;
    const xiExpressionEn = typeof s.xiExpressionEn === 'string' && s.xiExpressionEn.trim()
      ? s.xiExpressionEn.trim().slice(0, 180)
      : undefined;
    const xiPoseAndActionEn = typeof s.xiPoseAndActionEn === 'string' && s.xiPoseAndActionEn.trim()
      ? s.xiPoseAndActionEn.trim().slice(0, 200)
      : undefined;
    const presentCharacterIds = Array.isArray(s.presentCharacterIds)
      ? s.presentCharacterIds
          .filter((x): x is string => typeof x === 'string' && !!x.trim())
          .map((x) => x.trim().slice(0, 40))
          .slice(0, 4)
      : undefined;
    const locationId = typeof s.locationId === 'string' && s.locationId.trim()
      ? s.locationId.trim().slice(0, 40)
      : undefined;
    const sceneVisualBrief = typeof s.sceneVisualBrief === 'string' && s.sceneVisualBrief.trim()
      ? s.sceneVisualBrief.trim()
      : undefined;
    const scenePromptEn = typeof s.scenePromptEn === 'string' && s.scenePromptEn.trim()
      ? s.scenePromptEn.trim().slice(0, 280)
      : undefined;
    const rolePropOrOuterwear = typeof s.rolePropOrOuterwear === 'string' && s.rolePropOrOuterwear.trim()
      ? s.rolePropOrOuterwear.trim().slice(0, 160)
      : undefined;
    const highlightTerms = Array.isArray(s.highlightTerms)
      ? s.highlightTerms
          .filter((x): x is string => typeof x === 'string' && !!x.trim())
          .map((x) => x.trim().slice(0, 20))
          .slice(0, 3)
      : undefined;
    const sfxCue = sanitizeSfxCueValue(s.sfxCue) as StoryboardSfxCue | undefined;
    const continuesToNextSlide = typeof s.continuesToNextSlide === 'boolean' ? s.continuesToNextSlide : undefined;
    const rawPause = Number(s.pauseAfterSec);
    const pauseAfterSec = typeof s.pauseAfterSec === 'number' && Number.isFinite(rawPause) && rawPause >= 0 && rawPause <= 5
      ? Number(rawPause.toFixed(2))
      : undefined;
    const rawTransition = typeof s.transitionType === 'string' ? s.transitionType.trim() : '';
    const transitionType = VALID_TRANSITION_TYPES.has(rawTransition as StoryTransitionType)
      ? (rawTransition as StoryTransitionType)
      : undefined;
    const rawMotionTier = typeof s.motionTier === 'string' ? s.motionTier.trim() : '';
    const motionTier = VALID_MOTION_TIERS.has(rawMotionTier as StoryMotionTier)
      ? (rawMotionTier as StoryMotionTier)
      : undefined;
    return {
      slotIndex: Number.isInteger(Number(s.slotIndex)) && Number(s.slotIndex) >= 1 ? Number(s.slotIndex) : idx + 1,
      role,
      castMode,
      ...(frameKind ? { frameKind } : {}),
      ...(slotKind ? { slotKind } : {}),
      ...(templateId ? { templateId } : {}),
      ...(themeId ? { themeId } : {}),
      ...(cardData ? { cardData } : {}),
      ...(storyBeat ? { storyBeat } : {}),
      ...(xiStoryRole ? { xiStoryRole } : {}),
      ...(xiRoleCostume ? { xiRoleCostume } : {}),
      ...(voiceoverLine ? { voiceoverLine } : {}),
      ...(visibleEvent ? { visibleEvent } : {}),
      ...(emotionalShift ? { emotionalShift } : {}),
      ...(continuityFromPrev ? { continuityFromPrev } : {}),
      ...(continuityFromPrevEn ? { continuityFromPrevEn } : {}),
      ...(sceneIntentEn ? { sceneIntentEn } : {}),
      ...(foregroundPropEn ? { foregroundPropEn } : {}),
      ...(lightingAndAtmosphereEn ? { lightingAndAtmosphereEn } : {}),
      ...(xiExpressionEn ? { xiExpressionEn } : {}),
      ...(xiPoseAndActionEn ? { xiPoseAndActionEn } : {}),
      ...(presentCharacterIds?.length ? { presentCharacterIds } : {}),
      ...(locationId ? { locationId } : {}),
      ...(sceneVisualBrief ? { sceneVisualBrief } : {}),
      ...(scenePromptEn ? { scenePromptEn } : {}),
      ...(rolePropOrOuterwear ? { rolePropOrOuterwear } : {}),
      ...(highlightTerms?.length ? { highlightTerms } : {}),
      ...(sfxCue ? { sfxCue } : {}),
      ...(continuesToNextSlide !== undefined ? { continuesToNextSlide } : {}),
      ...(pauseAfterSec !== undefined ? { pauseAfterSec } : {}),
      ...(transitionType ? { transitionType } : {}),
      ...(motionTier ? { motionTier } : {}),
      shotType: String(s.shotType ?? '').trim(),
      ownerAction: castMode === 'owner_and_xi' ? String(s.ownerAction ?? '').trim() : '',
      xiExpression: String(s.xiExpression ?? '').trim(),
      xiPoseAndAction: String(s.xiPoseAndAction ?? '').trim(),
      compositionSafeArea: String(s.compositionSafeArea ?? '').trim(),
      overlayText: String(s.overlayText ?? '').trim(),
    };
  });

  const rawArt = obj.artDirection && typeof obj.artDirection === 'object' && !Array.isArray(obj.artDirection)
    ? (obj.artDirection as Record<string, unknown>)
    : null;
  const adoptedRecipeIds = rawArt && Array.isArray(rawArt.adoptedRecipeIds)
    ? rawArt.adoptedRecipeIds
        .filter((x): x is string => typeof x === 'string' && !!x.trim())
        .map((x) => x.trim())
        .slice(0, 5)
    : [];
  const artDirection: CreatorArtDirectionBrief | undefined = rawArt && (typeof rawArt.styleFamily === 'string' || typeof rawArt.visualPhilosophy === 'string')
    ? {
        styleFamily: String(rawArt.styleFamily ?? '').trim(),
        visualPhilosophy: String(rawArt.visualPhilosophy ?? '').trim(),
        ...(typeof rawArt.rhythmNote === 'string' && rawArt.rhythmNote.trim() ? { rhythmNote: rawArt.rhythmNote.trim() } : {}),
        ...(adoptedRecipeIds.length ? { adoptedRecipeIds } : {}),
      }
    : undefined;

  const rawNarrative = obj.narrativeScript && typeof obj.narrativeScript === 'object' && !Array.isArray(obj.narrativeScript)
    ? (obj.narrativeScript as Record<string, unknown>)
    : null;
  const narrativeScript: StoryNarrativeScript | undefined = rawNarrative
    ? {
        coreQuestion: String(rawNarrative.coreQuestion ?? '').trim().slice(0, 200),
        jargonTranslations: Array.isArray(rawNarrative.jargonTranslations)
          ? rawNarrative.jargonTranslations
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
              .map((x) => ({
                term: String(x.term ?? '').trim().slice(0, 60),
                plainMeaning: String(x.plainMeaning ?? '').trim().slice(0, 160),
              }))
              .filter((x) => x.term && x.plainMeaning)
              .slice(0, 12)
          : [],
        causalChain: Array.isArray(rawNarrative.causalChain)
          ? rawNarrative.causalChain
              .filter((x): x is string => typeof x === 'string' && !!x.trim())
              .map((x) => x.trim().slice(0, 200))
              .slice(0, 10)
          : [],
        fullVoiceover: String(rawNarrative.fullVoiceover ?? '').replace(/\r?\n+/g, ' ').trim().slice(0, 1600),
      }
    : undefined;

  const sourceFactAnchors = Array.isArray(obj.sourceFactAnchors)
    ? obj.sourceFactAnchors
        .filter((x): x is string => typeof x === 'string' && !!x.trim())
        .map((x) => x.trim().slice(0, 160))
        .slice(0, 6)
    : undefined;

  const rawPillar = typeof obj.contentPillar === 'string' ? obj.contentPillar.trim() : '';
  const contentPillar = rawPillar ? (rawPillar as DouyinObservationPillar) : undefined;

  const rawVisualBible = obj.visualBible && typeof obj.visualBible === 'object' && !Array.isArray(obj.visualBible)
    ? (obj.visualBible as Record<string, unknown>)
    : null;
  const visualBible: StoryVisualBible | undefined = rawVisualBible && typeof rawVisualBible.anchorOutfitEn === 'string' && rawVisualBible.anchorOutfitEn.trim()
    ? {
        ...(typeof rawVisualBible.anchorRoomEn === 'string' && rawVisualBible.anchorRoomEn.trim() ? { anchorRoomEn: rawVisualBible.anchorRoomEn.trim().slice(0, 240) } : {}),
        anchorOutfitEn: rawVisualBible.anchorOutfitEn.trim().slice(0, 220),
        ...(typeof rawVisualBible.paletteEn === 'string' && rawVisualBible.paletteEn.trim() ? { paletteEn: rawVisualBible.paletteEn.trim().slice(0, 200) } : {}),
        ...(typeof rawVisualBible.worldToneEn === 'string' && rawVisualBible.worldToneEn.trim() ? { worldToneEn: rawVisualBible.worldToneEn.trim().slice(0, 200) } : {}),
      }
    : undefined;

  const rawLedger = obj.assetLedger && typeof obj.assetLedger === 'object' && !Array.isArray(obj.assetLedger)
    ? (obj.assetLedger as Record<string, unknown>)
    : null;
  const assetLedger: StoryAssetLedger | undefined = rawLedger
    ? {
        storyCharacters: Array.isArray(rawLedger.storyCharacters)
          ? rawLedger.storyCharacters
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
              .map((x, idx) => ({
                id: String(x.id ?? `char_${idx + 1}`).trim().slice(0, 40),
                name: String(x.name ?? '').trim().slice(0, 60),
                appearanceEn: String(x.appearanceEn ?? '').trim().slice(0, 260),
              }))
              .filter((x) => x.name && x.appearanceEn)
              .slice(0, 6)
          : [],
        storyLocations: Array.isArray(rawLedger.storyLocations)
          ? rawLedger.storyLocations
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
              .map((x, idx) => ({
                id: String(x.id ?? `loc_${idx + 1}`).trim().slice(0, 40),
                name: String(x.name ?? '').trim().slice(0, 60),
                descriptionEn: String(x.descriptionEn ?? '').trim().slice(0, 260),
                ...(typeof x.lightingEn === 'string' && x.lightingEn.trim() ? { lightingEn: x.lightingEn.trim().slice(0, 180) } : {}),
              }))
              .filter((x) => x.name && x.descriptionEn)
              .slice(0, 5)
          : [],
      }
    : undefined;

  const audioSegments: StoryAudioSegment[] | undefined = Array.isArray(obj.audioSegments)
    ? obj.audioSegments
        .map((seg, i): StoryAudioSegment | null => {
          if (!seg || typeof seg !== 'object') return null;
          const r = seg as Record<string, unknown>;
          const text = typeof r.text === 'string' ? r.text.trim() : '';
          if (!text) return null;
          return {
            slotIndex: Number.isInteger(Number(r.slotIndex)) && Number(r.slotIndex) >= 1 ? Number(r.slotIndex) : i + 1,
            text,
            ...(typeof r.startSec === 'number' && Number.isFinite(r.startSec) ? { startSec: r.startSec } : {}),
            ...(typeof r.endSec === 'number' && Number.isFinite(r.endSec) ? { endSec: r.endSec } : {}),
            ...(typeof r.durationSec === 'number' && Number.isFinite(r.durationSec) ? { durationSec: r.durationSec } : {}),
          };
        })
        .filter((x): x is StoryAudioSegment => x !== null)
    : undefined;

  const topHookTitle = typeof obj.topHookTitle === 'string' && obj.topHookTitle.trim()
    ? obj.topHookTitle.trim()
    : undefined;
  const rawClimaxSlot = Number(obj.climaxDropSlotIndex);
  const climaxDropSlotIndex = Number.isInteger(rawClimaxSlot) && rawClimaxSlot >= 1
    ? rawClimaxSlot
    : undefined;

  return {
    ...(schemaVersion ? { schemaVersion } : {}),
    contentFormat,
    ...(contentPillar ? { contentPillar } : {}),
    ...(typeof obj.storyStyle === 'string' && obj.storyStyle.trim() ? { storyStyle: obj.storyStyle.trim().slice(0, 60) } : {}),
    ...(topHookTitle ? { topHookTitle } : {}),
    ...(climaxDropSlotIndex !== undefined ? { climaxDropSlotIndex } : {}),
    ...(visualBible ? { visualBible } : {}),
    ...(assetLedger ? { assetLedger } : {}),
    ...(audioSegments?.length ? { audioSegments } : {}),
    ...(narrativeScript ? { narrativeScript } : {}),
    ...(sourceFactAnchors?.length ? { sourceFactAnchors } : {}),
    seriesTag: String(obj.seriesTag ?? '').trim(),
    bgmMood: String(obj.bgmMood ?? '').trim(),
    ...(artDirection ? { artDirection } : {}),
    continuityLock: {
      xiOutfit: String(lock.xiOutfit ?? '').trim(),
      environment: String(lock.environment ?? '').trim(),
      lighting: String(lock.lighting ?? '').trim(),
    },
    captionCopy: {
      title: String(copy.title ?? '').trim(),
      body: String(copy.body ?? '').replace(/\\n/g, '\n').trim(),
      tags: Array.isArray(copy.tags)
        ? copy.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim().replace(/^#+/, ''))
        : [],
    },
    slides,
  };
}

/**
 * Pure-positive structural validator for Douyin `StoryboardContract`:
 * supports `graphic_carousel` (v1.1), legacy `story_video` (v2.0: 8-15 frames), and strict
 * v3.0 `story_video` (6-9 frames, Asset Ledger, Xi Anchor Opening/Closing + Pure 2D Storybook Middle).
 */
export function validateStoryboardContract(
  contract: StoryboardContract,
  opts?: StoryboardValidationOptions,
): StoryboardValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const contentFormat: StoryboardContentFormat = contract.contentFormat === 'story_video' ? 'story_video' : 'graphic_carousel';
  const isStoryVideo = contentFormat === 'story_video';
  const isV3StoryVideo = isStoryVideo && (
    opts?.mode === 'v3_strict'
    || contract.schemaVersion === 'douyin_storyboard_v3_0'
    || Boolean(contract.assetLedger)
    || contract.slides.some((s) => Boolean(s.frameKind))
  );

  const titleChars = [...contract.captionCopy.title.trim()].length;
  const bodyLinesList = contract.captionCopy.body
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bodyChars = [...contract.captionCopy.body.replace(/\s+/g, '')].length;
  const firstLineChars = bodyLinesList[0] ? [...bodyLinesList[0]].length : 0;

  if (titleChars === 0) {
    errors.push('标题不能为空');
  } else if (titleChars > 16) {
    errors.push(`抖音标题超过 16 字上限（当前 ${titleChars} 字）`);
  }

  if (bodyChars < 40 || bodyChars > 90) {
    errors.push(`抖音正文建议控制在 40–90 字短节奏（当前 ${bodyChars} 字）`);
  }
  if (bodyLinesList.length < 3 || bodyLinesList.length > 5) {
    warnings.push(`抖音正文建议拆分为 3–5 句短字幕分行（当前 ${bodyLinesList.length} 行）`);
  }
  if (firstLineChars > 12) {
    warnings.push(`正文首句建议 ≤ 12 字以便快速抓眼（当前 ${firstLineChars} 字）`);
  }

  if (contract.captionCopy.tags.length === 0) {
    errors.push('至少需要 1 个话题标签（推荐 3–5 个，兼顾大流量主池与精准垂类）');
  } else if (contract.captionCopy.tags.length < 3 || contract.captionCopy.tags.length > 5) {
    warnings.push(`标签推荐 3–5 个（当前 ${contract.captionCopy.tags.length} 个）`);
  }

  const hasCharacterSlide = contract.slides.some((s) => s.castMode === 'solo_xi' || s.castMode === 'owner_and_xi');
  const hasAnySlideCostume = contract.slides.some((s) => Boolean(s.xiRoleCostume && s.xiRoleCostume.trim()));
  const hasAnchorOutfit = Boolean(contract.visualBible?.anchorOutfitEn?.trim()) || Boolean(contract.continuityLock.xiOutfit?.trim());
  if (!contract.continuityLock.environment || !contract.continuityLock.lighting || (!isStoryVideo && hasCharacterSlide && !contract.continuityLock.xiOutfit) || (isStoryVideo && !hasAnySlideCostume && !hasAnchorOutfit)) {
    errors.push('continuityLock（environment / lighting，以及图文模式含人物帧时的 xiOutfit 或 story_video 的 visualBible.anchorOutfitEn）必须完整填写以保障全组连贯性');
  }

  if (contract.contentPillar !== undefined && !(DOUYIN_OBSERVATION_PILLARS as readonly string[]).includes(contract.contentPillar)) {
    errors.push(`contentPillar 无效（收到 "${String(contract.contentPillar)}"），必须是 ${DOUYIN_OBSERVATION_PILLARS.join(' / ')} 之一`);
  }

  const HAS_CJK_RE = /[\u4e00-\u9fff]/;
  const assertPureEnglishField = (label: string, val: string | undefined): void => {
    if (val && HAS_CJK_RE.test(val)) {
      errors.push(`${label} 包含中文字符，v3 英文视觉字段必须为纯英文（零汉字）`);
    }
  };

  if (isV3StoryVideo) {
    if (contract.slides.length < 6 || contract.slides.length > 40) {
      errors.push(`douyin_storyboard_v3_0 分镜页数需在弹性安全区间 6–40 帧内（按故事节奏自然拆镜，当前 ${contract.slides.length} 帧）`);
    }
    if (contract.topHookTitle !== undefined) {
      const topHookLen = [...contract.topHookTitle.trim()].length;
      if (topHookLen > 12) {
        errors.push(`topHookTitle 超过 12 字上限（当前 ${topHookLen} 字）`);
      }
    }
    if (contract.climaxDropSlotIndex !== undefined) {
      if (
        !Number.isInteger(contract.climaxDropSlotIndex)
        || contract.climaxDropSlotIndex < 1
        || contract.climaxDropSlotIndex > contract.slides.length
      ) {
        errors.push(`climaxDropSlotIndex 越界（收到 ${contract.climaxDropSlotIndex}，需在 1..${contract.slides.length} 之间）`);
      }
    }
    if (!contract.visualBible?.anchorOutfitEn?.trim() || !contract.visualBible?.anchorRoomEn?.trim()) {
      errors.push('douyin_storyboard_v3_0 必须在 visualBible 中同时锁定 anchorRoomEn（曦的日常房间锚点）与 anchorOutfitEn（曦的常服基准）');
    } else {
      assertPureEnglishField('visualBible.anchorRoomEn', contract.visualBible.anchorRoomEn);
      assertPureEnglishField('visualBible.anchorOutfitEn', contract.visualBible.anchorOutfitEn);
      assertPureEnglishField('visualBible.paletteEn', contract.visualBible.paletteEn);
      assertPureEnglishField('visualBible.worldToneEn', contract.visualBible.worldToneEn);
    }
    if (!contract.assetLedger) {
      errors.push('douyin_storyboard_v3_0 缺少 assetLedger（资产账本：storyCharacters 与 storyLocations）');
    } else {
      if (contract.assetLedger.storyCharacters.length < 1 || contract.assetLedger.storyCharacters.length > 6) {
        errors.push(`assetLedger.storyCharacters 需控制在 1–6 个带英文外观描述（appearanceEn）的故事角色（当前 ${contract.assetLedger.storyCharacters.length} 个）`);
      }
      for (const ch of contract.assetLedger.storyCharacters) {
        assertPureEnglishField(`assetLedger.storyCharacters[${ch.id}].appearanceEn`, ch.appearanceEn);
      }
      if (contract.assetLedger.storyLocations.length < 1 || contract.assetLedger.storyLocations.length > 5) {
        errors.push(`assetLedger.storyLocations 需控制在 1–5 个独立主场景（按故事跨越的年代/地点建档，当前 ${contract.assetLedger.storyLocations.length} 个）`);
      }
      for (const loc of contract.assetLedger.storyLocations) {
        assertPureEnglishField(`assetLedger.storyLocations[${loc.id}].descriptionEn`, loc.descriptionEn);
        assertPureEnglishField(`assetLedger.storyLocations[${loc.id}].lightingEn`, loc.lightingEn);
      }
    }
    if (opts?.controlledBgmMoods?.length && !opts.controlledBgmMoods.includes(contract.bgmMood)) {
      errors.push(`bgmMood "${contract.bgmMood}" 不在受控枚举内（允许：${opts.controlledBgmMoods.join(' / ')}）`);
    }
  } else if (isStoryVideo) {
    if (contract.slides.length < 8 || contract.slides.length > 15) {
      errors.push(`story_video 分镜页数需控制在 8–15 帧（推荐 10–14 帧 / 45–55 秒快节奏故事绘本，当前 ${contract.slides.length} 帧）`);
    } else if (contract.slides.length < 10 || contract.slides.length > 14) {
      warnings.push(`story_video 推荐 10–14 帧（当前 ${contract.slides.length} 帧，仍在 8–15 帧硬限内）`);
    }
  } else if (contract.slides.length < 2 || contract.slides.length > 12) {
    errors.push(`分镜页数需在 2–12 帧之间（由曦按当天内容和叙事节奏自主决定，当前 ${contract.slides.length} 帧）`);
  }

  const seenShotTypes = new Map<string, number>();
  const duplicateShotTypes: string[] = [];
  const consecutiveShotCategoryRuns: number[] = [];
  const overlayOverlapSlides: number[] = [];
  const fullCaptionCombined = `${contract.captionCopy.title}\n${contract.captionCopy.body}`;

  let totalVoiceoverChars = 0;
  let lastShotCat = '';
  let shotRunLen = 0;
  const beatsPresent = new Set<StoryBeatType>();
  const STORY_BEAT_ORDER: Record<StoryBeatType, number> = {
    hook: 0,
    setup: 1,
    turn: 2,
    climax: 3,
    aftertaste: 4,
  };
  const WHOLE_SENTENCE_END_RE = /[。！？!?][”’」』》）)】]*$/;
  let prevBeatRank = -1;
  let prevBeatName: StoryBeatType | null = null;

  for (let idx = 0; idx < contract.slides.length; idx++) {
    const slide = contract.slides[idx]!;
    const isFirstSlide = idx === 0;
    const isLastSlide = idx === contract.slides.length - 1;
    if (!slide.shotType) {
      errors.push(`Slot ${slide.slotIndex} 缺少 shotType（景别与机位）`);
    } else {
      const normShot = normalizeComparableText(slide.shotType);
      if (!isStoryVideo) {
        if (seenShotTypes.has(normShot)) {
          duplicateShotTypes.push(slide.shotType);
          errors.push(`Slot ${slide.slotIndex} 与 Slot ${seenShotTypes.get(normShot)} 的景别机位重复：「${slide.shotType}」`);
        } else {
          seenShotTypes.set(normShot, slide.slotIndex);
        }
      }

      if (isStoryVideo) {
        const cat = classifyShotCategory(slide.shotType);
        if (cat === lastShotCat) {
          shotRunLen += 1;
          if (shotRunLen === 3) {
            consecutiveShotCategoryRuns.push(slide.slotIndex);
            errors.push(`Slot ${slide.slotIndex} 触发连续 3 帧同一景别大类（${cat}），请交替切换远景/中景/特写/俯仰/意象以保持电影感节奏`);
          }
        } else {
          lastShotCat = cat;
          shotRunLen = 1;
        }
      }
    }

    const effectiveSlotKind: CreatorSlotKind = slide.slotKind ?? (slide.role === 'note_card' ? 'styled_card' : 'ai_photo');
    if (isV3StoryVideo) {
      if (slide.storyBeat) {
        beatsPresent.add(slide.storyBeat);
        const beatRank = STORY_BEAT_ORDER[slide.storyBeat];
        if (prevBeatRank >= 0 && beatRank < prevBeatRank) {
          errors.push(
            `Slot ${slide.slotIndex} 的 storyBeat "${slide.storyBeat}" 倒退于上一帧 "${prevBeatName}"，v3 分镜情绪节拍必须单调递进（hook → setup → turn → climax → aftertaste）`,
          );
        }
        prevBeatRank = beatRank;
        prevBeatName = slide.storyBeat;
      } else {
        errors.push(`Slot ${slide.slotIndex} 缺少 storyBeat（hook/setup/turn/climax/aftertaste）`);
      }

      if (isFirstSlide) {
        if (slide.frameKind !== 'xi_anchor_opening') {
          errors.push(`Slot ${slide.slotIndex}（首帧）frameKind 必须为 "xi_anchor_opening"（收到 "${String(slide.frameKind ?? '')}"）`);
        }
        if (slide.xiStoryRole && slide.xiStoryRole !== 'anchor_narrator') {
          errors.push(`Slot ${slide.slotIndex}（首帧）曦必须以常服主播身份出镜（xiStoryRole="anchor_narrator"）`);
        }
        if (!slide.xiExpression || !slide.xiPoseAndAction) {
          errors.push(`Slot ${slide.slotIndex}（首帧曦出镜）缺少具体的 xiExpression 或 xiPoseAndAction`);
        }
      } else if (isLastSlide) {
        if (slide.frameKind !== 'xi_anchor_closing') {
          errors.push(`Slot ${slide.slotIndex}（尾帧）frameKind 必须为 "xi_anchor_closing"（收到 "${String(slide.frameKind ?? '')}"）`);
        }
        if (slide.xiStoryRole && slide.xiStoryRole !== 'anchor_narrator') {
          errors.push(`Slot ${slide.slotIndex}（尾帧）曦必须以常服主播身份出镜（xiStoryRole="anchor_narrator"）`);
        }
        if (!slide.xiExpression || !slide.xiPoseAndAction) {
          errors.push(`Slot ${slide.slotIndex}（尾帧曦出镜）缺少具体的 xiExpression 或 xiPoseAndAction`);
        }
      } else {
        const isAllowedMiddleKind =
          slide.frameKind === 'story_world_illustration'
          || slide.frameKind === 'xi_story_observer'
          || slide.frameKind === 'xi_reaction_cut';
        if (!isAllowedMiddleKind) {
          errors.push(`Slot ${slide.slotIndex}（中段 Mode B 分镜）frameKind 必须为 "story_world_illustration" / "xi_story_observer" / "xi_reaction_cut"（收到 "${String(slide.frameKind ?? '')}"）`);
        }
        if (
          slide.xiStoryRole === 'multi_role_cosplay'
          || slide.xiStoryRole === 'bounded_roleplay'
          || Boolean(slide.rolePropOrOuterwear?.trim())
          || Boolean(slide.xiRoleCostume?.trim())
        ) {
          errors.push(`Slot ${slide.slotIndex}（Mode B 中段帧）严禁 Cosplay 或换装（禁止 multi_role_cosplay / bounded_roleplay / xiRoleCostume / rolePropOrOuterwear），曦全程保持现代常服`);
        }
        if (slide.frameKind === 'xi_story_observer' || slide.frameKind === 'xi_reaction_cut') {
          if (!slide.xiExpression || !slide.xiPoseAndAction) {
            errors.push(`Slot ${slide.slotIndex}（${slide.frameKind} 曦入画帧）缺少具体的 xiExpression 或 xiPoseAndAction`);
          }
        }
      }

      if (!slide.visibleEvent || [...slide.visibleEvent.trim()].length < 4) {
        errors.push(`Slot ${slide.slotIndex} 缺少 v3 必填字段 visibleEvent（单一可见戏剧事件）`);
      }
      if (!slide.emotionalShift || [...slide.emotionalShift.trim()].length < 2) {
        errors.push(`Slot ${slide.slotIndex} 缺少 v3 必填字段 emotionalShift（情绪推进）`);
      }
      if (!slide.continuityFromPrev || [...slide.continuityFromPrev.trim()].length < 2) {
        errors.push(`Slot ${slide.slotIndex} 缺少 v3 必填字段 continuityFromPrev（与上一帧的时空承接）`);
      }
      const intentText = (slide.sceneIntentEn ?? slide.scenePromptEn ?? '').trim();
      if (intentText.length < 16) {
        errors.push(`Slot ${slide.slotIndex} 缺少具体的英文 sceneIntentEn（≥ 16 字符）`);
      } else {
        assertPureEnglishField(`Slot ${slide.slotIndex}.sceneIntentEn`, intentText);
      }
      assertPureEnglishField(`Slot ${slide.slotIndex}.foregroundPropEn`, slide.foregroundPropEn);
      assertPureEnglishField(`Slot ${slide.slotIndex}.lightingAndAtmosphereEn`, slide.lightingAndAtmosphereEn);
      assertPureEnglishField(`Slot ${slide.slotIndex}.continuityFromPrevEn`, slide.continuityFromPrevEn);
      assertPureEnglishField(`Slot ${slide.slotIndex}.xiExpressionEn`, slide.xiExpressionEn);
      assertPureEnglishField(`Slot ${slide.slotIndex}.xiPoseAndActionEn`, slide.xiPoseAndActionEn);
      if (opts?.mode === 'v3_strict' && isXiOnScreenFrameKind(slide.frameKind)) {
        if (!slide.xiExpressionEn?.trim()) {
          errors.push(`Slot ${slide.slotIndex}（${slide.frameKind} 曦出镜帧）缺少纯英文 xiExpressionEn`);
        }
        if (!slide.xiPoseAndActionEn?.trim()) {
          errors.push(`Slot ${slide.slotIndex}（${slide.frameKind} 曦出镜帧）缺少纯英文 xiPoseAndActionEn`);
        }
      }

      if (!isFirstSlide && (slide.overlayText ?? '').trim().length > 0) {
        errors.push(`Slot ${slide.slotIndex} 必须保持洁净画幅，overlayText 必须为空字符串`);
      }
      if (opts?.controlledSfxCues?.length && slide.sfxCue && !opts.controlledSfxCues.includes(slide.sfxCue)) {
        errors.push(`Slot ${slide.slotIndex} 的 sfxCue "${slide.sfxCue}" 不在受控音效枚举内`);
      }

      const line = (slide.voiceoverLine ?? '').trim();
      const lineLen = [...line.replace(/\s+/g, '')].length;
      totalVoiceoverChars += lineLen;
      if (isLastSlide && slide.continuesToNextSlide === true) {
        errors.push(`Slot ${slide.slotIndex}（尾帧）不允许设置 continuesToNextSlide=true`);
      }
      if (line.length > 0 && slide.continuesToNextSlide !== true && !WHOLE_SENTENCE_END_RE.test(line)) {
        errors.push(`Slot ${slide.slotIndex} 的 voiceoverLine 未以完整句末标点（。！？!?）结尾，若需跨镜续句请显式标记 continuesToNextSlide=true：「${line.slice(-16)}」`);
      }
      if (lineLen < 4 || lineLen > 65) {
        errors.push(`Slot ${slide.slotIndex} 的 voiceoverLine 需在自然叙事安全区间 4–65 字内（按画面与意群节奏灵活切镜，当前 ${lineLen} 字）`);
      }
    } else if (isStoryVideo) {
      if (slide.storyBeat) beatsPresent.add(slide.storyBeat);
      else errors.push(`Slot ${slide.slotIndex} 缺少 storyBeat（hook/setup/turn/climax/aftertaste）`);

      const VALID_ROLES = new Set<XiStoryRole>([
        'anchor_narrator',
        'bounded_roleplay',
        'lecturer',
        'narrator_observer',
        'participant',
        'multi_role_cosplay',
      ]);
      if (!slide.xiStoryRole || !VALID_ROLES.has(slide.xiStoryRole)) {
        errors.push(`Slot ${slide.slotIndex} 缺少有效的 xiStoryRole（anchor_narrator/bounded_roleplay/lecturer/narrator_observer/participant/multi_role_cosplay），故事视频每帧均需由曦出镜演绎`);
      }
      const costumeLen = [...(slide.xiRoleCostume ?? '').trim()].length;
      const hasFallbackAnchorOutfit = Boolean(contract.visualBible?.anchorOutfitEn?.trim()) || Boolean(contract.continuityLock.xiOutfit?.trim());
      if (costumeLen < 6 && !hasFallbackAnchorOutfit) {
        errors.push(`Slot ${slide.slotIndex} 缺少服装定义：请填写 visualBible.anchorOutfitEn（主播常服基准）或本帧 xiRoleCostume（≥ 6 字）`);
      }
      if (!slide.xiExpression || !slide.xiPoseAndAction) {
        errors.push(`Slot ${slide.slotIndex} 缺少具体的 xiExpression 或 xiPoseAndAction（曦全程出镜每帧均需明确神态与表演动作）`);
      }

      const line = (slide.voiceoverLine ?? '').trim();
      const lineLen = [...line.replace(/\s+/g, '')].length;
      totalVoiceoverChars += lineLen;
      // Legacy story_video compatibility: accept 8-90 chars per frame (supporting both v2 short and Phase 3.5 complete storytelling).
      if (lineLen < 8 || lineLen > 90) {
        errors.push(`Slot ${slide.slotIndex} 的口播句 voiceoverLine 需控制在 8–90 字（当前 ${lineLen} 字）`);
      }

      const briefLen = [...(slide.sceneVisualBrief ?? '').trim()].length;
      const promptEnLen = (slide.scenePromptEn ?? slide.sceneIntentEn ?? '').trim().length;
      if (briefLen < 10 && promptEnLen < 16) {
        errors.push(`Slot ${slide.slotIndex} 缺少具体的 sceneVisualBrief（≥ 10 字）或 scenePromptEn（≥ 16 字符），请交代曦所处的 2D 故事舞台、道具与光影氛围`);
      }
    } else {
      if (effectiveSlotKind === 'ai_photo' && slide.castMode === 'owner_and_xi' && !slide.ownerAction) {
        warnings.push(`Slot ${slide.slotIndex} 为 owner_and_xi 模式，建议填写主理人自然动作 ownerAction`);
      }
      if (effectiveSlotKind === 'ai_photo' && slide.role !== 'note_card' && slide.castMode !== 'story_scene' && (!slide.xiExpression || !slide.xiPoseAndAction)) {
        errors.push(`Slot ${slide.slotIndex} 缺少具体的 xiExpression 或 xiPoseAndAction`);
      }
    }

    const overlayLen = [...(slide.overlayText ?? '')].length;
    if (!isStoryVideo) {
      if (slide.slotIndex === 1 && overlayLen > 12) {
        warnings.push(`Slot 1 封面副标题建议 ≤ 12 字或留空（当前 ${overlayLen} 字）`);
      } else if (slide.slotIndex > 1 && slide.role !== 'note_card' && overlayLen > 0) {
        if (overlayLen < 6 || overlayLen > 18) {
          warnings.push(`Slot ${slide.slotIndex} 图上短字建议 6–14 字（当前 ${overlayLen} 字）`);
        }
      }
    }

    if (overlayLen >= 5) {
      const overlap = computeOverlayCaptionOverlap(slide.overlayText, fullCaptionCombined);
      if (overlap >= 0.72) {
        overlayOverlapSlides.push(slide.slotIndex);
        errors.push(`Slot ${slide.slotIndex} 的图上短字「${slide.overlayText}」与底部正文/标题高度复读（重叠度 ${Math.round(overlap * 100)}%），请改为互补内心戏`);
      }
    }
  }

  if (isStoryVideo) {
    if (!beatsPresent.has('hook')) errors.push('story_video 缺少开篇 hook 悬念钩子帧');
    if (!beatsPresent.has('turn') && !beatsPresent.has('climax')) errors.push('story_video 缺少转折（turn）或高潮（climax）推进帧');
    if (!beatsPresent.has('aftertaste')) errors.push('story_video 缺少结尾余韵（aftertaste）收束帧');
    if (contract.slides[0]?.storyBeat && contract.slides[0].storyBeat !== 'hook') {
      warnings.push('建议第 1 帧使用 storyBeat="hook" 立即抛出悬念钩子');
    }
    if (contract.slides[contract.slides.length - 1]?.storyBeat && contract.slides[contract.slides.length - 1]!.storyBeat !== 'aftertaste') {
      warnings.push('建议最后一帧使用 storyBeat="aftertaste" 留下余韵');
    }
    if (isV3StoryVideo) {
      const xiSlideCount = contract.slides.filter((s) => isXiOnScreenFrameKind(s.frameKind)).length;
      const xiRatio = contract.slides.length > 0 ? xiSlideCount / contract.slides.length : 0;
      const xiPct = Math.round(xiRatio * 100);
      if (xiRatio > 0.55) {
        errors.push(`douyin_storyboard_v3_0 全片含曦镜头占比过高（当前 ${xiSlideCount}/${contract.slides.length} = ${xiPct}% > 55%），请把更多画面留给故事本身`);
      }
      if (totalVoiceoverChars < 140 || totalVoiceoverChars > 1350) {
        errors.push(`douyin_storyboard_v3_0 全片口播总字数需在弹性安全区间 140–1350 字内（适配 short / standard / extended，当前 ${totalVoiceoverChars} 字）`);
      }
    } else if (totalVoiceoverChars < 140 || totalVoiceoverChars > 1250) {
      errors.push(`story_video 全片口播总字数需控制在 140–1250 字（推荐 420–1100 字，当前 ${totalVoiceoverChars} 字）`);
    }
    const activeSfxSlides = contract.slides.filter((s) => Boolean(s.sfxCue && s.sfxCue !== 'none'));
    if (activeSfxSlides.length > MAX_ACTIVE_SFX_CUES) {
      errors.push(`story_video 非 none 音效 sfxCue 超限：当前 ${activeSfxSlides.length} 处（硬上限 ≤ ${MAX_ACTIVE_SFX_CUES} 处），请克制保留关键转折点音效`);
    }
    const joinedSlidesVoiceover = contract.slides.map((s) => (s.voiceoverLine ?? '').trim()).join('');
    const bodyVoiceoverOverlap = computeOverlayCaptionOverlap(contract.captionCopy.body, joinedSlidesVoiceover);
    if (bodyVoiceoverOverlap >= 0.65) {
      errors.push(`story_video 底部正文与视频口播高度复述（重叠度 ${Math.round(bodyVoiceoverOverlap * 100)}% ≥ 65%），请改为曦的槽点、脑洞或评论区互动反问而非剧情梗概`);
    }
    const anchorSources = [
      ...(contract.sourceFactAnchors ?? []),
      ...(contract.narrativeScript?.causalChain ?? []),
    ];
    const anchorEntities = anchorSources.flatMap((a) => [...a.matchAll(/《[^》]{2,24}》/g)].map((m) => m[0]));
    const vagueGuard = checkNamedEntitiesAndVagueRefs(joinedSlidesVoiceover, [...new Set(anchorEntities)]);
    errors.push(...vagueGuard.errors);
    warnings.push(...vagueGuard.warnings);
    if (contract.narrativeScript) {
      if (!contract.narrativeScript.coreQuestion.trim()) {
        errors.push('narrativeScript.coreQuestion 不能为空（需一句话说清本期核心主线）');
      }
      if (contract.narrativeScript.causalChain.length < 3) {
        errors.push(`narrativeScript.causalChain 至少需要 3 步清晰因果链（当前 ${contract.narrativeScript.causalChain.length} 步）`);
      }
      const fullVoice = contract.narrativeScript.fullVoiceover.trim();
      if (fullVoice) {
        const forwardCoverage = computeOverlayCaptionOverlap(fullVoice, joinedSlidesVoiceover);
        const reverseCoverage = computeOverlayCaptionOverlap(joinedSlidesVoiceover, fullVoice);
        const coverage = Math.min(forwardCoverage, reverseCoverage);
        if (coverage < 0.55) {
          errors.push(`narrativeScript.fullVoiceover 与各帧 voiceoverLine 拼接结果严重脱节（双向覆盖率 ${Math.round(coverage * 100)}% < 55%），请先写完整口播稿再按意群拆帧`);
        }
      }
    } else {
      warnings.push('建议先编写 narrativeScript（coreQuestion / jargonTranslations / causalChain / fullVoiceover）再拆帧，以确保脱离画面也能 100% 听懂');
    }
    const hasAnyHighlight = contract.slides.some((s) => Array.isArray(s.highlightTerms) && s.highlightTerms.length > 0);
    if (!hasAnyHighlight) {
      warnings.push('建议在关键帧填写 1–2 个 highlightTerms 核心实体或概念词，以激活字幕暖金高亮');
    }
    const ownerSlides = contract.slides.filter((s) => s.castMode === 'owner_and_xi');
    if (ownerSlides.length > 0) {
      errors.push(`story_video 禁止主理人出镜（owner_and_xi），全部帧均由曦以 story_scene 或 solo_xi 形式演绎`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    metrics: {
      contentFormat,
      titleChars,
      bodyChars,
      bodyLines: bodyLinesList.length,
      firstLineChars,
      slideCount: contract.slides.length,
      totalVoiceoverChars,
      duplicateShotTypes,
      consecutiveShotCategoryRuns,
      overlayOverlapSlides,
    },
  };
}

/**
 * Persists `StoryboardContract` to `<taskDir>/storyboard.json` and returns a compact summary
 * so tool receipts stay well below 7,500 chars.
 */
export function persistStoryboardContract(
  taskDir: string,
  contract: StoryboardContract,
  validation?: StoryboardValidationResult,
): { filePath: string; summary: Record<string, unknown> } {
  mkdirSync(taskDir, { recursive: true });
  const filePath = join(taskDir, 'storyboard.json');
  const isStoryVideo = contract.contentFormat === 'story_video';
  const isV3 = isStoryVideo && (
    contract.schemaVersion === 'douyin_storyboard_v3_0'
    || Boolean(contract.assetLedger)
    || contract.slides.some((s) => Boolean(s.frameKind))
  );
  const schemaVersion = isV3
    ? 'douyin_storyboard_v3_0'
    : (isStoryVideo ? 'douyin_storyboard_v2_0' : 'douyin_storyboard_v1_1');
  const payload = {
    schemaVersion,
    updatedAt: new Date().toISOString(),
    contract: {
      ...contract,
      schemaVersion,
    },
    ...(validation ? { validation } : {}),
  };
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return {
    filePath,
    summary: {
      schemaVersion,
      storyboardPath: filePath,
      contentFormat: contract.contentFormat ?? 'graphic_carousel',
      ...(contract.contentPillar ? { contentPillar: contract.contentPillar } : {}),
      ...(contract.storyStyle ? { storyStyle: contract.storyStyle } : {}),
      ...(isStoryVideo ? { hasNarrativeScript: Boolean(contract.narrativeScript) } : {}),
      ...(contract.narrativeScript?.coreQuestion ? { coreQuestion: contract.narrativeScript.coreQuestion } : {}),
      ...(contract.assetLedger ? {
        assetLedgerSummary: {
          characters: contract.assetLedger.storyCharacters.map((c) => c.name),
          locations: contract.assetLedger.storyLocations.map((l) => l.name),
        },
      } : {}),
      ...(contract.topHookTitle ? { topHookTitle: contract.topHookTitle } : {}),
      ...(contract.climaxDropSlotIndex !== undefined ? { climaxDropSlotIndex: contract.climaxDropSlotIndex } : {}),
      seriesTag: contract.seriesTag,
      bgmMood: contract.bgmMood,
      title: contract.captionCopy.title,
      tags: contract.captionCopy.tags,
      slideCount: contract.slides.length,
      slides: contract.slides.map((s) => ({
        slotIndex: s.slotIndex,
        role: s.role,
        castMode: s.castMode,
        ...(s.frameKind ? { frameKind: s.frameKind } : {}),
        ...(s.storyBeat ? { storyBeat: s.storyBeat } : {}),
        ...(s.xiStoryRole ? { xiStoryRole: s.xiStoryRole } : {}),
        ...(s.xiRoleCostume ? { xiRoleCostume: s.xiRoleCostume } : {}),
        ...(s.voiceoverLine ? { voiceoverLine: s.voiceoverLine } : {}),
        ...(s.continuesToNextSlide !== undefined ? { continuesToNextSlide: s.continuesToNextSlide } : {}),
        ...(s.pauseAfterSec !== undefined ? { pauseAfterSec: s.pauseAfterSec } : {}),
        ...(s.transitionType ? { transitionType: s.transitionType } : {}),
        ...(s.motionTier ? { motionTier: s.motionTier } : {}),
        shotType: s.shotType,
        overlayText: s.overlayText,
      })),
    },
  };
}

export function loadStoryboardContract(taskDir: string): StoryboardContract | null {
  const filePath = join(taskDir, 'storyboard.json');
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schemaVersion?: StoryboardContract['schemaVersion'];
      contract?: StoryboardContract;
    };
    if (!parsed?.contract) return null;
    if (parsed.schemaVersion && !parsed.contract.schemaVersion) {
      return { ...parsed.contract, schemaVersion: parsed.schemaVersion };
    }
    return parsed.contract;
  } catch {
    return null;
  }
}
