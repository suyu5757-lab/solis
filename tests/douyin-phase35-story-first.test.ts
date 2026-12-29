import { describe, expect, it } from 'vitest';
import { checkArticleLengthAndCompleteness } from '../core/growth/web-discovery.ts';
import {
  CURATED_BRIEF_MAX_FACTS,
  CURATED_BRIEF_MAX_SCENES,
  CURATED_BRIEF_MIN_FACTS,
  CURATED_BRIEF_MIN_SCENES,
  DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT,
  parseEditorialCuratorResponse,
} from '../core/worlds/creator/tracks/douyin/editorial-curator.ts';
import { buildStoryScriptSkillUserPayload } from '../core/worlds/creator/tracks/douyin/skills/story-script-skill.ts';
import {
  ALL_CAPS_ENGLISH_WHITELIST,
  MAX_UNPUNCTUATED_CLAUSE_CHARS,
  STORY_SCRIPT_MAX_CHARS,
  STORY_SCRIPT_MIN_CHARS,
  STORY_SCRIPT_REC_MAX_CHARS,
  STORY_SCRIPT_REC_MIN_CHARS,
  validateStoryScriptDeterministic,
  type StoryScriptContract,
} from '../core/worlds/creator/tracks/douyin/story-writing-engine.ts';
import {
  validateStoryboardContract,
  type StoryboardContract,
  type StoryBeatType,
} from '../core/worlds/creator/tracks/douyin/storyboard-planner.ts';
import {
  STORY_BEAT_VOICE_PRESETS,
  alignCuesWithCharTimings,
  groupContinuousSpokenParagraphs,
  normalizeTextForChineseTts,
  splitSubtitleCuesForSlide,
  type SpokenSlideRef,
} from '../core/worlds/creator/tracks/douyin/voiceover-engine.ts';
import type { AlignedExpectedChar } from '../core/worlds/creator/tracks/douyin/local-whisper-aligner.ts';

function buildValidPhase35Script(overrides: Partial<StoryScriptContract> = {}): StoryScriptContract {
  const beatTexts = [
    '美国人为了拒绝厘米，把公制画成了恶魔？',
    '一九一七年，美国商会正推动全国改用公制，本来以为只是换把尺子。结果一家叫美国计量学会的游说组织，立刻在报纸头版炸了锅。',
    '他们花重金请漫画家，天天在头版连载讽刺漫画，把米尺画成锁住工人的铁链，专门吓唬普通主妇。还说以后买菜做饭，再也算不清账。',
    '更绝的是，他们把公制说成欧洲贵族，要抢走美国自由的阴谋。工厂老板也顺势加入战局，声称只要换掉旧螺丝模具，全美工厂就会立刻破产。',
    '其实这背后藏着巨大的商业算盘，大厂根本不想花钱重做生产线和旧图纸。他们印了满大街传单，把一场技术升级，硬生生炒成了爱国保卫战。',
    '这场游说大战一打就是十几年，国会议员面对选票压力，最后真的把提案压了下来。结果一百多年过去，全世界都在用米和公斤，美国人买牛奶还在算加仑。',
    '更讽刺的是，一九九九年NASA还真因为公英制算错，把一点二五亿美元的火星探测器撞毁了。连公路限速和天气预报，至今都用英里和华氏度。一把尺子吵成百年执念，换你愿意为习惯买单吗？',
  ];
  const spokenScript = beatTexts.join('');
  return {
    version: 1,
    pillar: 'human_quirks',
    logline: '1917年美国反公制漫画大战，一把尺子吵成了百年执念',
    namedEntities: ['美国计量学会', 'NASA'],
    sourceFactAnchors: [
      '1917年美国计量学会在报纸头版刊登反公制漫画',
      '1999年NASA因公英制单位混淆损失1.25亿美元火星探测器',
    ],
    openLoops: [
      {
        question: '为什么美国人宁可算错账也不肯改用公制？',
        plantedAtStep: 1,
        payoffAtStep: 7,
      },
    ],
    beatChain: [
      { step: 1, connector: 'hook', sceneAction: 'Xi raises eyebrow holding an old newspaper cartoon', spokenBeat: beatTexts[0]! },
      { step: 2, connector: 'setup', sceneAction: '1917 American chamber of commerce meeting hall', spokenBeat: beatTexts[1]! },
      { step: 3, connector: 'but', sceneAction: 'Anti-metric lobbying posters printed on newspaper front pages', spokenBeat: beatTexts[2]! },
      { step: 4, connector: 'escalation', sceneAction: 'Factory owners waving blueprints and gears in protest', spokenBeat: beatTexts[3]! },
      { step: 5, connector: 'therefore', sceneAction: 'Streets flooded with patriotic anti-metric flyers', spokenBeat: beatTexts[4]! },
      { step: 6, connector: 'turn', sceneAction: 'Congress shelving the metric bill while shoppers still buy gallons', spokenBeat: beatTexts[5]! },
      { step: 7, connector: 'payoff', sceneAction: 'Mars orbiter burning up and Xi smiling with a closing question', spokenBeat: beatTexts[6]! },
    ],
    spokenScript,
    revisionCount: 0,
    ...overrides,
  };
}

