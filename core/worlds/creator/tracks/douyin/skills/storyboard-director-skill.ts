/**
 * Douyin Storyboard Director & Asset Ledger Skill Sidecar (`skills/storyboard-director-skill.ts`, v4 Phase 2):
 * - Consumes `story_brief.json` + approved `script.json` to emit a strict v3 `StoryboardContract` (`douyin_storyboard_v3_0`).
 * - Enforces:
 *   1. Asset Ledger & Visual Bible up front (`anchorRoomEn`, `anchorOutfitEn`, `storyCharacters[]` 1–6, `storyLocations[]` 1–5).
 *   2. Xi Anchor Opening/Closing + Pure 2D Storybook Middle:
 *      - `slot_01`: `frameKind = 'xi_anchor_opening'`
 *      - `slot_02..slot_{N-1}`: `frameKind = 'story_world_illustration'` (ZERO Xi on-screen, ZERO Xi cosplay; `slot_02` establishes locked character & palette anchor)
 *      - `slot_N`: `frameKind = 'xi_anchor_closing'`
 *   3. Controlled shot budget: 7-9 frames recommended (hard 6-10 frames), matching 200-270 char spoken script (hard 160-300).
 *   4. Pure-English visual fields (`sceneIntentEn`, `continuityFromPrevEn`, `xiExpressionEn`, `xiPoseAndActionEn`,
 *      `presentCharacterIds`, `locationId`, `visualBible.*En`, `assetLedger.*En`) with ZERO Chinese characters.
 *   5. Unified `callCreatorSidecar('storyboard_director')` (`reasoning_effort: 'max'`, `max_tokens: 24576`).
 */
import type { WeChatVisionEndpoint } from '../../../../wechat/vision.ts';
import { callCreatorSidecar } from '../../../shared/sidecar-llm.ts';
import type { CuratedStoryBrief } from '../editorial-curator.ts';
import { STORY_SFX_CATALOG } from '../online-sfx.ts';
import type { StoryScriptContract } from '../story-writing-engine.ts';
import {
  parseStoryboardContract,
  type StoryboardContract,
} from '../storyboard-planner.ts';

export const STORYBOARD_SKILL_MAX_TOKENS = 24576;
export const STORYBOARD_SKILL_REASONING_EFFORT = 'max' as const;

export const CONTROLLED_DOUYIN_BGM_MOODS = [
  '温暖治愈',
  '轻悬疑',
  '日常轻快',
  '克制感性',
  '深夜治愈钢琴',
  '轻快居家吉他',
  '悬疑微光钢琴',
  '轻快俏皮吉他',
  '宇宙探索轻电子',
  '历史人文木吉他',
] as const;

export type ControlledDouyinBgmMood = (typeof CONTROLLED_DOUYIN_BGM_MOODS)[number];

export const CONTROLLED_DOUYIN_SFX_CUES: readonly string[] = [
  'none',
  ...Object.keys(STORY_SFX_CATALOG),
];

export const DEFAULT_XI_V4_ANCHOR_OUTFIT_EN =
  'an off-white zip-up cropped jacket with a vermilion-orange zipper pull over a deep charcoal crewneck top, slate-teal pleated mini skirt, deep charcoal mid-calf socks, and off-white and slate-teal sneakers';

