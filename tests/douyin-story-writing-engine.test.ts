/**
 * Unit & integration tests for the Douyin Writers' Room Story Engine & Blind Listener Critic
 * (Stage 3 & Stage 4: Story Spine + South Park causal chain, Open Loop closure, named-entity
 * pass-through, anti-vague-ref gate, 5-dim Blind Listener Critic with max 1 revision round,
 * and CreatorWorld creator_storyboard end-to-end script-first binding).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOUYIN_BLIND_LISTENER_CRITIC_PROMPT,
  DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT,
  STORY_SCRIPT_MAX_REVISIONS,
  checkNamedEntitiesAndVagueRefs,
  computeBidirectionalBigramCoverage,
  evaluateBlindListenerReview,
  isTechnicalOrVendorEntity,
  loadStoryScript,
  parseBlindListenerReview,
  parseStoryScript,
  runIndependentBlindReview,
  saveStoryScript,
  validateStoryScriptDeterministic,
  type StoryScriptContract,
} from '../core/worlds/creator/tracks/douyin/story-writing-engine.ts';
import { saveCuratedStoryBrief, type CuratedStoryBrief } from '../core/worlds/creator/tracks/douyin/editorial-curator.ts';
import {
  CONTROLLED_DOUYIN_BGM_MOODS,
  CONTROLLED_DOUYIN_SFX_CUES,
  DEFAULT_XI_V4_ANCHOR_OUTFIT_EN,
} from '../core/worlds/creator/tracks/douyin/skills/storyboard-director-skill.ts';
import { computeVisualizabilityScore } from '../core/growth/douyin-topic-bridge.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';
import { validateStoryboardContract, type StoryboardContract, type XiStoryRole } from '../core/worlds/creator/storyboard-planner.ts';

const tempRoots: string[] = [];

function makeTempDir(prefix = 'coopanion-writers-room-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function asOutcome(res: string | { text: string; failed?: boolean }): { text: string; failed?: boolean } {
  return typeof res === 'string' ? { text: res, failed: false } : res;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeValidScript(): StoryScriptContract {
  const beats = [
    {
      step: 1,
      connector: 'hook' as const,
      sceneAction: '曦趴在桌面弹窗边偷看人类对着《曼德鸭效应》语音关卡疯狂飙戏',
      spokenBeat: '一句方言把《曼德鸭效应》巨龙念成黄鸭子？',
    },
    {
      step: 2,
      connector: 'but' as const,
      sceneAction: '系统本来只要求标准念出咒语触发魔法门，但玩家故意掺进方言和奇怪停顿',
      spokenBeat: '本来游戏设定特别简单，只要对着麦克风老老实实照着词念，就能顺利推开面前的符文魔法门。但玩家偏不走寻常路，故意拿塑料普通话和离谱重音，专门去逗里面死板的AI语音裁判。',
    },
    {
      step: 3,
      connector: 'therefore' as const,
      sceneAction: '语音识别模型把离谱谐音误判成隐藏触发词，当场把反派BOSS变回小鸭子',
      spokenBeat: '结果语音识别听完当场冒烟，直接把一句拐弯抹角的方言谐音，认成了隐藏的终极咒语。原本威风凛凛的大反派巨龙，嘭的一声就在屏幕里炸开，当场变回了一只呆萌大黄鸭。',
    },
    {
      step: 4,
      connector: 'escalation' as const,
      sceneAction: '围观弹幕越刷越嗨，大家开始组队测试《曼德鸭效应》的底线，把严肃冒险玩成方言大赛',
      spokenBeat: '更离谱的是，这段名场面一传开，全网玩家连夜组队整理各地口音绕口令。好好的奇幻冒险闯关游戏，愣是被大家玩成了大型语音整蛊现场。',
    },
    {
      step: 5,
      connector: 'payoff' as const,
      sceneAction: '曦托着下巴翻开观察日记，记下人类只要找到规则漏洞就一定会玩出新花样',
      spokenBeat: '这不就是我最爱观察的人类日常吗？再严谨的规则和算法，人类只要找到一点小漏洞，就一定能玩出意想不到的新花样，顺便把正经事变成快乐源泉。你平时玩游戏，也会先找这些离谱bug吗？',
    },
  ];
  return {
    version: 1,
    pillar: 'ai_vs_human',
    logline: '玩家在《曼德鸭效应》里用方言谐音把AI语音裁判逼疯，硬生生把冒险玩成整蛊大赛',
    namedEntities: ['《曼德鸭效应》'],
    sourceFactAnchors: [
      '《曼德鸭效应》主打用麦克风念出咒语触发法术',
      '玩家实测方言谐音与断句会触发意想不到的误识别',
    ],
    openLoops: [
      {
        question: '人类到底是怎么把一套正经语音识别系统玩成整蛊现场的？',
        plantedAtStep: 1,
        payoffAtStep: 4,
      },
    ],
    beatChain: beats,
    spokenScript: beats.map((b) => b.spokenBeat).join(''),
    revisionCount: 0,
  };
}

function makeStoryboardFromScript(script: StoryScriptContract, overrideLines?: string[]): StoryboardContract {
  const defaultLines = [
    '一句方言把《曼德鸭效应》巨龙念成黄鸭子？',
    '本来游戏设定特别简单，只要对着麦克风老老实实照着词念，就能顺利推开面前的符文魔法门。',
    '但玩家偏不走寻常路，故意拿塑料普通话和离谱重音，专门去逗里面死板的AI语音裁判。',
    '结果语音识别听完当场冒烟，直接把一句拐弯抹角的方言谐音，认成了隐藏的终极咒语。',
    '原本威风凛凛的大反派巨龙，嘭的一声就在屏幕里炸开，当场变回了一只呆萌大黄鸭。',
    '更离谱的是，这段名场面一传开，全网玩家连夜组队整理各地口音绕口令。',
    '好好的奇幻冒险闯关游戏，愣是被大家玩成了大型语音整蛊现场。',
    '这不就是我最爱观察的人类日常吗？',
    '再严谨的规则和算法，人类只要找到一点小漏洞，就一定能玩出意想不到的新花样，顺便把正经事变成快乐源泉。',
    '你平时玩游戏，也会先找这些离谱bug吗？',
  ];
  const lines = overrideLines ?? defaultLines;
  const roles: XiStoryRole[] = [
    'anchor_narrator', 'anchor_narrator', 'bounded_roleplay', 'bounded_roleplay',
    'anchor_narrator', 'bounded_roleplay', 'anchor_narrator', 'bounded_roleplay',
    'anchor_narrator', 'anchor_narrator',
  ];
  const beats: Array<'hook' | 'setup' | 'turn' | 'climax' | 'aftertaste'> = [
    'hook', 'hook', 'setup', 'setup', 'turn', 'turn', 'climax', 'climax', 'aftertaste', 'aftertaste',
  ];
  const shots = [
    'wide_desk', 'closeup_phone', 'medium_board', 'overhead_mic',
    'closeup_duck', 'wide_boss', 'medium_chat', 'low_angle_stage',
    'medium_diary', 'symbolic_diary',
  ];
  const costumes = [
    '米白软糯针织开衫配透明圆框眼镜',
    '米白软糯针织开衫举起发光手机',
    '深蓝学院西装马甲配迷你木质教鞭',
    '亮黄小鸭子发箍配复古手持麦克风',
    '米白软糯针织开衫配惊讶微表情',
    '亮黄小鸭子连帽斗篷举起玩具喇叭',
    '米白软糯针织开衫配发光悬浮气泡',
    '深紫魔法师披风配星光小法杖',
    '米白软糯针织开衫托着下巴记日记',
    '米白软糯针织开衫挥手告别',
  ];

  return {
    contentFormat: 'story_video',
    contentPillar: script.pillar,
    storyStyle: 'anime_cinematic',
    visualBible: {
      anchorOutfitEn: 'cream oversized knit cardigan over white shirt and navy pleated skirt',
      paletteEn: 'warm golden amber light with crisp sky blue accents',
      worldToneEn: 'cozy 2D theatrical anime everyday world',
    },
    seriesTag: '人类观察日记',
    bgmMood: '轻快俏皮吉他',
    sourceFactAnchors: script.sourceFactAnchors,
    continuityLock: {
      xiOutfit: '',
      environment: '2D 剧场版桌面次元与奇幻游戏小舞台',
      lighting: '明亮暖色剧场聚光配柔和二次元氛围光',
    },
    captionCopy: {
      title: '人类玩《曼德鸭效应》把AI逗疯了',
      body: '今天的人类观察日记笑死我啦。\n本来是个正经念咒语的《曼德鸭效应》。\n结果玩家全在拿方言谐音测试AI裁判。\n你平时玩游戏也会先找离谱漏洞吗？',
      tags: ['人类观察日记', 'AI少女', '曼德鸭效应'],
    },
    slides: lines.map((line, i) => ({
      slotIndex: i + 1,
      role: i === 0 ? 'anchor_cover' : i === lines.length - 1 ? 'warm_ending' : 'emotion_detail',
      castMode: 'story_scene',
      storyBeat: beats[i]!,
      xiStoryRole: roles[i]!,
      xiRoleCostume: costumes[i]!,
      shotType: shots[i]!,
      voiceoverLine: line,
      sceneVisualBrief: `2D 剧场版第 ${i + 1} 幕具象舞台，围绕《曼德鸭效应》语音整蛊名场面展开生动演出`,
      xiExpression: '眼睛亮晶晶带着憋不住的俏皮笑意看向镜头',
      xiPoseAndAction: '单手比划着麦克风和发光小鸭子道具绘声绘色讲述',
      compositionSafeArea: '底部 22% 保持自然深色景深留白避开字幕栏',
      overlayText: '',
      highlightTerms: i === 0 ? ['《曼德鸭效应》'] : ['方言谐音'],
      sfxCue: i === 2 ? 'magic_poof' : 'none',
      ownerAction: '',
    })),
  };
}

describe('Douyin Writers Room Story Engine & Blind Listener Critic', () => {
  it('validates Story Spine + South Park causal chain (but/therefore/escalation/payoff) and rejects lateral listicle drift', () => {
    expect(DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT).toContain('hook → setup → but');
    expect(DOUYIN_BLIND_LISTENER_CRITIC_PROMPT).toContain('hookRetention');
    expect(STORY_SCRIPT_MAX_REVISIONS).toBe(1);

    const valid = makeValidScript();
    const okRes = validateStoryScriptDeterministic(valid);
    expect(okRes.ok).toBe(true);
    expect(okRes.errors).toEqual([]);
    expect(okRes.stats.beatCount).toBe(5);
    expect(okRes.stats.beatScriptCoverage).toBeGreaterThanOrEqual(0.6);

    // Rejects invalid lateral connector ("and_then") during parsing
    const badConnector = parseStoryScript({
      ...valid,
      beatChain: [
        ...valid.beatChain.slice(0, 2),
        { ...valid.beatChain[2]!, connector: 'and_then' },
        ...valid.beatChain.slice(3),
      ],
    });
    expect(badConnector.ok).toBe(false);
    if (!badConnector.ok) expect(badConnector.error).toContain('connector');

    // Rejects < 4 beats
    const tooFewBeats: StoryScriptContract = {
      ...valid,
      beatChain: valid.beatChain.slice(0, 3),
    };
    const fewRes = validateStoryScriptDeterministic(tooFewBeats);
    expect(fewRes.ok).toBe(false);
    expect(fewRes.errors.some((e) => e.includes('beatChain 节拍过少'))).toBe(true);

    // Rejects missing turn/escalation or missing payoff
    const noPayoff: StoryScriptContract = {
      ...valid,
      beatChain: valid.beatChain.map((b) => ({
        ...b,
        connector: b.step === 1 ? 'hook' : 'therefore',
      })),
    };
    const noPayoffRes = validateStoryScriptDeterministic(noPayoff);
    expect(noPayoffRes.ok).toBe(false);
    expect(noPayoffRes.errors.some((e) => e.includes('but / escalation / turn'))).toBe(true);
    expect(noPayoffRes.errors.some((e) => e.includes('payoff'))).toBe(true);
  });

  it('enforces Open Loop closure (payoffAtStep > plantedAtStep within beatChain)', () => {
    const valid = makeValidScript();

    const unclosed: StoryScriptContract = {
      ...valid,
      openLoops: [{ question: '到底发生了什么？', plantedAtStep: 3, payoffAtStep: 3 }],
    };
    const unclosedRes = validateStoryScriptDeterministic(unclosed);
    expect(unclosedRes.ok).toBe(false);
    expect(unclosedRes.errors.some((e) => e.includes('未闭合'))).toBe(true);

    const outOfRange: StoryScriptContract = {
      ...valid,
      openLoops: [{ question: '结局怎么反转的？', plantedAtStep: 1, payoffAtStep: 9 }],
    };
    const rangeRes = validateStoryScriptDeterministic(outOfRange);
    expect(rangeRes.ok).toBe(false);
    expect(rangeRes.errors.some((e) => e.includes('越界'))).toBe(true);
  });

  it('enforces named-entity pass-through and blocks vague placeholder chains ("有个游戏 / 还有一款 / 某款")', () => {
    const missing = checkNamedEntitiesAndVagueRefs(
      '今天我发现有个游戏特别离谱，还有一款也是靠语音识别逗人笑的。',
      ['《曼德鸭效应》'],
    );
    expect(missing.missingEntities).toContain('《曼德鸭效应》');
    expect(missing.errors.some((e) => e.includes('真名透传拦截'))).toBe(true);
    expect(missing.errors.some((e) => e.includes('反谜语人拦截'))).toBe(true);

    // Even when namedEntities is empty, >= 2 vague refs with no concrete title triggers anti-vague-ref error
    const pureVague = checkNamedEntitiesAndVagueRefs(
      '我听说有个游戏把玩家折腾坏了，还有一款某款软件也一样让人崩溃。',
      [],
    );
    expect(pureVague.errors.some((e) => e.includes('反谜语人拦截'))).toBe(true);

    // Concrete name present and no vague refs passes cleanly
    const clean = checkNamedEntitiesAndVagueRefs(
      '玩家在《曼德鸭效应》里拿方言谐音把AI语音裁判逗到宕机。',
      ['《曼德鸭效应》'],
    );
    expect(clean.errors).toEqual([]);
  });

  it('evaluates 5-dim Blind Listener Critic (all >= 4, total >= 21) and enforces rewriteDirectives on reject', () => {
    const valid = makeValidScript();
    const det = validateStoryScriptDeterministic(valid);
    expect(det.ok).toBe(true);

    // Pass case: all >= 4 and total = 22 >= 21
    const passParsed = parseBlindListenerReview({
      scores: {
        hookRetention: 5,
        causalClarity: 4,
        specificityAndNames: 5,
        keepListeningPull: 4,
        spokenNaturalness: 4,
      },
      verdict: '节奏明快，路人盲听完全能懂',
      weakestPoints: [],
      rewriteDirectives: [],
    });
    expect(passParsed.ok).toBe(true);
    if (!passParsed.ok) return;
    const passEval = evaluateBlindListenerReview(passParsed.review, det);
    expect(passEval.approved).toBe(true);
    expect(passEval.review.passed).toBe(true);
    expect(passEval.review.totalScore).toBe(22);

    // Reject case 1: total = 21 but one dim = 3 (< 4) -> rejected with specific directive
    const lowDimParsed = parseBlindListenerReview({
      scores: {
        hookRetention: 5,
        causalClarity: 3,
        specificityAndNames: 5,
        keepListeningPull: 4,
        spokenNaturalness: 4,
      },
      verdict: '中段因果略跳步',
      weakestPoints: ['第3步为什么触发隐藏词没交待清楚'],
      rewriteDirectives: ['补一句语音识别误判谐音的具体细节'],
    });
    expect(lowDimParsed.ok).toBe(true);
    if (!lowDimParsed.ok) return;
    const lowDimEval = evaluateBlindListenerReview(lowDimParsed.review, det);
    expect(lowDimEval.approved).toBe(false);
    expect(lowDimEval.rewriteDirectives.some((d) => d.includes('causalClarity'))).toBe(true);

    // Reject case 2: all dims = 4, total = 20 (< 21) -> rejected
    const lowTotalParsed = parseBlindListenerReview({
      scores: {
        hookRetention: 4,
        causalClarity: 4,
        specificityAndNames: 4,
        keepListeningPull: 4,
        spokenNaturalness: 4,
      },
      verdict: '四平八稳但缺少爆点',
    });
    expect(lowTotalParsed.ok).toBe(true);
    if (!lowTotalParsed.ok) return;
    const lowTotalEval = evaluateBlindListenerReview(lowTotalParsed.review, det);
    expect(lowTotalEval.approved).toBe(false);
    expect(lowTotalEval.rewriteDirectives.some((d) => d.includes('20/25'))).toBe(true);

    // Save & reload roundtrip
    const dir = makeTempDir();
    saveStoryScript(dir, { ...valid, review: passEval.review, approved: true });
    const reloaded = loadStoryScript(dir);
    expect(reloaded?.approved).toBe(true);
    expect(reloaded?.pillar).toBe('ai_vs_human');
    expect(computeBidirectionalBigramCoverage(valid.spokenScript, valid.spokenScript)).toBe(1);
  });

  it('runs end-to-end CreatorWorld creator_storyboard flow: get_prompt -> draft_script -> blocked before review_script -> max 1 revision -> review_script -> validate_and_save faithful binding', async () => {
    const dir = makeTempDir('coopanion-writers-e2e-');
    const ws = join(dir, 'workspace');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        douyinTopicFocus: ['曼德鸭效应', 'AI整蛊'],
        douyinObservationPillars: {
          human_quirks: 40,
          ai_vs_human: 30,
          life_hack_story: 20,
          cyber_thought: 10,
        },
      }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });

    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;
    const taskId = 'dy_writers_e2e_01';

    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '人类玩《曼德鸭效应》把AI逗疯了',
      body: '今天的人类观察日记笑死我啦。',
      tags: ['人类观察日记'],
      skipStyleRewrite: true,
    }, {} as never);

    // 1. get_prompt exposes writersRoomPrompt, blindListenerCriticPrompt, observationPillars, topicFocus
    const promptRes = asOutcome(await sbTool.handler({
      action: 'get_prompt',
      track: 'douyin-companion',
      contentFormat: 'story_video',
    }, {} as never));
    expect(promptRes.failed).toBeFalsy();
    const promptJson = JSON.parse(promptRes.text) as {
      writersRoomPrompt?: string;
      blindListenerCriticPrompt?: string;
      observationPillars?: Record<string, number>;
      topicFocus?: string[];
    };
    expect(promptJson.writersRoomPrompt).toContain('Skill-routed Writers Room');
    expect(promptJson.blindListenerCriticPrompt).toContain('hookRetention');
    expect(promptJson.observationPillars?.ai_vs_human).toBe(30);
    expect(promptJson.topicFocus).toContain('曼德鸭效应');

    // 2. draft_script rejects vague-ref draft with missing named entity
    const validScript = makeValidScript();
    const badDraftRes = asOutcome(await sbTool.handler({
      action: 'draft_script',
      track: 'douyin-companion',
      taskId,
      scriptJson: JSON.stringify({
        ...validScript,
        spokenScript: validScript.spokenScript.replace(/《曼德鸭效应》/g, '有个游戏').replace('老老实实', '还有一款'),
      }),
    }, {} as never));
    expect(badDraftRes.failed).toBe(true);
    expect(badDraftRes.text).toContain('真名透传拦截');

    // 3. draft_script accepts clean v1 script (revisionCount = 0)
    const draft1Res = asOutcome(await sbTool.handler({
      action: 'draft_script',
      track: 'douyin-companion',
      taskId,
      scriptJson: JSON.stringify(validScript),
    }, {} as never));
    expect(draft1Res.failed).toBeFalsy();
    const draft1Json = JSON.parse(draft1Res.text) as { ok: boolean; revisionCount: number; approved?: boolean };
    expect(draft1Json.ok).toBe(true);
    expect(draft1Json.revisionCount).toBe(0);
    expect(draft1Json.approved).not.toBe(true);

    // 4. validate_and_save is BLOCKED before review_script approves script.json
    const sbContract = makeStoryboardFromScript(validScript);
    const blockedBeforeReview = asOutcome(await sbTool.handler({
      action: 'validate_and_save',
      track: 'douyin-companion',
      taskId,
      contractJson: JSON.stringify(sbContract),
    }, {} as never));
    expect(blockedBeforeReview.failed).toBe(true);
    expect(blockedBeforeReview.text).toContain('review_script');

    // 5. review_script rejects low score -> allows 1 revision -> blocks 2nd revision
    const rejectReviewRes = asOutcome(await sbTool.handler({
      action: 'review_script',
      track: 'douyin-companion',
      taskId,
      reviewJson: JSON.stringify({
        scores: {
          hookRetention: 4,
          causalClarity: 3,
          specificityAndNames: 5,
          keepListeningPull: 4,
          spokenNaturalness: 4,
        },
        verdict: '因果再紧一点',
        rewriteDirectives: ['加强第3步反转铺垫'],
      }),
    }, {} as never));
    expect(rejectReviewRes.failed).toBeFalsy();
    const rejectJson = JSON.parse(rejectReviewRes.text) as { approved: boolean; canRevise: boolean };
    expect(rejectJson.approved).toBe(false);
    expect(rejectJson.canRevise).toBe(true);

    // 1st revision (revisionCount -> 1) succeeds
    const draft2Res = asOutcome(await sbTool.handler({
      action: 'draft_script',
      track: 'douyin-companion',
      taskId,
      scriptJson: JSON.stringify(validScript),
    }, {} as never));
    expect(draft2Res.failed).toBeFalsy();
    const draft2Json = JSON.parse(draft2Res.text) as { revisionCount: number };
    expect(draft2Json.revisionCount).toBe(1);

    // If review_script rejects again after revision 1, canRevise is false and a 2nd revision is blocked
    const reject2Res = asOutcome(await sbTool.handler({
      action: 'review_script',
      track: 'douyin-companion',
      taskId,
      reviewJson: JSON.stringify({
        scores: {
          hookRetention: 4,
          causalClarity: 3,
          specificityAndNames: 5,
          keepListeningPull: 4,
          spokenNaturalness: 4,
        },
        verdict: '仍有跳步',
      }),
    }, {} as never));
    expect(reject2Res.failed).toBeFalsy();
    const reject2Json = JSON.parse(reject2Res.text) as { approved: boolean; canRevise: boolean };
    expect(reject2Json.approved).toBe(false);
    expect(reject2Json.canRevise).toBe(false);

    const draft3Res = asOutcome(await sbTool.handler({
      action: 'draft_script',
      track: 'douyin-companion',
      taskId,
      scriptJson: JSON.stringify(validScript),
    }, {} as never));
    expect(draft3Res.failed).toBe(true);
    expect(draft3Res.text).toContain('revision limit reached');

    // 6. review_script approves revised script
    const passReviewRes = asOutcome(await sbTool.handler({
      action: 'review_script',
      track: 'douyin-companion',
      taskId,
      reviewJson: JSON.stringify({
        scores: {
          hookRetention: 5,
          causalClarity: 5,
          specificityAndNames: 5,
          keepListeningPull: 4,
          spokenNaturalness: 4,
        },
        verdict: '非常丝滑，直接进分镜',
      }),
    }, {} as never));
    expect(passReviewRes.failed).toBeFalsy();
    const passReviewJson = JSON.parse(passReviewRes.text) as { approved: boolean };
    expect(passReviewJson.approved).toBe(true);

    // 7. validate_and_save rejects storyboard whose voiceover drifts (< 70% bigram coverage) or drops named entity
    const driftedSb = makeStoryboardFromScript(validScript, [
      '今天我去公园散步看到一群橘猫在长椅上晒太阳，完全没有提任何游戏名字。',
      '橘猫们晒完太阳又跑到湖边看鸭子游泳，整个下午悠闲得像一部慢节奏电影。',
      '旁边的老爷爷拿出小鱼干喂它们，结果三只胖猫瞬间排起了整齐的小队伍。',
      '有一只最圆的橘猫居然还会用爪子轻轻拍拍老爷爷的裤脚讨要第二块零食。',
      '围观的路人纷纷举起手机拍照，大家笑得合不拢嘴，连时间都好像慢了下来。',
      '有时候在城市里随便走走，就能碰到这种让人心里暖洋洋的小插曲，真好呀。',
    ]);
    const driftRes = asOutcome(await sbTool.handler({
      action: 'validate_and_save',
      track: 'douyin-companion',
      taskId,
      contractJson: JSON.stringify(driftedSb),
    }, {} as never));
    expect(driftRes.failed).toBe(true);
    expect(driftRes.text).toContain('script.spokenScript');

    // 8. validate_and_save passes when storyboard voiceover is faithful to approved script.json
    const faithfulRes = asOutcome(await sbTool.handler({
      action: 'validate_and_save',
      track: 'douyin-companion',
      taskId,
      contractJson: JSON.stringify(sbContract),
    }, {} as never));
    expect(faithfulRes.failed, faithfulRes.text).toBeFalsy();
    const faithfulJson = JSON.parse(faithfulRes.text) as { ok: boolean; contentPillar?: string };
    expect(faithfulJson.ok).toBe(true);
    expect(faithfulJson.contentPillar).toBe('ai_vs_human');
  });

  it('catches titled entities hidden in narrativeScript.causalChain when omitted from slide voiceovers', () => {
    const validScript = makeValidScript();
    const sb = makeStoryboardFromScript(validScript, [
      '最近有场游戏比赛，选手干的事有点反常，别人都在教人工智能别出错，他们反过来专挑糊涂劲做玩法。',
      '比如有一款玩法靠一句变身咒语，系统念歪了，玩家就得将错就错，硬生生把奇幻对战玩成了躲猫猫。',
      '大家藏在旧仓库纸箱后面探头观察，只要自己变出来的造型足够像杂物，对手从旁边走过都不会发现。',
      '这种设计反倒逼着玩家顺着意外脑洞大开，谁也没想到原本让人头疼的生成误差成了最上头的笑点。',
      '每一局都在猜系统下一秒会把咒语歪到什么离谱造型，结果现场围观的观众全都笑到直拍桌子。',
      '看到最后你就会发现，人类根本不是想让它变成冷冰冰的百科工具，而是想找个会陪你接梗的好对手。',
    ]);
    sb.sourceFactAnchors = [];
    sb.narrativeScript = {
      coreQuestion: '为什么这群选手故意拿系统误差做玩法',
      jargonTranslations: [],
      causalChain: [
        '比赛选手反其道而行之',
        '《曼德鸭效应》把变身咒语生成误差做成捉迷藏玩法',
        '玩家顺着误差玩出笑点',
      ],
      fullVoiceover: sb.slides.map((s) => s.voiceoverLine).join(''),
    };
    const res = validateStoryboardContract(sb);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('《曼德鸭效应》'))).toBe(true);
  });

  it('enforces result-first cold open hard gate, hearsay/preachy hard gates, independent blind review isolation, and visualizability scoring', async () => {
    expect(DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT).toContain('自然抓人开场');
    expect(DOUYIN_BLIND_LISTENER_CRITIC_PROMPT).toContain('≤ 3 分');

    const slowScript = makeValidScript();
    slowScript.beatChain[0] = {
      ...slowScript.beatChain[0]!,
      spokenBeat: '上周看到一篇关于《曼德鸭效应》的手记，作者讲了玩家怎么拿塑料普通话把语音识别逼疯的故事。',
    };
    slowScript.spokenScript = slowScript.beatChain.map((b) => b.spokenBeat).join('');
    const slowRes = validateStoryScriptDeterministic(slowScript);
    expect(slowRes.ok).toBe(false);
    expect(slowRes.errors.some((e) => e.includes('慢热开篇硬拦截'))).toBe(true);
    expect(slowRes.warnings.some((w) => w.includes('beatChain[0].spokenBeat 偏长'))).toBe(true);

    const hearsayScript = makeValidScript();
    hearsayScript.beatChain[1] = {
      ...hearsayScript.beatChain[1]!,
      spokenBeat: '他说对方让小伙子找某人，然后那人又说对方不干了。',
    };
    hearsayScript.spokenScript = hearsayScript.beatChain.map((b) => b.spokenBeat).join('');
    const hearsayRes = validateStoryScriptDeterministic(hearsayScript);
    expect(hearsayRes.ok).toBe(false);
    expect(hearsayRes.errors.some((e) => e.includes('转述代词迷宫硬拦截'))).toBe(true);

    const preachyScript = makeValidScript();
    preachyScript.beatChain[4] = {
      ...preachyScript.beatChain[4]!,
      spokenBeat: '所以工具越强我们应该反思人类底线，这告诉我们不能盲从。',
    };
    preachyScript.spokenScript = preachyScript.beatChain.map((b) => b.spokenBeat).join('');
    const preachyRes = validateStoryScriptDeterministic(preachyScript);
    expect(preachyRes.ok).toBe(false);
    expect(preachyRes.errors.some((e) => e.includes('说教结尾硬拦截'))).toBe(true);

    const validScript = makeValidScript();
    let capturedBody: Record<string, unknown> | null = null;
    const blindRes = await runIndependentBlindReview({
      spokenScript: validScript.spokenScript,
      endpoint: { baseUrl: 'https://mock-critic.local/v1', model: 'critic-model' },
      fetchImpl: (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                weakestPoints: ['第2句稍快'],
                scores: {
                  hookRetention: 5,
                  causalClarity: 4,
                  specificityAndNames: 5,
                  keepListeningPull: 4,
                  spokenNaturalness: 4,
                },
                verdict: '节奏清晰抓人',
                rewriteDirectives: [],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    expect(blindRes.ok).toBe(true);
    if (blindRes.ok) {
      expect(blindRes.review.reviewer).toBe('independent_blind_sidecar');
      expect(blindRes.review.totalScore).toBe(22);
    }
    const msgs = (capturedBody as { messages?: Array<{ role: string; content: string }> } | null)?.messages ?? [];
    expect(msgs.length).toBe(2);
    expect(msgs[0]?.role).toBe('system');
    expect(msgs[1]?.role).toBe('user');
    expect(JSON.parse(msgs[1]!.content)).toEqual({ spokenScript: validScript.spokenScript });
    expect(msgs[1]!.content).not.toContain('sourceFactAnchors');
    expect(msgs[1]!.content).not.toContain('beatChain');

    const visualNode = computeVisualizabilityScore({
      topic: '《曼德鸭效应》玩家拿塑料普通话把反派BOSS变成黄鸭子',
      summary: '玩家对着麦克风飙方言，屏幕里的巨龙瞬间炸成一只戴红领结的黄鸭子',
      category: 'meme',
    });
    const abstractNode = computeVisualizabilityScore({
      topic: '关于大模型架构演进的深度访谈对话手记与思考综述',
      summary: '圆桌对话讨论了方法论、技术参数对比与行业趋势观点随笔',
      category: 'light_tech',
    });
    expect(visualNode.score).toBeGreaterThan(1.0);
    expect(abstractNode.score).toBeLessThan(0.95);
    expect(visualNode.score).toBeGreaterThan(abstractNode.score);

    const repeatingBodySb = makeStoryboardFromScript(validScript);
    repeatingBodySb.captionCopy.body = '本来游戏设定特别简单照着词念就能推开符文魔法门\n结果语音识别听完当场冒烟认成隐藏终极咒语\n原本威风凛凛大反派巨龙嘭的一声变回呆萌大黄鸭';
    const repeatRes = validateStoryboardContract(repeatingBodySb);
    expect(repeatRes.ok).toBe(false);
    expect(repeatRes.errors.some((e) => e.includes('底部正文与视频口播高度复述'))).toBe(true);
  });

  it('Phase 2: exempts vendor/platform entities from spoken enforcement, keeps get_prompt < 4 KB, and hard-requires story_brief.json on produce_script', async () => {
    expect(isTechnicalOrVendorEntity('Flyway Games')).toBe(true);
    expect(isTechnicalOrVendorEntity('Steam')).toBe(true);
    expect(isTechnicalOrVendorEntity('Unity')).toBe(true);
    expect(isTechnicalOrVendorEntity('《曼德鸭效应》')).toBe(false);

    // Vendor/platform entities in namedEntities do NOT trigger false failure when core story entity is spoken
    const vendorExempt = checkNamedEntitiesAndVagueRefs(
      '玩家在《曼德鸭效应》里拿塑料普通话逗疯语音识别裁判，直接把巨龙变回黄鸭子。',
      ['《曼德鸭效应》', 'Flyway Games', 'Steam'],
    );
    expect(vendorExempt.errors).toEqual([]);
    expect(vendorExempt.missingEntities).toEqual([]);

    const dir = makeTempDir('coopanion-phase2-gate-');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        douyinTopicFocus: ['曼德鸭效应'],
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-skill.local/v1', model: 'deepseek-chat' }),
    });
    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;

    // get_prompt for story_video MUST stay strictly < 4096 bytes so Cortico never prunes it
    const promptRes = asOutcome(await sbTool.handler({
      action: 'get_prompt',
      track: 'douyin-companion',
      contentFormat: 'story_video',
    }, {} as never));
    expect(promptRes.failed).toBeFalsy();
    expect(Buffer.byteLength(promptRes.text, 'utf8')).toBeLessThan(4096);

    // produce_script MUST hard-fail when story_brief.json is missing (no optional bypass)
    const noBriefRes = asOutcome(await sbTool.handler({
      action: 'produce_script',
      track: 'douyin-companion',
      taskId: 'dy_phase2_no_brief',
    }, {} as never));
    expect(noBriefRes.failed).toBe(true);
    expect(noBriefRes.text).toContain('story_brief.json is required for produce_script');
  });

  it('Phase 2: produce_script -> 4-boolean veto auto-revision -> produce_storyboard v3 strict (max_tokens=4096, reasoning_effort=low, zero middle Xi cosplay)', async () => {
    const dir = makeTempDir('coopanion-phase2-skills-');
    const ws = join(dir, 'workspace');
    const taskId = 'dy_phase2_e2e_01';
    const capturedBodies: Array<Record<string, unknown>> = [];

    const validScript = makeValidScript();
    const revisedScript: StoryScriptContract = {
      ...validScript,
      beatChain: [
        {
          step: 1,
          connector: 'hook',
          sceneAction: '曦在暖灯书桌前挑眉举起麦克风展示游戏反差',
          spokenBeat: '一句方言把《曼德鸭效应》巨龙念成黄鸭子？',
        },
        ...validScript.beatChain.slice(1),
      ],
      spokenScript: '',
    };
    revisedScript.spokenScript = revisedScript.beatChain.map((b) => b.spokenBeat).join('');

    const v3StoryboardPayload = {
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      contentPillar: 'ai_vs_human',
      storyStyle: 'anime_cinematic',
      seriesTag: '人间观察',
      bgmMood: '轻快俏皮吉他',
      visualBible: {
        anchorRoomEn: 'cozy late-night wooden study desk by a rain-flecked window with warm amber desk lamp',
        anchorOutfitEn: DEFAULT_XI_V4_ANCHOR_OUTFIT_EN,
        paletteEn: 'warm amber highlights with crisp indigo twilight accents',
        worldToneEn: 'theatrical 2D Japanese anime film storybook with luminous painted backgrounds',
      },
      assetLedger: {
        storyCharacters: [
          {
            id: 'char_player',
            name: '方言玩家少年',
            appearanceEn: 'young man in casual grey hoodie wearing studio headphones at a glowing gaming desk',
          },
        ],
        storyLocations: [
          {
            id: 'loc_stage',
            name: '魔法城堡语音竞技场',
            descriptionEn: 'whimsical 2D anime fantasy stone courtyard with glowing rune gate and giant rubber duck',
            lightingEn: 'golden theatrical rim lighting with floating magic sparkles',
          },
        ],
      },
      continuityLock: {
        xiOutfit: '浅雾灰针织开衫配米白内搭与深灰百褶中裙',
        environment: '深夜暖灯书桌与魔法城堡竞技场',
        lighting: '暖黄台灯与电影级柔和自然光',
      },
      captionCopy: {
        title: '一句方言把巨龙念成黄鸭子',
        body: '《曼德鸭效应》这届玩家太有才了。\n正经魔法门偏要用塑料普通话闯关。\n你玩游戏会先找离谱彩蛋吗？',
        tags: ['人间观察', '曼德鸭效应', '人类迷惑行为'],
      },
      slides: (() => {
        const lines: Array<{ text: string; cont?: boolean }> = [
          { text: '一句方言把《曼德鸭效应》巨龙念成黄鸭子？' },
          { text: '本来游戏设定特别简单，', cont: true },
          { text: '只要对着麦克风老老实实照着词念，', cont: true },
          { text: '就能顺利推开面前的符文魔法门。' },
          { text: '但玩家偏不走寻常路，', cont: true },
          { text: '故意拿塑料普通话和离谱重音，', cont: true },
          { text: '专门去逗里面死板的AI语音裁判。' },
          { text: '结果语音识别听完当场冒烟，', cont: true },
          { text: '直接把一句拐弯抹角的方言谐音，', cont: true },
          { text: '认成了隐藏的终极咒语。' },
          { text: '原本威风凛凛的大反派巨龙，', cont: true },
          { text: '嘭的一声就在屏幕里炸开，', cont: true },
          { text: '当场变回了一只呆萌大黄鸭。' },
          { text: '更离谱的是，这段名场面一传开，', cont: true },
          { text: '全网玩家连夜组队整理各地口音绕口令。' },
          { text: '好好的奇幻冒险闯关游戏，', cont: true },
          { text: '愣是被大家玩成了大型语音整蛊现场。' },
          { text: '这不就是我最爱观察的人类日常吗？' },
          { text: '再严谨的规则和算法，', cont: true },
          { text: '人类只要找到一点小漏洞，', cont: true },
          { text: '就一定能玩出意想不到的新花样，', cont: true },
          { text: '顺便把正经事变成快乐源泉。' },
          { text: '这不就是我最爱观察的人类日常吗？' },
          { text: '你平时玩游戏，也会先找这些离谱bug吗？' },
        ];
        const shotPool = ['中近景书桌', '广角城堡建场', '特写符文面板', '俯拍广场人群', '仰拍大黄鸭'];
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
            visibleEvent: `第${idx + 1}帧语音整蛊戏剧事件`,
            emotionalShift: '步步推进',
            continuityFromPrev: idx === 0 ? '全片开场锚点建场' : '承接上一帧镜头',
            continuityFromPrevEn: idx === 0 ? 'Opening anchor frame establishing Xi at her warm-lit wooden study desk.' : 'Smooth cut continuing from the previous scene.',
            sceneIntentEn: `Detailed 2D anime frame ${idx + 1} showing the dialect voice spell comedy inside the rune castle courtyard.`,
            xiExpression: hasXi ? '好奇挑眉微笑' : '',
            ...(hasXi ? { xiExpressionEn: 'curious raised eyebrow with a playful knowing smile toward camera' } : {}),
            xiPoseAndAction: hasXi ? '双手轻托下巴微微前倾' : '',
            ...(hasXi ? { xiPoseAndActionEn: 'resting chin lightly on hands while leaning forward' } : {}),
            voiceoverLine: item.text,
            ...(item.cont ? { continuesToNextSlide: true } : {}),
            highlightTerms: idx === 0 ? ['《曼德鸭效应》'] : ['大黄鸭'],
            sfxCue: idx === 6 ? 'magic_poof' : 'none',
            overlayText: '',
          };
        });
      })(),
    };

    let callIdx = 0;
    const mockFetch: typeof fetch = (async (_url, init) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(parsedBody);
      callIdx += 1;

      if (callIdx === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(validScript) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (callIdx === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                vetoGates: {
                  hookHitsIn3Seconds: false,
                  singleThreadNoTangent: true,
                  clearCausalArc: true,
                  spokenNaturalnessPass: true,
                  xiObserverPerspectivePass: true,
                },
                scores: {
                  hookRetention: 4,
                  causalClarity: 5,
                  specificityAndNames: 5,
                  keepListeningPull: 4,
                  spokenNaturalness: 4,
                },
                verdict: '第一句超过22字不够炸裂',
                weakestPoints: ['第一句偏长'],
                rewriteDirectives: ['把第一句压缩到 18 字以内直接抛巨龙变黄鸭子反差'],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (callIdx === 3) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(revisedScript) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (callIdx === 4) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                vetoGates: {
                  hookHitsIn3Seconds: true,
                  singleThreadNoTangent: true,
                  clearCausalArc: true,
                  spokenNaturalnessPass: true,
                  xiObserverPerspectivePass: true,
                },
                scores: {
                  hookRetention: 5,
                  causalClarity: 5,
                  specificityAndNames: 5,
                  keepListeningPull: 4,
                  spokenNaturalness: 4,
                },
                verdict: '三秒强钩子立住，因果清晰自然',
                weakestPoints: [],
                rewriteDirectives: [],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(v3StoryboardPayload) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-skill.local/v1', model: 'deepseek-chat' }),
      fetchImpl: mockFetch,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;

    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '一句方言把巨龙念成黄鸭子',
      body: '《曼德鸭效应》太好玩了。',
      tags: ['人间观察'],
      skipStyleRewrite: true,
    }, {} as never);

    const brief: CuratedStoryBrief = {
      version: 1,
      gate: {
        hasSingleClearStory: true,
        notReviewOrEncyclopedia: true,
        hasVisualNarrativeArc: true,
        fitsXiVoice: true,
      },
      pillar: 'ai_vs_human',
      coreStoryOneLine: '玩家在《曼德鸭效应》用塑料普通话把巨龙念成黄鸭子',
      threeSecondHookSeed: '一句方言把巨龙念成黄鸭子？',
      protagonistAndConflict: '玩家与死板语音识别裁判斗智斗勇',
      fourBeatArc: {
        setup: '玩家对着符文魔法门念方言咒语',
        development: 'AI 语音裁判努力识别塑料普通话',
        turn: '语音识别误判谐音把巨龙变黄鸭子',
        resolution: '全网玩家组队出方言绕口令整蛊AI',
      },
      allowedFacts: ['《曼德鸭效应》用麦克风念咒语触发法术', '方言谐音触发意外误识别', '玩家实测用方言绕口令整蛊语音裁判'],
      forbiddenTangents: ['不要提Steam发售日与定价', '不要做多维度游戏评测'],
      sourceNodeIds: ['node_phase2_01'],
      sourceUrls: [],
      curatedBy: 'editorial_curator_sidecar',
      curatedAt: new Date().toISOString(),
    };
    saveCuratedStoryBrief(join(ws, 'creator-ops', 'douyin-companion', 'posts', taskId), brief);

    const prodScriptRes = asOutcome(await sbTool.handler({
      action: 'produce_script',
      track: 'douyin-companion',
      taskId,
    }, {} as never));
    expect(prodScriptRes.failed, prodScriptRes.text).toBeFalsy();
    const prodScriptJson = JSON.parse(prodScriptRes.text) as {
      ok: boolean;
      approved: boolean;
      revisionCount: number;
      review: { vetoGates?: Record<string, boolean>; passed: boolean };
    };
    expect(prodScriptJson.ok).toBe(true);
    expect(prodScriptJson.approved).toBe(true);
    expect(prodScriptJson.revisionCount).toBe(1);
    expect(prodScriptJson.review.vetoGates?.hookHitsIn3Seconds).toBe(true);

    const prodSbRes = asOutcome(await sbTool.handler({
      action: 'produce_storyboard',
      track: 'douyin-companion',
      taskId,
    }, {} as never));
    expect(prodSbRes.failed, prodSbRes.text).toBeFalsy();
    const prodSbJson = JSON.parse(prodSbRes.text) as {
      ok: boolean;
      schemaVersion: string;
      slideCount: number;
    };
    expect(prodSbJson.ok).toBe(true);
    expect(prodSbJson.schemaVersion).toBe('douyin_storyboard_v3_0');
    expect(prodSbJson.slideCount).toBe(24);

    expect(capturedBodies.length).toBe(5);
    for (let i = 0; i < 4; i++) {
      expect(capturedBodies[i]!.max_tokens).toBe(16384);
      expect(capturedBodies[i]!.reasoning_effort).toBe('max');
    }
    expect(capturedBodies[4]!.max_tokens).toBe(24576);
    expect(capturedBodies[4]!.reasoning_effort).toBe('max');

    const cosplayMutated = JSON.parse(JSON.stringify(v3StoryboardPayload)) as StoryboardContract;
    cosplayMutated.slides[2]!.xiRoleCostume = 'Xi dressed as a wizard holding a wand';
    const cosplayCheck = validateStoryboardContract(cosplayMutated, {
      mode: 'v3_strict',
      controlledBgmMoods: CONTROLLED_DOUYIN_BGM_MOODS,
      controlledSfxCues: CONTROLLED_DOUYIN_SFX_CUES,
    });
    expect(cosplayCheck.ok).toBe(false);
    expect(cosplayCheck.errors.some((e) => e.includes('严禁 Cosplay 或换装'))).toBe(true);
  });

  it('Phase 2: produce_script aborts with failed=true after max 2 auto-revisions when blind critic keeps vetoing', async () => {
    const dir = makeTempDir('coopanion-phase2-abort-');
    const ws = join(dir, 'workspace');
    const taskId = 'dy_phase2_abort_01';
    const validScript = makeValidScript();
    let callCount = 0;

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-skill.local/v1', model: 'deepseek-chat' }),
      fetchImpl: (async () => {
        callCount += 1;
        if (callCount % 2 === 1) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(validScript) } }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                vetoGates: {
                  hookHitsIn3Seconds: false,
                  singleThreadNoTangent: true,
                  clearCausalArc: true,
                  spokenNaturalnessPass: true,
                  xiObserverPerspectivePass: true,
                },
                scores: {
                  hookRetention: 4,
                  causalClarity: 5,
                  specificityAndNames: 5,
                  keepListeningPull: 4,
                  spokenNaturalness: 4,
                },
                verdict: '钩子仍然偏长',
                rewriteDirectives: ['压缩首句到18字以内'],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });

    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;
    saveCuratedStoryBrief(join(ws, 'creator-ops', 'douyin-companion', 'posts', taskId), {
      version: 1,
      gate: {
        hasSingleClearStory: true,
        notReviewOrEncyclopedia: true,
        hasVisualNarrativeArc: true,
        fitsXiVoice: true,
      },
      pillar: 'ai_vs_human',
      coreStoryOneLine: '玩家在《曼德鸭效应》用塑料普通话把巨龙念成黄鸭子',
      threeSecondHookSeed: '一句方言把巨龙念成黄鸭子？',
      protagonistAndConflict: '玩家与死板语音识别裁判斗智斗勇',
      fourBeatArc: {
        setup: '玩家对着符文魔法门念方言咒语',
        development: 'AI 语音裁判努力识别塑料普通话',
        turn: '语音识别误判谐音把巨龙变黄鸭子',
        resolution: '全网玩家组队出方言绕口令整蛊AI',
      },
      allowedFacts: ['《曼德鸭效应》用麦克风念咒语触发法术', '方言谐音触发意外误识别', '玩家实测用方言绕口令整蛊语音裁判'],
      forbiddenTangents: ['不要做评测'],
      sourceNodeIds: ['node_phase2_02'],
      sourceUrls: [],
      curatedBy: 'editorial_curator_sidecar',
      curatedAt: new Date().toISOString(),
    });

    const abortRes = asOutcome(await sbTool.handler({
      action: 'produce_script',
      track: 'douyin-companion',
      taskId,
    }, {} as never));
    expect(abortRes.failed).toBe(true);
    expect(abortRes.text).toContain('aborted after max revisions');
    expect(callCount).toBe(6);
  });

  it('blocks meta-narrator words (作者/博主) in spokenScript and protagonist first-person leak in captionCopy.body', () => {
    const metaScript = makeValidScript();
    metaScript.beatChain[1] = {
      ...metaScript.beatChain[1]!,
      spokenBeat: '作者本来只是想测试一下语音门，结果玩家偏不走寻常路，故意拿塑料普通话逗语音裁判。',
    };
    metaScript.spokenScript = metaScript.beatChain.map((b) => b.spokenBeat).join('');
    const metaRes = validateStoryScriptDeterministic(metaScript);
    expect(metaRes.ok).toBe(false);
    expect(metaRes.errors.some((e) => e.includes('元文本词硬拦截'))).toBe(true);

    const capPovScript = makeValidScript();
    capPovScript.captionCopy = {
      title: '方言逗疯语音裁判',
      body: '他问我项目要敲几天\n我说，得写好几个月',
      tags: ['曼德鸭效应', 'AI整蛊'],
    };
    const capPovRes = validateStoryScriptDeterministic(capPovScript);
    expect(capPovRes.ok).toBe(false);
    expect(capPovRes.errors.some((e) => e.includes('文案视角串台硬拦截'))).toBe(true);
  });
});