function buildValidPhase35Storyboard(slideCount = 28): StoryboardContract {
  const shotPool = ['中近景定格', '远景历史建场', '特写报纸头版', '俯拍传单漫天', '仰拍国会台阶'];
  const voices = [
    '美国人为了拒绝厘米，把公制画成了恶魔？',
    '一九一七年，美国国会正推动全国改用公制。',
    '本来以为只是换把尺子，结果游说组织炸了锅。',
    '美国计量学会砸重金，在报纸头版连载漫画。',
    '他们把米尺画成铁链，专门吓唬普通主妇。',
    '还说改用公制后，买菜做饭再也算不清账。',
    '工厂老板也加入战局，声称换模具就会破产。',
    '其实背后全是算盘，大厂不想花钱重做产线。',
    '国会议员扛不住压力，最后把提案压进抽屉。',
    '百年后NASA因单位算错，撞毁了火星探测器。',
    '一把尺子吵成百年执念，习惯的力量真惊人。',
  ];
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
    const voiceoverLine = voices[idx % voices.length]!;
    return {
      slotIndex: idx + 1,
      role: isFirst ? ('anchor_cover' as const) : isLast ? ('warm_ending' as const) : ('emotion_detail' as const),
      castMode: 'story_scene' as const,
      frameKind,
      storyBeat,
      ...(isFirst || isLast ? { xiStoryRole: 'anchor_narrator' as const } : {}),
      shotType: `${shotPool[idx % shotPool.length]}镜头${idx + 1}`,
      ownerAction: '',
      xiExpression: hasXi ? '好奇挑眉微笑' : '',
      xiPoseAndAction: hasXi ? '轻托下巴看向镜头' : '',
      ...(hasXi ? { xiExpressionEn: 'curious raised eyebrow with knowing smile', xiPoseAndActionEn: 'resting chin lightly on hand' } : {}),
      compositionSafeArea: 'full bleed 9:16',
      overlayText: '',
      voiceoverLine,
      visibleEvent: `第${idx + 1}帧具体戏剧事件`,
      emotionalShift: '好奇转向荒诞',
      continuityFromPrev: idx === 0 ? '开场镜头引入' : '承接上一帧视线与动作',
      continuityFromPrevEn: idx === 0 ? 'Opening shot establishing the story' : 'Continuing gaze and motion from previous frame',
      sceneIntentEn: `Detailed 2D theatrical anime scene ${idx + 1} showing the 1917 anti-metric cartoon debate with clear visual storytelling`,
      highlightTerms: ['公制'],
      sfxCue: 'none' as const,
    };
  });

  return {
    schemaVersion: 'douyin_storyboard_v3_0',
    contentFormat: 'story_video',
    contentPillar: 'human_quirks',
    storyStyle: 'anime_cinematic',
    visualBible: {
      anchorRoomEn: 'cozy sunlit study desk with warm wooden bookshelf and vintage lamp',
      anchorOutfitEn: 'light mist-grey open knit cardigan over cream top and dark charcoal pleated skirt',
      paletteEn: 'warm vintage amber and soft slate blue',
      worldToneEn: 'classic 2D theatrical anime historical storybook world',
    },
    assetLedger: {
      storyCharacters: [
        {
          id: 'char_lobbyist',
          name: '游说组织负责人',
          appearanceEn: 'middle-aged 1917 businessman in charcoal three-piece suit, round glasses, neat mustache',
        },
      ],
      storyLocations: [
        {
          id: 'loc_printshop',
          name: '1917年报社印刷间',
          descriptionEn: 'bustling 1917 newspaper printing room with stacks of fresh broadsheets and brass lamps',
          lightingEn: 'warm tungsten pendant light with dusty window beams',
        },
      ],
    },
    seriesTag: '人间观察',
    bgmMood: '轻快吐槽爵士',
    continuityLock: {
      xiOutfit: '浅灰针织开衫配米白内搭与深灰百褶裙',
      environment: '暖光书桌与1917复古报社',
      lighting: '暖黄台灯与复古日光',
    },
    captionCopy: {
      title: '为了拒绝厘米把公制画成恶魔',
      body: '一把尺子居然能吵百年\n当年连漫画都印上头版\n你平时算英里还是公里\n评论区聊聊最离谱的单位',
      tags: ['人间观察', '历史奇闻', '冷知识'],
    },
    slides,
  };
}