export const DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT = [
  '你是《人类观察日记》2D 潮漫分镜导演工位（Storyboard Director & Asset Ledger Skill，v5.1 故事优先弹性分镜 · Direction A）。',
  '你的职责：基于总编立项简报（story_brief.json）和已过盲审的定稿口播（script.json），以**故事表现力与画面效果最优**为唯一最高目标，输出严格符合 `douyin_storyboard_v3_0` 规范的分镜与资产账本 JSON。',
  '',
  '【核心第一原则：画面服务故事节奏，绝不机械卡字数或凑帧数】',
  '- 不同故事的时长、信息密度与情绪起伏完全不同。**严禁**机械规定「多少字必须拆一帧」「每帧必须停几秒」或为了凑帧数硬切废镜头。',
  '- 完全按照**场景转换、动作推进、关键道具揭示、情绪转折**来自然分镜：平稳交代起因/背景的完整意群可以一整句落在一张信息饱满的好画面里；遇到核心反差、关键道具（如杂志封面/信件/合同/屏幕内容）或情绪反转时，再干脆切特写、俯仰或反应镜把张力拉满。',
  '- 若口播提到观众未必熟悉的品牌、杂志、APP 或机构（如 Vogue、Instagram 等），优先在对应帧的 `sceneIntentEn` 与 `foregroundPropEn` 里把它的直观形态画清楚（可按需用英文双引号标注 1–2 个极短道具词，如 glossy fashion magazine cover titled "VOGUE"），让观众看一眼画面就懂。',
  '',
  '必须遵守 7 条规范：',
  '1. 【资产账本先行（Asset Ledger & Visual Bible，全英文零汉字，统一 Direction A 现代扁平潮漫风）】：',
  '   - `storyStyle` 统一固定为 `"graphic_pop_modern_anime"`（严禁使用旧版油画/厚涂/水彩风格）。',
  '   - 合约顶层必填可选控制字段：`topHookTitle`（<= 12 字顶部吸睛短标题）与 `climaxDropSlotIndex`（全片最高潮/核心转折落地帧号，1-based）。',
  '   - `visualBible` 必填全英文 `anchorRoomEn`、`anchorOutfitEn`（米白拉链短外套+朱红拉链头+深炭灰内搭+灰蓝百褶短裙+运动鞋）、`paletteEn`（带 HEX 色号的高对比扁平潮漫配色）、`worldToneEn`（现代日系扁平潮漫平涂色块+锐利硬阴影+粗细黑墨线）。',
  '   - `assetLedger` 必填 `storyCharacters`（1–6 个中段故事角色，写死纯英文外观 `appearanceEn`，涵盖年龄/性别/发型/服装/标志物，明确现代常服或具体时代服装）和 `storyLocations`（1–5 个独立主场景，写死纯英文 `descriptionEn` 与 `lightingEn`）。',
  '2. 【故事沉浸优先的曦出镜架构（头尾锚点 + 中段按需自然出现，零硬性占比指标，严禁 Cosplay）】：',
  '   - `slot_01`：`frameKind: "xi_anchor_opening"`，`castMode: "story_scene"`，`xiStoryRole: "anchor_narrator"`（曦穿现代常服在书桌前自然开场引出故事）。',
  '   - `slot_N`（最后一帧）：`frameKind: "xi_anchor_closing"`，`castMode: "story_scene"`，`xiStoryRole: "anchor_narrator"`（曦回到书桌前克制收口或留白）。',
  '   - 中段 `slot_02..slot_{N-1}` **默认以纯 2D 故事世界画面（`"story_world_illustration"`）为主**，把舞台完整交给故事人物、事件与道具，保持平稳沉浸的叙事流（注意：**曦不出镜不代表没有口播**——曦以画外音旁白持续讲故事，每一帧都必须填写对应的 `voiceoverLine`）；',
  '   - 仅当剧情出现极强反讽、微妙转折或需要镜头呼吸感时，才可自然穿插少量 `"xi_story_observer"`（曦穿现代常服作为隐形观察员出现在场景角落，人类角色不看她）或 `"xi_reaction_cut"`（轻反应近景），**绝不为了凑出镜率硬插吐槽镜头**（中段可以 0 帧曦，全片含曦占比自然控制在 <= 40% 以内，硬上限 55%）。',
  '   - **硬拦截 `multi_role_cosplay` / `bounded_roleplay` / `xiRoleCostume` / `rolePropOrOuterwear`**：曦全程穿统一现代常服，严禁换装扮演故事角色；**【时代隔离铁律】**：每个 NPC 角色只允许出现在他真实所属的年代与剧情帧中，严禁跨时代串场。',
  '3. 【全英文视觉协议 + Nano Banana 3 正向描述（ZERO Chinese in *En fields）】：',
  '   - 所有传给生图编译器的视觉字段必须使用**纯英文（零汉字）**且采用**正向视觉描述**（严禁写旧油画/水彩/笔触/喷枪等词）：`sceneIntentEn`（<= 280 chars）、`foregroundPropEn`（<= 220 chars）、`lightingAndAtmosphereEn`（<= 240 chars）、`continuityFromPrevEn`（<= 180 chars）、所有含曦出镜帧的 `xiExpressionEn` 与 `xiPoseAndActionEn`、`visualBible.*En`、`assetLedger.*En`。',
  '   - 严禁在 `sceneIntentEn` 或 `continuityFromPrevEn` 中写入 `loc_1`、`char_1` 等内部编号 ID；资产绑定只通过 `presentCharacterIds` 和 `locationId` 表达。',
  '4. 【故事驱动弹性拆帧（全帧必填口播 + 无损覆盖 + 自然节奏）】：',
  '   - **【每帧必填口播】**：从 `slot_01` 到 `slot_N` 的**每一帧**（包括所有中段 `story_world_illustration` 纯故事画面帧）都**必须填写非空中文 `voiceoverLine`**（严禁留空 `""`）。所有帧的 `voiceoverLine` 按顺序拼接后，必须完整无损还原 `approvedScript.spokenScript`（双向覆盖 >= 90%，一字不漏核心真名与因果）。',
  '   - 将 `approvedScript.spokenScript` 无损拆入最适合本故事节奏的帧数（`recommendedFrameRange` 仅为宽松节奏参考，绝非死杠；安全范围 6–40 帧）；',
  '   - **【自然意群切镜】**：每帧 `voiceoverLine` 安全区间 **4–65 字**。遇到戏剧重锤/反转特写可以是一句极短的 5–12 字；平稳叙事的完整意群可以是 25–55 字落在一张强构图画面里。只有当你**主动想用两个对比镜头共同演绎同一句话**（例如全景动作 → 道具特写）时，才把一句拆成两镜并在前镜标 `continuesToNextSlide: true`（尾帧禁止设为 true）；否则以句末标点（`。！？!?`）收束。',
  '   - **【可选导演动效提示】**：仅在确有节奏需要时填写 `pauseAfterSec`、`transitionType`（`"hard_cut" | "black_flash" | "graphic_wipe"`）、`motionTier`（`"tier_A_micro_acting" | "tier_B_ambient_cutaway" | "tier_C_graphic_freeze"`），不必每帧强凑。',
  '   - **【单调情绪节拍与景别交替】**：全片 `storyBeat` 单调递进 `hook → setup → turn → climax → aftertaste`；禁止连续 2 帧相同正面中景对称构图，严禁连续 3 帧同一景别大类（远景/中景/特写/俯仰/意象交替切换），用构图和景别变化推动故事张力。',
  '5. 【受控音频枚举】：',
  `   - \`bgmMood\` 必须从受控枚举中选择：${CONTROLLED_DOUYIN_BGM_MOODS.join(' / ')}。`,
  `   - \`sfxCue\` 仅允许 "none" 或受控音效枚举（${Object.keys(STORY_SFX_CATALOG).join(' / ')}），全片非 "none" 音效 <= 5 处。`,
  '6. 【洁净画幅与零冗余贴字】：',
  '   - `slot_02..N` 的 `overlayText` 必须为空字符串 `""`（`slot_01` 可选 <= 12 字极短钩子或留空）。',
  '7. 【配套抖音发布文案】：',
  '   - `captionCopy.title` <= 16 字；`captionCopy.body` 40–90 字（3–5 短行，不复述口播）；`captionCopy.tags` 3–5 个。',
  '',
  '严格只输出合法 JSON（不要 Markdown 解释文字）：',
  '{',
  '  "schemaVersion": "douyin_storyboard_v3_0",',
  '  "contentFormat": "story_video",',
  '  "contentPillar": "human_quirks|ai_vs_human|life_hack_story|cyber_thought",',
  '  "storyStyle": "graphic_pop_modern_anime",',
  '  "topHookTitle": "<=12字顶部吸睛短标题",',
  '  "climaxDropSlotIndex": 12,',
  '  "seriesTag": "人类观察日记",',
  '  "bgmMood": "温暖治愈",',
  '  "visualBible": {',
  '    "anchorRoomEn": "sleek modern late-night studio desk beside a geometric rain-streaked window with slate-teal and vermilion architectural accents",',
  `    "anchorOutfitEn": "${DEFAULT_XI_V4_ANCHOR_OUTFIT_EN}",`,
  '    "paletteEn": "stylish high-contrast editorial palette in muted slate-teal (#3E5C6E), warm off-white (#F4F1EA), deep charcoal shadows (#1C2026), cool cyan accents (#4EC6E0), and vermilion-orange highlights (#E84A27)",',
  '    "worldToneEn": "hyper-stylized modern Japanese graphic anime film still in a Studio Shaft and contemporary anime MV aesthetic, solid flat matte vector-like color blocking, razor-sharp geometric hard-edged cast shadows, crisp bold-and-thin black ink outlines"',
  '  },',
  '  "assetLedger": {',
  '    "storyCharacters": [{ "id": "char_1", "name": "角色名", "appearanceEn": "locked pure-English visual appearance" }],',
  '    "storyLocations": [{ "id": "loc_1", "name": "主场景名", "descriptionEn": "locked pure-English location description", "lightingEn": "locked pure-English lighting" }]',
  '  },',
  '  "continuityLock": { "xiOutfit": "米白拉链短外套配深炭灰内搭、灰蓝百褶短裙与运动鞋", "environment": "现代深夜几何感书桌与故事主场景", "lighting": "高对比硬阴影、冷青光与朱红点缀光" },',
  '  "captionCopy": { "title": "<=16字", "body": "40-90字短行正文（\\n分行）", "tags": ["标签1", "标签2", "标签3"] },',
  '  "slides": [',
  '    {',
  '      "slotIndex": 1,',
  '      "frameKind": "xi_anchor_opening",',
  '      "storyBeat": "hook",',
  '      "xiStoryRole": "anchor_narrator",',
  '      "shotType": "中近景书桌镜头",',
  '      "visibleEvent": "曦在现代几何书桌前抬头看向镜头引出故事起因",',
  '      "emotionalShift": "好奇专注引入故事",',
  '      "continuityFromPrev": "全片开场锚点建场",',
  '      "continuityFromPrevEn": "Opening establishing shot at Xi sleek modern studio desk introducing the story.",',
  '      "sceneIntentEn": "Medium close-up of Xi seated at her sleek modern studio desk beside a geometric rain-streaked window, leaning forward toward the camera in her off-white zip-up cropped jacket.",',
  '      "foregroundPropEn": "a clean matte notebook, a minimalist ceramic mug, and a sharp-edged desk lamp rim along the lower desk edge",',
  '      "lightingAndAtmosphereEn": "crisp high-contrast studio key light casting razor-sharp geometric hard shadows across her off-white jacket, paired with cool cyan window rim light (#4EC6E0) and vermilion accents (#E84A27)",',
  '      "xiExpression": "眼神专注带点好奇笑意看向镜头",',
  '      "xiExpressionEn": "focused curious gaze with a subtle knowing smile looking toward the viewer",',
  '      "xiPoseAndAction": "双手轻放桌面微微前倾",',
  '      "xiPoseAndActionEn": "leaning slightly forward with hands resting lightly near an open matte notebook on the desk",',
  '      "voiceoverLine": "自然流畅的开场句，交代故事引人入胜的起因或反差。",',
  '      "highlightTerms": ["关键词"],',
  '      "sfxCue": "none",',
  '      "overlayText": ""',
  '    },',
  '    {',
  '      "slotIndex": 2,',
  '      "frameKind": "story_world_illustration",',
  '      "storyBeat": "setup",',
  '      "presentCharacterIds": ["char_1"],',
  '      "locationId": "loc_1",',
  '      "shotType": "广角远景建场",',
  '      "visibleEvent": "故事主场景建场并清晰展现主角与核心道具",',
  '      "emotionalShift": "平稳展开故事背景",',
  '      "continuityFromPrev": "从曦的书桌自然切入故事主场景",',
  '      "continuityFromPrevEn": "Clean visual cut from the studio desk into the main story location establishing the protagonist and setting.",',
  '      "sceneIntentEn": "Wide establishing shot of the modern fashion editorial office showing the protagonist at a sleek conference table beside a glossy magazine cover titled \"VOGUE\" in flat matte graphic anime color blocking and crisp ink outlines.",',
  '      "foregroundPropEn": "a stack of glossy fashion magazines, a sleek silver laptop edge, and a vermilion lanyard along the foreground desk corner",',
  '      "lightingAndAtmosphereEn": "clean overhead geometric light shafts cutting sharp deep-charcoal cast shadows (#1C2026) across muted slate-teal walls (#3E5C6E) and warm off-white surfaces (#F4F1EA)",',
  '      "xiExpression": "",',
  '      "xiPoseAndAction": "",',
  '      "voiceoverLine": "按自然意群落在本帧的完整故事口播，平稳交代人物与背景。",',
  '      "continuesToNextSlide": false,',
  '      "transitionType": "hard_cut",',
  '      "motionTier": "tier_B_ambient_cutaway",',
  '      "highlightTerms": ["关键真名"],',
  '      "sfxCue": "none",',
  '      "overlayText": ""',
  '    }',
  '  ]',
  '}',
].join('\n');

