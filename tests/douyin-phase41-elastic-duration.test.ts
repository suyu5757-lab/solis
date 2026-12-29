/**
 * Phase 4.1 Elastic Duration & Polish Regression Suite:
 * 1. Dual elastic duration tiers (standard 420-750 chars / extended 750-1100 chars, max 1250, beatChain 5-14).
 * 2. Chinese Douyin audience common-sense anti-projection veto & colloquial foreign names/terms.
 * 3. Dynamic frame count (8-26 frames + recommendedFrameRange), middle-frame 3-tier voiceover gate
 *    (rec 30-50 / warn 59-72 / hard error >72), contact-sheet 4x4 pagination with slot_01+slot_02 anchors,
 *    and Step 6 dynamic auto-drop threshold Math.max(2, Math.ceil(totalSlides * 0.12)).
 * 4. Internal ID leakage cleanup (`loc_1`, `char_1`) in storyboard prompt & visual-director `cleanText()`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT,
  parseEditorialCuratorResponse,
  type CuratedStoryBrief,
} from '../core/worlds/creator/tracks/douyin/editorial-curator.ts';
import {
  DOUYIN_BLIND_LISTENER_CRITIC_PROMPT,
  DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT,
  STORY_SCRIPT_EXTENDED_REC_MAX_CHARS,
  STORY_SCRIPT_EXTENDED_REC_MIN_CHARS,
  STORY_SCRIPT_MAX_CHARS,
  STORY_SCRIPT_REC_MAX_CHARS,
  STORY_SCRIPT_REC_MIN_CHARS,
  getStoryScriptRecommendedRange,
  validateStoryScriptDeterministic,
  type StoryScriptContract,
} from '../core/worlds/creator/tracks/douyin/story-writing-engine.ts';
import {
  DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT,
  buildStoryScriptSkillUserPayload,
} from '../core/worlds/creator/tracks/douyin/skills/story-script-skill.ts';
import {
  DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT,
  computeRecommendedFrameRange,
  generateStoryboardViaSkillSidecar,
} from '../core/worlds/creator/tracks/douyin/skills/storyboard-director-skill.ts';
import {
  persistStoryboardContract,
  validateStoryboardContract,
  type StoryboardContract,
  type StoryBeatType,
} from '../core/worlds/creator/tracks/douyin/storyboard-planner.ts';
import { compileStoryVisualPrompt } from '../core/worlds/creator/tracks/douyin/visual-director.ts';
import {
  CONTACT_SHEET_MAX_CELLS,
  planContactSheetPages,
} from '../core/worlds/creator/shared/contact-sheet.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';
import { CreatorPostStore, computeFileSha256 } from '../core/worlds/creator/shared/post-store.ts';
import { parseStorySceneQaJson } from '../core/worlds/creator/shared/vision-qa.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix = 'douyin-phase41-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function asOutcome(raw: unknown): { text: string; failed?: boolean } {
  return typeof raw === 'string' ? { text: raw, failed: false } : (raw as { text: string; failed?: boolean });
}

function writeSolidPng(out: string, w: number, h: number, rgb: [number, number, number]): void {
  const crc32 = (b: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) {
      c ^= b[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowSize = 1 + w * 3;
  const raw = Buffer.alloc(rowSize * h);
  for (let y = 0; y < h; y++) {
    const off = y * rowSize;
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = rgb[0];
      raw[off + 2 + x * 3] = rgb[1];
      raw[off + 3 + x * 3] = rgb[2];
    }
  }
  writeFileSync(out, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

function buildStoryBrief(durationTier: 'standard' | 'extended' = 'extended'): CuratedStoryBrief {
  return {
    version: 2,
    durationTier,
    pillar: 'human_quirks',
    coreStoryOneLine: '1917年美国反公制漫画大战，一把尺子吵成了百年执念',
    threeSecondHookSeed: '美国人为了拒绝厘米，把公制画成了恶魔？',
    protagonistAndConflict: '美国计量学会与机械厂副总裁联手阻击全国公制法案',
    causalMechanism: '大厂不愿自掏腰包重做整条英制产线与模具，遂通过反公制漫画施压国会。',
    fourBeatArc: {
      setup: '1917年美国商会正推动全国改用公制，机械厂大老板立刻反对。',
      development: '一家机械厂副总裁联合老牌机械杂志成立游说组织阻击提案。',
      turn: '反公制游说组织在报纸头版连载讽刺漫画，把米尺画成铁链。',
      resolution: '百年后美国仍用英里加仑，1999年NASA因此撞毁火星探测器。',
    },
    allowedFacts: [
      '1917年美国计量学会发动反公制宣传',
      '一家老牌机械杂志主编参与反公制论战',
      '一家机械厂副总裁担心更换螺丝模具成本',
      '1999年NASA火星气候轨道器因单位混淆损毁',
      '全美公路限速至今使用英里',
      '反公制漫画把公制尺画成铁链',
    ],
    keySceneMoments: [
      '报社印刷间连夜印制反公制漫画头版',
      '机械厂车间堆积如山的旧英制螺丝模具',
      '国会听证会上议员面对海量抗议信件',
      '超市货架上标着加仑的牛奶桶',
      '火星轨道器坠入大气层燃起火光',
    ],
    forbiddenTangents: ['不要展开英国脱欧', '不要扯无关物理公式'],
    sourceNodeIds: ['node-p41-1'],
    sourceUrls: ['https://example.test/anti-metric'],
    gate: {
      hasSingleClearStory: true,
      notReviewOrEncyclopedia: true,
      hasVisualNarrativeArc: true,
      fitsXiVoice: true,
      hasCompleteSourceStory: true,
      hasClearCausalMechanism: true,
    },
    curatedBy: 'editorial_curator_sidecar',
    curatedAt: '2026-12-08T00:00:00.000Z',
  };
}

function buildExtendedScript(beatCount = 12): StoryScriptContract {
  const connectors = ['hook', 'setup', 'therefore', 'but', 'escalation', 'but', 'therefore', 'escalation', 'turn', 'therefore', 'escalation', 'payoff'] as const;
  const sampleSentences = [
    '美国人为了拒绝厘米，把公制画成了恶魔？',
    '一九一七年，美国商会准备推动全国改用公制，本来以为只是换把尺子。当时一战打得火热，欧洲盟友全用米和公斤，美国送去前线的零件却全是英寸，根本对不上号。',
    '结果一家机械厂副总裁立刻跳出来反对，还拉着一家老牌机械杂志一起开火。这位副总裁逢人就说，公制根本不适合美国工厂，谁推公制就是在砸工人饭碗。',
    '他们悄悄成立了美国计量学会，砸下重金，请漫画家在报纸头版连载讽刺画。整整一年，全美大小报摊天天都能看到反公制漫画，连路边杂货店都贴满海报。',
    '漫画里把米尺画成锁住工人的铁链，吓唬家庭主妇说，以后买菜做饭都算不清账。他们甚至夸张地说，一旦换了公斤和米，连菜市场奸商都会趁机哄抬物价。',
    '看到这你可能会问，不过是换一套刻度，大厂老板至于这么拼命吗？其实真正让他们睡不着觉的，根本不是什么习惯问题，而是账本上实打实的真金白银。',
    '全美工厂的旧车床、螺丝模具和图纸全是英制的，早就用了几十年。老牌大厂靠着这套封闭标准稳坐行业头把交椅，根本不想花大钱去重新校准整套生产线。',
    '一旦强制切换公制，大厂就得自掏腰包重做整条产线，中小企业反而更容易弯道超车。所以这位副总裁宁可砸钱打舆论战，也不肯掏一分钱去换车间里的旧模具。',
    '于是游说组织把商业账包装成爱国战，印了满大街传单，把公制说成欧洲贵族的阴谋。他们甚至画了漫画，说改用公制以后连棒球场都得拆了重修，吓得市民直摇头。',
    '国会议员看着雪片般飞来的抗议信，权衡完选票压力，最后真的把提案压进抽屉。明明是一场帮工厂提效的技术升级，硬生生被一波漫画带偏，直接吵成了胎死腹中。',
    '这一压就是一百多年，一九九九年NASA还因为公英制算错，撞毁了一点二五亿美元探测器。造飞船的团队按英制算推力，地面控制中心却按公制收数据，飞船直接烧成了灰。',
    '一把尺子硬生生吵成了百年执念，要是明天突然让你改用英尺算身高，你能忍住不崩溃吗？',
  ];
  const beatChain = Array.from({ length: beatCount }, (_, idx) => ({
    step: idx + 1,
    connector: connectors[idx % connectors.length]!,
    sceneAction: `Historical beat scene ${idx + 1} depicting the 1917 metric conflict`,
    spokenBeat: sampleSentences[idx % sampleSentences.length]!,
  }));
  const spokenScript = beatChain.map((b) => b.spokenBeat).join('');
  return {
    version: 1,
    durationTier: 'extended',
    pillar: 'human_quirks',
    logline: '1917年美国反公制漫画大战，一把尺子吵成了百年执念',
    namedEntities: ['美国计量学会', 'NASA'],
    sourceFactAnchors: [
      '1917年美国计量学会发动反公制宣传',
      '1999年NASA因公英制混淆撞毁火星探测器',
    ],
    openLoops: [{ question: '大厂老板为什么拼命阻击公制？', plantedAtStep: 1, payoffAtStep: beatCount }],
    beatChain,
    spokenScript,
    revisionCount: 0,
  };
}

function buildV3Storyboard(slideCount: number, middleVoiceOverride?: (idx: number) => string): StoryboardContract {
  const shotPool = ['中近景书桌', '广角远景建场', '特写报纸头版', '俯拍车间模具', '仰拍国会台阶'];
  const slides = Array.from({ length: slideCount }, (_, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === slideCount - 1;
    const progress = idx / Math.max(1, slideCount - 1);
    const storyBeat: StoryBeatType = isFirst
      ? 'hook'
      : isLast
        ? 'aftertaste'
        : progress < 0.45
          ? 'setup'
          : progress < 0.72
            ? 'turn'
            : 'climax';
    const isXiMid = !isFirst && !isLast && idx % 5 < 2;
    const frameKind = isFirst
      ? ('xi_anchor_opening' as const)
      : isLast
        ? ('xi_anchor_closing' as const)
        : isXiMid
          ? (idx % 2 === 0 ? ('xi_story_observer' as const) : ('xi_reaction_cut' as const))
          : ('story_world_illustration' as const);
    const hasXi = isFirst || isLast || isXiMid;
    const voiceoverLine = isFirst
      ? '美国人为了拒绝厘米，把公制画成了恶魔？'
      : isLast
        ? '一把尺子吵成百年执念，习惯的力量真惊人。'
        : middleVoiceOverride
          ? middleVoiceOverride(idx)
          : `第${idx + 1}幕推进，工厂老板在头版反击公制提案。`;
    return {
      slotIndex: idx + 1,
      role: isFirst ? 'anchor_cover' as const : isLast ? 'warm_ending' as const : 'emotion_detail' as const,
      castMode: 'story_scene' as const,
      frameKind,
      storyBeat,
      ...(isFirst || isLast ? { xiStoryRole: 'anchor_narrator' as const } : { presentCharacterIds: ['char_1'], locationId: 'loc_1' }),
      shotType: `${shotPool[idx % shotPool.length]}镜头${idx + 1}`,
      ownerAction: '',
      xiExpression: hasXi ? '好奇挑眉' : '',
      xiPoseAndAction: hasXi ? '轻托下巴看向镜头' : '',
      ...(hasXi ? { xiExpressionEn: 'curious raised eyebrow', xiPoseAndActionEn: 'leaning forward over study desk' } : {}),
      compositionSafeArea: 'full bleed 9:16',
      overlayText: '',
      voiceoverLine,
      visibleEvent: `第${idx + 1}帧戏剧推进事件`,
      emotionalShift: '步步推进',
      continuityFromPrev: idx === 0 ? '开场建场' : '承接上一帧镜头',
      continuityFromPrevEn: idx === 0 ? 'Opening establishing shot at desk.' : 'Smooth match cut continuing from previous scene.',
      sceneIntentEn: `Cinematic painterly still for beat ${idx + 1} showing the 1917 mechanical workshop and press debate.`,
      foregroundPropEn: 'weathered brass calipers, folded broadsheets, and a glass inkwell along the lower desk edge',
      lightingAndAtmosphereEn: 'warm amber pendant lamps contrasting with cool twilight beams through tall factory windows',
      highlightTerms: ['公制'],
      sfxCue: 'none' as const,
    };
  });
  return {
    schemaVersion: 'douyin_storyboard_v3_0',
    contentFormat: 'story_video',
    contentPillar: 'human_quirks',
    storyStyle: 'painterly_cinema_concept',
    visualBible: {
      anchorRoomEn: 'cozy late-night wooden study desk beside a rain-flecked window with warm amber desk lamp',
      anchorOutfitEn: 'light mist-grey open knit cardigan over cream top and dark charcoal pleated midi skirt',
      paletteEn: 'warm golden-amber highlights contrasting against cool cobalt twilight shadows',
      worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork',
    },
    assetLedger: {
      storyCharacters: [
        { id: 'char_1', name: '机械厂副总裁', appearanceEn: 'stern 1917 factory executive in charcoal three-piece wool suit and round spectacles' },
      ],
      storyLocations: [
        { id: 'loc_1', name: '1917机械厂车间', descriptionEn: 'cavernous 1917 American machine shop lined with belt-driven lathes and iron gears', lightingEn: 'warm amber hanging bulbs against cool blue skylight shafts' },
      ],
    },
    seriesTag: '人间观察',
    bgmMood: '轻悬疑',
    continuityLock: {
      xiOutfit: '浅雾灰针织开衫配米白内搭与深灰百褶裙',
      environment: '暖光书桌与1917机械厂',
      lighting: '暖黄台灯与电影冷暖体积光',
    },
    captionCopy: {
      title: '为了拒绝厘米把公制画成恶魔',
      body: '一把尺子居然硬生生吵了一百多年。\n背后全是工厂不愿换模具的真金白银。\n连火星探测器都跟着背了黑锅。\n你见过最离谱的习惯执念是啥？',
      tags: ['人间观察', '历史奇闻', '冷知识'],
    },
    slides,
  };
}

describe('Phase 4.1 Elastic Duration & Polish Regression Suite', () => {
  it('1. Editorial curator & story writing engine support dual elastic duration tiers (standard 420-750 / extended 750-1100, max 1250, beats 5-14)', () => {
    expect(DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT).toContain('durationTier');
    expect(DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT).toContain('standard');
    expect(DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT).toContain('extended');
    expect(DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT).toContain('2.5–3.5 分钟');

    const parseMeta = {
      sourceNodeIds: ['node-1'],
      sourceUrls: ['https://example.test/story'],
      fallbackPillar: 'human_quirks' as const,
      curatedBy: 'editorial_curator_sidecar' as const,
    };
    const passingGate = {
      hasSingleClearStory: true,
      notReviewOrEncyclopedia: true,
      hasVisualNarrativeArc: true,
      fitsXiVoice: true,
      hasCompleteSourceStory: true,
      hasClearCausalMechanism: true,
    };
    const passingAudit = {
      sourceSeemsComplete: true,
      missingEndingOrPaywalled: false,
      needsGuessingToFinish: false,
    };

    // Parse extended tier explicitly
    const parsedExtended = parseEditorialCuratorResponse(JSON.stringify({
      verdict: 'APPROVED',
      completenessAudit: passingAudit,
      gate: passingGate,
      brief: {
        durationTier: 'extended',
        pillar: 'human_quirks',
        coreStoryOneLine: '跨时代多反转故事的核心反差',
        threeSecondHookSeed: '美国人为了拒绝厘米居然画漫画？',
        protagonistAndConflict: '主角与反派跨越百年的博弈冲突',
        causalMechanism: '大厂为了省下换模具成本发动游说战',
        fourBeatArc: { setup: '完整起因铺垫', development: '冲突升级发展', turn: '关键反转让步', resolution: '百年后的荒诞结局' },
        allowedFacts: ['事实1', '事实2', '事实3', '事实4', '事实5', '事实6'],
        keySceneMoments: ['场景1', '场景2', '场景3', '场景4', '场景5'],
        forbiddenTangents: ['不要跑题'],
      },
    }), parseMeta);
    expect(parsedExtended.ok).toBe(true);
    if (parsedExtended.ok) {
      expect(parsedExtended.brief.durationTier).toBe('extended');
    }

    // Default to standard when durationTier omitted
    const parsedDefault = parseEditorialCuratorResponse(JSON.stringify({
      verdict: 'APPROVED',
      completenessAudit: passingAudit,
      gate: passingGate,
      brief: {
        pillar: 'human_quirks',
        coreStoryOneLine: '单冲突小故事的核心反差',
        threeSecondHookSeed: '一个小设计让投诉直接腰斩？',
        protagonistAndConflict: '主角遭遇意外的有趣对决',
        causalMechanism: '转移注意力比加快硬件更省钱有效',
        fourBeatArc: { setup: '完整起因铺垫', development: '冲突升级发展', turn: '关键反转让步', resolution: '圆满有趣的结局' },
        allowedFacts: ['事实1', '事实2', '事实3', '事实4', '事实5', '事实6'],
        keySceneMoments: ['场景1', '场景2', '场景3', '场景4', '场景5'],
        forbiddenTangents: ['不要跑题'],
      },
    }), parseMeta);
    expect(parsedDefault.ok).toBe(true);
    if (parsedDefault.ok) {
      expect(parsedDefault.brief.durationTier).toBe('standard');
    }

    // Story script constants & dynamic ranges (v5.0: standard 430-480, hardMax 520)
    expect(STORY_SCRIPT_MAX_CHARS).toBe(1250);
    expect(STORY_SCRIPT_REC_MIN_CHARS).toBe(430);
    expect(STORY_SCRIPT_REC_MAX_CHARS).toBe(480);
    expect(STORY_SCRIPT_EXTENDED_REC_MIN_CHARS).toBe(750);
    expect(STORY_SCRIPT_EXTENDED_REC_MAX_CHARS).toBe(1100);
    expect(getStoryScriptRecommendedRange('standard')).toMatchObject({ tier: 'standard', min: 430, max: 480, hardMax: 520 });
    expect(getStoryScriptRecommendedRange('extended')).toMatchObject({ tier: 'extended', min: 750, max: 1100 });

    // Extended 12-beat (~830-char) script passes with 0 errors and 0 length warnings
    const extScript = buildExtendedScript(12);
    const extChars = [...extScript.spokenScript].length;
    expect(extChars).toBeGreaterThanOrEqual(750);
    expect(extChars).toBeLessThanOrEqual(1100);
    const extRes = validateStoryScriptDeterministic(extScript, { durationTier: 'extended' });
    expect(extRes.errors).toEqual([]);
    expect(extRes.ok).toBe(true);

    // > 14 beats rejected
    const tooManyBeats = buildExtendedScript(15);
    const beatErr = validateStoryScriptDeterministic(tooManyBeats, { durationTier: 'extended' });
    expect(beatErr.ok).toBe(false);
    expect(beatErr.errors.some((e) => e.includes('5–14 步'))).toBe(true);

    // > 1250 chars rejected
    const tooLongScript: StoryScriptContract = {
      ...extScript,
      spokenScript: `${extScript.spokenScript}${'这是一句用来撑爆上限的短句。'.repeat(60)}`,
    };
    const lenErr = validateStoryScriptDeterministic(tooLongScript, { durationTier: 'extended' });
    expect(lenErr.ok).toBe(false);
    expect(lenErr.errors.some((e) => e.includes('1250'))).toBe(true);

    // Skill payload injects durationTier & targetWordWindow
    const payload = buildStoryScriptSkillUserPayload(buildStoryBrief('extended')) as {
      storyBrief: { durationTier: string; targetWordWindow: string };
    };
    expect(payload.storyBrief.durationTier).toBe('extended');
    expect(payload.storyBrief.targetWordWindow).toContain('750–1,100');
    expect(payload.storyBrief.targetWordWindow).toContain('1,250');
  });

  it('2. Writer & Blind Critic prompts enforce Chinese audience common-sense anti-projection veto & colloquial foreign names/terms', () => {
    for (const prompt of [DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT, DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT]) {
      expect(prompt).toContain('中国抖音观众');
      expect(prompt).toContain('公里');
      expect(prompt).toContain('摄氏度');
    }
    expect(DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT).toContain('老牌机械厂老板');
    expect(DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT).toContain('铁链');
    expect(DOUYIN_SCRIPT_SKILL_SYSTEM_PROMPT).toContain('镣铐');
    expect(DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT).toContain('精简冗长外国机构');
    expect(DOUYIN_BLIND_LISTENER_CRITIC_PROMPT).toContain('中国抖音观众');
    expect(DOUYIN_BLIND_LISTENER_CRITIC_PROMPT).toContain('spokenNaturalnessPass = false');
    expect(DOUYIN_BLIND_LISTENER_CRITIC_PROMPT).toContain('clearCausalArc = false');
  });

  it('3a. Story-first elastic frame range (6-40 hard, scales across short/standard/extended), natural Xi presence, and 4-65 char per-frame safety gate', async () => {
    // v5.1 Formula: middleTarget = Math.max(6, Math.round(spokenChars / 24)); range = [clamp(m-3, 6, 30), clamp(m+5, min+4, 38)]
    const rShort = computeRecommendedFrameRange('测'.repeat(240)); // m = 10 -> [7, 15]
    expect(rShort.middleTarget).toBe(10);
    expect(rShort.range).toEqual([7, 15]);

    const rMid = computeRecommendedFrameRange('测'.repeat(480)); // m = 20 -> [17, 25]
    expect(rMid.middleTarget).toBe(20);
    expect(rMid.range).toEqual([17, 25]);

    const rLong = computeRecommendedFrameRange('测'.repeat(800)); // m = 33 -> [30, 38]
    expect(rLong.middleTarget).toBe(33);
    expect(rLong.range).toEqual([30, 38]);

    // Verify generateStoryboardViaSkillSidecar injects recommendedFrameRange into user payload
    let capturedUserPayload: Record<string, unknown> | null = null;
    const sampleSb = buildV3Storyboard(18);
    const sidecarRes = await generateStoryboardViaSkillSidecar({
      brief: buildStoryBrief('extended'),
      script: buildExtendedScript(12),
      endpoint: { baseUrl: 'http://mock.local/v1', model: 'deepseek-v4.1-flash' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
        capturedUserPayload = JSON.parse(body.messages?.[1]?.content ?? '{}') as Record<string, unknown>;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(sampleSb) } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(sidecarRes.ok).toBe(true);
    expect(capturedUserPayload).not.toBeNull();
    const injectedRange = (capturedUserPayload as unknown as { recommendedFrameRange?: { range?: number[] } }).recommendedFrameRange;
    expect(Array.isArray(injectedRange?.range)).toBe(true);
    expect(injectedRange!.range!.length).toBe(2);

    // 10-frame short story & 18-frame standard story & 30-frame extended story all pass v3_strict (6-40 hard)
    const sb10 = buildV3Storyboard(10);
    expect(validateStoryboardContract(sb10, { mode: 'v3_strict' }).errors).toEqual([]);
    const sb30 = buildV3Storyboard(30);
    const res30 = validateStoryboardContract(sb30, { mode: 'v3_strict' });
    expect(res30.errors).toEqual([]);
    expect(res30.ok).toBe(true);

    // 41-frame storyboard rejected (>40)
    const sb41 = buildV3Storyboard(41);
    const res41 = validateStoryboardContract(sb41, { mode: 'v3_strict' });
    expect(res41.ok).toBe(false);
    expect(res41.errors.some((e) => e.includes('6–40'))).toBe(true);

    // Per-frame 4-65 char safety gate: calm 42-char narrative sentence passes without artificial splitting
    const sbCalm = buildV3Storyboard(16, () => '工厂老板联合老牌机械杂志在报纸头版连载讽刺漫画，专门吓唬普通主妇说以后买菜都算不清账。');
    const r1 = validateStoryboardContract(sbCalm, { mode: 'v3_strict' });
    expect(r1.errors).toEqual([]);
    expect(r1.ok).toBe(true);

    // >65 chars triggers hard error
    const over65Line = '工厂老板联合老牌机械杂志在报纸头版连载讽刺漫画，专门吓唬普通主妇说以后买菜做饭都算不清账，甚至印了满大街传单把技术升级硬生生吵成了百年执念。';
    expect([...over65Line].length).toBeGreaterThan(65);
    const sbOver = buildV3Storyboard(16, (idx) =>
      idx === 2 ? over65Line : '工厂老板联合杂志在头版连载讽刺漫画。',
    );
    const r3 = validateStoryboardContract(sbOver, { mode: 'v3_strict' });
    expect(r3.ok).toBe(false);
    expect(r3.errors.some((e) => e.includes('Slot 3') && e.includes('4–65'))).toBe(true);
  });

  it('3b. Contact sheet hard-locks 16 cells (4x4), paginates >16 Douyin story images with slot_01+slot_02 anchors, and requires both pages to pass Mode A before READY', async () => {
    expect(CONTACT_SHEET_MAX_CELLS).toBe(16);
    const fakePaths = Array.from({ length: 20 }, (_, i) => `/tmp/final_${String(i + 1).padStart(2, '0')}.png`);
    const singlePlan = planContactSheetPages(fakePaths.slice(0, 16), { paginateStoryAnchors: true });
    expect(singlePlan).toHaveLength(1);
    expect(singlePlan[0]!.slotNumbers).toHaveLength(16);

    const dualPlan = planContactSheetPages(fakePaths, { paginateStoryAnchors: true });
    expect(dualPlan).toHaveLength(2);
    expect(dualPlan[0]!.slotNumbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(dualPlan[1]!.slotNumbers).toEqual([1, 2, 17, 18, 19, 20]);
    expect(dualPlan[1]!.labels).toEqual(['#1', '#2', '#17', '#18', '#19', '#20']);

    // End-to-end creator_prepare_review with 18 images: page 2 fails -> stays QA; both pass -> READY
    const dir = makeTempDir('douyin-p41-sheet-');
    const ws = join(dir, 'workspace');
    let coherenceCallCount = 0;
    let failSecondPage = true;
    const mockFetch: typeof fetch = async () => {
      coherenceCallCount += 1;
      const shouldFail = failSecondPage && coherenceCallCount === 2;
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              hairLengthConsistent: true,
              earsConsistent: !shouldFail,
              haloConsistent: true,
              artStyleConsistent: true,
              middleFramesZeroXiCameo: true,
              blockers: shouldFail ? ['SEVERE_CONTINUITY_BREAK'] : [],
              notes: shouldFail ? ['第18帧风格与锚点严重断裂'] : ['整页连贯'],
              summary: shouldFail ? '第2页拼图连贯性未通过' : '整页连贯性通过',
            }),
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      getVisionEndpoint: () => ({ baseUrl: 'http://mock.local/v1', model: 'mock-vlm' }),
      fetchImpl: mockFetch,
      disableBackgroundTimers: true,
    });
    const store = new CreatorPostStore(ws);
    const taskId = 'dy_p41_18frames';
    store.initTask({
      track: 'douyin-companion',
      taskId,
      title: '为了拒绝厘米把公制画成恶魔',
      body: '一把尺子居然硬生生吵了一百多年。\n背后全是工厂不愿换模具的真金白银。\n连火星探测器都跟着背了黑锅。\n你见过最离谱的习惯执念是啥？',
      tags: ['人间观察', '历史奇闻', '冷知识'],
    }, null);
    const tDir = store.taskDir('douyin-companion', taskId);
    persistStoryboardContract(tDir, buildV3Storyboard(18));
    mkdirSync(join(tDir, 'final'), { recursive: true });
    const finalPaths: string[] = [];
    const qaReports: Record<string, ReturnType<typeof parseStorySceneQaJson>> = {};
    for (let i = 1; i <= 18; i++) {
      const p = join(tDir, 'final', `final_${String(i).padStart(2, '0')}.png`);
      writeSolidPng(p, 180, 320, [20 + i * 5, 40, 80]);
      finalPaths.push(p);
      qaReports[`final_${String(i).padStart(2, '0')}`] = parseStorySceneQaJson(JSON.stringify({
        checklist: {
          hasDroopingSnowWhiteEars: true,
          hasDoubleBlueStarHalo: true,
          hairAndAccessoriesFaithful: true,
          pure2dAnimeStyle: true,
          fullBleedNoBottomBar: true,
          scenePlausibilityAndAnatomy: true,
          noGarbledTextOrWatermark: true,
          xiExpressionAndIntentPass: true,
        },
        defects: [],
        observed: 'ok',
      }), { imageDigest: computeFileSha256(p) ?? undefined, requireChecklist: true })!;
    }
    const mockMp4 = join(tDir, 'final', 'narrated_video.mp4');
    writeFileSync(mockMp4, Buffer.from('00000018667479706d703432', 'hex'));
    store.updateTask('douyin-companion', taskId, {
      finalImagePaths: finalPaths,
      finalVideoPath: mockMp4,
      publishMediaMode: 'video',
      qaReports: qaReports as never,
    });

    const reviewTool = world.tools().find((t) => t.name === 'creator_prepare_review')!;
    // Run 1: Page 2 fails -> blocked at QA
    const resFail = asOutcome(await reviewTool.handler({ track: 'douyin-companion', taskId }, {} as never));
    expect(resFail.failed).toBe(true);
    expect(coherenceCallCount).toBe(2);
    expect(existsSync(join(tDir, 'contact_sheet.png'))).toBe(true);
    expect(existsSync(join(tDir, 'contact_sheet_p2.png'))).toBe(true);
    expect(store.getTask(taskId, 'douyin-companion')?.status).toBe('QA');

    // Run 2: Both pages pass -> READY
    coherenceCallCount = 0;
    failSecondPage = false;
    const resPass = asOutcome(await reviewTool.handler({ track: 'douyin-companion', taskId }, {} as never));
    expect(resPass.failed).toBeFalsy();
    expect(coherenceCallCount).toBe(2);
    expect(store.getTask(taskId, 'douyin-companion')?.status).toBe('READY');
    const passJson = JSON.parse(resPass.text) as { contactSheets?: string[]; albumCoherencePages?: unknown[] };
    expect(passJson.contactSheets).toHaveLength(2);
    expect(passJson.albumCoherencePages).toHaveLength(2);
  }, 45_000);

  it('3c. Step 6 auto-drop threshold scales dynamically as Math.max(2, Math.ceil(totalSlides * 0.12)) for douyin-companion story_scene', async () => {
    const dir = makeTempDir('douyin-p41-drop-');
    const ws = join(dir, 'workspace');
    const failFetch: typeof fetch = async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            checklist: {
              hasDroopingSnowWhiteEars: true,
              hasDoubleBlueStarHalo: true,
              hairAndAccessoriesFaithful: true,
              pure2dAnimeStyle: false,
              fullBleedNoBottomBar: true,
              scenePlausibilityAndAnatomy: false,
              noGarbledTextOrWatermark: true,
            },
            defects: ['SCENE_SEVERE_MISMATCH'],
            observed: '严重跑题',
            editInstruction: '重绘',
          }),
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      getVisionEndpoint: () => ({ baseUrl: 'http://mock.local/v1', model: 'mock-vlm' }),
      fetchImpl: failFetch,
      disableBackgroundTimers: true,
    });
    const store = new CreatorPostStore(ws);
    const taskId = 'dy_p41_drop_20';
    store.initTask({ track: 'douyin-companion', taskId, title: '20帧动态弃单测试' }, null);
    const tDir = store.taskDir('douyin-companion', taskId);
    persistStoryboardContract(tDir, buildV3Storyboard(20));

    // For 20 slides, threshold = Math.max(2, Math.ceil(20 * 0.12)) = 3 slots with >=2 attempts.
    // Seed slot_03 at 2 attempts, slot_04 at 1 attempt, slot_05 at 1 attempt.
    const badImg = join(dir, 'bad.png');
    writeSolidPng(badImg, 180, 320, [90, 20, 20]);
    store.updateTask('douyin-companion', taskId, {
      qaEditAttempts: {
        slot_03: 2,
        slot_04: 1,
        slot_05: 1,
      },
    });

    const qaTool = world.tools().find((t) => t.name === 'creator_qa')!;
    // Failing slot_04 brings 2 slots (slot_03, slot_04) to >=2 (< threshold 3) -> stays QA, NOT auto-dropped
    const res2 = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId,
      mode: 'single',
      imageKey: 'raw_04',
      slotKey: 'slot_04',
      candidateImagePath: badImg,
      castMode: 'story_scene',
    }, {} as never));
    expect(res2.failed).toBeFalsy();
    const json2 = JSON.parse(res2.text) as { autoDropped?: boolean; status: string };
    expect(json2.autoDropped).toBeUndefined();
    expect(store.getTask(taskId, 'douyin-companion')?.status).toBe('QA');

    // Failing slot_05 brings 3 slots (slot_03, slot_04, slot_05) to >=2 (>= threshold 3) -> auto-dropped (FAILED)
    const res3 = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId,
      mode: 'single',
      imageKey: 'raw_05',
      slotKey: 'slot_05',
      candidateImagePath: badImg,
      castMode: 'story_scene',
    }, {} as never));
    expect(res3.failed).toBeFalsy();
    const json3 = JSON.parse(res3.text) as { autoDropped?: boolean; autoDropReason?: string; status: string };
    expect(json3.autoDropped).toBe(true);
    expect(json3.autoDropReason).toBe('visual_qa_exhausted_multi_slot');
    expect(store.getTask(taskId, 'douyin-companion')?.status).toBe('FAILED');
  });

  it('4. Strips internal ID leakage (loc_1, char_1) from storyboard prompt template and visual-director cleanText()', () => {
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).toContain('严禁在 `sceneIntentEn`');
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).not.toContain('showing char_1 in loc_1');

    const compiled = compileStoryVisualPrompt({
      aspectRatio: '9:16',
      storyFrameKind: 'story_world_illustration',
      shotType: 'wide establishing shot',
      sceneIntentEn: 'Wide shot of char_1: standing in loc_1: inspecting brass gauges beside char_2 in loc_2.',
      continuityFromPrevEn: 'Cut from loc_1 to char_1 entering the press room.',
      foregroundPropEn: 'brass letterpress stamps, curled proof sheets, and a dark glass inkwell',
      lightingAndAtmosphereEn: 'warm tungsten pendant lamps contrasting with cool cobalt window shafts',
      assetLedger: {
        storyCharacters: [{ id: 'char_1', name: '副总裁', appearanceEn: 'stern 1917 factory executive in charcoal suit' }],
        storyLocations: [{ id: 'loc_1', name: '车间', descriptionEn: 'vintage 1917 machine shop with iron gears', lightingEn: 'warm amber pendant lights' }],
      },
    });
    expect(compiled.qaGate.passed).toBe(true);
    expect(compiled.prompt).not.toMatch(/\b(?:loc|char)_\d+\b/i);
  });
});
