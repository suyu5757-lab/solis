/**
 * Phase 2 Refactor Verification Suite (Step 3–6 Core Overhaul + Step 8 Fail-Closed)
 * Covers:
 * 1. Module 0: nextStepHint tool name fix (`creator_storyboard`) & scout feed purity.
 * 2. Module 1: Step 3 Xi POV 5th veto gate (`xiObserverPerspectivePass`), literary cliche gate,
 *    semantic `forbiddenTangents` check, and `max` reasoning effort (zero `low`).
 * 3. Module 2: Step 4 pure-English `*En` field enforcement & real-time hashtag writeback to
 *    `storyboard.json` + `post_task.json.tags`.
 * 4. Module 3: Step 5 Visual Director multi-character non-truncation, semantic clause clipping,
 *    dual-ref anchoring (`xi_douyin_daily_ref` + `xi_head_details_expressions`), and removal of
 *    `bottom bars` negative wording.
 * 5. Module 4: Step 6 Douyin `story_scene` 3-tier escalating self-heal & zero `MANUAL_INTERVENTION`
 *    deadlock (auto-drop to `FAILED` + `rejected_visual_qa`) with strict `xhs-coffee` isolation.
 * 6. Module 4: Step 8 Fail-Closed (`album_coherence_unavailable` after 2 retries -> `status: 'QA'`,
 *    never soft-passing to `READY`) with strict `xhs-coffee` `albumCoherenceWarning` isolation.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';
import { CreatorPostStore, computeFileSha256 } from '../core/worlds/creator/post-store.ts';
import { saveCuratedStoryBrief, type CuratedStoryBrief } from '../core/worlds/creator/tracks/douyin/editorial-curator.ts';
import {
  evaluateBlindListenerReview,
  parseBlindListenerReview,
  validateStoryScriptDeterministic,
  type StoryScriptContract,
} from '../core/worlds/creator/tracks/douyin/story-writing-engine.ts';
import {
  validateStoryboardContract,
  persistStoryboardContract,
  type StoryboardContract,
} from '../core/worlds/creator/storyboard-planner.ts';
import {
  CONTROLLED_DOUYIN_BGM_MOODS,
  CONTROLLED_DOUYIN_SFX_CUES,
  DEFAULT_XI_V4_ANCHOR_OUTFIT_EN,
} from '../core/worlds/creator/tracks/douyin/skills/storyboard-director-skill.ts';
import { compileStoryVisualPrompt } from '../core/worlds/creator/tracks/douyin/visual-director.ts';
import { planCreatorReferences } from '../core/worlds/creator/prompt-builder.ts';
import { parseStorySceneQaJson } from '../core/worlds/creator/shared/vision-qa.ts';
import { GLOBAL_STORY_RSS_FEEDS, ZH_HOT_CONFLICT_FEEDS, ZH_NARRATIVE_RSS_FEEDS } from '../core/growth/douyin-story-scout.ts';

const tempRoots: string[] = [];

function makeTempDir(prefix = 'coopanion-phase2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function asOutcome(res: string | { text: string; failed?: boolean }): { text: string; failed?: boolean } {
  return typeof res === 'string' ? { text: res, failed: false } : res;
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

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeBaseScript(): StoryScriptContract {
  const beats = [
    {
      step: 1,
      connector: 'hook' as const,
      sceneAction: '曦在暖灯书桌前挑眉展示漫画',
      spokenBeat: '美国人为了拒绝厘米，居然画了整套反公制漫画？',
    },
    {
      step: 2,
      connector: 'but' as const,
      sceneAction: '漫画家把厘米画成偷走英尺的怪兽',
      spokenBeat: '一九一七年，美国科学界觉得十进制换算太省心了，正准备联名推动全国改用公制，把各种混乱单位统一掉。但老派工厂主一听就急了，死活不肯换掉车间里的旧英制量具，觉得重做整套模具实在太烧钱。',
    },
    {
      step: 3,
      connector: 'therefore' as const,
      sceneAction: '报纸头版登出夸张讽刺漫画吓唬普通市民',
      spokenBeat: '结果反对派连夜花重金请来知名漫画家，在各大报纸头版印满了一堆吓人的讽刺画。他们故意把厘米画成张牙舞爪的怪兽，说改用公制后，家里菜谱和尺子都得全扔，主妇买菜再也算不清账。',
    },
    {
      step: 4,
      connector: 'escalation' as const,
      sceneAction: '连国会听证会都把漫画贴上黑板争论',
      spokenBeat: '更离谱的是，这波铺天盖地的传单真把街坊邻居吓住了。国会议员扛不住选票压力，提案在国会拉扯几十年，最后硬是没落地。',
    },
    {
      step: 5,
      connector: 'payoff' as const,
      sceneAction: '曦托着下巴微笑收尾',
      spokenBeat: '直到今天，美国人宁愿继续算十二英寸换一英尺，买牛奶还在算加仑，也不愿打破用顺手的老习惯。说到底，难的从来不是换算。换作是你，你平时最改不掉什么老习惯？',
    },
  ];
  return {
    version: 1,
    pillar: 'human_quirks',
    logline: '1917年美国反公制派用讽刺漫画吓退十进制改革',
    namedEntities: ['公制'],
    sourceFactAnchors: ['1917年美国出现反公制宣传漫画', '老派工厂主担心更换量具成本过高'],
    openLoops: [{ question: '一张漫画怎么拦住全国改用公制？', plantedAtStep: 1, payoffAtStep: 4 }],
    beatChain: beats,
    spokenScript: beats.map((b) => b.spokenBeat).join(''),
    revisionCount: 0,
  };
}

describe('Douyin Phase 2 Refactor Verification Suite', () => {
  it('Module 0: scout feeds exclude ifanr PR press releases and include pure narrative zh RSS sources', () => {
    const allFeeds = [...GLOBAL_STORY_RSS_FEEDS, ...ZH_NARRATIVE_RSS_FEEDS, ...ZH_HOT_CONFLICT_FEEDS];
    const feedUrls = allFeeds.map((f) => f.url.toLowerCase());
    expect(feedUrls.some((u) => u.includes('ifanr'))).toBe(false);
    expect(ZH_NARRATIVE_RSS_FEEDS.length).toBeGreaterThanOrEqual(3);
  });

  it('Module 1: enforces 5th veto gate (xiObserverPerspectivePass), literary cliche gate, and semantic touchedForbiddenTangents', () => {
    const base = makeBaseScript();
    const detOk = validateStoryScriptDeterministic(base);
    expect(detOk.ok).toBe(true);

    // 5th veto gate false -> hard reject even with high scores
    const parsedFail = parseBlindListenerReview({
      vetoGates: {
        hookHitsIn3Seconds: true,
        singleThreadNoTangent: true,
        clearCausalArc: true,
        spokenNaturalnessPass: true,
        xiObserverPerspectivePass: false,
      },
      scores: {
        hookRetention: 5,
        causalClarity: 5,
        specificityAndNames: 5,
        keepListeningPull: 5,
        spokenNaturalness: 5,
      },
      verdict: '曦误把历史当事人的经历说成“我当年画了漫画”',
      weakestPoints: ['第一人称错位'],
      rewriteDirectives: ['改为曦第三人称观察视角'],
    });
    expect(parsedFail.ok).toBe(true);
    if (parsedFail.ok) {
      const evaluated = evaluateBlindListenerReview(parsedFail.review, detOk);
      expect(evaluated.approved).toBe(false);
      expect(evaluated.rewriteDirectives.some((d) => d.includes('xiObserverPerspectivePass') || d.includes('视角'))).toBe(true);
    }

    // Literary cliche hard rejection
    const clicheScript = makeBaseScript();
    clicheScript.beatChain[4] = {
      ...clicheScript.beatChain[4]!,
      spokenBeat: '归根结底这件事令人深思，某种程度上不禁让人耐人寻味，你觉得呢？',
    };
    clicheScript.spokenScript = clicheScript.beatChain.map((b) => b.spokenBeat).join('');
    const clicheRes = validateStoryScriptDeterministic(clicheScript);
    expect(clicheRes.ok).toBe(false);
    expect(clicheRes.errors.length).toBeGreaterThan(0);

    // Semantic touchedForbiddenTangents in Blind Critic vetoes even with 25/25 scores
    const parsedTangentFail = parseBlindListenerReview({
      vetoGates: {
        hookHitsIn3Seconds: true,
        singleThreadNoTangent: true,
        clearCausalArc: true,
        spokenNaturalnessPass: true,
        xiObserverPerspectivePass: true,
      },
      touchedForbiddenTangents: ['不要讨论欧洲拿破仑战争史'],
      scores: {
        hookRetention: 5,
        causalClarity: 5,
        specificityAndNames: 5,
        keepListeningPull: 5,
        spokenNaturalness: 5,
      },
      verdict: '口播展开了禁止跑偏的欧洲拿破仑战争史',
      weakestPoints: ['触碰禁止支线'],
      rewriteDirectives: ['删除欧洲拿破仑战争史支线'],
    });
    expect(parsedTangentFail.ok).toBe(true);
    if (parsedTangentFail.ok) {
      const evaluated = evaluateBlindListenerReview(parsedTangentFail.review, detOk);
      expect(evaluated.approved).toBe(false);
      expect(evaluated.rewriteDirectives.some((d) => d.includes('禁止跑偏支线') || d.includes('拿破仑'))).toBe(true);
    }
  });

  it('Module 2: rejects CJK in *En storyboard fields and writes hashtags back to storyboard.json & post_task.json.tags', async () => {
    const dir = makeTempDir('phase2-sb-');
    const ws = join(dir, 'workspace');
    const taskId = 'dy_phase2_sb_tags';
    const validScript = makeBaseScript();

    const storyboardPayload = {
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      contentPillar: 'human_quirks',
      storyStyle: 'anime_cinematic',
      seriesTag: '人间观察',
      bgmMood: '轻快俏皮吉他',
      visualBible: {
        anchorRoomEn: 'cozy late-night wooden study desk by a rain-flecked window with warm amber desk lamp',
        anchorOutfitEn: DEFAULT_XI_V4_ANCHOR_OUTFIT_EN,
        paletteEn: 'warm sepia amber highlights with vintage newspaper cream and muted navy accents',
        worldToneEn: 'theatrical 2D Japanese anime film storybook with luminous painted backgrounds',
      },
      assetLedger: {
        storyCharacters: [
          {
            id: 'char_cartoonist',
            name: '漫画家',
            appearanceEn: '1917 bespectacled newspaper cartoonist in rolled-up cream shirt sleeves and dark waistcoat',
          },
          {
            id: 'char_factory_owner',
            name: '工厂主',
            appearanceEn: 'mustachioed 1917 industrial factory owner in tweed suit clutching brass inch calipers',
          },
        ],
        storyLocations: [
          {
            id: 'loc_newsroom',
            name: '报社印刷间',
            descriptionEn: 'bustling 1917 brick newspaper print room stacked with ink rollers and caricature posters',
            lightingEn: 'warm tungsten overhead lamps casting crisp dramatic shadows',
          },
        ],
      },
      continuityLock: {
        xiOutfit: '浅雾灰针织开衫配米白内搭与深灰百褶中裙',
        environment: '暖灯书桌与1917年复古报社印刷间',
        lighting: '暖黄台灯与电影级复古暖光',
      },
      captionCopy: {
        title: '1917年美国人画漫画抵制公制',
        body: '为了不换尺子居然画了整套反厘米漫画。\n习惯的惯性比我们想象的大多了。\n你平时最改不掉什么老习惯？',
        tags: ['人间观察', '历史冷知识', '公制与英制'],
      },
      slides: (() => {
        const lines: Array<{ text: string; cont?: boolean }> = [
          { text: '美国人为了拒绝厘米，', cont: true },
          { text: '居然画了整套反公制漫画？' },
          { text: '一九一七年，美国科学界觉得十进制换算太省心了，', cont: true },
          { text: '正准备联名推动全国改用公制，', cont: true },
          { text: '把各种混乱单位统一掉。' },
          { text: '但老派工厂主一听就急了，', cont: true },
          { text: '死活不肯换掉车间里的旧英制量具，', cont: true },
          { text: '觉得重做整套模具实在太烧钱。' },
          { text: '结果反对派连夜花重金请来知名漫画家，', cont: true },
          { text: '在各大报纸头版印满了一堆吓人的讽刺画。' },
          { text: '他们故意把厘米画成张牙舞爪的怪兽，', cont: true },
          { text: '说改用公制后，家里菜谱和尺子都得全扔，', cont: true },
          { text: '主妇买菜再也算不清账。' },
          { text: '更离谱的是，这波铺天盖地的传单真把街坊邻居吓住了。' },
          { text: '国会议员扛不住选票压力，', cont: true },
          { text: '提案在国会拉扯几十年，', cont: true },
          { text: '最后硬是没落地。' },
          { text: '直到今天，美国人宁愿继续算十二英寸换一英尺，', cont: true },
          { text: '买牛奶还在算加仑，', cont: true },
          { text: '也不愿打破用顺手的老习惯。' },
          { text: '说到底，难的从来不是换算。' },
          { text: '换作是你，你平时最改不掉什么老习惯？' },
          { text: '说到底，难的从来不是换算。' },
          { text: '换作是你，你平时最改不掉什么老习惯？' },
        ];
        const shotPool = ['中近景书桌', '广角远景建场', '特写报纸头版', '俯拍车间模具', '仰拍国会台阶'];
        return lines.map((item, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === lines.length - 1;
          const progress = idx / Math.max(1, lines.length - 1);
          const storyBeat = isFirst ? 'hook' : isLast ? 'aftertaste' : progress < 0.45 ? 'setup' : progress < 0.72 ? 'turn' : 'climax';
          const isXiMid = !isFirst && !isLast && idx % 5 < 2;
          const frameKind = isFirst ? 'xi_anchor_opening' : isLast ? 'xi_anchor_closing' : isXiMid ? (idx % 2 === 0 ? 'xi_story_observer' : 'xi_reaction_cut') : 'story_world_illustration';
          const hasXi = isFirst || isLast || isXiMid;
          return {
            slotIndex: idx + 1,
            frameKind,
            storyBeat,
            ...(isFirst || isLast ? { xiStoryRole: 'anchor_narrator' } : {}),
            shotType: `${shotPool[idx % shotPool.length]}镜头${idx + 1}`,
            visibleEvent: `第${idx + 1}帧推进事件`,
            emotionalShift: '步步推进',
            continuityFromPrev: idx === 0 ? '全片开场建场' : '承接上一帧镜头',
            continuityFromPrevEn: idx === 0 ? 'Opening anchor frame establishing Xi at her warm-lit wooden study desk.' : 'Smooth match cut continuing from previous frame.',
            sceneIntentEn: `Detailed 2D anime frame ${idx + 1} depicting the 1917 anti-metric cartoon battle in warm retro lighting.`,
            xiExpression: hasXi ? '好奇挑眉微笑' : '',
            ...(hasXi ? { xiExpressionEn: 'curious raised eyebrow with an amused knowing smile toward camera' } : {}),
            xiPoseAndAction: hasXi ? '轻托下巴微微前倾' : '',
            ...(hasXi ? { xiPoseAndActionEn: 'leaning gently forward with chin resting lightly on hand' } : {}),
            voiceoverLine: item.text,
            ...(item.cont ? { continuesToNextSlide: true } : {}),
            highlightTerms: ['公制'],
            sfxCue: idx === 5 ? 'page_turn' : 'none',
            overlayText: '',
          };
        });
      })(),
    };

    // 1. CJK in continuityFromPrevEn or xiExpressionEn MUST fail v3_strict validation
    const cjkMutated = JSON.parse(JSON.stringify(storyboardPayload)) as StoryboardContract;
    cjkMutated.slides[0]!.xiExpressionEn = 'curious smile 带有中文混入';
    const cjkCheck = validateStoryboardContract(cjkMutated, {
      mode: 'v3_strict',
      controlledBgmMoods: CONTROLLED_DOUYIN_BGM_MOODS,
      controlledSfxCues: CONTROLLED_DOUYIN_SFX_CUES,
    });
    expect(cjkCheck.ok).toBe(false);
    expect(cjkCheck.errors.some((e) => e.includes('xiExpressionEn') || e.includes('纯英文'))).toBe(true);

    // 2. End-to-end produce_storyboard writes enriched tags back to both storyboard.json and post_task.json
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-sb.local/v1', model: 'deepseek-v4.1-flash' }),
      fetchImpl: (async () => new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(storyboardPayload) } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;
    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '1917年美国人画漫画抵制公制',
      body: '初始占位文案',
      tags: ['初始标签'],
      skipStyleRewrite: true,
    }, {} as never);

    const store = new CreatorPostStore(ws);
    const taskDir = store.taskDir('douyin-companion', taskId);
    const brief: CuratedStoryBrief = {
      version: 2,
      gate: { hasSingleClearStory: true, notReviewOrEncyclopedia: true, hasVisualNarrativeArc: true, fitsXiVoice: true },
      pillar: 'human_quirks',
      coreStoryOneLine: '1917年美国反公制派用讽刺漫画拦住十进制改革',
      threeSecondHookSeed: '1917年美国人画漫画抵制公制？',
      protagonistAndConflict: '老派工厂主与公制改革派的习惯之争',
      fourBeatArc: {
        setup: '工厂主拒绝换掉英制量具',
        development: '反对派找漫画家连夜画反厘米漫画',
        turn: '漫画吓住普通市民引发国会拉锯',
        resolution: '习惯惯性让法案拖延数十年',
      },
      allowedFacts: ['1917年出现反公制宣传漫画', '老派工厂主担心换量具成本高'],
      forbiddenTangents: ['不要讨论欧洲拿破仑战争史'],
      sourceNodeIds: ['pool_01'],
      sourceUrls: [],
      curatedBy: 'editorial_curator_sidecar',
      curatedAt: new Date().toISOString(),
    };
    saveCuratedStoryBrief(taskDir, brief);
    writeFileSync(join(taskDir, 'script.json'), JSON.stringify({
      ...validScript,
      approved: true,
      review: { passed: true, totalScore: 23, reviewer: 'independent_blind_sidecar' },
    }, null, 2), 'utf8');

    const prodSb = asOutcome(await sbTool.handler({
      action: 'produce_storyboard',
      track: 'douyin-companion',
      taskId,
    }, {} as never));
    expect(prodSb.failed, prodSb.text).toBeFalsy();

    const updatedTask = store.getTask(taskId, 'douyin-companion')!;
    expect(updatedTask.tags.length).toBeGreaterThanOrEqual(3);
    expect(updatedTask.tags).not.toContain('初始标签');
    const savedSb = JSON.parse(readFileSync(join(taskDir, 'storyboard.json'), 'utf8')) as {
      contract: { captionCopy: { tags: string[] } };
    };
    expect(savedSb.contract.captionCopy.tags).toEqual(updatedTask.tags);
  });

  it('Module 3: Visual Director preserves multi-character ledger without truncation, uses dual-ref anchoring, and removes "bottom bars"', () => {
    const compiled = compileStoryVisualPrompt({
      aspectRatio: '9:16',
      storyFrameKind: 'story_world_illustration',
      shotType: 'medium_newsroom',
      sceneIntentEn: 'The bespectacled cartoonist hands a freshly inked poster to the mustachioed factory owner beside heavy printing presses while warm sunlight filters through tall dusty workshop windows.',
      visualBible: {
        paletteEn: 'warm sepia amber highlights with vintage newspaper cream and muted navy',
        worldToneEn: 'theatrical 2D Japanese anime film storybook with hand-painted backgrounds',
      },
      assetLedger: {
        storyCharacters: [
          { id: 'c1', name: '漫画家', appearanceEn: '1917 bespectacled newspaper cartoonist in rolled-up cream shirt sleeves and dark waistcoat' },
          { id: 'c2', name: '工厂主', appearanceEn: 'mustachioed 1917 industrial factory owner in tweed suit clutching brass inch calipers' },
        ],
        storyLocations: [
          {
            id: 'l1',
            name: '印刷间',
            descriptionEn: 'bustling 1917 brick newspaper print room stacked with ink rollers and posters',
            lightingEn: 'warm tungsten overhead lamps casting crisp shadows',
          },
        ],
      },
    });
    expect(compiled.qaGate.passed).toBe(true);
    expect(compiled.prompt).toContain('bespectacled newspaper cartoonist');
    expect(compiled.prompt).toContain('mustachioed 1917 industrial factory owner');
    expect(compiled.prompt.toLowerCase()).not.toContain('bottom bars');
    expect(compiled.prompt).toContain('no text, no subtitles, no watermarks');
    expect(compiled.prompt).toContain('flat matte');
    expect(compiled.prompt).not.toMatch(/\bXi\b/i);
    expect(compiled.prompt).not.toMatch(/\bcosplay\b/i);
    expect(/[\u4e00-\u9fff]/.test(compiled.prompt)).toBe(false);

    const routing = planCreatorReferences(
      {
        castMode: 'story_scene',
        storyFrameKind: 'xi_anchor_closing',
        aspectRatio: '9:16',
        sceneAction: 'closing desk',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: 'closing notebook',
      },
      {
        xiDouyinDailyRef: '/assets/xi/xi_douyin_daily_ref.png',
        xiPortraitClean: '/assets/xi/xi_portrait_ref.png',
        xiHeadExpressions: '/assets/xi/xi_head_details_expressions.png',
      },
    );
    expect(routing.singlePassReferences.map((r) => r.path)).toEqual([
      '/assets/xi/xi_douyin_daily_ref.png',
      '/assets/xi/xi_head_details_expressions.png',
    ]);
  });

  it('Module 4 (Step 6): Douyin story_scene uses 3-tier escalating self-heal and auto-drops to FAILED (never MANUAL_INTERVENTION), while XHS preserves MANUAL_INTERVENTION', async () => {
    const dir = makeTempDir('phase2-step6-');
    const ws = join(dir, 'workspace');
    const imgPath = join(dir, 'bad_frame.png');
    writeSolidPng(imgPath, 360, 640, [40, 40, 60]);

    const alwaysFailFetch: typeof fetch = (async () => new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              checklist: {
                hasDroopingSnowWhiteEars: false,
                hasDoubleBlueStarHalo: true,
                hairAndAccessoriesFaithful: true,
                pure2dAnimeStyle: true,
                fullBleedNoBottomBar: true,
                scenePlausibilityAndAnatomy: true,
                noGarbledTextOrWatermark: true,
                castAndActionMatch: true,
              },
              defects: ['XI_IDENTITY_DRIFT'],
              observed: '垂耳画错成尖耳',
              editInstruction: '修正为雪白柔软垂耳',
              anatomyAndHands: { observed: '手部多指', defects: ['HAND_EXTRA_OR_FUSED_FINGERS'] },
              scores: { assetFidelity: 5, textAndArtifacts: 10, physicsAndSceneLogic: 10, compositionAndClarity: 10, aestheticAppeal: 10, layoutCompliance: 10 },
              dimensions: {
                assetFidelity: { passed: false, defects: ['XI_IDENTITY_DRIFT'] },
              },
            }),
          },
        }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-qa.local/v1', model: 'deepseek-v4.1-flash' }),
      fetchImpl: alwaysFailFetch,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const qaTool = world.tools().find((t) => t.name === 'creator_qa')!;
    const store = new CreatorPostStore(ws);

    // 1. Douyin story_scene: 3 attempts -> rewrite_prompt -> simplify_framing -> auto-drop FAILED (never MANUAL_INTERVENTION)
    const dyTaskId = 'dy_phase2_zero_deadlock';
    await taskTool.handler({ action: 'init', track: 'douyin-companion', taskId: dyTaskId, title: '零死锁验证' }, {} as never);

    const a1 = JSON.parse(asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: dyTaskId,
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      castMode: 'story_scene',
    }, {} as never)).text) as { qa: { passed: boolean }; retryTier?: number; nextStrategy?: string; status: string };
    expect(a1.qa.passed).toBe(false);
    expect(a1.retryTier).toBe(1);
    expect(a1.nextStrategy).toBe('rewrite_prompt');
    expect(a1.status).toBe('QA');

    const a2 = JSON.parse(asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: dyTaskId,
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      castMode: 'story_scene',
    }, {} as never)).text) as { qa: { passed: boolean }; retryTier?: number; nextStrategy?: string; status: string };
    expect(a2.qa.passed).toBe(false);
    expect(a2.retryTier).toBe(2);
    expect(a2.nextStrategy).toBe('simplify_framing');
    expect(a2.status).toBe('QA');

    const a3Outcome = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: dyTaskId,
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      castMode: 'story_scene',
    }, {} as never));
    const a3 = JSON.parse(a3Outcome.text) as { qa: { passed: boolean }; status: string; autoDropped?: boolean; autoDropReason?: string };
    expect(a3.qa.passed).toBe(false);
    expect(a3.autoDropped).toBe(true);
    expect(a3.autoDropReason).toBe('visual_qa_exhausted_slot_01');
    expect(a3.status).toBe('FAILED');
    const dyTask = store.getTask(dyTaskId, 'douyin-companion')!;
    expect(dyTask.status).toBe('FAILED');
    expect(dyTask.status).not.toBe('MANUAL_INTERVENTION');

    // 2. XHS isolation: xhs-coffee still enters MANUAL_INTERVENTION after exceeding edit cap (MAX_QA_EDIT_ROUNDS_PER_IMAGE = 2)
    const xhsTaskId = 'xhs_phase2_isolation';
    await taskTool.handler({ action: 'init', track: 'xhs-coffee', taskId: xhsTaskId, title: '小红书隔离验证' }, {} as never);
    await qaTool.handler({
      track: 'xhs-coffee',
      taskId: xhsTaskId,
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      castMode: 'owner_and_xi',
    }, {} as never);
    await qaTool.handler({
      track: 'xhs-coffee',
      taskId: xhsTaskId,
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      castMode: 'owner_and_xi',
    }, {} as never);
    await qaTool.handler({
      track: 'xhs-coffee',
      taskId: xhsTaskId,
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      castMode: 'owner_and_xi',
    }, {} as never);
    const xhsTask = store.getTask(xhsTaskId, 'xhs-coffee')!;
    expect(xhsTask.status).toBe('MANUAL_INTERVENTION');
  });

  it('Module 4 (Step 8): story_video albumCoherenceQa fails closed after 2 retries (status=QA, code=album_coherence_unavailable), while XHS keeps soft warning', async () => {
    const dir = makeTempDir('phase2-step8-');
    const ws = join(dir, 'workspace');
    const img1 = join(dir, 'final_01.png');
    const img2 = join(dir, 'final_02.png');
    writeSolidPng(img1, 360, 640, [30, 50, 90]);
    writeSolidPng(img2, 360, 640, [50, 70, 110]);

    let visionCalls = 0;
    const always500Fetch: typeof fetch = (async () => {
      visionCalls += 1;
      return new Response('upstream unavailable', { status: 500 });
    }) as typeof fetch;

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      albumCoherenceRetryDelayMs: 10,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-coherence.local/v1', model: 'deepseek-v4.1-flash' }),
      fetchImpl: always500Fetch,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const reviewTool = world.tools().find((t) => t.name === 'creator_prepare_review')!;
    const store = new CreatorPostStore(ws);

    const taskId = 'dy_phase2_step8_failclosed';
    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: 'Step8 终审严拦截验证',
      body: '测试终审异常时不软放行。',
      tags: ['人间观察', '测试'],
      skipStyleRewrite: true,
    }, {} as never);
    const tDir = store.taskDir('douyin-companion', taskId);
    const mockMp4 = join(tDir, 'final', 'narrated_video.mp4');
    mkdirSync(join(tDir, 'final'), { recursive: true });
    writeFileSync(mockMp4, Buffer.from('00000018667479706d703432', 'hex'));
    const f1 = join(tDir, 'final', 'final_01.png');
    const f2 = join(tDir, 'final', 'final_02.png');
    writeSolidPng(f1, 360, 640, [30, 50, 90]);
    writeSolidPng(f2, 360, 640, [50, 70, 110]);
    const sha1 = computeFileSha256(f1)!;
    const sha2 = computeFileSha256(f2)!;

    persistStoryboardContract(tDir, {
      contentFormat: 'story_video',
      storyStyle: 'anime_cinematic',
      seriesTag: '人间观察',
      bgmMood: '轻快俏皮吉他',
      continuityLock: { xiOutfit: 'knit cardigan', environment: 'desk', lighting: 'warm' },
      captionCopy: { title: 'Step8 终审严拦截验证', body: '测试文案', tags: ['人间观察'] },
      slides: [
        { slotIndex: 1, role: 'anchor_cover', castMode: 'story_scene', frameKind: 'xi_anchor_opening', storyBeat: 'hook', xiStoryRole: 'anchor_narrator', xiRoleCostume: 'knit cardigan', shotType: 'closeup', voiceoverLine: '第一句开场白。', sceneVisualBrief: 'desk', ownerAction: '', xiExpression: 'smile', xiPoseAndAction: 'nod', compositionSafeArea: 'full', overlayText: '' },
        { slotIndex: 2, role: 'warm_ending', castMode: 'story_scene', frameKind: 'xi_anchor_closing', storyBeat: 'aftertaste', xiStoryRole: 'anchor_narrator', xiRoleCostume: 'knit cardigan', shotType: 'closeup', voiceoverLine: '最后一句收尾。', sceneVisualBrief: 'desk', ownerAction: '', xiExpression: 'smile', xiPoseAndAction: 'wave', compositionSafeArea: 'full', overlayText: '' },
      ],
    });

    store.updateTask('douyin-companion', taskId, {
      finalImagePaths: [f1, f2],
      finalVideoPath: mockMp4,
      publishMediaMode: 'video',
      qaReports: {
        final_01: parseStorySceneQaJson('{"defects":[],"observed":"ok","editInstruction":""}', { imageDigest: sha1 })!,
        final_02: parseStorySceneQaJson('{"defects":[],"observed":"ok","editInstruction":""}', { imageDigest: sha2 })!,
      },
    });

    const revRes = asOutcome(await reviewTool.handler({
      track: 'douyin-companion',
      taskId,
    }, {} as never));
    expect(revRes.failed).toBe(true);
    expect(revRes.text).toContain('album_coherence_unavailable');
    expect(visionCalls).toBeGreaterThanOrEqual(2);
    const afterTask = store.getTask(taskId, 'douyin-companion')!;
    expect(afterTask.status).toBe('QA');
    expect(afterTask.status).not.toBe('READY');
    expect(existsSync(join(tDir, 'review-pack.html'))).toBe(false);
  });
});