function extractJsonObjectString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  const unfenced = fenced ? fenced[1]!.trim() : trimmed;
  if (unfenced.startsWith('{') && unfenced.endsWith('}')) return unfenced;
  const first = unfenced.indexOf('{');
  const last = unfenced.lastIndexOf('}');
  if (first >= 0 && last > first) return unfenced.slice(first, last + 1);
  return unfenced;
}

export interface GenerateStoryboardSkillOptions {
  brief: CuratedStoryBrief;
  script: StoryScriptContract;
  endpoint: WeChatVisionEndpoint;
  availableSfxIds?: readonly string[];
  validationErrors?: readonly string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type GenerateStoryboardSkillResult =
  | {
      ok: true;
      contract: StoryboardContract;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Invokes the independent Storyboard Director Skill Sidecar via `callCreatorSidecar('storyboard_director')`
 * (`reasoning_effort: 'max'`, `max_tokens: 24576`) to compile `story_brief.json` + approved `script.json`
 * into a v3 `StoryboardContract`.
 */
export interface RecommendedFrameRange {
  spokenChars: number;
  middleTarget: number;
  minFrames: number;
  maxFrames: number;
  range: [number, number];
}

function clampInt(val: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, val));
}

/**
 * Computes a soft, story-driven reference frame range from approved spoken script length (v5.1):
 * - Scales naturally across short (~180-280c -> ~7-15f), standard (~400-480c -> ~14-25f),
 *   and extended (~750-1100c -> ~28-38f) stories.
 * - Intended purely as a loose pacing hint; the director decides exact shot boundaries by visual story beats.
 */