describe('Phase 3.5 Story-First & Co-Source Alignment', () => {
  it('Module 1: compresses zero-truncation golden window (ZH 350..4500, EN 800..7500), avoids footer false-rejects, and enforces curator 6-12 facts / 5-8 scenes', () => {
    const zhShort = '这是一个完整而紧凑的中文故事段落，记录了一件荒诞又好懂的真实人间反差。'.repeat(60);
    expect(zhShort.length).toBeGreaterThan(1500);
    expect(zhShort.length).toBeLessThan(4500);
    expect(checkArticleLengthAndCompleteness(zhShort).ok).toBe(true);
    expect(checkArticleLengthAndCompleteness(`${zhShort}\n责任编辑：王小明`).ok).toBe(true);

    const zhTooLong = '这是一个过长的中文论文段落，塞满太多支线会让下游编剧写偏。'.repeat(200);
    expect(zhTooLong.length).toBeGreaterThan(4500);
    expect(checkArticleLengthAndCompleteness(zhTooLong).reason).toBe('too_long_for_short_video');

    const enShort = 'In 1917 an American lobbying group printed dramatic anti-metric cartoons across newspapers to frighten voters. '.repeat(45);
    expect(enShort.length).toBeGreaterThan(3000);
    expect(enShort.length).toBeLessThan(7500);
    expect(checkArticleLengthAndCompleteness(enShort).ok).toBe(true);
    expect(checkArticleLengthAndCompleteness(`${enShort}\nEditor: Marianne Gunnarsson`).ok).toBe(true);

    const enTooLong = 'In 1917 an American lobbying group printed dramatic anti-metric cartoons across newspapers to frighten voters. '.repeat(90);
    expect(enTooLong.length).toBeGreaterThan(7500);
    expect(checkArticleLengthAndCompleteness(enTooLong).reason).toBe('too_long_for_short_video');

    expect(CURATED_BRIEF_MIN_FACTS).toBe(6);
    expect(CURATED_BRIEF_MAX_FACTS).toBe(12);
    expect(CURATED_BRIEF_MIN_SCENES).toBe(5);
    expect(CURATED_BRIEF_MAX_SCENES).toBe(8);
    expect(DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT).toContain('1.5–2.5 分钟');
  });

  it('Module 2: validates 320-1250 char scripts, 5-14 beats, >22 char unpunctuated clause veto, and ALL-CAPS English veto', () => {
    expect(STORY_SCRIPT_MIN_CHARS).toBe(320);
    expect(STORY_SCRIPT_MAX_CHARS).toBe(1250);
    expect(STORY_SCRIPT_REC_MIN_CHARS).toBe(430);
    expect(STORY_SCRIPT_REC_MAX_CHARS).toBe(480);
    expect(MAX_UNPUNCTUATED_CLAUSE_CHARS).toBe(22);
    expect(ALL_CAPS_ENGLISH_WHITELIST.has('NASA')).toBe(true);

    const valid = buildValidPhase35Script();
    const okRes = validateStoryScriptDeterministic(valid);
    expect(okRes.errors).toEqual([]);
    expect(okRes.ok).toBe(true);

    // >22 chars without punctuation should be rejected
    const longClauseScript = buildValidPhase35Script({
      spokenScript: `${valid.spokenScript}这是一段故意不加任何逗号句号并且一口气超过二十五个字根本没法正常换气朗读的超长句子。`,
    });
    const longClauseRes = validateStoryScriptDeterministic(longClauseScript);
    expect(longClauseRes.ok).toBe(false);
    expect(longClauseRes.errors.some((r) => r.includes('超长无标点长句硬拦截'))).toBe(true);

    // Non-whitelisted ALL-CAPS English (METRIC) should be rejected while NASA passes
    const allCapsScript = buildValidPhase35Script({
      spokenScript: `${valid.spokenScript}报纸上甚至印着巨大的 METRIC 警告字样。`,
    });
    const allCapsRes = validateStoryScriptDeterministic(allCapsScript);
    expect(allCapsRes.ok).toBe(false);
    expect(allCapsRes.errors.some((r) => r.includes('METRIC'))).toBe(true);
  });

  it('Module 3: validates 24-36 frames Mode B, whole-sentence ending lock with continuesToNextSlide bypass, and monotonic storyBeat order', () => {
    const validSb = buildValidPhase35Storyboard(28);
    const okRes = validateStoryboardContract(validSb, { mode: 'v3_strict' });
    expect(okRes.errors).toEqual([]);
    expect(okRes.ok).toBe(true);

    // Mid-sentence split (ending in comma) without continuesToNextSlide must fail
    const badEndSb = buildValidPhase35Storyboard(28);
    badEndSb.slides[2]!.voiceoverLine = '结果一家叫美国计量学会的游说组织立刻炸了锅，';
    const badEndRes = validateStoryboardContract(badEndSb, { mode: 'v3_strict' });
    expect(badEndRes.ok).toBe(false);
    expect(badEndRes.errors.some((r) => r.includes('未以完整句末标点'))).toBe(true);

    // With continuesToNextSlide=true, mid-sentence split passes cleanly
    badEndSb.slides[2]!.continuesToNextSlide = true;
    const contRes = validateStoryboardContract(badEndSb, { mode: 'v3_strict' });
    expect(contRes.errors).toEqual([]);
    expect(contRes.ok).toBe(true);

    // Non-monotonic storyBeat (climax -> setup) must fail
    const badBeatSb = buildValidPhase35Storyboard(28);
    badBeatSb.slides[14]!.storyBeat = 'climax';
    badBeatSb.slides[15]!.storyBeat = 'setup';
    const badBeatRes = validateStoryboardContract(badBeatSb, { mode: 'v3_strict' });
    expect(badBeatRes.ok).toBe(false);
    expect(badBeatRes.errors.some((r) => r.includes('单调递进'))).toBe(true);
  });

  it('Module 4: splitSubtitleCuesForSlide never merges across sentence-end, protects long book titles & numeric units, no orphan quotes', () => {
    // Never merge across sentence-end `。` even if second sentence is short
    const cues1 = splitSubtitleCuesForSlide('提案黄了。真离谱。', 0, 4);
    expect(cues1.map((c) => c.text)).toEqual(['提案黄了', '真离谱']);

    // Never merge across `？`
    const cues2 = splitSubtitleCuesForSlide('这是真的吗？没人信。', 0, 4);
    expect(cues2.map((c) => c.text)).toEqual(['这是真的吗？', '没人信']);

    // Protect long book title 《美国公制化的百年争论》 and numeric unit 1.25亿美元
    const cues3 = splitSubtitleCuesForSlide('他翻开《美国公制化的百年争论》，发现损失了1.25亿美元。', 0, 6);
    expect(cues3.some((c) => c.text.includes('《美国公制化的百年争论》'))).toBe(true);
    expect(cues3.some((c) => c.text.includes('1.25亿美元'))).toBe(true);

    // No orphan closing quote at start of any cue
    const cues4 = splitSubtitleCuesForSlide('大家都在问“公制真的会害死工厂吗？”结果谁也答不上来。', 0, 6);
    for (const cue of cues4) {
      expect(cue.text).not.toMatch(/^[”’」』》）)】]/);
    }
  });

  it('Module 5: normalizeTextForChineseTts fixes non-whitelisted ALL-CAPS & decimals while preserving NASA', () => {
    expect(normalizeTextForChineseTts('NASA 损失了 1.25 亿美元')).toBe('NASA 损失了 一点二五 亿美元');
    expect(normalizeTextForChineseTts('报纸写着 METRIC SYSTEM 和 3.5 倍，误差 0.85 毫米')).toBe(
      '报纸写着 Metric System 和 三点五 倍，误差 零点八五 毫米',
    );
    expect(normalizeTextForChineseTts('CCTV 与 OECD 报道了 12.5 公里')).toBe('CCTV 与 OECD 报道了 十二点五 公里');
  });

  it('Module 5: v5.1 natural voice presets (1.13 / 1.08 / 1.10 / 1.07 / 1.00) and dramatic beat grouping', () => {
    expect(STORY_BEAT_VOICE_PRESETS.hook.speed).toBe(1.13);
    expect(STORY_BEAT_VOICE_PRESETS.setup.speed).toBe(1.08);
    expect(STORY_BEAT_VOICE_PRESETS.turn.speed).toBe(1.10);
    expect(STORY_BEAT_VOICE_PRESETS.climax.speed).toBe(1.07);
    expect(STORY_BEAT_VOICE_PRESETS.turn.instruct).toContain('转折');
    expect(STORY_BEAT_VOICE_PRESETS.climax.instruct).toContain('高潮');
    expect(STORY_BEAT_VOICE_PRESETS.aftertaste.speed).toBe(1.00);
    expect(STORY_BEAT_VOICE_PRESETS.aftertaste.instruct).not.toContain('轻声');

    const slides: SpokenSlideRef[] = [
      { slideIndex: 0, cleanedVoice: '开头抛出一个抓人悬念？', storyBeat: 'hook' },
      { slideIndex: 1, cleanedVoice: '第一句背景铺垫很自然。', storyBeat: 'setup' },
      { slideIndex: 2, cleanedVoice: '第二句顺着进入转折点。', storyBeat: 'turn' },
      { slideIndex: 3, cleanedVoice: '第三句直接推向故事高潮。', storyBeat: 'climax' },
      { slideIndex: 4, cleanedVoice: '结尾轻轻抛个反问？', storyBeat: 'aftertaste' },
    ];
    const groups = groupContinuousSpokenParagraphs(slides, 120, { storyMode: true });
    // v5.0: hook | setup | dramatic(turn+climax) | aftertaste => 4 paragraphs
    expect(groups.length).toBe(4);
    expect(groups[0]!.map((s) => s.slideIndex)).toEqual([0]);
    expect(groups[1]!.map((s) => s.slideIndex)).toEqual([1]);
    expect(groups[2]!.map((s) => s.slideIndex)).toEqual([2, 3]);
    expect(groups[3]!.map((s) => s.slideIndex)).toEqual([4]);
  });

  it('Module 4: alignCuesWithCharTimings snaps <=0.18s gaps seamlessly and caps >0.18s gaps cleanly', () => {
    const cues = [
      { text: '第一句', startSec: 0, endSec: 1 },
      { text: '第二句', startSec: 1, endSec: 2 },
      { text: '第三句', startSec: 2, endSec: 3.5 },
    ];
    const charTimings: AlignedExpectedChar[] = [
      { index: 0, char: '第', startSec: 0.05, endSec: 0.25, matched: true },
      { index: 1, char: '一', startSec: 0.25, endSec: 0.45, matched: true },
      { index: 2, char: '句', startSec: 0.45, endSec: 0.70, matched: true },
      // Gap = 0.10s (<= 0.18s) -> seamless midpoint = 0.75
      { index: 3, char: '第', startSec: 0.80, endSec: 1.00, matched: true },
      { index: 4, char: '二', startSec: 1.00, endSec: 1.20, matched: true },
      { index: 5, char: '句', startSec: 1.20, endSec: 1.50, matched: true },
      // Gap = 0.50s (> 0.18s) -> cur extends <= 0.10 (to 1.60), next pulls <= 0.04 (to 1.96)
      { index: 6, char: '第', startSec: 2.00, endSec: 2.30, matched: true },
      { index: 7, char: '三', startSec: 2.30, endSec: 2.60, matched: true },
      { index: 8, char: '句', startSec: 2.60, endSec: 2.95, matched: true },
    ];
    const aligned = alignCuesWithCharTimings(cues, charTimings, 10, 13.0);
    // First gap <= 0.18s -> contiguous handoff
    expect(aligned[0]!.endSec).toBe(aligned[1]!.startSec);
    expect(aligned[0]!.endSec).toBeCloseTo(10.75, 2);
    // Second gap = 0.50s > 0.18s -> natural breath gap preserved
    expect(aligned[1]!.endSec).toBeCloseTo(11.6, 2);
    expect(aligned[2]!.startSec).toBeCloseTo(11.96, 2);
    expect(aligned[2]!.startSec).toBeGreaterThan(aligned[1]!.endSec);
  });

  it('Module 6: supports short durationTier (200-320c / 4 beats), 4-archetype brief routing, and de-naming priority (empty namedEntities)', () => {
    const shortCurated = parseEditorialCuratorResponse(
      {
        verdict: 'APPROVED',
        completenessAudit: { sourceSeemsComplete: true, missingEndingOrPaywalled: false, needsGuessingToFinish: false },
        gate: {
          hasSingleClearStory: true,
          notReviewOrEncyclopedia: true,
          hasVisualNarrativeArc: true,
          fitsXiVoice: true,
          hasCompleteSourceStory: true,
          hasClearCausalMechanism: true,
        },
        brief: {
          storyArchetype: 'social_slice',
          durationTier: 'short',
          coreStoryOneLine: '学校禁手机后小学生改刷一元纸质霸总短剧',
          threeSecondHookSeed: '学校禁了手机，小学生把霸总短剧折成手机偷偷刷。',
          protagonistAndConflict: '中国小学生想看短剧却被禁手机，商家推出一元纸质短剧。',
          causalMechanism: '禁手机催生线下替代品，商家套用过时玩具标准绕开版权监管。',
          fourBeatArc: {
            setup: '中小学严禁带手机进教室。',
            development: '校门口冒出一元一份的半米长纸质霸总短剧。',
            turn: '外包装印着过时儿童玩具标准来躲版权审查。',
            resolution: '家长担忧内容失控，话题冲上热搜。',
          },
          allowedFacts: ['纸质短剧半米长折成手机形状', '校门口小店售价一元一份', '外包装标注过时儿童玩具标准', '微博相关话题阅读超一亿七千万'],
          keySceneMoments: ['课桌下藏着折成手机的纸质短剧', '校门口文具店货架摆满一元短剧', '家长翻开内页看到成人台词皱眉'],
          forbiddenTangents: ['中国短剧行业总体市场规模报告'],
          originMeta: { era: 'modern', region: 'china', sourceLanguage: 'en' },
          narratorPerspectiveNote: '用轻松荒诞的观察口吻讲清细节，不端着说教。',
          pillar: 'human_quirks',
        },
      },
      {
        sourceNodeIds: ['n1'],
        sourceUrls: ['https://www.sixthtone.com/news/1019331'],
        fallbackPillar: 'human_quirks',
        curatedBy: 'editorial_curator_sidecar',
      },
    );
    expect(shortCurated.ok).toBe(true);
    if (shortCurated.ok) {
      expect(shortCurated.brief.durationTier).toBe('short');
      expect(shortCurated.brief.storyArchetype).toBe('social_slice');
      const payload = buildStoryScriptSkillUserPayload(shortCurated.brief) as {
        storyBrief: { durationTier: string; storyArchetype?: string; targetWordWindow: string };
      };
      expect(payload.storyBrief.durationTier).toBe('short');
      expect(payload.storyBrief.storyArchetype).toBe('social_slice');
      expect(payload.storyBrief.targetWordWindow).toContain('180–280');
    }

    // De-named short script (namedEntities: [], 4 beats, ~210 chars) passes cleanly
    const shortBeats = [
      '学校禁了手机，小学生居然买起了纸质霸总短剧。',
      '不少小学门口的文具店，摆满了一块钱一份的奇怪纸条。展开足有半米长，折起来正好是一个手机的形状，上面印满短剧截图和台词。',
      '小学生把它藏在课桌抽屉里，一页页往下翻，手感居然跟刷手机差不多。更离谱的是，里面印着不少成人向剧情，外包装却堂而皇之印着过时的儿童玩具标准，顺手绕开了版权审查。',
      '手机是收上去了，可一纸短剧又悄悄溜进了书包。',
    ];
    const shortScript: StoryScriptContract = {
      version: 1,
      durationTier: 'short',
      pillar: 'human_quirks',
      logline: '学校禁手机后小学生改刷一元纸质霸总短剧',
      namedEntities: [],
      sourceFactAnchors: ['售价一元一份', '外包装印有过时儿童玩具标准'],
      openLoops: [{ question: '禁了手机怎么还在刷短剧？', plantedAtStep: 1, payoffAtStep: 3 }],
      beatChain: [
        { step: 1, connector: 'hook', sceneAction: '课桌下折成手机形状的纸质短剧', spokenBeat: shortBeats[0]! },
        { step: 2, connector: 'setup', sceneAction: '校门口文具店货架摆满一元纸条', spokenBeat: shortBeats[1]! },
        { step: 3, connector: 'escalation', sceneAction: '包装背面印着过时玩具标准', spokenBeat: shortBeats[2]! },
        { step: 4, connector: 'payoff', sceneAction: '纸质短剧塞进书包特写', spokenBeat: shortBeats[3]! },
      ],
      spokenScript: shortBeats.join(''),
      revisionCount: 0,
    };
    const shortRes = validateStoryScriptDeterministic(shortScript, { durationTier: 'short' });
    expect(shortRes.errors).toEqual([]);
    expect(shortRes.ok).toBe(true);
  });
});
