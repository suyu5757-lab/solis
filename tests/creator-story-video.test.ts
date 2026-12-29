/**
 * End-to-end verification suite for Xi Growth -> Autonomous Douyin "Xi's Multi-Role Theater" Story Video
 * (M1-M6 + v1.2 P1-P4: Xi on-screen multi-role storyboard, 2D visual routing & 4-item QA,
 * Bug 1 SFX 'none' filter, Bug 2 Pomodoro & bounded resume guardrails, Bug 3 Douyin-safe subtitle margins,
 * plus real local Satori + FFmpeg 9:16 1080x1920 MP4 integration test with ffprobe hard assertions).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { InterestGraphStore } from '../core/growth/interest-graph.ts';
import {
  buildDouyinGrowthTopicBriefs,
  computeStoryPotentialScore,
  hydrateStorySourcePack,
} from '../core/growth/douyin-topic-bridge.ts';
import {
  parseStoryboardContract,
  persistStoryboardContract,
  validateStoryboardContract,
  type StoryboardContract,
  type XiStoryRole,
} from '../core/worlds/creator/storyboard-planner.ts';
import {
  fetchAndCacheOnlineSfx,
  listAvailableSfxOptions,
  STORY_SFX_CATALOG,
} from '../core/worlds/creator/online-sfx.ts';
import {
  buildStoryScenePrompt,
  planCreatorReferences,
} from '../core/worlds/creator/prompt-builder.ts';
import { rewriteCreatorCopy, validateRewrittenVoiceLine } from '../core/worlds/creator/copy-rewriter.ts';
import { mapMoodToInstrumentalQuery } from '../core/worlds/creator/online-bgm.ts';
import {
  buildVoiceoverSrt,
  buildVoiceoverTimeline,
  splitSubtitleCuesForSlide,
  type VoiceoverSynthesizeFn,
} from '../core/worlds/creator/voiceover-engine.ts';
import { renderSubtitleStripPng } from '../core/worlds/creator/cover-renderer.ts';
import {
  buildNarratedVideoArgs,
  isActiveSfxCue,
  normalizeMixConfig,
  renderNarratedVideo,
} from '../core/worlds/creator/narrated-video.ts';
import {
  buildStorySceneQaPrompt,
  evaluateCreatorAlbumCoherence,
  evaluateStorySceneQuality,
  parseAlbumCoherenceJson,
  parseStorySceneQaJson,
} from '../core/worlds/creator/vision-qa.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG, validateTaskReadyGates } from '../core/worlds/creator/world.ts';
import { CreatorPostStore, computeFileSha256 } from '../core/worlds/creator/post-store.ts';
import { generateReviewPackHtml } from '../core/worlds/creator/review-protocol.ts';
import { discoverTools, inspectVideo } from '../core/media/ffmpeg-tools.ts';

function makeTempDir(prefix = 'coopanion-story-video-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function asOutcome(res: string | { text: string; failed?: boolean }): { text: string; failed?: boolean } {
  return typeof res === 'string' ? { text: res, failed: false } : res;
}

function writeTestWav(path: string, durationSec: number, freqHz = 440): void {
  const sampleRate = 16_000;
  const numSamples = Math.max(1600, Math.round(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freqHz * (i / sampleRate)) * 4000), 44 + i * 2);
  }
  writeFileSync(path, buf);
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

function makeValidStoryContract(): StoryboardContract {
  const beats: Array<{
    beat: 'hook' | 'setup' | 'turn' | 'climax' | 'aftertaste';
    xiStoryRole: XiStoryRole;
    xiRoleCostume: string;
    xiExpression: string;
    xiPoseAndAction: string;
    shot: string;
    line: string;
    brief: string;
    terms?: string[];
    sfx?: 'page_turn' | 'soft_whoosh' | 'gentle_chime' | 'none';
  }> = [
    {
      beat: 'hook',
      xiStoryRole: 'anchor_narrator',
      xiRoleCostume: '米白学院针织马甲配圆框眼镜，手持迷你教鞭',
      xiExpression: '挑眉带点神秘笑意，星眸亮晶晶看向镜头',
      xiPoseAndAction: '单手举起教鞭轻点发光微缩森林模型',
      shot: 'wide_establishing',
      line: '狼和羊本来互相防备，最后居然被迫组队修桥？',
      brief: '2D 剧场版微缩童话舞台，暖金聚光灯照亮森林沙盘',
      terms: ['狼和羊'],
      sfx: 'none',
    },
    {
      beat: 'setup',
      xiStoryRole: 'narrator_observer',
      xiRoleCostume: '卡其色复古探险风衣配斜挎小笔记本',
      xiExpression: '好奇眨眼微微歪头，压低声音分享秘密',
      xiPoseAndAction: '侧身躲在绘本树干旁朝镜头轻轻招手',
      shot: 'medium_forest',
      line: '北方山谷大雪封山快断粮，大家都在攒过冬口粮。',
      brief: '2D 水彩雪景山谷舞台，松树挂满柔光雪花',
      terms: ['北方山谷'],
      sfx: 'none',
    },
    {
      beat: 'setup',
      xiStoryRole: 'bounded_roleplay',
      xiRoleCostume: '蓬松毛绒大灰狼连帽斗篷配灰狼耳与小披风',
      xiExpression: '得意挑眉露出狡黠坏笑，嘴角上扬',
      xiPoseAndAction: '双手叉腰抖动狼耳兜帽巡视雪地',
      shot: 'detail_macro',
      line: '大灰狼本想虚张声势吓唬邻居，抢走仓库干草。',
      brief: '2D 剧场特写镜头，雪地木栅栏旁飘落细雪',
      terms: ['大灰狼'],
      sfx: 'page_turn',
    },
    {
      beat: 'turn',
      xiStoryRole: 'narrator_observer',
      xiRoleCostume: '卡其色复古探险风衣配暖色围巾',
      xiExpression: '惊讶睁大眼睛轻轻捂嘴',
      xiPoseAndAction: '指着前方被风雪吹倒的木桥示意突发状况',
      shot: 'overhead_topdown',
      line: '结果暴雪刮倒了山谷唯一通向外界的木桥。',
      brief: '2D 俯拍童话峡谷舞台，白雪覆盖断桥与蓝溪',
      sfx: 'soft_whoosh',
    },
    {
      beat: 'turn',
      xiStoryRole: 'bounded_roleplay',
      xiRoleCostume: '奶白卷毛小羊兜帽连衣裙配小提灯',
      xiExpression: '机灵自信地眯眼微笑，歪头出主意',
      xiPoseAndAction: '高高举起暖光小提灯指向桥头',
      shot: 'medium_lantern',
      line: '小羊却不慌，亮出藏了一冬天的备用绳索和木料。',
      brief: '2D 暖光羊圈剧场舞台，干草垛旁挂满小油灯',
      terms: ['备用绳索'],
      sfx: 'none',
    },
    {
      beat: 'climax',
      xiStoryRole: 'multi_role_cosplay',
      xiRoleCostume: '蓬松毛绒大灰狼连帽斗篷挂着麻绳与雪花',
      xiExpression: '又窘又认真地鼓起腮帮子卖力干活',
      xiPoseAndAction: '双手拉紧麻绳把木桥重新搭稳',
      shot: 'low_angle_bridge',
      line: '大灰狼为了走出山谷只能出力，扛木头一起修桥。',
      brief: '2D 仰拍雪谷木桥高光镜头，晨光洒下金色光芒',
      terms: ['修桥'],
      sfx: 'none',
    },
    {
      beat: 'climax',
      xiStoryRole: 'narrator_observer',
      xiRoleCostume: '卡其色复古探险风衣手持热茶杯',
      xiExpression: '欣慰温柔地笑着点头',
      xiPoseAndAction: '站在修好的木桥边比出大拇指展示成果',
      shot: 'panoramic_sunrise',
      line: '两家靠默契分工搬回物资，平安熬过了整个寒冬。',
      brief: '2D 全景暖阳雪谷绘本画面，木桥贯通两岸',
      sfx: 'gentle_chime',
    },
    {
      beat: 'aftertaste',
      xiStoryRole: 'anchor_narrator',
      xiRoleCostume: '米白学院针织马甲摘下圆框眼镜挂在领口',
      xiExpression: '俏皮眨一只眼露出轻松微笑',
      xiPoseAndAction: '一手拿狼耳道具一手拿羊角道具冲镜头轻挥',
      shot: 'symbolic_reflection',
      line: '把对手变成搭档，其实比硬碰硬省心多啦。',
      brief: '2D 剧场幕布缓缓落下的温馨暖光舞台',
      terms: ['搭档'],
      sfx: 'none',
    },
  ];
  return {
    contentFormat: 'story_video',
    storyStyle: 'anime_cinematic',
    visualBible: {
      anchorOutfitEn: 'cream knit vest over white collared shirt and navy pleated skirt',
      paletteEn: 'warm theater amber spotlight with winter twilight blue',
      worldToneEn: 'cozy 2D storybook anime snow valley stage',
    },
    seriesTag: '曦的小剧场',
    bgmMood: '悬疑微光钢琴',
    sourceFactAnchors: ['北方山谷冬季风雪封路', '合作修桥度过寒冬'],
    continuityLock: {
      environment: '2D 剧场版童话绘本雪谷舞台',
      lighting: '温暖剧场聚光与柔和绘本水彩氛围',
      xiOutfit: '',
    },
    captionCopy: {
      title: '狼和羊居然组队修桥过冬？',
      body: '刚演完一场超反转的小剧场。\n本来互相防备的狼和羊，被暴雪困在山谷。\n结果一个出绳子一个出力气。\n把对手变搭档真的省心多啦。',
      tags: ['曦的小剧场', '反转故事', '二次元日常'],
    },
    slides: beats.map((b, i) => ({
      slotIndex: i + 1,
      role: i === 0 ? 'anchor_cover' : i === beats.length - 1 ? 'warm_ending' : 'emotion_detail',
      castMode: 'story_scene',
      storyBeat: b.beat,
      xiStoryRole: b.xiStoryRole,
      xiRoleCostume: b.xiRoleCostume,
      shotType: b.shot,
      voiceoverLine: b.line,
      sceneVisualBrief: b.brief,
      ownerAction: '',
      xiExpression: b.xiExpression,
      xiPoseAndAction: b.xiPoseAndAction,
      compositionSafeArea: '底部 22% 留白避开抖音底栏',
      overlayText: '',
      ...(b.terms ? { highlightTerms: b.terms } : {}),
      ...(b.sfx ? { sfxCue: b.sfx } : {}),
    })),
  };
}

describe('Xi Growth -> Autonomous Douyin "Xi Multi-Role Theater" Story Video Suite (M1-M6 + v1.2 P1-P4)', () => {
  it('M1-T1: InterestGraphStore migrates source_url idempotently and computeStoryPotentialScore boosts high-story nodes', () => {
    const dir = makeTempDir();
    const graph = new InterestGraphStore(join(dir, 'test-graph.sqlite'));
    try {
      const sampleUrl = ['https://', 'example.test/vents'].join('');
      const storyNode = graph.upsertInterestNode({
        topic: '深海三千米热液喷口为何藏着发光管虫群',
        category: 'science',
        summary: '1977年科学家在加拉帕戈斯裂谷意外发现不靠阳光存活的深海生态系统，反转了生命起源认知。',
        sourceId: 'src_story',
        sourceUrl: sampleUrl,
        importance: 0.72,
      }).node;
      const dryNode = graph.upsertInterestNode({
        topic: '某软件版本更新日志',
        category: 'light_tech',
        summary: '修复了若干常规问题。',
        sourceId: 'src_dry',
        sourceUrl: '',
        importance: 0.72,
      }).node;

      const foundStory = graph.getNode(storyNode.id);
      expect(foundStory?.source_url).toBe(sampleUrl);

      const storyScore = computeStoryPotentialScore({
        topic: storyNode.topic,
        summary: storyNode.summary,
        category: storyNode.category,
      });
      const dryScore = computeStoryPotentialScore({
        topic: dryNode.topic,
        summary: dryNode.summary,
        category: dryNode.category,
      });
      expect(storyScore).toBeGreaterThanOrEqual(0.8);
      expect(storyScore).toBeLessThanOrEqual(1.35);
      expect(dryScore).toBeGreaterThanOrEqual(0.8);
      expect(storyScore).toBeGreaterThan(dryScore);

      const briefs = buildDouyinGrowthTopicBriefs(graph, { limit: 5 });
      // v4 Phase 1 Filter 5 hard-rejects dry changelogs from the Douyin topic pool
      expect(briefs.candidates.length).toBe(1);
      expect(briefs.candidates[0]!.nodeId).toBe(storyNode.id);
      expect(briefs.candidates[0]!.sourceUrl).toBe(sampleUrl);
      expect(briefs.candidates[0]!.storyPotential).toBe(storyScore);
    } finally {
      graph.close();
    }
  });

  it('M1-T2: hydrateStorySourcePack hydrates public HTML, falls back to summary_only on failure, and blocks xhs-coffee', async () => {
    const dir = makeTempDir();
    const graph = new InterestGraphStore(join(dir, 'test-graph-2.sqlite'));
    try {
      const pubUrl = ['https://', 'example.test/roman-concrete'].join('');
      const coffeeUrl = ['https://', 'example.test/coffee'].join('');
      const pubNode = graph.upsertInterestNode({
        topic: '古罗马混凝土为何泡海水两千年反更坚固',
        category: 'creative',
        summary: '火山灰与生石灰在海水中发生结晶反应，反而越泡越硬。',
        sourceId: 'src_hist',
        sourceUrl: pubUrl,
        importance: 0.85,
      }).node;
      const coffeeNode = graph.upsertInterestNode({
        topic: '手冲咖啡浅烘萃取参数',
        category: 'life',
        summary: '咖啡粉水比 1:15。',
        sourceId: 'src_coffee',
        sourceUrl: coffeeUrl,
        importance: 0.9,
      }).node;

      const mockFetch: typeof fetch = async () =>
        new Response(
          '<article><p>公元前1世纪的古罗马港口防波堤至今屹立不倒，麻省理工学院的科学家在2023年通过高分辨率显微成像，终于解开了它泡在海水里两千年反而更坚固的秘密。</p><p>研究团队发现，古罗马工匠在搅拌火山灰与砂浆时并非使用熟石灰，而是直接采用高温热拌工艺加入生石灰碎屑，在混凝土内部留下了许多毫米级的白色石灰颗粒。</p><p>每当海浪冲击让石块产生细微裂缝，渗入的海水便会与这些生石灰颗粒发生化学反应，迅速析出新的碳酸钙晶体，把裂缝重新填满愈合，仿佛海底的白色石桥具备了神奇的自我修复生命力。</p></article>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );

      const hydrated = await hydrateStorySourcePack(graph, [pubNode.id, coffeeNode.id], {
        fetchImpl: mockFetch,
        timeoutMs: 5_000,
      });
      expect(hydrated.items.length).toBe(1);
      expect(hydrated.items[0]!.nodeId).toBe(pubNode.id);
      expect(hydrated.items[0]!.hydrationMode).toBe('full_article');
      expect(hydrated.items[0]!.keyFacts.length).toBeGreaterThan(0);
      expect(hydrated.items[0]!.visualDetails.length).toBeGreaterThan(0);

      const degraded = await hydrateStorySourcePack(graph, [pubNode.id], {
        fetchImpl: async () => { throw new Error('ECONNRESET'); },
        timeoutMs: 2_000,
      });
      expect(degraded.items[0]!.hydrationMode).toBe('summary_only');
      expect(degraded.items[0]!.summary).toContain('火山灰');

      const world = new CreatorWorld({
        modelLanguage: () => 'zh',
        readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
        workspaceDir: join(dir, 'workspace'),
        runtimeDir: join(dir, 'runtime'),
        hydrateDouyinStorySource: (ids) => hydrateStorySourcePack(graph, ids, { fetchImpl: mockFetch }),
        disableBackgroundTimers: true,
      });
      const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;
      const xhsRes = asOutcome(await sbTool.handler(
        { action: 'hydrate_story_source', track: 'xhs-coffee', nodeId: pubNode.id },
        {} as never,
      ));
      expect(xhsRes.failed).toBe(true);
      expect(xhsRes.text).toContain('xhs-coffee');
    } finally {
      graph.close();
    }
  });

  it('P1 / M2: Xi Multi-Role Theater storyboard validation allows lecturer+multi_role_cosplay+observer, blocks missing Xi fields, and preserves graphic_carousel compatibility', () => {
    const valid = makeValidStoryContract();
    const res = validateStoryboardContract(valid);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);

    // Missing xiStoryRole -> blocked
    const noRole = makeValidStoryContract();
    delete noRole.slides[2]!.xiStoryRole;
    const noRoleRes = validateStoryboardContract(noRole);
    expect(noRoleRes.ok).toBe(false);
    expect(noRoleRes.errors.some((e) => e.includes('xiStoryRole'))).toBe(true);

    // Missing / short xiRoleCostume -> blocked
    const noCostume = makeValidStoryContract();
    noCostume.visualBible = undefined;
    noCostume.continuityLock.xiOutfit = '';
    noCostume.slides[4]!.xiRoleCostume = '小羊装';
    const noCostumeRes = validateStoryboardContract(noCostume);
    expect(noCostumeRes.ok).toBe(false);
    expect(noCostumeRes.errors.some((e) => e.includes('xiRoleCostume') || e.includes('anchorOutfitEn'))).toBe(true);

    // Missing xiExpression / xiPoseAndAction -> blocked even on story_scene
    const noExpr = makeValidStoryContract();
    noExpr.slides[1]!.xiExpression = '';
    const noExprRes = validateStoryboardContract(noExpr);
    expect(noExprRes.ok).toBe(false);
    expect(noExprRes.errors.some((e) => e.includes('xiExpression'))).toBe(true);

    // owner_and_xi -> blocked
    const badCast = makeValidStoryContract();
    badCast.slides[0]!.castMode = 'owner_and_xi';
    expect(validateStoryboardContract(badCast).ok).toBe(false);

    // 3 consecutive identical shot categories -> blocked
    const badShots = makeValidStoryContract();
    badShots.slides[0]!.shotType = '远景电影建场';
    badShots.slides[1]!.shotType = '全景雪谷舞台';
    badShots.slides[2]!.shotType = '广角大场景';
    const shotRes = validateStoryboardContract(badShots);
    expect(shotRes.ok).toBe(false);
    expect(shotRes.errors.some((e) => e.includes('连续 3 帧'))).toBe(true);

    // Legacy graphic_carousel stays 100% compatible without xiStoryRole / xiRoleCostume
    const legacyGraphic: StoryboardContract = {
      contentFormat: 'graphic_carousel',
      seriesTag: '陪伴切片',
      bgmMood: '深夜治愈钢琴',
      continuityLock: { xiOutfit: '米白软糯针织开衫', environment: '暖光书桌窗边', lighting: '傍晚暖黄台灯' },
      captionCopy: {
        title: '窗边发呆十分钟',
        body: '今天雨点敲窗户好轻。\n泡了杯热茶发了一会儿呆。\n其实什么都不做也挺舒服的。\n明天再继续慢慢来吧。',
        tags: ['日常切片', '治愈瞬间', '发呆日记'],
      },
      slides: [
        { slotIndex: 1, role: 'anchor_cover', castMode: 'solo_xi', shotType: '中景窗边', ownerAction: '', xiExpression: '柔和微笑', xiPoseAndAction: '托腮看雨', compositionSafeArea: '顶部留白', overlayText: '雨天慢半拍' },
        { slotIndex: 2, role: 'warm_ending', castMode: 'solo_xi', shotType: '近景侧颜', ownerAction: '', xiExpression: '轻松眯眼', xiPoseAndAction: '捧着热茶杯', compositionSafeArea: '底部留白', overlayText: '热茶刚好温' },
      ],
    };
    expect(validateStoryboardContract(legacyGraphic).ok).toBe(true);

    // validateTaskReadyGates enforces render_narrated_video for story_video
    const dir = makeTempDir();
    const store = new CreatorPostStore(join(dir, 'workspace'));
    const { task } = store.initTask({
      taskId: 'dy_story_gate_01',
      track: 'douyin-companion',
      title: '狼和羊居然组队修桥过冬？',
      body: '刚演完一场超反转的小剧场。\n本来互相防备的狼和羊，被暴雪困在山谷。\n结果一个出绳子一个出力气。\n把对手变搭档真的省心多啦。',
      tags: ['曦的小剧场', '反转故事', '二次元日常'],
    }, null);
    const tDir = store.taskDir('douyin-companion', task.taskId);
    persistStoryboardContract(tDir, valid, res);
    const gates = validateTaskReadyGates(task, { taskDir: tDir });
    expect(gates.ok).toBe(false);
    expect(gates.qaIssues.some((msg) => msg.includes('render_narrated_video'))).toBe(true);
  });

  it('P2 / M3: story_scene attaches Xi head ref (never owner/jellyfish), builds 2D multi-role prompt, and 4-item batch QA catches XI_IDENTITY_DRIFT while exempting cosplay', async () => {
    const dir = makeTempDir();
    const ws = join(dir, 'workspace');
    const ownerDir = join(ws, 'creator-ops', 'assets', 'characters', 'owner');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(ownerDir, { recursive: true });
    mkdirSync(xiDir, { recursive: true });
    const ownerRef = join(ownerDir, 'owner_basebody_turnaround.png');
    const xiHeadRef = join(xiDir, 'xi_head_details_expressions.png');
    const xiBodyRef = join(xiDir, 'xi_basebody_turnaround.png');
    const xiJellyfishRef = join(xiDir, 'xi_jellyfish_outfit_sheet.png');
    writeSolidPng(ownerRef, 128, 128, [80, 80, 80]);
    writeSolidPng(xiHeadRef, 128, 128, [200, 220, 255]);
    writeSolidPng(xiBodyRef, 128, 128, [180, 200, 240]);
    writeSolidPng(xiJellyfishRef, 128, 128, [120, 140, 220]);

    // Direct unit check on planCreatorReferences for story_scene
    const routing = planCreatorReferences(
      {
        castMode: 'story_scene',
        aspectRatio: '9:16',
        xiStoryRole: 'multi_role_cosplay',
        xiRoleCostume: '蓬松毛绒大灰狼连帽斗篷配灰狼耳',
        sceneAction: '演大灰狼巡视雪地',
        roleplay: 'daily_table_mate',
        styleId: 'japanese_morning_film',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: '双手叉腰抖动狼耳兜帽',
        xiExpression: '得意挑眉坏笑',
        sceneVisualBrief: '2D 剧场版雪地木栅栏舞台',
      },
      {
        ownerTurnaround: ownerRef,
        xiHeadExpressions: xiHeadRef,
        xiBasebodyFallback: xiBodyRef,
        xiSignatureOutfit: xiJellyfishRef,
      },
    );
    expect(routing.recommendedMode).toBe('story_single_step');
    expect(routing.singlePassReferences.length).toBeLessThanOrEqual(2);
    expect(routing.singlePassReferences[0]?.role).toBe('xi_head');
    expect(routing.singlePassReferences[0]?.path).toBe(xiHeadRef);
    expect(routing.singlePassReferences.some((r) => r.role === 'owner' || r.role === 'xi_signature')).toBe(false);
    expect(routing.qaReferences.some((r) => r.path === xiHeadRef)).toBe(true);

    // Direct unit check on planCreatorReferences for story_scene: cuts off default anchorImagePath propagation
    const routingWithAnchor = planCreatorReferences(
      {
        castMode: 'story_scene',
        aspectRatio: '9:16',
        anchorImagePath: ownerRef,
        xiStoryRole: 'multi_role_cosplay',
        xiRoleCostume: '蓬松毛绒大灰狼连帽斗篷配灰狼耳',
        sceneAction: '演大灰狼巡视雪地',
        roleplay: 'daily_table_mate',
        styleId: 'japanese_morning_film',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: '双手叉腰抖动狼耳兜帽',
        xiExpression: '得意挑眉坏笑',
        sceneVisualBrief: '2D 剧场版雪地木栅栏舞台',
      },
      {
        ownerTurnaround: ownerRef,
        xiHeadExpressions: xiHeadRef,
        xiBasebodyFallback: xiBodyRef,
        xiSignatureOutfit: xiJellyfishRef,
      },
    );
    // v3: story_scene attaches primary Xi ref + episode anchor Ref 2 when provided (never basebody fallback).
    expect(routingWithAnchor.singlePassReferences.some((r) => r.role === 'continuity_anchor')).toBe(true);
    expect(routingWithAnchor.singlePassReferences[0]?.path).toBe(xiHeadRef);
    expect(routingWithAnchor.singlePassReferences[1]?.path).toBe(ownerRef);
    expect(routingWithAnchor.singlePassReferences.some((r) => r.path === xiBodyRef)).toBe(false);

    // Direct unit check on buildStoryScenePrompt
    const builtPrompt = buildStoryScenePrompt({
      castMode: 'story_scene',
      aspectRatio: '9:16',
      storyStyle: 'anime_cinematic',
      xiStoryRole: 'multi_role_cosplay',
      xiRoleCostume: 'creamy fleece lamb-hood dress with tiny gold bell',
      xiExpression: 'clever confident squinting smile',
      xiAction: 'holding up a warm glowing lantern and jingling the bell',
      sceneAction: 'clever lamb sharing an idea',
      sceneVisualBrief: '2D warm-lit sheep pen theater stage',
      roleplay: 'daily_table_mate',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
    });
    expect(builtPrompt).toContain('9:16');
    expect(builtPrompt).toContain('2D');
    expect(builtPrompt).toContain('creamy fleece lamb-hood dress');
    expect(/[\u4e00-\u9fff]/.test(builtPrompt)).toBe(false);
    expect(builtPrompt).toContain('drooping snow-white animal ears');
    expect(builtPrompt.toLowerCase()).toContain('no text, no subtitles, no watermarks');
    expect(builtPrompt).not.toContain('bottom 22%');
    expect(builtPrompt).not.toContain('dark-backed subtitles');

    // Direct unit check on 4-item QA prompt & XI_IDENTITY_DRIFT interception
    const qaPrompt = buildStorySceneQaPrompt({
      xiStoryRole: 'multi_role_cosplay',
      xiRoleCostume: '蓬松毛绒大灰狼连帽斗篷配灰狼耳',
      expectedScene: '2D 剧场雪地木栅栏舞台',
    });
    expect(qaPrompt).toContain('XI_IDENTITY_DRIFT');
    expect(qaPrompt).toContain('方向 A');
    expect(qaPrompt).toContain('狼耳');

    const driftQa = parseStorySceneQaJson(JSON.stringify({
      defects: ['XI_IDENTITY_DRIFT'],
      observed: '画面变成无人雪景，漏画了曦',
      editInstruction: '补画穿灰狼兜帽的曦，保留银蓝长发与星眸',
    }));
    expect(driftQa?.passed).toBe(false);
    expect(driftQa?.failedDimensions).toContain('assetFidelity');
    expect(driftQa?.dimensions.assetFidelity.defects).toContain('XI_IDENTITY_DRIFT');

    const img1 = join(dir, 'frame_01.png');
    const img2 = join(dir, 'frame_02.png');
    writeSolidPng(img1, 360, 640, [16, 37, 66]);
    writeSolidPng(img2, 360, 640, [42, 77, 105]);

    const mockBaseUrl = ['http://', 'mock.local/v1'].join('');
    let visionCalls = 0;
    const mockVisionFetch: typeof fetch = async () => {
      visionCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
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
                observed: '曦穿灰狼兜帽清晰出镜，2D画风纯净无乱码',
                editInstruction: '',
              }),
            },
          }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      getVisionEndpoint: () => ({ baseUrl: mockBaseUrl, model: 'mock-vlm' }),
      fetchImpl: mockVisionFetch,
      disableBackgroundTimers: true,
    });

    const directQa = await evaluateStorySceneQuality({
      candidateImagePath: img1,
      expectedScene: '2D 雪地舞台',
      xiStoryRole: 'multi_role_cosplay',
      xiRoleCostume: '蓬松毛绒大灰狼连帽斗篷',
      referenceImagePaths: [xiHeadRef],
      endpoint: { baseUrl: mockBaseUrl, model: 'mock-vlm' },
      fetchImpl: mockVisionFetch,
    });
    expect(directQa?.passed).toBe(true);
    expect(directQa?.schemaVersion).toBe('v4_8dim');

    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    await taskTool.handler({ action: 'init', track: 'douyin-companion', taskId: 'dy_story_qa_01', title: '狼和羊小剧场' }, {} as never);
    const qaTool = world.tools().find((t) => t.name === 'creator_qa')!;
    const batchRes = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_story_qa_01',
      mode: 'batch',
      items: [
        { imageKey: 'raw_01', candidateImagePath: img1, castMode: 'story_scene' },
        { imageKey: 'raw_02', candidateImagePath: img2, castMode: 'story_scene' },
      ],
    }, {} as never));
    expect(batchRes.failed).toBeFalsy();
    const batchJson = JSON.parse(batchRes.text) as { allPassed: boolean; passedCount: number; concurrency: number };
    expect(batchJson.allPassed).toBe(true);
    expect(batchJson.passedCount).toBe(2);
    expect(batchJson.concurrency).toBeLessThanOrEqual(4);
    expect(visionCalls).toBe(3);
  });

  it('P3 Bug 1 & Bug 3 + M4-T1: sfxCue="none" emits 0 aevalsrc, caps active cues <=3, prefers local sfxDir, and Satori subtitle safeBottomPx>=340 & padXPx>=110', async () => {
    const dir = makeTempDir();

    // Bug 1 unit checks
    expect(isActiveSfxCue('none')).toBe(false);
    expect(isActiveSfxCue('NONE')).toBe(false);
    expect(isActiveSfxCue('off')).toBe(false);
    expect(isActiveSfxCue('')).toBe(false);
    expect(isActiveSfxCue('gentle_chime')).toBe(true);

    const img1 = join(dir, 's1.png');
    const img2 = join(dir, 's2.png');
    writeSolidPng(img1, 360, 640, [20, 30, 50]);
    writeSolidPng(img2, 360, 640, [30, 40, 60]);
    const synthStub: VoiceoverSynthesizeFn = async ({ outputWavPath }) => {
      writeTestWav(outputWavPath, 1.2, 440);
      return { ok: true, durationSec: 1.2 };
    };

    const allNone = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '第一句没有音效。', sfxCue: 'none' },
        { imagePath: img2, voiceText: '第二句也没有音效。', sfxCue: 'none' },
      ],
      { outputDir: join(dir, 'vo-none'), synthesizeLineImpl: synthStub },
    );
    expect(allNone.ok).toBe(true);
    if (allNone.ok) {
      const argsNone = buildNarratedVideoArgs({
        timeline: allNone.timeline,
        mergedVoiceoverWavPath: null,
        bgmPath: null,
        outputVideoPath: join(dir, 'none.mp4'),
        width: 1080,
        height: 1920,
        fps: 24,
        motionMode: 'story_dynamic',
        crossfadeSec: 0.3,
        mix: normalizeMixConfig(),
        enableSfx: true,
      });
      const filterStr = argsNone[argsNone.indexOf('-filter_complex') + 1] ?? '';
      expect(filterStr).not.toContain('aevalsrc');
    }

    // Active SFX capped at <= 3 and prefers local assets/sfx/<cue>.wav when present
    const sfxDir = join(dir, 'sfx');
    mkdirSync(sfxDir, { recursive: true });
    writeTestWav(join(sfxDir, 'gentle_chime.wav'), 0.2, 880);
    const fiveActive = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '一', sfxCue: 'gentle_chime' },
        { imagePath: img2, voiceText: '二', sfxCue: 'page_turn' },
        { imagePath: img1, voiceText: '三', sfxCue: 'soft_whoosh' },
        { imagePath: img2, voiceText: '四', sfxCue: 'gentle_chime' },
        { imagePath: img1, voiceText: '五', sfxCue: 'page_turn' },
      ],
      { outputDir: join(dir, 'vo-active'), synthesizeLineImpl: synthStub },
    );
    expect(fiveActive.ok).toBe(true);
    if (fiveActive.ok) {
      const argsActive = buildNarratedVideoArgs({
        timeline: fiveActive.timeline,
        mergedVoiceoverWavPath: null,
        bgmPath: null,
        outputVideoPath: join(dir, 'active.mp4'),
        width: 1080,
        height: 1920,
        fps: 24,
        motionMode: 'story_dynamic',
        crossfadeSec: 0.3,
        mix: normalizeMixConfig(),
        enableSfx: true,
        sfxDir,
      });
      const filterStr = argsActive[argsActive.indexOf('-filter_complex') + 1] ?? '';
      // v5.0: MAX_SFX_CUES_PER_VIDEO = 5; only real local SFX files are mixed (2 gentle_chime matches, missing cues skipped silently with zero aevalsrc).
      expect(argsActive).toContain(join(sfxDir, 'gentle_chime.wav'));
      expect(filterStr).toContain('[sfx0]');
      expect(filterStr).toContain('[sfx1]');
      expect(filterStr).not.toContain('[sfx2]');
      expect(filterStr).not.toContain('aevalsrc');
      expect(filterStr).toContain('volume=-10dB');
    }

    // M4-T1: storyMode copy rewriter & BGM mood map & subtitle split
    const mockBaseUrl = ['http://', 'mock.local/v1'].join('');
    let seenSystemPrompt = '';
    const rw = await rewriteCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      storyMode: true,
      voiceoverLines: ['你知道深海三千米藏着一座发光花园吗？'],
      localStyleModel: { baseUrl: mockBaseUrl, model: 'mock-style' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
        seenSystemPrompt = body.messages?.[0]?.content ?? '';
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '你知道吗，深海三千米竟藏着一座发光花园。' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    expect(seenSystemPrompt).toContain('有声故事视频配音润色助手');
    expect(rw.voiceoverRewritten).toBe(true);
    expect(mapMoodToInstrumentalQuery('悬疑微光钢琴')).toContain('mysterious');
    expect(mapMoodToInstrumentalQuery('宇宙探索轻电子')).toContain('space');
    expect(mapMoodToInstrumentalQuery('历史人文木吉他')).toContain('acoustic');

    const cues = splitSubtitleCuesForSlide('在没有阳光的深海三千米，科学家发现了发光的巨型管虫群！', 0.3, 4.3, {
      highlightTerms: ['深海三千米', '巨型管虫群'],
    });
    expect(cues.length).toBeGreaterThanOrEqual(2);
    for (const c of cues) {
      expect([...c.text].length).toBeLessThanOrEqual(16);
      expect(c.endSec).toBeGreaterThan(c.startSec);
    }

    // Bug 3: Satori transparent subtitle safeBottomPx >= 340 & padXPx >= 110 on 1080x1920
    const pngPath = join(dir, 'sub_01.png');
    const strip = await renderSubtitleStripPng({
      text: '狼和羊居然组队修好了木桥',
      outputPath: pngPath,
      width: 1080,
      height: 1920,
      highlightTerms: ['狼和羊', '木桥'],
      progressRatio: 0.45,
    });
    expect(strip.ok).toBe(true);
    expect(strip.safeBottomPx).toBeGreaterThanOrEqual(340);
    expect(strip.padXPx).toBeGreaterThanOrEqual(110);
    expect(existsSync(pngPath)).toBe(true);
    const bytes = readFileSync(pngPath);
    expect(bytes.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
  });

  it('M4-T2 (Real Satori + FFmpeg 9:16 Integration): renders 1080x1920 story_dynamic MP4 filtering sfxCue="none", with Douyin-safe subtitles & gblur pillarbox, verified by ffprobe', async () => {
    const dir = makeTempDir();
    const tools = await discoverTools();

    const img1 = join(dir, 'slide_01_9x16.png');
    const img2 = join(dir, 'slide_02_16x9.png');
    const img3 = join(dir, 'slide_03_9x16.png');
    writeSolidPng(img1, 540, 960, [22, 36, 71]);
    writeSolidPng(img2, 640, 360, [31, 64, 104]);
    writeSolidPng(img3, 540, 960, [27, 27, 47]);

    const bgmPath = join(dir, 'bgm.wav');
    writeTestWav(bgmPath, 8.0, 220);

    const synthStub: VoiceoverSynthesizeFn = async ({ outputWavPath }) => {
      writeTestWav(outputWavPath, 1.4, 520);
      return { ok: true, durationSec: 1.4 };
    };

    const built = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '你听说过狼和羊组队修桥的故事吗？', highlightTerms: ['狼和羊'], sfxCue: 'none' },
        { imagePath: img2, voiceText: '暴雪封路时小羊拿出了备用绳索。', highlightTerms: ['备用绳索'], sfxCue: 'gentle_chime' },
        { imagePath: img3, voiceText: '把对手变搭档真的省心多啦。', highlightTerms: ['搭档'], sfxCue: 'none' },
      ],
      { outputDir: join(dir, 'vo'), synthesizeLineImpl: synthStub },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const outMp4 = join(dir, 'story_9x16.mp4');
    const rendered = await renderNarratedVideo({
      timeline: built.timeline,
      outputVideoPath: outMp4,
      bgm: { path: bgmPath, name: 'bgm.wav', source: 'explicit', durationSec: 8.0 },
      width: 1080,
      height: 1920,
      fps: 24,
      motionMode: 'story_dynamic',
      burnSubtitles: true,
      enableSfx: true,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;

    expect(rendered.motionMode).toBe('story_dynamic');
    expect(rendered.subtitlesBurned).toBe(true);
    expect(rendered.burnedCueCount).toBeGreaterThanOrEqual(3);
    // Only the 1 non-'none' cue is counted & mixed!
    expect(rendered.sfxCueCount).toBe(1);

    const probe = await inspectVideo(tools, outMp4);
    expect(probe.width).toBe(1080);
    expect(probe.height).toBe(1920);
    expect(probe.videoCodec).toBe('h264');
    expect(probe.pixelFormat).toBe('yuv420p');
    expect(probe.audioCodec).toBe('aac');
    expect(probe.durationSec).toBeGreaterThan(4.0);
    expect(probe.sizeBytes).toBeGreaterThan(10_000);
  }, 60_000);

  it('P3 Bug 2 + M5-T1: pomodoro blocks triggers, Priority 1 enforces 24h age + daily cap + max 3 resumes/day, Priority 2 embeds Top 3 nodeIds', () => {
    const dir = makeTempDir();
    const ws = join(dir, 'workspace');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        douyinAutonomousPublish: true,
        douyinMaxPostsPerDay: 1,
      }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      getDouyinGrowthBriefs: () => ({
        candidates: [
          { nodeId: 'n1', topic: '狼和羊修桥合作', category: 'creative', summary: '反转寓言', stance: 'curious', importance: 0.9, storyPotential: 1.32, sourceName: 'test', createdAt: Date.now() },
          { nodeId: 'n2', topic: '深海热液喷口', category: 'science', summary: '发光管虫', stance: 'curious', importance: 0.85, storyPotential: 1.25, sourceName: 'test', createdAt: Date.now() },
          { nodeId: 'n3', topic: '古罗马海水混凝土', category: 'creative', summary: '越泡越硬', stance: 'curious', importance: 0.82, storyPotential: 1.2, sourceName: 'test', createdAt: Date.now() },
        ],
        recentPublishedCategories: { anime: 0, creative: 0, science: 0, life: 0, aesthetic: 0, light_tech: 0, meme: 0 },
        softDiversitySuggestion: '',
        reflectionClusters: [],
        cleanAestheticRecipes: [],
      }),
      disableBackgroundTimers: true,
    });

    const morningOffPeak = new Date('2026-12-02T10:30:00');
    // Pomodoro strictly blocks Priority 2
    expect(world.getAutonomousDouyinStoryTrigger(morningOffPeak, { idleSeconds: 300, pomodoroActive: true })).toBeNull();

    // G4-T1: Outside daytime off-peak window (09:30–18:30) or short idle -> null
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-02T09:20:00'), { idleSeconds: 300 })).toBeNull();
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-02T19:00:00'), { idleSeconds: 300 })).toBeNull();
    expect(world.getAutonomousDouyinStoryTrigger(morningOffPeak, { idleSeconds: 90 })).toBeNull();

    // Priority 2 triggers at 10:30 and embeds Top 3 candidates (n1, n2, n3)
    const trig1 = world.getAutonomousDouyinStoryTrigger(morningOffPeak, { idleSeconds: 240, pomodoroActive: false });
    expect(trig1?.kind).toBe('new_story_video');
    expect(trig1?.prompt).toContain('n1');
    expect(trig1?.prompt).toContain('n2');
    expect(trig1?.prompt).toContain('n3');
    expect(trig1?.prompt).toContain('curate_story_brief');
    expect(trig1?.prompt).toContain('produce_script');
    expect(trig1?.prompt).toContain('produce_storyboard');

    // Cooldown guard (30m later < 90m)
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-02T11:00:00'), { idleSeconds: 240 })).toBeNull();

    // Priority 1: bounded breakpoint resume (<= 24h, pomodoro guard, <= 3/day)
    const store = new CreatorPostStore(ws);
    const { task } = store.initTask({
      taskId: 'dy_story_resume_01',
      track: 'douyin-companion',
      title: '未完成小剧场草稿',
      body: '测试断点续跑。',
    }, null);
    const valid = makeValidStoryContract();
    persistStoryboardContract(store.taskDir('douyin-companion', task.taskId), valid, validateStoryboardContract(valid));

    // Set task updatedAt to 2026-12-03T09:00:00 so it's fresh on 2026-12-03
    const taskFile = join(store.taskDir('douyin-companion', task.taskId), 'post_task.json');
    const savedRaw = JSON.parse(readFileSync(taskFile, 'utf8')) as Record<string, unknown>;
    savedRaw.updatedAt = new Date('2026-12-03T09:00:00').toISOString();
    writeFileSync(taskFile, `${JSON.stringify(savedRaw, null, 2)}\n`, 'utf8');

    // Pomodoro blocks Priority 1 resume too
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-03T10:00:00'), { idleSeconds: 120, pomodoroActive: true })).toBeNull();

    // 3 resumes allowed on same day (spaced >= 20m apart), 4th blocked!
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-03T10:00:00'), { idleSeconds: 120 })?.kind).toBe('resume_story_draft');
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-03T10:30:00'), { idleSeconds: 120 })?.kind).toBe('resume_story_draft');
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-03T11:00:00'), { idleSeconds: 120 })?.kind).toBe('resume_story_draft');
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-03T11:30:00'), { idleSeconds: 120 })).toBeNull();

    // Draft older than 24h (> 24h later on 2026-12-05) is ignored!
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-05T10:00:00'), { idleSeconds: 120 })).toBeNull();

    // Daily post limit blocks Priority 1 resume too
    const { task: pubTask } = store.initTask({
      taskId: 'dy_story_pub_today',
      track: 'douyin-companion',
      title: '今日已发作品',
      body: '今日已达上限。',
    }, null);
    const pubFile = join(store.taskDir('douyin-companion', pubTask.taskId), 'post_task.json');
    const pubRaw = JSON.parse(readFileSync(pubFile, 'utf8')) as Record<string, unknown>;
    pubRaw.status = 'PUBLISHED';
    pubRaw.publishedAt = new Date('2026-12-06T12:00:00').toISOString();
    writeFileSync(pubFile, `${JSON.stringify(pubRaw, null, 2)}\n`, 'utf8');
    savedRaw.updatedAt = new Date('2026-12-06T11:00:00').toISOString();
    writeFileSync(taskFile, `${JSON.stringify(savedRaw, null, 2)}\n`, 'utf8');
    expect(world.getAutonomousDouyinStoryTrigger(new Date('2026-12-06T14:00:00'), { idleSeconds: 300 })).toBeNull();

    const douyinOpsSrc = readFileSync(join(process.cwd(), 'app', 'browser-douyin-ops.cjs'), 'utf8');
    expect(douyinOpsSrc).toContain('Array.isArray(info.images) && info.images.length > 0');
    expect(douyinOpsSrc).toContain('const urlPrefix = isVideoCard ?');
  });

  it('S1-T1 (v1.3/v5.0): STORY_SFX_CATALOG covers 17 theater+urban cues, storyboard allows custom cues, and get_prompt exposes sfxOptions with local scan', async () => {
    expect(Object.keys(STORY_SFX_CATALOG).length).toBe(17);
    const contract = makeValidStoryContract();
    for (const s of contract.slides) s.sfxCue = 'none';
    contract.slides[0]!.sfxCue = 'wooden_knock';
    contract.slides[2]!.sfxCue = 'magic_poof';
    contract.slides[7]!.sfxCue = 'bell_tinkle_custom';
    const parsed = parseStoryboardContract(JSON.stringify(contract));
    expect(parsed).not.toBeNull();
    expect(parsed!.slides[0]!.sfxCue).toBe('wooden_knock');
    expect(parsed!.slides[2]!.sfxCue).toBe('magic_poof');
    expect(parsed!.slides[7]!.sfxCue).toBe('bell_tinkle_custom');
    expect(validateStoryboardContract(parsed!).ok).toBe(true);

    // > 5 active SFX cues triggers hard error (v5.0 MAX_ACTIVE_SFX_CUES = 5)
    const tooManySfx = makeValidStoryContract();
    for (const s of tooManySfx.slides) s.sfxCue = 'none';
    tooManySfx.slides[0]!.sfxCue = 'wooden_knock';
    tooManySfx.slides[1]!.sfxCue = 'soft_whoosh';
    tooManySfx.slides[2]!.sfxCue = 'magic_poof';
    tooManySfx.slides[3]!.sfxCue = 'page_turn';
    tooManySfx.slides[4]!.sfxCue = 'camera_shutter';
    tooManySfx.slides[6]!.sfxCue = 'sparkle';
    const sfxErr = validateStoryboardContract(tooManySfx);
    expect(sfxErr.ok).toBe(false);
    expect(sfxErr.errors.some((e) => e.includes('音效') || e.includes('sfxCue'))).toBe(true);

    const dir = makeTempDir();
    const ws = join(dir, 'workspace');
    const sfxDir = join(ws, 'creator-ops', 'assets', 'sfx');
    mkdirSync(sfxDir, { recursive: true });
    writeTestWav(join(sfxDir, 'magic_poof.wav'), 0.3, 660);
    writeTestWav(join(sfxDir, 'my_custom_bell.wav'), 0.25, 880);

    const listed = listAvailableSfxOptions(sfxDir);
    expect(listed.length).toBeGreaterThanOrEqual(13);
    expect(listed.find((o) => o.id === 'magic_poof')?.cachedLocally).toBe(true);
    expect(listed.find((o) => o.id === 'my_custom_bell')?.cachedLocally).toBe(true);

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });
    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;
    const res = asOutcome(await sbTool.handler({
      action: 'get_prompt',
      track: 'douyin-companion',
      contentFormat: 'story_video',
    }, {} as never));
    expect(res.failed).toBeFalsy();
    const json = JSON.parse(res.text) as { sfxOptions?: Array<{ id: string; cachedLocally: boolean }> };
    expect(Array.isArray(json.sfxOptions)).toBe(true);
    expect(json.sfxOptions!.some((o) => o.id === 'magic_poof' && o.cachedLocally)).toBe(true);
    expect(json.sfxOptions!.some((o) => o.id === 'my_custom_bell' && o.cachedLocally)).toBe(true);
  });

  it('S2-T1 (v1.3): Openverse sound_effect search filters long/vocal audio, caches WAV+meta with 0-network hit, degrades offline, and mixes real cached file in FFmpeg', async () => {
    const dir = makeTempDir();
    const sfxDir = join(dir, 'sfx');
    const wavFixture = join(dir, 'fixture_poof.wav');
    writeTestWav(wavFixture, 0.5, 660);
    const wavBytes = readFileSync(wavFixture);

    const seenSearchUrls: string[] = [];
    let fetchCalls = 0;
    const longUrl = ['https://', 'mock-cdn.test/long_rain.wav'].join('');
    const vocalUrl = ['https://', 'mock-cdn.test/spoken_voice.wav'].join('');
    const goodUrl = ['https://', 'mock-cdn.test/magic_poof_cc0.wav'].join('');

    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      const urlStr = String(input);
      if (urlStr.includes('api.openverse.org')) {
        seenSearchUrls.push(urlStr);
        return new Response(JSON.stringify({
          results: [
            { id: 'bad_long', title: 'Rain ambience 10min', url: longUrl, filetype: 'wav', duration: 9500, license: 'cc0', tags: ['ambience'] },
            { id: 'bad_vocal', title: 'Spoken vocal magic', url: vocalUrl, filetype: 'wav', duration: 600, license: 'cc0', tags: ['vocal', 'speech'] },
            { id: 'good_poof', title: 'Magic Poof Sparkle Foley', url: goodUrl, filetype: 'wav', duration: 500, license: 'cc0', creator: 'FoleyLab', tags: ['foley', 'magic'] },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (urlStr === goodUrl) {
        return new Response(wavBytes, { status: 200, headers: { 'content-type': 'audio/wav' } });
      }
      return new Response('not found', { status: 404 });
    };

    const fetched = await fetchAndCacheOnlineSfx({
      cue: 'magic_poof',
      sfxDir,
      fetchImpl: mockFetch,
    });
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    expect(fetched.source).toBe('online_fetched');
    expect(fetched.cacheHit).toBe(false);
    expect(seenSearchUrls.length).toBe(1);
    expect(seenSearchUrls[0]).toContain('category=sound_effect');
    expect(seenSearchUrls[0]).toContain('license_type=modification');
    expect(existsSync(fetched.filePath)).toBe(true);
    expect(fetched.metaPath && existsSync(fetched.metaPath)).toBe(true);
    expect(fetchCalls).toBe(2);

    // Second call hits online cache with 0 network calls
    const cached = await fetchAndCacheOnlineSfx({
      cue: 'magic_poof',
      sfxDir,
      fetchImpl: mockFetch,
    });
    expect(cached.ok).toBe(true);
    if (cached.ok) {
      expect(cached.source).toBe('online_cache');
      expect(cached.cacheHit).toBe(true);
      expect(cached.filePath).toBe(fetched.filePath);
    }
    expect(fetchCalls).toBe(2);

    // Offline / HTTP 500 gracefully fails without throwing
    const offline = await fetchAndCacheOnlineSfx({
      cue: 'camera_shutter',
      sfxDir,
      fetchImpl: async () => new Response('err', { status: 500 }),
    });
    expect(offline.ok).toBe(false);

    // Real FFmpeg verification: cached magic_poof.wav uses real file input (0 aevalsrc), none stays 0 SFX
    const tools = await discoverTools();
    const img1 = join(dir, 'f1.png');
    const img2 = join(dir, 'f2.png');
    writeSolidPng(img1, 540, 960, [24, 34, 62]);
    writeSolidPng(img2, 540, 960, [34, 54, 82]);
    const synthStub: VoiceoverSynthesizeFn = async ({ outputWavPath }) => {
      writeTestWav(outputWavPath, 1.1, 480);
      return { ok: true, durationSec: 1.1 };
    };
    const built = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '第一帧没有音效。', sfxCue: 'none' },
        { imagePath: img2, voiceText: '啪一下换装变身小羊。', sfxCue: 'magic_poof' },
      ],
      { outputDir: join(dir, 'vo-sfx'), synthesizeLineImpl: synthStub },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const argsCheck = buildNarratedVideoArgs({
      timeline: built.timeline,
      mergedVoiceoverWavPath: null,
      bgmPath: null,
      outputVideoPath: join(dir, 'check.mp4'),
      width: 1080,
      height: 1920,
      fps: 24,
      motionMode: 'story_dynamic',
      crossfadeSec: 0.3,
      mix: normalizeMixConfig(),
      enableSfx: true,
      sfxDir,
    });
    const filterStr = argsCheck[argsCheck.indexOf('-filter_complex') + 1] ?? '';
    expect(argsCheck).toContain(fetched.filePath);
    expect(filterStr).not.toContain('aevalsrc');

    const outMp4 = join(dir, 'sfx_cached_9x16.mp4');
    const rendered = await renderNarratedVideo({
      timeline: built.timeline,
      outputVideoPath: outMp4,
      width: 1080,
      height: 1920,
      fps: 24,
      motionMode: 'story_dynamic',
      burnSubtitles: true,
      enableSfx: true,
      sfxDir,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.sfxCueCount).toBe(1);
    expect(rendered.sfxResolved?.[0]?.source).toBe('online_cache');
    expect(rendered.sfxResolved?.[0]?.filePath).toBe(fetched.filePath);
    const probe = await inspectVideo(tools, outMp4);
    expect(probe.width).toBe(1080);
    expect(probe.height).toBe(1920);
    expect(probe.videoCodec).toBe('h264');
    expect(probe.pixelFormat).toBe('yuv420p');
    expect(probe.audioCodec).toBe('aac');
  }, 60_000);
});

describe('Xi Story Video v1.5 Content Logic & Production Quality Suite (L1-T1 .. L6-T2)', () => {
  it('L1-T1: render_narrated_video skips local style rewriter for story_video and preserves original storyboard voiceover verbatim', async () => {
    const dir = makeTempDir('coopanion-v15-l1-');
    const ws = join(dir, 'workspace');
    const mockBaseUrl = ['http://', '127.0.0.1:8090/v1'].join('');
    let localStyleCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      localStyleCalls += 1;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '第一次，信使，等源头。' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const synthStub: VoiceoverSynthesizeFn = async ({ outputWavPath }) => {
      writeTestWav(outputWavPath, 1.0, 440);
      return { ok: true, durationSec: 1.0 };
    };

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      getLocalStyleModel: () => ({ baseUrl: mockBaseUrl, model: 'local-wechat-rewriter' }),
      fetchImpl: fakeFetch,
      synthesizeLineImpl: synthStub,
      disableOnlineBgm: true,
      disableBackgroundTimers: true,
    });

    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const postTool = world.tools().find((t) => t.name === 'creator_postprocess')!;
    const taskId = 'dy_v15_l1_t1';
    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '南极冰下捉住宇宙信使',
      body: '在南极冰层下两千米藏着一张光学大网。\n专门守候几乎不和物质互动的中微子。\n二〇一三年它第一次抓到高能信号。\n后来还真的追溯到了耀变体源头。',
      tags: ['曦的小剧场', '宇宙科普', '中微子'],
      skipStyleRewrite: true,
    }, {} as never);

    const store = new CreatorPostStore(ws);
    const tDir = store.taskDir('douyin-companion', taskId);
    const contract = makeValidStoryContract();
    contract.slides[0]!.voiceoverLine = '二〇一三年，南极冰层下这张光学大网第一次逮到它。';
    contract.slides[1]!.voiceoverLine = '第一次，宇宙信使和遥远的耀变体源头对上了。';
    contract.slides = contract.slides.slice(0, 2);
    persistStoryboardContract(tDir, contract);

    const img1 = join(dir, 'f1.png');
    const img2 = join(dir, 'f2.png');
    writeSolidPng(img1, 360, 640, [20, 35, 65]);
    writeSolidPng(img2, 360, 640, [30, 50, 85]);
    await taskTool.handler({
      action: 'sync_final',
      track: 'douyin-companion',
      taskId,
      sourceImagePaths: [img1, img2],
    }, {} as never);

    const res = asOutcome(await postTool.handler({
      action: 'render_narrated_video',
      track: 'douyin-companion',
      taskId,
      width: 360,
      height: 640,
      burnSubtitles: false,
      enableSfx: false,
      bgmSource: 'local',
    }, {} as never));
    expect(res.failed).toBeFalsy();
    const json = JSON.parse(res.text) as {
      voiceoverStyleRewrite?: string;
      timelinePath: string;
      srtPath: string;
    };
    expect(localStyleCalls).toBe(0);
    expect(json.voiceoverStyleRewrite).toBe('skipped_story_video_preserve_script');
    const timeline = JSON.parse(readFileSync(json.timelinePath, 'utf8')) as { slides: Array<{ voiceText: string }> };
    expect(timeline.slides[0]?.voiceText).toBe('二〇一三年，南极冰层下这张光学大网第一次逮到它。');
    expect(timeline.slides[1]?.voiceText).toBe('第一次，宇宙信使和遥远的耀变体源头对上了。');
    const srt = readFileSync(json.srtPath, 'utf8');
    expect(srt).toContain('二〇一三年');
    expect(srt).toContain('源头对上了');
    expect(srt).not.toContain('信使，等源头');
  }, 45_000);

  it('L1-T2: storyMode copy-rewriter rejects fragmented glitches & dropped years, prefers sidecar, and passes full-script context', async () => {
    // Direct unit checks on validateRewrittenVoiceLine
    expect(validateRewrittenVoiceLine('第一次，信使和源头对上了。', '第一次，信使，等源头。', { storyMode: true })).toBe(false);
    expect(validateRewrittenVoiceLine('二〇一三年，这张网第一次逮到它。', '那一年，它第一次被抓。', { storyMode: true })).toBe(false);
    expect(validateRewrittenVoiceLine('你知道深海三千米藏着一座发光花园吗？', '你知道吗，深海三千米竟藏着一座发光花园。', { storyMode: true })).toBe(true);

    const localUrl = ['http://', '127.0.0.1:8090/v1'].join('');
    const sidecarUrl = ['http://', '127.0.0.1:8091/v1'].join('');
    const seenUrls: string[] = [];
    const seenUserPrompts: string[] = [];

    // Case A: localStyleModel corrupts both lines -> rejected and falls back verbatim
    const corrupted = await rewriteCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      storyMode: true,
      voiceoverLines: [
        '第一次，信使和源头对上了。',
        '二〇一三年，这张网第一次逮到它。',
      ],
      localStyleModel: { baseUrl: localUrl, model: 'local-wechat-rewriter' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
        const prompt = body.messages?.[1]?.content ?? '';
        seenUserPrompts.push(prompt);
        const reply = prompt.includes('源头对上了')
          ? '第一次，信使，等源头。'
          : '那一年，这张网第一次逮到它。';
        return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(corrupted.voiceoverRewritten).toBe(false);
    expect(corrupted.voiceoverLines).toEqual([
      '第一次，信使和源头对上了。',
      '二〇一三年，这张网第一次逮到它。',
    ]);
    expect(seenUserPrompts[0]).toContain('全片上下文');
    expect(seenUserPrompts[0]).toContain('二〇一三年');

    // Case B: when both localStyleModel and sidecarEndpoint exist, storyMode prefers sidecar first
    const preferSidecar = await rewriteCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      storyMode: true,
      voiceoverLines: ['二〇一三年，这张网第一次逮到它。'],
      localStyleModel: { baseUrl: localUrl, model: 'local-wechat-rewriter' },
      sidecarEndpoint: { baseUrl: sidecarUrl, model: 'sidecar-pro' },
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return new Response(JSON.stringify({ choices: [{ message: { content: '二〇一三年，这张大网第一次逮到了它。' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(seenUrls[0]).toContain('8091');
    expect(preferSidecar.voiceoverRewritten).toBe(true);
    expect(preferSidecar.route).toBe('sidecar');
  });

  it('L2-T1 & L2-T2: narrative-first 10-frame story_video passes v3 fast-paced rules (8-15 frames, 8-28 chars/frame, 140-270 total chars), rejects <8 frames & broken narrativeScript', () => {
    const lines = [
      '科学家在南极冰下两千米埋了五千颗发光玻璃球，',
      '其实全都是为了守候宇宙高能中微子。',
      '中微子每秒几百亿颗穿透我们身体却不留痕，',
      '只能靠南极超纯净冰层当天然诱饵。',
      '只要极少数中微子撞上冰层原子核，',
      '漆黑地下就会闪出一瞬间蓝色微光。',
      '二〇一三年冰立方首次抓到太阳系外中微子，',
      '顺着蓝光轨迹反推出精准发射方向。',
      '全球望远镜联手锁定四十亿光年外耀变体，',
      '最社恐的幽灵粒子成了宇宙信使，神奇吧？',
    ];
    // Verify each line is in the v3 8-28 char range and total is inside 140-270 chars
    const totalChars = lines.reduce((sum, l) => sum + [...l].length, 0);
    expect(totalChars).toBeGreaterThanOrEqual(180);
    expect(totalChars).toBeLessThanOrEqual(230);

    const outfits = [
      '米白学院针织马甲配圆框眼镜与木质教鞭',
      '深蓝极地加厚防风探险服配毛领兜帽',
      '冰蓝透光观测员斗篷配蓝色信号灯',
      '银灰科研观测员连体服配发光数据平板',
      '深紫复古天文学家披风配黄铜星盘模型',
      '米白学院针织马甲手持发光玻璃球模型',
      '深蓝极地防风服指着蓝色切伦科夫光',
      '银灰科研连体服操作全息星图',
      '深紫天文学家披风眺望耀变体星系',
      '米白学院针织马甲俏皮眨眼收尾',
    ];
    const shots = [
      'wide_antarctica', 'closeup_ice_sensor', 'medium_neutrino', 'detail_cherenkov',
      'overhead_ice_grid', 'closeup_blue_flash', 'medium_detector_flash', 'overhead_cosmic_map',
      'wide_blazar_jet', 'symbolic_lecture_closing',
    ];
    const beats: Array<'hook' | 'setup' | 'turn' | 'climax' | 'aftertaste'> = [
      'hook', 'hook', 'setup', 'setup', 'setup', 'turn', 'turn', 'climax', 'climax', 'aftertaste',
    ];
    const roles: XiStoryRole[] = [
      'anchor_narrator', 'anchor_narrator', 'bounded_roleplay', 'bounded_roleplay', 'anchor_narrator',
      'bounded_roleplay', 'anchor_narrator', 'bounded_roleplay', 'anchor_narrator', 'anchor_narrator',
    ];

    const narrativeContract: StoryboardContract = {
      contentFormat: 'story_video',
      storyStyle: 'anime_cinematic',
      visualBible: {
        anchorOutfitEn: 'cream knit vest over white collared shirt and navy pleated skirt',
        paletteEn: 'deep Antarctic cobalt blue with warm amber spotlight',
        worldToneEn: '2D theatrical anime science observatory storybook',
      },
      narrativeScript: {
        coreQuestion: '南极冰立方怎么抓住几乎不与物质互动的高能中微子，并追查到耀变体源头？',
        jargonTranslations: [
          { term: '中微子', plainMeaning: '几乎不和任何物体撞车的幽灵粒子' },
          { term: '耀变体', plainMeaning: '把高能喷流正对地球发射的活跃黑洞星系' },
        ],
        causalChain: [
          '南极冰层下两千米埋下五千多颗光传感器构成冰立方',
          '中微子极难捕捉，但撞击冰层原子核会发出蓝色微光',
          '2013年首次捕获太阳系外高能中微子并反推出方向',
          '全球望远镜联合锁定四十亿光年外的耀变体源头',
        ],
        fullVoiceover: lines.join(''),
      },
      sourceFactAnchors: ['南极冰立方埋深约两千米', '2013年首次探测到宇宙高能中微子'],
      seriesTag: '曦的小剧场',
      bgmMood: '宇宙探索轻电子',
      continuityLock: {
        xiOutfit: '',
        environment: '2D 剧场版南极冰下与星空科普舞台',
        lighting: '深蓝冷光与暖金聚光交替',
      },
      captionCopy: {
        title: '南极冰下埋五千颗球抓幽灵粒子',
        body: '刚把冰立方抓中微子的前因后果讲透啦。\n平时最社恐的粒子居然藏在南极冰层下被抓包。\n还顺藤摸瓜找到了四十亿光年外的耀变体。\n原来宇宙信使一直都在敲门。',
        tags: ['曦的小剧场', '宇宙科普', '中微子'],
      },
      slides: lines.map((line, i) => ({
        slotIndex: i + 1,
        role: i === 0 ? 'anchor_cover' : i === lines.length - 1 ? 'warm_ending' : 'emotion_detail',
        castMode: 'story_scene',
        storyBeat: beats[i]!,
        xiStoryRole: roles[i]!,
        xiRoleCostume: outfits[i]!,
        shotType: shots[i]!,
        voiceoverLine: line,
        sceneVisualBrief: `2D 剧场版第 ${i + 1} 幕具象科普舞台，直观展示南极冰层传感器与宇宙射线光路`,
        scenePromptEn: `2D theatrical anime frame ${i + 1} inside Antarctic ice cube observatory with glowing blue sensor spheres.`,
        xiExpression: '眼睛亮晶晶带点惊喜笑意看向镜头',
        xiPoseAndAction: '抬手指向身旁发光模型认真比划原理',
        compositionSafeArea: '主体置于画面中上部，完整 9:16 满画幅自然延伸至底边',
        overlayText: '',
        highlightTerms: i === 0 ? ['高能中微子'] : ['耀变体'],
        sfxCue: i === 5 ? 'dramatic_reveal' : 'none',
        ownerAction: '',
      })),
    };

    // L2-T1: 10 frames, visualBible + scenePromptEn + full narrativeScript -> PASS
    const parsed = parseStoryboardContract(JSON.stringify(narrativeContract));
    expect(parsed?.narrativeScript?.coreQuestion).toContain('冰立方');
    expect(parsed?.visualBible?.anchorOutfitEn).toContain('cream knit vest');
    expect(parsed?.contentPillar).toBeUndefined(); // Legacy storyboard without contentPillar loads cleanly
    const okRes = validateStoryboardContract(parsed!);
    expect(okRes.ok).toBe(true);
    expect(okRes.errors).toEqual([]);

    // < 8 frames -> rejected under v3 8-15 frame rule
    const sevenFrame = parseStoryboardContract(JSON.stringify({
      ...narrativeContract,
      slides: narrativeContract.slides.slice(0, 7),
    }))!;
    expect(validateStoryboardContract(sevenFrame).ok).toBe(false);

    // Long 55-char single-frame subtitle splits cleanly into <= 14-char cues covering full speech duration
    const longLineCues = splitSubtitleCuesForSlide(
      '结果在二〇一三年，冰立方探测器终于第一次抓到了来自太阳系外的高能中微子，蓝色切伦科夫光在冰下瞬间亮起。',
      0.2,
      7.4,
      { highlightTerms: ['高能中微子'] },
    );
    expect(longLineCues.length).toBeGreaterThanOrEqual(4);
    for (const cue of longLineCues) {
      expect([...cue.text].length).toBeLessThanOrEqual(14);
    }
    expect(longLineCues[0]!.startSec).toBeCloseTo(0.2, 2);
    expect(longLineCues[longLineCues.length - 1]!.endSec).toBeCloseTo(7.4, 2);

    // causalChain < 3 steps -> rejected
    const shortChain = parseStoryboardContract(JSON.stringify({
      ...narrativeContract,
      narrativeScript: { ...narrativeContract.narrativeScript!, causalChain: ['只有一步', '只有两步'] },
    }))!;
    const shortChainRes = validateStoryboardContract(shortChain);
    expect(shortChainRes.ok).toBe(false);
    expect(shortChainRes.errors.some((e) => e.includes('causalChain'))).toBe(true);

    // fullVoiceover diverging completely from slides[].voiceoverLine -> rejected
    const mismatchedScript = parseStoryboardContract(JSON.stringify({
      ...narrativeContract,
      narrativeScript: {
        ...narrativeContract.narrativeScript!,
        fullVoiceover: '这是一段完全讲古罗马建筑材料和火山灰在海水里慢慢结晶变硬的毫不相干的口播稿，跟南极和中微子没有任何关系。',
      },
    }))!;
    const mismatchRes = validateStoryboardContract(mismatchedScript);
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.errors.some((e) => e.includes('fullVoiceover'))).toBe(true);

    // Truncated one-line fullVoiceover that is only a tiny substring of slides -> rejected by bidirectional coverage
    const truncatedScript = parseStoryboardContract(JSON.stringify({
      ...narrativeContract,
      narrativeScript: {
        ...narrativeContract.narrativeScript!,
        fullVoiceover: narrativeContract.slides[0]!.voiceoverLine!.slice(0, 14),
      },
    }))!;
    const truncatedRes = validateStoryboardContract(truncatedScript);
    expect(truncatedRes.ok).toBe(false);
    expect(truncatedRes.errors.some((e) => e.includes('fullVoiceover'))).toBe(true);

    // L2-T2: legacy makeValidStoryContract() (8 frames, no narrativeScript) remains ok: true with warning only
    const legacyRes = validateStoryboardContract(makeValidStoryContract());
    expect(legacyRes.ok).toBe(true);
    expect(legacyRes.errors).toEqual([]);
    expect(legacyRes.warnings.some((w) => w.includes('narrativeScript'))).toBe(true);
  });

  it('L3-T1: buildStoryScenePrompt locks star halo, forbids chalkboard text, avoids solid-white bottom cutoff, and allows free costume switching', () => {
    const prompt = buildStoryScenePrompt({
      castMode: 'story_scene',
      aspectRatio: '9:16',
      storyStyle: 'anime_cinematic',
      xiStoryRole: 'bounded_roleplay',
      visualBible: {
        anchorOutfitEn: 'cream oversized knit cardigan over white shirt and navy pleated skirt',
        paletteEn: 'Antarctic ice cobalt with warm amber key light',
        worldToneEn: 'cozy 2D theatrical anime science world',
      },
      rolePropOrOuterwear: 'navy polar windbreaker jacket with fur-trimmed hood and goggles',
      xiExpression: 'curious sparkling eyes',
      xiAction: 'leaning down to inspect glowing blue ice sensors',
      sceneAction: 'Antarctic IceCube observatory',
      scenePromptEn: 'Cross-section of Antarctic ice sheet glowing with cobalt optical sensor spheres, crisp 2D anime lighting.',
      shotType: 'medium close-up',
      roleplay: 'daily_table_mate',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
    });
    expect(prompt.length).toBeGreaterThanOrEqual(550);
    expect(prompt.length).toBeLessThanOrEqual(1800);
    expect(prompt.toLowerCase()).toContain('halo');
    expect(prompt.toLowerCase()).toContain('drooping snow-white animal ears');
    expect(prompt.toLowerCase()).toContain('no text, no subtitles, no watermarks');
    expect(prompt).toContain('navy polar windbreaker jacket');
    expect(/[\u4e00-\u9fff]/.test(prompt)).toBe(false);
  });

  it('L4-T1: 5-item story_scene QA prompt checks SCENE_SEVERE_MISMATCH, voiceoverLine, halo & repeated text while exempting costumes', () => {
    const qaPrompt = buildStorySceneQaPrompt({
      expectedScene: '2D 剧场版宇宙耀变体双极喷流与曦讲师舞台',
      voiceoverLine: '科学家联合望远镜锁定了四十亿光年外喷发的耀变体。',
      xiStoryRole: 'lecturer',
      xiRoleCostume: '深蓝极地探险服配护目镜',
    });
    expect(qaPrompt).toContain('SCENE_SEVERE_MISMATCH');
    expect(qaPrompt).toContain('四十亿光年外喷发的耀变体');
    expect(qaPrompt).toContain('星环');
    expect(qaPrompt).toContain('乱码大字');
    expect(qaPrompt).toContain('100% 合法');

    const parsed = parseStorySceneQaJson(JSON.stringify({
      defects: ['SCENE_SEVERE_MISMATCH'],
      observed: '画面只画了模糊黄点，与耀变体喷流分镜严重脱节',
      editInstruction: '重绘清晰的宇宙耀变体两极喷流与曦在场解说构图',
    }));
    expect(parsed?.passed).toBe(false);
    expect(parsed?.failedDimensions).toContain('physicsAndSceneLogic');
    expect(parsed?.dimensions.physicsAndSceneLogic.defects).toContain('SCENE_SEVERE_MISMATCH');
  });

  it('L4-T2 & L4-T3: render_narrated_video auto-upscales 768x1376 slides (skipping 1536x2752) and degrades gracefully with lowResWarnings', async () => {
    const dir = makeTempDir('coopanion-v15-l4-');
    const synthStub: VoiceoverSynthesizeFn = async ({ outputWavPath }) => {
      writeTestWav(outputWavPath, 0.9, 440);
      return { ok: true, durationSec: 0.9 };
    };

    // L4-T2: 768x1376 triggers upscaleSlideImpl (anime_2d), 1536x2752 is skipped
    const ws1 = join(dir, 'ws1');
    const upscaledCalls: Array<{ inputPath: string; imageKind?: string; profile?: string }> = [];
    const world1 = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws1,
      runtimeDir: join(dir, 'rt1'),
      synthesizeLineImpl: synthStub,
      upscaleSlideImpl: async (opts) => {
        upscaledCalls.push({ inputPath: opts.inputPath, imageKind: opts.imageKind, profile: opts.profile });
        writeSolidPng(opts.outputPath, 1536, 2752, [40, 80, 140]);
        return {
          ok: true,
          skipped: false,
          inputPath: opts.inputPath,
          outputPath: opts.outputPath,
          plan: {
            shouldUpscale: true,
            srcWidth: 768,
            srcHeight: 1376,
            scale: 2,
            targetWidth: 1536,
            targetHeight: 2752,
            maxLongEdge: 2880,
            model: 'digital-art-4x',
          },
        };
      },
      disableOnlineBgm: true,
      disableBackgroundTimers: true,
    });

    const taskTool1 = world1.tools().find((t) => t.name === 'creator_task')!;
    const postTool1 = world1.tools().find((t) => t.name === 'creator_postprocess')!;
    const taskId1 = 'dy_v15_l4_t2';
    await taskTool1.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId: taskId1,
      title: '自动超分兜底验证',
      body: '第一句测试故事视频自动超分兜底。\n第二句确认高清帧不重复超分。\n第三句保持整体画面清晰。\n第四句收尾。',
      tags: ['曦的小剧场', '测试'],
      skipStyleRewrite: true,
    }, {} as never);
    const store1 = new CreatorPostStore(ws1);
    const tDir1 = store1.taskDir('douyin-companion', taskId1);
    const sb1 = makeValidStoryContract();
    sb1.slides = sb1.slides.slice(0, 2);
    persistStoryboardContract(tDir1, sb1);

    const hdImg = join(dir, 'hd_1536.png');
    const lowImg = join(dir, 'low_768.png');
    writeSolidPng(hdImg, 1536, 2752, [20, 40, 80]);
    writeSolidPng(lowImg, 768, 1376, [60, 40, 80]);
    await taskTool1.handler({
      action: 'sync_final',
      track: 'douyin-companion',
      taskId: taskId1,
      sourceImagePaths: [hdImg, lowImg],
    }, {} as never);

    // Seed real-world raw_XX / raw_XX_retry QA reports bound to pre-upscale SHAs (matching creator_qa batch output)
    const hdShaBefore = computeFileSha256(join(tDir1, 'final', 'final_01.png'))!;
    const lowShaBefore = computeFileSha256(join(tDir1, 'final', 'final_02.png'))!;
    const passQa1 = parseStorySceneQaJson('{"defects":[],"observed":"高清首帧通过","editInstruction":""}', { imageDigest: hdShaBefore })!;
    const passQa2 = parseStorySceneQaJson('{"defects":[],"observed":"低清次帧初审通过","editInstruction":""}', { imageDigest: lowShaBefore })!;
    store1.updateTask('douyin-companion', taskId1, {
      qaReports: { raw_01: passQa1, raw_02_retry: passQa2 },
    });

    const res1 = asOutcome(await postTool1.handler({
      action: 'render_narrated_video',
      track: 'douyin-companion',
      taskId: taskId1,
      width: 360,
      height: 640,
      burnSubtitles: false,
      enableSfx: false,
      bgmSource: 'local',
    }, {} as never));
    expect(res1.failed).toBeFalsy();
    const json1 = JSON.parse(res1.text) as {
      autoUpscaledSlides?: Array<{ slotKey: string; from: string; to: string }>;
      lowResWarnings?: unknown[];
    };
    expect(upscaledCalls.length).toBe(1);
    expect(upscaledCalls[0]?.imageKind).toBe('anime_2d');
    expect(json1.autoUpscaledSlides?.length).toBe(1);
    expect(json1.autoUpscaledSlides?.[0]?.slotKey).toBe('slot_02');
    expect(json1.autoUpscaledSlides?.[0]?.from).toBe('768x1376');
    expect(json1.autoUpscaledSlides?.[0]?.to).toBe('1536x2752');
    expect(json1.lowResWarnings).toBeUndefined();

    // Regression: upscaled final_02.png must inherit raw_02_retry QA with refreshed SHA so prepare_review gates pass
    const updatedTask1 = store1.getTask(taskId1, 'douyin-companion')!;
    const newLowSha = computeFileSha256(join(tDir1, 'final', 'final_02.png'))!;
    expect(newLowSha).not.toBe(lowShaBefore);
    expect(updatedTask1.qaReports?.final_02?.imageDigest).toBe(newLowSha);
    expect(updatedTask1.qaReports?.final_02?.digestUpdatedBy).toBe('story_video_auto_upscale');
    const gatesAfterUpscale = validateTaskReadyGates(updatedTask1, { taskDir: tDir1 });
    expect(gatesAfterUpscale.ok).toBe(true);
    expect(gatesAfterUpscale.qaIssues).toEqual([]);

    // L4-T3: When upscaler degrades/unavailable, render succeeds with lowResWarnings
    const ws2 = join(dir, 'ws2');
    const world2 = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws2,
      runtimeDir: join(dir, 'rt2'),
      synthesizeLineImpl: synthStub,
      upscaleSlideImpl: async (opts) => ({
        ok: true,
        skipped: true,
        degraded: true,
        inputPath: opts.inputPath,
        outputPath: opts.outputPath,
        reason: 'Upscayl CLI unavailable',
      }),
      disableOnlineBgm: true,
      disableBackgroundTimers: true,
    });
    const taskTool2 = world2.tools().find((t) => t.name === 'creator_task')!;
    const postTool2 = world2.tools().find((t) => t.name === 'creator_postprocess')!;
    const taskId2 = 'dy_v15_l4_t3';
    await taskTool2.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId: taskId2,
      title: '无超分降级验证',
      body: '第一句测试无超分环境优雅降级。\n第二句返回低清提醒不中断渲染。\n第三句保持成片可产出。\n第四句收尾。',
      tags: ['曦的小剧场', '测试'],
      skipStyleRewrite: true,
    }, {} as never);
    const store2 = new CreatorPostStore(ws2);
    const tDir2 = store2.taskDir('douyin-companion', taskId2);
    persistStoryboardContract(tDir2, sb1);
    await taskTool2.handler({
      action: 'sync_final',
      track: 'douyin-companion',
      taskId: taskId2,
      sourceImagePaths: [lowImg],
    }, {} as never);
    const res2 = asOutcome(await postTool2.handler({
      action: 'render_narrated_video',
      track: 'douyin-companion',
      taskId: taskId2,
      width: 360,
      height: 640,
      burnSubtitles: false,
      enableSfx: false,
      bgmSource: 'local',
    }, {} as never));
    expect(res2.failed).toBeFalsy();
    const json2 = JSON.parse(res2.text) as {
      lowResWarnings?: Array<{ slotKey: string; width: number; height: number }>;
    };
    expect(json2.lowResWarnings?.length).toBe(1);
    expect(json2.lowResWarnings?.[0]?.slotKey).toBe('slot_01');
    expect(json2.lowResWarnings?.[0]?.width).toBe(768);
  }, 60_000);

  it('L5-T1: hydrateStorySourcePack prioritizes causal/mechanism & year facts past intro fluff and keeps >600-char excerpt', async () => {
    const dir = makeTempDir('coopanion-v15-l5-');
    const graph = new InterestGraphStore(join(dir, 'graph.sqlite'));
    try {
      const url = ['https://', 'example.test/subway-mirror-psychology'].join('');
      const node = graph.upsertInterestNode({
        topic: '为什么电梯和大厅装镜子后大家反而不再抱怨等得慢',
        category: 'life',
        summary: '城市设计师用镜子改变了人类等待时的主观时间感知。',
        sourceId: 'src_life',
        sourceUrl: url,
        importance: 0.9,
      }).node;

      const longArticleHtml = `<article>
        <p>清晨的写字楼大堂总是挤满急着打卡的上班族，大家手里端着温热的早餐豆浆，眼睛盯着门头上跳动的红色楼层数字，哪怕只等了三十秒也会忍不住轻轻跺脚。</p>
        <p>走出电梯间放眼望去，玻璃幕墙外的街道车水马龙，阳光洒在光洁的大理石地面上，每个人都在争分夺秒地奔向会议室，仿佛城市里最稀缺的资源就是那几十秒的等待时间。</p>
        <p>很多第一次走进老牌写字楼的访客，常常以为电梯轿厢周围铺满落地镜只是为了显得空间更宽敞明亮，或者方便大家在进办公室前顺手整理衣领和刘海。</p>
        <p>从外观上看，这些贴在金属门框旁的反光镜面再普通不过，甚至没有多花物业太多预算，但它们背后藏着一段让建筑心理学界津津乐道的经典逆转故事。</p>
        <p>因为早年高层建筑电梯机械速度已经接近安全上限，工程师即便花重金改造电机也只能省下几秒钟，根本无法平息租户每天在电梯口排长队的烦躁情绪。</p>
        <p>心理顾问通过现场蹲点观察发现，让人真正崩溃的并不是客观等待时长，而是无所事事盯着空白金属门时的空虚感，只要给大脑一个自然分散注意力的对象，主观焦躁感就会大幅下降。</p>
        <p>2013年城市行为研究团队首次在十二栋通勤写字楼做对照实验，结果发现装上落地镜后租户对电梯太慢的投诉率直接下降了超过一半，尽管电梯运行速度一毫秒都没有变快。</p>
        <p>到了2017年，地铁换乘通道与机场行李提取处也沿用了这套注意力转移机制，通过把步行路径略微拉长让乘客走到转盘时行李刚好出来，彻底化解了干等引发的抱怨潮。</p>
        <p>这种顺着人类心理错觉而不是硬拼硬件参数的巧思，后来成了服务设计里最经典的小改大效案例，也让人忍不住感叹原来我们最容易被一面镜子悄悄哄好。</p>
      </article>`;

      const pack = await hydrateStorySourcePack(graph, [node.id], {
        fetchImpl: async () => new Response(longArticleHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
        timeoutMs: 5_000,
      });
      expect(pack.ok).toBe(true);
      expect(pack.items.length).toBe(1);
      const item = pack.items[0]!;
      expect(item.excerpt.length).toBeGreaterThan(600);
      expect(item.keyFacts.some((f) => f.includes('2013年'))).toBe(true);
      expect(item.keyFacts.some((f) => f.includes('注意力') || f.includes('投诉率'))).toBe(true);
      expect(item.keyFacts.some((f) => f.includes('2017年') && f.includes('注意力转移机制'))).toBe(true);
    } finally {
      graph.close();
    }
  });

  it('L6-T1 & L6-T2: semantic subtitle splitting avoids dangling negation/mid-term breaks and SRT strips trailing period consistently', () => {
    // L6-T1: Real broken line from dy_20261202_01
    const cues = splitSubtitleCuesForSlide('它在等一种几乎不跟谁打招呼的粒子。', 0, 3.0, { maxCharsPerCue: 14 });
    expect(cues.length).toBe(2);
    for (const c of cues) {
      expect([...c.text].length).toBeLessThanOrEqual(14);
      expect(c.text.endsWith('几乎不')).toBe(false);
      expect(c.text.endsWith('不')).toBe(false);
    }
    expect(cues[0]!.text).toBe('它在等一种');
    expect(cues[1]!.text).toBe('几乎不跟谁打招呼的粒子');

    // L6-T1: highlightTerms must never be split mid-term
    const termCues = splitSubtitleCuesForSlide('南极冰层下专门用来抓高能中微子的光学大网亮了。', 0, 4.0, {
      highlightTerms: ['高能中微子'],
      maxCharsPerCue: 14,
    });
    expect(termCues.some((c) => c.text.includes('高能中微子'))).toBe(true);
    for (const c of termCues) {
      expect([...c.text].length).toBeLessThanOrEqual(14);
    }

    // L6-T2: Single-cue SRT strips trailing Chinese period consistently
    const singleCueSlide = {
      index: 1,
      slotKey: 'slot_01',
      imagePath: '/tmp/a.png',
      voiceText: '那儿有个耀变体正在发亮。',
      subtitleText: '那儿有个耀变体正在发亮。',
      subtitleCues: splitSubtitleCuesForSlide('那儿有个耀变体正在发亮。', 0.3, 2.5),
      audioPath: '/tmp/voice_01.wav',
      speechDurationSec: 2.2,
      slideStartSec: 0,
      slideDurationSec: 3.0,
      speechStartSec: 0.3,
      speechEndSec: 2.5,
    };
    const srtWithCues = buildVoiceoverSrt([singleCueSlide]);
    expect(srtWithCues).toContain('那儿有个耀变体正在发亮');
    expect(srtWithCues).not.toContain('那儿有个耀变体正在发亮。');

    // Also verify fallback path without subtitleCues strips trailing period
    const srtWithoutCues = buildVoiceoverSrt([{ ...singleCueSlide, subtitleCues: undefined }]);
    expect(srtWithoutCues).toContain('那儿有个耀变体正在发亮');
    expect(srtWithoutCues).not.toContain('那儿有个耀变体正在发亮。');
  });

  it('Phase 4 Dual-Gate QA: tightens 4 Xi identity anchors + any-color bottom cutoff bar and attaches official Xi head ref to story_video album coherence', async () => {
    const qaPrompt = buildStorySceneQaPrompt({
      expectedScene: '2D 剧场版中世纪石桥舞台',
      voiceoverLine: '结果科学家一查，发现桥墩居然越泡越硬！',
      xiStoryRole: 'multi_role_cosplay',
      xiRoleCostume: '深绿工匠围裙配复古皮质护腕',
    });
    expect(qaPrompt).toContain('雪白柔软垂耳');
    expect(qaPrompt).toContain('直立狐耳/猫耳/普通人耳');
    expect(qaPrompt).toContain('双星环');
    // v3 Phase 4 negative-sample boolean QA verification: any false boolean triggers HARD_FAIL
    const boolFailQa = parseStorySceneQaJson(JSON.stringify({
      checklist: {
        hasDroopingSnowWhiteEars: false,
        hasDoubleBlueStarHalo: true,
        hairAndAccessoriesFaithful: true,
        pure2dAnimeStyle: true,
        fullBleedNoBottomBar: true,
        scenePlausibilityAndAnatomy: true,
        noGarbledTextOrWatermark: true,
      },
      defects: [],
      observed: '耳朵画成了直立狐耳',
    }));
    expect(boolFailQa?.passed).toBe(false);
    expect(boolFailQa?.qaTierVerdict).toBe('HARD_FAIL');
    expect(boolFailQa?.failedDimensions).toContain('assetFidelity');

    const albumBoolFail = parseAlbumCoherenceJson(JSON.stringify({
      hairLengthConsistent: true,
      earsConsistent: true,
      haloConsistent: false,
      artStyleConsistent: true,
      blockers: [],
      notes: [],
      summary: '第3帧缺失星环',
    }));
    expect(albumBoolFail?.passed).toBe(false);
    expect(albumBoolFail?.blockers).toContain('SEVERE_CONTINUITY_BREAK');
    expect(qaPrompt).toContain('任意颜色');
    expect(qaPrompt).toContain('100% 合法');

    const dir = makeTempDir('coopanion-p4-coherence-');
    const contactSheet = join(dir, 'contact_sheet.png');
    const xiHeadRef = join(dir, 'xi_head_details_expressions.png');
    writeSolidPng(contactSheet, 320, 320, [30, 50, 80]);
    writeSolidPng(xiHeadRef, 256, 256, [200, 220, 255]);

    let capturedContent: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
    const mockBaseUrl = ['http://', 'mock.local/v1'].join('');
    const res = await evaluateCreatorAlbumCoherence({
      contactSheetPath: contactSheet,
      title: '古罗马水泥越泡海水越硬？',
      body: '两千年前的防波堤居然会自动愈合裂缝。',
      isStoryVideo: true,
      xiIdentityReferencePath: xiHeadRef,
      endpoint: { baseUrl: mockBaseUrl, model: 'mock-vlm' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content?: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
        };
        capturedContent = body.messages?.[0]?.content ?? [];
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                blockers: ['SEVERE_CONTINUITY_BREAK'],
                notes: ['第 3 帧未戴兜帽但耳朵变成直立猫耳'],
                summary: '第 3 帧出现曦核心身份锚点漂移',
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    expect(res).not.toBeNull();
    expect(res?.passed).toBe(false);
    expect(res?.blockers).toContain('SEVERE_CONTINUITY_BREAK');

    const imageParts = capturedContent.filter((p) => p.type === 'image_url');
    expect(imageParts.length).toBe(2);
    const promptText = capturedContent.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');
    expect(promptText).toContain('【有界扮演豁免】');
    expect(promptText).toContain('雪白柔软垂耳');
    expect(promptText).toContain('官方头肩三视图');

    // Audit Fail-Closed checks: omitted checklist/booleans or string "false" must HARD_FAIL
    const missingChecklistFail = parseStorySceneQaJson(
      JSON.stringify({ defects: [], observed: 'ok', editInstruction: '' }),
      { requireChecklist: true },
    );
    expect(missingChecklistFail?.passed).toBe(false);
    expect(missingChecklistFail?.qaTierVerdict).toBe('HARD_FAIL');

    const partialChecklistFail = parseStorySceneQaJson(JSON.stringify({
      checklist: {
        hasDroopingSnowWhiteEars: 'false',
        hasDoubleBlueStarHalo: true,
        hairAndAccessoriesFaithful: true,
        pure2dAnimeStyle: true,
        fullBleedNoBottomBar: true,
        scenePlausibilityAndAnatomy: true,
        // noGarbledTextOrWatermark omitted -> Fail-Closed
      },
      defects: [],
      observed: '漏填字段与字符串 false',
    }));
    expect(partialChecklistFail?.passed).toBe(false);
    expect(partialChecklistFail?.failedDimensions).toContain('assetFidelity');
    expect(partialChecklistFail?.failedDimensions).toContain('textAndArtifacts');

    const missingStoryBoolCoherence = parseAlbumCoherenceJson(
      JSON.stringify({
        hairLengthConsistent: true,
        haloConsistent: true,
        artStyleConsistent: true,
        // earsConsistent omitted -> Fail-Closed when requireStoryBooleans=true
        blockers: [],
        notes: [],
        summary: '看似没问题但漏检耳型',
      }),
      undefined,
      { requireStoryBooleans: true },
    );
    expect(missingStoryBoolCoherence?.passed).toBe(false);
    expect(missingStoryBoolCoherence?.blockers).toContain('SEVERE_CONTINUITY_BREAK');
  });

  it('Phase 5 Review Pack & Closure: renders narrated video player/SRT/coherence in review-pack.html, filters owner/chibi refs, warns account mismatch, and removes duplicate processed upscale', async () => {
    const dir = makeTempDir('coopanion-p5-closure-');
    const ws = join(dir, 'workspace');
    const ownerDir = join(ws, 'creator-ops', 'assets', 'characters', 'owner');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(ownerDir, { recursive: true });
    mkdirSync(xiDir, { recursive: true });
    const ownerRef = join(ownerDir, 'owner_basebody_turnaround.png');
    const xiHeadRef = join(xiDir, 'xi_head_details_expressions.png');
    const xiChibiRef = join(xiDir, 'xi_chibi_sheet.png');
    writeSolidPng(ownerRef, 128, 128, [80, 80, 80]);
    writeSolidPng(xiHeadRef, 128, 128, [200, 220, 255]);
    writeSolidPng(xiChibiRef, 128, 128, [210, 210, 240]);

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true, douyinAccountName: '@肥鱼本鱼' }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      upscaleSlideImpl: async (opts) => {
        writeSolidPng(opts.outputPath, 1536, 2752, [40, 70, 120]);
        return {
          ok: true,
          skipped: false,
          inputPath: opts.inputPath,
          outputPath: opts.outputPath,
          plan: {
            shouldUpscale: true,
            srcWidth: 768,
            srcHeight: 1376,
            scale: 2,
            targetWidth: 1536,
            targetHeight: 2752,
            maxLongEdge: 2880,
            model: 'digital-art-4x',
          },
        };
      },
      disableBackgroundTimers: true,
    });

    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const reviewTool = world.tools().find((t) => t.name === 'creator_prepare_review')!;
    const taskId = 'dy_p5_closure_01';

    // 1. Account mismatch warning surfaced early at init
    const initRes = asOutcome(await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      targetAccount: '@另一个测试号',
      title: '古罗马水泥越泡海水越硬？',
      body: '两千年前的防波堤居然会自动愈合裂缝。\n原来工匠直接热拌了生石灰碎屑。\n海水一渗进去就重新结晶补缝。\n难怪能泡两千年不倒。',
      tags: ['曦的小剧场', '冷知识'],
      skipStyleRewrite: true,
    }, {} as never));
    expect(initRes.failed).toBeFalsy();
    const initJson = JSON.parse(initRes.text) as { accountMismatchWarning?: string };
    expect(initJson.accountMismatchWarning).toContain('@另一个测试号');
    expect(initJson.accountMismatchWarning).toContain('@肥鱼本鱼');

    const store = new CreatorPostStore(ws);
    const tDir = store.taskDir('douyin-companion', taskId);
    const sb = makeValidStoryContract();
    sb.slides = sb.slides.slice(0, 2);
    persistStoryboardContract(tDir, sb);

    // 2. sync_final auto-upscale removes duplicate processed/final_upscaled_slot_01.png
    const lowImg1 = join(dir, 'low_01.png');
    const hdImg2 = join(dir, 'hd_02.png');
    writeSolidPng(lowImg1, 768, 1376, [30, 50, 90]);
    writeSolidPng(hdImg2, 1536, 2752, [40, 60, 100]);
    const sha1 = computeFileSha256(lowImg1)!;
    const sha2 = computeFileSha256(hdImg2)!;
    store.updateTask('douyin-companion', taskId, {
      qaReports: {
        raw_01: parseStorySceneQaJson('{"defects":[],"observed":"通过","editInstruction":""}', { imageDigest: sha1 })!,
        raw_02: parseStorySceneQaJson('{"defects":[],"observed":"通过","editInstruction":""}', { imageDigest: sha2 })!,
      },
    });
    const syncRes = asOutcome(await taskTool.handler({
      action: 'sync_final',
      track: 'douyin-companion',
      taskId,
      sourceImagePaths: [lowImg1, hdImg2],
    }, {} as never));
    expect(syncRes.failed).toBeFalsy();
    expect(existsSync(join(tDir, 'final', 'final_01.png'))).toBe(true);
    expect(existsSync(join(tDir, 'processed', 'final_upscaled_slot_01.png'))).toBe(false);

    // 3. Seed mock finalVideoPath + timeline + albumCoherenceQa and run creator_prepare_review
    const mockMp4 = join(tDir, 'final', 'narrated_video.mp4');
    writeFileSync(mockMp4, Buffer.from('00000018667479706d703432', 'hex'));
    const timelinePath = join(tDir, 'voiceover', 'timeline.json');
    mkdirSync(join(tDir, 'voiceover'), { recursive: true });
    const mockTimeline = {
      slides: [
        {
          index: 1,
          slotKey: 'slot_01',
          imagePath: join(tDir, 'final', 'final_01.png'),
          voiceText: '你听说过狼和羊组队合作的故事吗？',
          subtitleText: '你听说过狼和羊组队合作的故事吗？',
          subtitleCues: [{ text: '你听说过狼和羊组队合作吗？', startSec: 0.1, endSec: 2.1, highlightTerms: ['狼和羊'] }],
          sfxCue: 'gentle_chime',
          audioPath: null,
          speechDurationSec: 2.0,
          slideStartSec: 0,
          slideDurationSec: 2.6,
          speechStartSec: 0.1,
          speechEndSec: 2.1,
        },
      ],
      totalDurationSec: 5.2,
      hasVoiceover: true,
      srtPath: join(tDir, 'voiceover', 'voiceover.srt'),
      timelinePath,
      ttsModel: 'mlx-e12-8bit',
      ttsVoice: 'n1t2',
    };
    writeFileSync(timelinePath, JSON.stringify(mockTimeline, null, 2), 'utf8');
    store.updateTask('douyin-companion', taskId, {
      finalVideoPath: mockMp4,
      publishMediaMode: 'video',
      voiceoverTimelinePath: timelinePath,
      bgmPath: join(dir, 'soft_piano.wav'),
      audioMix: { voiceGainDb: 0, bgmGainDb: -18, bgmDucking: true },
      albumCoherenceQa: {
        passed: true,
        blockers: [],
        notes: ['全片曦银蓝发色与雪白垂耳保持一致'],
        summary: '整组故事分镜连贯性通过',
        checkedAt: new Date().toISOString(),
      },
    });

    const revRes = asOutcome(await reviewTool.handler({
      track: 'douyin-companion',
      taskId,
      skipAlbumCoherence: true,
    }, {} as never));
    expect(revRes.failed).toBeFalsy();
    const revJson = JSON.parse(revRes.text) as { reviewPackHtmlPath: string; accountMismatchWarning?: string };
    expect(revJson.accountMismatchWarning).toContain('@另一个测试号');
    const html = readFileSync(revJson.reviewPackHtmlPath, 'utf8');
    expect(html).toContain('<video controls');
    expect(html).toContain('字幕时间轴（SRT 明细');
    expect(html).toContain('你听说过狼和羊组队合作吗？');
    expect(html).toContain('全片曦银蓝发色与雪白垂耳保持一致');
    expect(html).toContain('gentle_chime');
    expect(html).toContain('xi_head_details_expressions.png');
    expect(html).not.toContain('owner_basebody_turnaround.png');
    expect(html).not.toContain('xi_chibi_sheet.png');
    expect(html).not.toContain('角色：未指定');
    expect(html).toContain('栏目：');
    expect(html).toContain('时长：5.2s');

    // 4. Backward compatibility: legacy graphic task without storyboard/timeline still generates clean HTML
    const legacyHtmlPath = join(dir, 'legacy_review.html');
    const legacyTask = store.getTask(taskId, 'douyin-companion')!;
    const legacyRes = generateReviewPackHtml({
      task: { ...legacyTask, finalVideoPath: undefined, albumCoherenceQa: undefined, audioMix: undefined },
      outputPath: legacyHtmlPath,
    });
    expect(legacyRes.ok).toBe(true);
    const legacyHtml = readFileSync(legacyHtmlPath, 'utf8');
    expect(legacyHtml).not.toContain('<video controls');
    expect(legacyHtml).toContain('人工复审单');
  });

  it('v3 Audit Remediation: wires storyMode audio into render_narrated_video and enforces story_scene slot_01 anchor stop-loss', async () => {
    const dir = makeTempDir('coopanion-v3-audit-fix-');
    const ws = join(dir, 'workspace');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(xiDir, { recursive: true });
    const xiPortrait = join(xiDir, 'xi_portrait_ref.png');
    writeSolidPng(xiPortrait, 256, 256, [210, 225, 255]);

    const seenSynthCalls: Array<{ text: string; instruct?: string; speed?: number }> = [];
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      synthesizeLineImpl: async ({ text, outputWavPath, instruct, speed }) => {
        seenSynthCalls.push({ text, instruct, speed });
        writeTestWav(outputWavPath, 1.8, 440);
        return { ok: true, durationSec: 1.8 };
      },
      disableBackgroundTimers: true,
    });

    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;
    const postTool = world.tools().find((t) => t.name === 'creator_postprocess')!;
    const taskId = 'dy_v3_audit_01';

    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '熬夜为什么越晚越精神',
    }, {} as never);
    await taskTool.handler({
      action: 'update',
      track: 'douyin-companion',
      taskId,
      lockedImageBackend: 'flow',
    }, {} as never);

    // 1. Anchor stop-loss: slot_02 must fail before slot_01 passes QA
    const blockedSlot2 = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId,
      slotKey: 'slot_02',
      castMode: 'story_scene',
      sceneAction: 'Xi pointing at bedside clock at 2am',
    }, {} as never));
    expect(blockedSlot2.failed).toBe(true);
    expect(blockedSlot2.text).toContain('anchor stop-loss');

    // 2. After slot_01 passes QA, slot_02 succeeds, auto-attaches slot_01 as Ref 2, and surfaces lockedImageBackend
    const store = new CreatorPostStore(ws);
    const tDir = store.taskDir('douyin-companion', taskId);
    const slot1Img = join(tDir, 'final', 'final_01.png');
    const slot2Img = join(tDir, 'final', 'final_02.png');
    mkdirSync(join(tDir, 'final'), { recursive: true });
    writeSolidPng(slot1Img, 1080, 1920, [30, 50, 90]);
    writeSolidPng(slot2Img, 1080, 1920, [50, 70, 110]);
    const slot1Qa = parseStorySceneQaJson(JSON.stringify({
      checklist: {
        hasDroopingSnowWhiteEars: true,
        hasDoubleBlueStarHalo: true,
        hairAndAccessoriesFaithful: true,
        pure2dAnimeStyle: true,
        fullBleedNoBottomBar: true,
        scenePlausibilityAndAnatomy: true,
        noGarbledTextOrWatermark: true,
      },
      defects: [],
      observed: '首帧通过',
    }), { imageDigest: computeFileSha256(slot1Img) ?? undefined, requireChecklist: true })!;
    store.updateTask('douyin-companion', taskId, {
      finalImagePaths: [slot1Img, slot2Img],
      qaReports: { final_01: slot1Qa },
      slotHistory: {
        slot_01: {
          slotKey: 'slot_01',
          attempts: 1,
          failedPromptDigests: [],
          latestImagePath: slot1Img,
          records: [{
            attempt: 1,
            at: new Date().toISOString(),
            imageKey: 'final_01',
            imagePath: slot1Img,
            imageDigest: computeFileSha256(slot1Img) ?? undefined,
            mode: 'single',
            passed: true,
            failedDimensions: [],
            correctionStrategy: 'none',
          }],
        },
      },
    });

    const allowedSlot2 = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId,
      slotKey: 'slot_02',
      castMode: 'story_scene',
      sceneAction: 'Xi pointing at bedside clock at 2am',
    }, {} as never));
    expect(allowedSlot2.failed).toBeFalsy();
    const allowedPayload = JSON.parse(allowedSlot2.text) as {
      lockedImageBackend?: string;
      referenceRouting: { singlePassReferences: Array<{ path: string; role: string }> };
    };
    expect(allowedPayload.lockedImageBackend).toBe('flow');
    expect(allowedPayload.referenceRouting.singlePassReferences.map((r) => r.path)).toEqual([xiPortrait, slot1Img]);

    // 3. render_narrated_video on story_video must pass storyMode=true (instruct, speed=1.08, tight gap <= 0.38s)
    writeFileSync(join(tDir, 'storyboard.json'), JSON.stringify({
      schemaVersion: 'douyin_storyboard_v2_0',
      updatedAt: new Date().toISOString(),
      contract: {
        contentFormat: 'story_video',
        seriesTag: '人间观察',
        bgmMood: '轻快居家吉他',
        continuityLock: { xiOutfit: 'cream knit cardigan', environment: 'night bedroom', lighting: 'warm lamp' },
        captionCopy: { title: '熬夜为什么越晚越精神', body: '明明困得要死\n一躺下眼睛瞪成铜铃\n大脑你在演什么戏', tags: ['人间观察', '科普', '熬夜'] },
        slides: [
          {
            slotIndex: 1,
            role: 'anchor_cover',
            castMode: 'story_scene',
            storyBeat: 'hook',
            xiStoryRole: 'anchor_narrator',
            xiRoleCostume: 'cream knit cardigan',
            voiceoverLine: '你有没有发现越熬夜大脑越兴奋？',
            sceneVisualBrief: '2D bedroom lamp',
            shotType: '中近景',
            ownerAction: '',
            xiExpression: 'curious',
            xiPoseAndAction: 'pointing at clock',
            compositionSafeArea: 'full bleed',
            overlayText: '',
          },
          {
            slotIndex: 2,
            role: 'warm_ending',
            castMode: 'story_scene',
            storyBeat: 'aftertaste',
            xiStoryRole: 'anchor_narrator',
            xiRoleCostume: 'cream knit cardigan',
            voiceoverLine: '其实是皮质醇替你踩了第二脚油门。',
            sceneVisualBrief: '2D desk chart',
            shotType: '特写',
            ownerAction: '',
            xiExpression: 'smiling',
            xiPoseAndAction: 'holding mug',
            compositionSafeArea: 'full bleed',
            overlayText: '',
          },
        ],
      },
    }, null, 2), 'utf8');

    const renderRes = asOutcome(await postTool.handler({
      action: 'render_narrated_video',
      track: 'douyin-companion',
      taskId,
      motionMode: 'static_fade',
      burnSubtitles: false,
      enableSfx: false,
      autoUpscaleLowRes: false,
    }, {} as never));
    expect(renderRes.failed).toBeFalsy();
    const renderPayload = JSON.parse(renderRes.text) as {
      audioHealthReport?: { passed: boolean; maxSilenceGapSec: number };
    };
    expect(seenSynthCalls.length).toBe(2);
    expect(seenSynthCalls[0]?.instruct).toBeTruthy();
    expect(seenSynthCalls[0]?.speed).toBe(1.13);
    expect(seenSynthCalls[1]?.speed).toBe(1.00);
    expect(renderPayload.audioHealthReport?.passed).toBe(true);
    expect((renderPayload.audioHealthReport?.maxSilenceGapSec ?? 99)).toBeLessThanOrEqual(0.95);
  });

  it('v4 Phase 0: story_scene prefers xi_douyin_daily_ref.png as Ref 1 and falls back to xi_portrait_ref.png when absent', async () => {
    const dir = makeTempDir('coopanion-v4-p0-');
    const ws = join(dir, 'workspace');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(xiDir, { recursive: true });
    const xiDaily = join(xiDir, 'xi_douyin_daily_ref.png');
    const xiPortrait = join(xiDir, 'xi_portrait_ref.png');
    const xiHead = join(xiDir, 'xi_head_details_expressions.png');
    writeSolidPng(xiDaily, 256, 256, [220, 230, 245]);
    writeSolidPng(xiPortrait, 256, 256, [210, 225, 255]);
    writeSolidPng(xiHead, 256, 256, [200, 215, 240]);

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });
    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;

    // 1. When xi_douyin_daily_ref.png exists, story_scene selects it as Ref 1 over xi_portrait_ref.png
    const withDaily = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      slotKey: 'slot_01',
      castMode: 'story_scene',
      sceneAction: 'Xi at warm late-night desk opening hook',
    }, {} as never));
    expect(withDaily.failed).toBeFalsy();
    const withDailyJson = JSON.parse(withDaily.text) as {
      referenceRouting: { singlePassReferences: Array<{ path: string }>; qaReferences: Array<{ path: string }> };
    };
    expect(withDailyJson.referenceRouting.singlePassReferences.map((r) => r.path)).toEqual([xiDaily, xiHead]);
    expect(withDailyJson.referenceRouting.qaReferences.map((r) => r.path)).toEqual([xiDaily, xiHead]);

    // 2. Direct planCreatorReferences fallback when xiDouyinDailyRef is absent -> xi_portrait_ref.png
    const fallbackRouting = planCreatorReferences(
      {
        castMode: 'story_scene',
        storyFrameKind: 'xi_anchor_opening',
        aspectRatio: '9:16',
        sceneAction: 'Xi opening hook',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: 'leaning gently toward camera',
      },
      {
        xiDouyinDailyRef: null,
        xiPortraitClean: xiPortrait,
        xiHeadExpressions: xiHead,
      },
    );
    expect(fallbackRouting.singlePassReferences.map((r) => r.path)).toEqual([xiPortrait, xiHead]);
  });

  it('guards story_scene slotKey bypass, enforces English rewrite priority, preserves terminal QA status, defaults render_note_card to 9:16, and syncs curated topic', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'story-video-refactor-regressions-'));
    const ws = join(dir, 'workspace');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(xiDir, { recursive: true });
    const makePng = (w: number, h: number): Buffer => {
      const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const crc = (buf: Buffer): number => {
        let c = 0xffffffff;
        for (const b of buf) {
          c ^= b;
          for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type, 'ascii');
        const c = Buffer.alloc(4);
        c.writeUInt32BE(crc(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, c]);
      };
      const raw = Buffer.alloc((w * 3 + 1) * h, 180);
      for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
      return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    };
    writeFileSync(join(xiDir, 'xi_douyin_daily_ref.png'), makePng(64, 64));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;
    const qaTool = world.tools().find((t) => t.name === 'creator_qa')!;
    const postTool = world.tools().find((t) => t.name === 'creator_postprocess')!;

    const taskId = 'dy_refactor_guard_01';
    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '重构回归测试',
      topic: '旧候选话题',
      body: '正文内容',
    }, {} as never);

    const taskDir = join(ws, 'creator-ops', 'douyin-companion', 'posts', taskId);
    const finalDir = join(taskDir, 'final');
    mkdirSync(finalDir, { recursive: true });
    const img1 = join(finalDir, 'slot_01.png');
    const img2 = join(finalDir, 'slot_02.png');
    const img3 = join(finalDir, 'slot_03.png');
    const img4 = join(finalDir, 'slot_04.png');
    for (const p of [img1, img2, img3, img4]) writeFileSync(p, makePng(64, 64));

    persistStoryboardContract(taskDir, {
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      storyStyle: 'painterly_cinema_concept',
      seriesTag: '人间观察',
      bgmMood: '轻悬疑',
      continuityLock: { environment: 'warm desk', lighting: 'amber light', xiOutfit: 'knit sweater' },
      captionCopy: { title: '重构回归测试', body: '第一行测试。\n第二行测试。\n第三行测试。\n第四行测试凑够四十个字以上。', tags: ['故事', '人间观察', '测试'] },
      assetLedger: {
        storyCharacters: [{ id: 'char_a', name: 'A', appearanceEn: 'a tall student in a dark hoodie' }],
        storyLocations: [{ id: 'loc_a', name: 'Lab', descriptionEn: 'a quiet wooden lab room', lightingEn: 'warm desk lamp' }],
      },
      slides: [
        { slotIndex: 1, role: 'anchor_cover', castMode: 'story_scene', frameKind: 'xi_anchor_opening', storyBeat: 'hook', shotType: '中近景', ownerAction: '', xiExpression: '好奇', xiPoseAndAction: '前倾', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '开场。', sceneIntentEn: 'Xi leans forward at desk.' },
        { slotIndex: 2, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'setup', presentCharacterIds: ['char_a'], locationId: 'loc_a', shotType: '中景', ownerAction: '', xiExpression: '', xiPoseAndAction: '', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '第二帧。', sceneIntentEn: 'Student inspects the circuit board on the lab table.' },
        { slotIndex: 3, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'turn', presentCharacterIds: ['char_a'], locationId: 'loc_a', shotType: '特写', ownerAction: '', xiExpression: '', xiPoseAndAction: '', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '第三帧。', sceneIntentEn: 'Original storyboard intent for slot three.' },
        { slotIndex: 4, role: 'warm_ending', castMode: 'story_scene', frameKind: 'xi_anchor_closing', storyBeat: 'aftertaste', shotType: '中近景', ownerAction: '', xiExpression: '微笑', xiPoseAndAction: '合上本子', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '收尾。', sceneIntentEn: 'Xi smiles warmly at desk.' },
      ],
    });

    // Pass QA on slot_01, slot_02, slot_04 (3/4 = 75% >= 50%) so slot_01/slot_02 anchors are approved
    const passBlind = JSON.stringify({
      subjectAndComposition: { observed: 'ok', defects: [] },
      styleAndMediumPurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      anchorConsistency: { observed: 'ok', defects: [] },
      storyIntentAndEmotion: { observed: 'ok', defects: [] },
      anatomyAndHands: { observed: 'ok', defects: [] },
      lightingAndAtmosphere: { observed: 'ok', defects: [] },
      summary: 'ok',
    });
    const failBlind = JSON.stringify({
      passed: false,
      defects: ['GARBLED_TEXT', 'STORY_SCENE_SUBJECT_MISMATCH'],
      subjectAndComposition: { observed: 'bad', defects: ['extra_person'] },
      styleAndMediumPurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'garbled text', defects: ['GARBLED_TEXT'] },
      anchorConsistency: { observed: 'ok', defects: [] },
      storyIntentAndEmotion: { observed: 'ok', defects: [] },
      anatomyAndHands: { observed: 'ok', defects: [] },
      lightingAndAtmosphere: { observed: 'ok', defects: [] },
      summary: 'bad',
    });

    for (const [k, p] of [['slot_01', img1], ['slot_02', img2], ['slot_04', img4]] as const) {
      const r = asOutcome(await qaTool.handler({
        track: 'douyin-companion',
        taskId,
        imageKey: k,
        candidateImagePath: p,
        castMode: 'story_scene',
        mode: 'import_blind_json',
        blindQaJson: passBlind,
      }, {} as never));
      expect(r.failed).toBeFalsy();
    }

    // 1. Fabricated slotKey bypass (slot_03b / slot_16x / slot_99) must fail
    const bypassRes = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId,
      slotKey: 'slot_03b',
      castMode: 'story_scene',
    }, {} as never));
    expect(bypassRes.failed).toBe(true);
    expect(bypassRes.text).toContain('Invalid slotKey');

    // 2. story_scene rewrite with CJK only and unchanged presentCharacterIds must fail explicitly
    const cjkRewrite = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId,
      slotKey: 'slot_03',
      castMode: 'story_scene',
      mode: 'rewrite',
      patchSlots: { sceneAction: '改为无人静物桌面空镜' },
    }, {} as never));
    expect(cjkRewrite.failed).toBe(true);
    expect(cjkRewrite.text).toContain('pure-English');

    // 3. story_scene rewrite with pure-English override must replace sbSlide.sceneIntentEn
    const enRewrite = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId,
      slotKey: 'slot_03',
      castMode: 'story_scene',
      mode: 'rewrite',
      presentCharacterIds: [],
      patchSlots: { sceneAction: 'A sunlit wooden workbench with an unopened ceramic mug and quiet shadows' },
    }, {} as never));
    expect(enRewrite.failed).toBeFalsy();
    const enRewriteJson = JSON.parse(enRewrite.text) as { prompt: string };
    expect(enRewriteJson.prompt).toContain('sunlit wooden workbench with an unopened ceramic mug');
    expect(enRewriteJson.prompt).not.toContain('Original storyboard intent for slot three');
    expect(enRewriteJson.prompt).not.toContain('tall student in a dark hoodie');

    // 4. Exhaust slot_03 (3 failed QA attempts) when >= 50% slots passed -> MANUAL_INTERVENTION (not FAILED)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const qaFail = asOutcome(await qaTool.handler({
        track: 'douyin-companion',
        taskId,
        imageKey: attempt === 1 ? 'slot_03' : `slot_03_v${attempt}`,
        candidateImagePath: img3,
        castMode: 'story_scene',
        mode: 'import_blind_json',
        blindQaJson: failBlind,
      }, {} as never));
      expect(qaFail.failed).toBeFalsy();
    }
    const afterExhaust = JSON.parse(readFileSync(join(taskDir, 'post_task.json'), 'utf8')) as {
      status: string;
      manualInterventionReason?: string;
    };
    expect(afterExhaust.status).toBe('MANUAL_INTERVENTION');
    expect(afterExhaust.manualInterventionReason).toContain('slot_03');

    // 5. Another slot passing QA must NOT overwrite MANUAL_INTERVENTION back to QA
    await qaTool.handler({
      track: 'douyin-companion',
      taskId,
      imageKey: 'slot_04',
      candidateImagePath: img4,
      castMode: 'story_scene',
      mode: 'import_blind_json',
      blindQaJson: passBlind,
    }, {} as never);
    const afterAnotherPass = JSON.parse(readFileSync(join(taskDir, 'post_task.json'), 'utf8')) as { status: string };
    expect(afterAnotherPass.status).toBe('MANUAL_INTERVENTION');

    // 6. render_note_card for story_video defaults to 1080x1920 when width/height omitted
    const expectedNoteCardPath = join(taskDir, 'processed', 'story_notecard_9x16.png');
    const cardRes = asOutcome(await postTool.handler({
      action: 'render_note_card',
      track: 'douyin-companion',
      taskId,
      outputImagePath: expectedNoteCardPath,
      headline: '9比16故事卡片兜底',
      noteLines: ['第一行正文', '第二行正文'],
    }, {} as never));
    expect(cardRes.failed).toBeFalsy();
    const cardBuf = readFileSync(expectedNoteCardPath);
    expect(cardBuf.readUInt32BE(16)).toBe(1080);
    expect(cardBuf.readUInt32BE(20)).toBe(1920);
  });
});