export function computeRecommendedFrameRange(spokenScript: string): RecommendedFrameRange {
  const spokenChars = [...String(spokenScript ?? '').trim()].length;
  const middleTarget = Math.max(6, Math.round(spokenChars / 24));
  const minFrames = clampInt(middleTarget - 3, 6, 30);
  const maxFrames = clampInt(middleTarget + 5, minFrames + 4, 38);
  return {
    spokenChars,
    middleTarget,
    minFrames,
    maxFrames,
    range: [minFrames, maxFrames],
  };
}

export async function generateStoryboardViaSkillSidecar(
  opts: GenerateStoryboardSkillOptions,
): Promise<GenerateStoryboardSkillResult> {
  const allowedSfx = opts.availableSfxIds?.length
    ? ['none', ...new Set(opts.availableSfxIds.filter((s) => s && s !== 'none'))]
    : CONTROLLED_DOUYIN_SFX_CUES;
  const recommendedFrameRange = computeRecommendedFrameRange(opts.script.spokenScript);

  const userPayload = {
    storyBrief: {
      ...(opts.brief.durationTier ? { durationTier: opts.brief.durationTier } : {}),
      pillar: opts.brief.pillar,
      coreStoryOneLine: opts.brief.coreStoryOneLine,
      protagonistAndConflict: opts.brief.protagonistAndConflict,
      ...(opts.brief.originMeta ? { originMeta: opts.brief.originMeta } : {}),
      ...(opts.brief.keySceneMoments?.length ? { keySceneMoments: opts.brief.keySceneMoments } : {}),
      fourBeatArc: opts.brief.fourBeatArc,
      allowedFacts: opts.brief.allowedFacts,
      forbiddenTangents: opts.brief.forbiddenTangents,
    },
    approvedScript: {
      pillar: opts.script.pillar,
      logline: opts.script.logline,
      namedEntities: opts.script.namedEntities,
      sourceFactAnchors: opts.script.sourceFactAnchors,
      beatChain: opts.script.beatChain,
      spokenScript: opts.script.spokenScript,
      ...(opts.script.captionCopy ? { captionCopy: opts.script.captionCopy } : {}),
    },
    recommendedFrameRange,
    controlledAudio: {
      bgmMoods: CONTROLLED_DOUYIN_BGM_MOODS,
      sfxCues: allowedSfx,
    },
    ...(opts.validationErrors?.length
      ? {
          fixValidationErrors: [...opts.validationErrors],
          instruction: '上一版分镜未通过代码校验，请逐条修复 fixValidationErrors（特别确保所有 *En 字段为纯英文零汉字）后重新输出完整合法的 douyin_storyboard_v3_0 JSON。',
        }
      : {}),
  };

  const sidecarRes = await callCreatorSidecar({
    profile: 'storyboard_director',
    endpoint: opts.endpoint,
    messages: [
      { role: 'system', content: DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
  });

  if (!sidecarRes.ok) {
    return {
      ok: false,
      error: `storyboard skill sidecar failed: ${sidecarRes.error}`,
    };
  }

  const contract = parseStoryboardContract(extractJsonObjectString(sidecarRes.content));
  if (!contract) {
    return {
      ok: false,
      error: 'storyboard skill sidecar returned unparseable StoryboardContract JSON',
    };
  }

  // Ensure v3 metadata defaults & canonical storyBeat values are normalized cleanly
  contract.schemaVersion = 'douyin_storyboard_v3_0';
  contract.contentFormat = 'story_video';
  if (!contract.storyStyle || contract.storyStyle === 'painterly_cinema_concept') contract.storyStyle = 'graphic_pop_modern_anime';
  const totalSlides = contract.slides.length;
  for (let i = 0; i < totalSlides; i++) {
    const sl = contract.slides[i]!;
    if (!sl.storyBeat) {
      if (i === 0) sl.storyBeat = 'hook';
      else if (i === totalSlides - 1) sl.storyBeat = 'aftertaste';
      else if (i === totalSlides - 2) sl.storyBeat = 'climax';
      else if (i === Math.floor(totalSlides / 2)) sl.storyBeat = 'turn';
      else sl.storyBeat = 'setup';
    }
  }
  if (!contract.contentPillar) contract.contentPillar = opts.script.pillar;
  if (!contract.sourceFactAnchors?.length && opts.script.sourceFactAnchors.length) {
    contract.sourceFactAnchors = opts.script.sourceFactAnchors.slice(0, 6);
  }
  if (!contract.narrativeScript) {
    contract.narrativeScript = {
      coreQuestion: opts.script.logline,
      jargonTranslations: [],
      causalChain: opts.script.beatChain.slice(0, 6).map((b) => `${b.step}. ${b.spokenBeat}`),
      fullVoiceover: opts.script.spokenScript,
    };
  }
  if (contract.visualBible) {
    if (!contract.continuityLock.xiOutfit) contract.continuityLock.xiOutfit = contract.visualBible.anchorOutfitEn;
    if (!contract.continuityLock.environment) contract.continuityLock.environment = contract.visualBible.worldToneEn || contract.visualBible.anchorRoomEn || 'modern Japanese graphic anime studio and story world';
    if (!contract.continuityLock.lighting) contract.continuityLock.lighting = contract.visualBible.paletteEn || 'high-contrast geometric hard shadows with cool cyan and vermilion accents';
  }

  return { ok: true, contract };
}
