import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDouyinGrowthTopicBriefs,
  hydrateStorySourcePack,
  isBlockedDouyinSourceUrl,
  isNonStoryGenreTopic,
} from '../core/growth/douyin-topic-bridge.ts';
import { InterestGraphStore } from '../core/growth/interest-graph.ts';
import { OperationExperienceLog } from '../core/growth/operation-experience.ts';
import { CreatorPostStore } from '../core/worlds/creator/shared/post-store.ts';
import {
  curateStoryBrief,
  loadCuratedStoryBrief,
  saveCuratedStoryBrief,
} from '../core/worlds/creator/tracks/douyin/editorial-curator.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';

const tempRoots: string[] = [];

function makeTempDir(prefix = 'coopanion-v4-p1-'): string {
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

describe('v4 Phase 1: Topic Bridge Filters 4-5, Experience Hygiene & Editorial Curator Sidecar', () => {
  it('Filter 4 hard-blocks encyclopedia, policy, weekly aggregator, GitHub release/docs, and API doc URLs without mutating InterestGraphStore', async () => {
    const mkUrl = (host: string, path: string) => `https://${host}${path}`;
    const blockedUrls = [
      mkUrl('zh.wikipedia.org', '/wiki/Zeigarnik_effect'),
      mkUrl('en.wikipedia.org', '/wiki/Zeigarnik_effect'),
      mkUrl('baike.baidu.com', '/item/Zeigarnik'),
      mkUrl('www.qstheory.cn', '/article/12345.htm'),
      mkUrl('www.ruanyifeng.com', '/blog/2026/11/weekly-issue-380.html'),
      mkUrl('github.com', '/example-org/framework/releases/tag/v16.1.0'),
      mkUrl('github.com', '/example-org/sdk-node/blob/main/README.md'),
      mkUrl('docs.example-cloud.test', '/en/api/messages'),
      mkUrl('developer.mozilla.org', '/zh-CN/docs/Web/API/Fetch_API'),
    ];
    for (const url of blockedUrls) {
      expect(isBlockedDouyinSourceUrl(url).blocked, `expected blocked: ${url}`).toBe(true);
    }

    const allowedUrls = [
      mkUrl('www.gcores.com', '/articles/189999'),
      mkUrl('www.toodaylab.com', '/83210'),
      mkUrl('sspai.com', '/post/94120'),
    ];
    for (const url of allowedUrls) {
      expect(isBlockedDouyinSourceUrl(url).blocked, `expected allowed: ${url}`).toBe(false);
    }

    const dir = makeTempDir();
    const graph = new InterestGraphStore(join(dir, 'graph.sqlite'));
    graph.registerSource({ sourceId: 'mixed', name: 'Mixed', tier: 'tier1_curated', sourceType: 'rss', endpoint: mkUrl('gcores.test', '/rss') });

    const wikiNode = graph.upsertInterestNode({
      topic: '蔡格尼克效应词条释义',
      category: 'life',
      summary: '为什么人类总记着没做完的事，心理学家在餐厅发现服务员结账后立刻忘单。',
      importance: 0.9,
      sourceId: 'mixed',
      sourceUrl: mkUrl('zh.wikipedia.org', '/wiki/Zeigarnik_effect'),
    }).node;
    const ruanyifengNode = graph.upsertInterestNode({
      topic: '科技爱好者周刊第380期',
      category: 'light_tech',
      summary: '本周有趣的人类行为观察与实用小故事。',
      importance: 0.9,
      sourceId: 'mixed',
      sourceUrl: mkUrl('www.ruanyifeng.com', '/blog/2026/11/weekly-issue-380.html'),
    }).node;
    const githubRelNode = graph.upsertInterestNode({
      topic: '开源语音工具更新',
      category: 'light_tech',
      summary: '修复了十几个崩溃问题并新增命令行参数。',
      importance: 0.9,
      sourceId: 'mixed',
      sourceUrl: mkUrl('github.com', '/org/repo/releases/tag/v2.4.0'),
    }).node;
    const cleanNode = graph.upsertInterestNode({
      topic: '深夜便利店饭团为什么总在凌晨被抢光',
      category: 'life',
      summary: '店员记录下凌晨三点还在买饭团的打工人怪癖，反差细节让人破防。',
      importance: 0.85,
      sourceId: 'mixed',
      sourceUrl: mkUrl('www.toodaylab.com', '/83210'),
    }).node;

    const briefs = buildDouyinGrowthTopicBriefs(graph, { limit: 10 });
    expect(briefs.candidates.map((c) => c.nodeId)).toEqual([cleanNode.id]);

    expect(graph.getNode(wikiNode.id)?.valid_until).toBeNull();
    expect(graph.getNode(ruanyifengNode.id)?.valid_until).toBeNull();
    expect(graph.getNode(githubRelNode.id)?.valid_until).toBeNull();

    const hydrated = await hydrateStorySourcePack(graph, [wikiNode.id, githubRelNode.id]);
    expect(hydrated.ok).toBe(false);
    expect(hydrated.items).toHaveLength(0);
    expect(hydrated.skippedNodeIds.map((s) => s.reason).join(' ')).toContain('blocked_source_url');

    graph.close();
  });

  it('Filter 5 hard-rejects multi-aspect game/hardware reviews, product announcements, tool roundups, changelogs, hard science, and abstract essays', async () => {
    const rejectedCases: Array<[string, string]> = [
      ['《生化危机9》全面评测：画面音效关卡优缺点汇总', '多维评测通关时长与性能实测，值得买吗？'],
      ['RTX 6090 显卡评测与参数对比', '跑分实测对比上一代规格与起售价。'],
      ['盘点 10 款年度神器推荐与免费工具合集', '必看清单涵盖效率插件推荐与开源项目推荐。'],
      ['Next.js v16.2.0 Release Notes 更新日志', '版本号升级与配置教程和安装步骤说明。'],
      ['南极冰下中微子探测与暗物质粒子物理进展', '宇宙学论文综述与最新天文观测报告。'],
      ['关于大模型未来的圆桌对谈与播客纪要', '两位嘉宾的思想漫谈与方法论架构综述。'],
      ['某品牌新款折叠屏手机正式发布，售价公布', '发布会汇总全新发布机身参数与配置对比。'],
    ];
    for (const [topic, summary] of rejectedCases) {
      expect(isNonStoryGenreTopic(topic, summary).rejected, `expected rejected: ${topic}`).toBe(true);
    }

    const storyTopic = '玩家在《曼德鸭效应》里拿塑料普通话把AI语音裁判逼疯';
    const storySummary = '本来照着词念就能开魔法门，结果玩家故意用方言谐音测试，把大反派当场变成黄鸭子。';
    expect(isNonStoryGenreTopic(storyTopic, storySummary).rejected).toBe(false);

    const dir = makeTempDir();
    const graph = new InterestGraphStore(join(dir, 'graph-f5.sqlite'));
    graph.registerSource({ sourceId: 'gcores', name: '机核网', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://gcores.test/rss' });

    const reviewNode = graph.upsertInterestNode({
      topic: '《黑神话》多维评测与优缺点汇总：值得买吗',
      category: 'creative',
      summary: '从画面、打击感、剧情三个维度做游戏评测和性能实测。',
      importance: 0.95,
      sourceId: 'gcores',
      sourceUrl: 'https://gcores.test/articles/10001',
    }).node;
    const listicleNode = graph.upsertInterestNode({
      topic: '盘点 8 款打工人效率神器与工具合集',
      category: 'light_tech',
      summary: '年度榜单推荐 8 个免费网站合集与插件推荐。',
      importance: 0.95,
      sourceId: 'gcores',
      sourceUrl: 'https://gcores.test/articles/10002',
    }).node;
    const goodStoryNode = graph.upsertInterestNode({
      topic: storyTopic,
      category: 'anime',
      summary: storySummary,
      importance: 0.85,
      sourceId: 'gcores',
      sourceUrl: 'https://gcores.test/articles/10003',
    }).node;

    const briefs = buildDouyinGrowthTopicBriefs(graph, { limit: 10 });
    expect(briefs.candidates.map((c) => c.nodeId)).toEqual([goodStoryNode.id]);

    const hydrated = await hydrateStorySourcePack(graph, [reviewNode.id, listicleNode.id]);
    expect(hydrated.ok).toBe(false);
    expect(hydrated.skippedNodeIds.every((s) => s.reason.startsWith('non_story_genre:'))).toBe(true);

    graph.close();
  });

  it('filters douyin_browse_comment and single-action interaction receipts out of CreatorPostStore.initTask experienceLessonsUsed', () => {
    const dir = makeTempDir();
    const expLog = new OperationExperienceLog(join(dir, 'operation-experiences.jsonl'));

    expLog.record({
      category: 'douyin_browse_comment',
      provider: 'douyin',
      summary: '刷到美食视频并评论',
      lesson: '已在抖音视频下评论：看起来好好吃！',
      outcome: 'verified',
    });
    expLog.record({
      category: 'douyin_comment_reply',
      provider: 'douyin',
      summary: '回复粉丝评论',
      lesson: '已回复评论：谢谢喜欢呀！',
      outcome: 'verified',
    });
    expLog.record({
      category: 'douyin_publish',
      provider: 'douyin',
      summary: '单次上传回执',
      lesson: '已在抖音创作者后台上传视频草稿。',
      outcome: 'verified',
    });
    expLog.record({
      category: 'douyin_review',
      provider: 'douyin',
      summary: '24h 复盘方法论',
      lesson: '前3秒直接甩结果反差、把单主线冲突拍透，完播率显著高于多款盘点。',
      outcome: 'verified',
    });
    expLog.record({
      category: 'douyin_craft_study',
      provider: 'douyin',
      summary: '拆片拉片方法论',
      lesson: '开场与收尾用曦日常出镜锚定人设，中段切回故事世界插画更有沉浸感。',
      outcome: 'verified',
    });

    const store = new CreatorPostStore(join(dir, 'ws'));
    const init = store.initTask({
      taskId: 'dy_exp_hygiene_01',
      track: 'douyin-companion',
      topic: '人类观察日记故事反差',
    }, expLog);

    const used = init.task.experienceLessonsUsed ?? [];
    expect(used.length).toBe(2);
    expect(used.join('\n')).not.toContain('douyin_browse_comment');
    expect(used.join('\n')).not.toContain('douyin_comment_reply');
    expect(used.join('\n')).not.toContain('已在抖音');
    expect(used.join('\n')).toContain('前3秒直接甩结果反差');
    expect(used.join('\n')).toContain('开场与收尾用曦日常出镜锚定人设');
  });

  it('Editorial Curator Sidecar rejects multi-topic collage / review dumps with NO_STORY_WORTHY_CANDIDATE and distills clean single-thread story_brief.json', async () => {
    let llmCalls = 0;
    const collageRes = await curateStoryBrief({
      candidates: [{
        nodeId: 'n_collage',
        topic: '本周还有一款独立游戏和多款工具合集',
        summary: '先把三款不同类型的小游戏拼在一起介绍。',
        sourceUrl: 'https://gcores.test/articles/99901',
      }],
      endpoint: { baseUrl: 'https://mock-curator.local/v1', model: 'curator-model' },
      fetchImpl: (async () => {
        llmCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
    expect(collageRes.ok).toBe(false);
    expect(collageRes.verdict).toBe('NO_STORY_WORTHY_CANDIDATE');
    expect(llmCalls).toBe(0);

    const sidecarReject = await curateStoryBrief({
      candidates: [{
        nodeId: 'n_review_disguised',
        topic: '某款复古掌机的屏幕与续航体验聊一聊',
        summary: '拆开聊聊屏幕色彩、按键手感和电池容量，没有故事冲突。',
        sourceUrl: 'https://toodaylab.test/90001',
      }],
      endpoint: { baseUrl: 'https://mock-curator.local/v1', model: 'curator-model' },
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: 'APPROVED',
              gate: {
                hasSingleClearStory: false,
                notReviewOrEncyclopedia: false,
                hasVisualNarrativeArc: false,
                fitsXiVoice: true,
              },
              reasons: ['本质是硬件多维体验评测，无单主线故事冲突'],
            }),
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });
    expect(sidecarReject.ok).toBe(false);
    expect(sidecarReject.verdict).toBe('NO_STORY_WORTHY_CANDIDATE');
    if (!sidecarReject.ok) {
      expect(sidecarReject.gate.hasSingleClearStory).toBe(false);
      expect(sidecarReject.reasons.some((r) => r.includes('硬件多维体验评测'))).toBe(true);
    }

    const dir = makeTempDir('coopanion-curator-e2e-');
    const ws = join(dir, 'workspace');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      getVisionEndpoint: () => ({ baseUrl: 'https://mock-curator.local/v1', model: 'curator-model' }),
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: 'APPROVED',
              completenessAudit: {
                sourceSeemsComplete: true,
                missingEndingOrPaywalled: false,
                needsGuessingToFinish: false,
              },
              gate: {
                hasSingleClearStory: true,
                notReviewOrEncyclopedia: true,
                hasVisualNarrativeArc: true,
                fitsXiVoice: true,
                hasCompleteSourceStory: true,
                hasClearCausalMechanism: true,
              },
              brief: {
                coreStoryOneLine: '玩家在《曼德鸭效应》里拿塑料普通话把AI语音裁判逼疯，反派变回黄鸭子',
                threeSecondHookSeed: '我围观人类玩《曼德鸭效应》差点笑到短路，全在比谁把语音识别逼疯。',
                protagonistAndConflict: '故意飙方言的玩家 vs 死板听写咒语的AI语音裁判',
                causalMechanism: '语音识别模型只按标准普通话音素匹配咒语词典，方言谐音意外撞中隐藏彩蛋词条触发变鸭脚本。',
                fourBeatArc: {
                  setup: '《曼德鸭效应》原本要求玩家用标准普通话念咒语开门',
                  development: '玩家偏故意掺进方言和离谱断句逗AI裁判',
                  turn: 'AI语音裁判当场误判成隐藏咒语，把大反派直接变回黄鸭子',
                  resolution: '全网玩家连夜出方言绕口令，把奇幻冒险玩成整蛊现场',
                },
                allowedFacts: [
                  '《曼德鸭效应》主打用麦克风念出咒语触发法术',
                  '玩家实测塑料普通话和方言谐音会触发AI误识别',
                  '误识别把原本严肃的大反派变回了黄鸭子',
                  '社区玩家随后自发整理了各地口音绕口令挑战榜单',
                  '原本严肃的Boss战因此变成全网整蛊名场面',
                  '开发者后来干脆把部分高人气方言误触彩蛋保留在了正式版里',
                ],
                keySceneMoments: [
                  '玩家对着发光麦克风憋笑飙方言，屏幕上语音波形疯狂乱跳',
                  '严肃黑袍大反派头顶冒出问号，嘭的一声变成呆萌大黄鸭',
                  '直播间弹幕刷满方言咒语攻略，AI裁判图标冒烟宕机',
                  '方言绕口令榜单在社区首页刷屏，各国玩家争相挑战语音底线',
                  '夕阳下大黄鸭漂在城堡水池里，玩家对着屏幕笑到拍桌',
                ],
                forbiddenTangents: [
                  '不要顺带评测游戏帧率画质',
                  '不要横向扯到其他语音游戏',
                ],
                originMeta: {
                  era: 'modern',
                  region: 'china',
                  sourceLanguage: 'zh',
                },
                narratorPerspectiveNote: '以住在电脑里的 AI 少女「曦」围观同行语音模型被人类方言整崩溃的俏皮口吻讲述。',
                pillar: 'ai_vs_human',
              },
            }),
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });

    const sbTool = world.tools().find((t) => t.name === 'creator_storyboard')!;
    const taskId = 'dy_curator_e2e_01';

    const xhsBlocked = asOutcome(await sbTool.handler({
      action: 'curate_story_brief',
      track: 'xhs-coffee',
      taskId: 'xhs_01',
      candidateTopic: '咖啡手冲',
    }, {} as never));
    expect(xhsBlocked.failed).toBe(true);
    expect(xhsBlocked.text).toContain('xhs-coffee');

    const blockedWithoutBrief = asOutcome(await sbTool.handler({
      action: 'draft_script',
      track: 'douyin-companion',
      taskId,
      requireStoryBrief: true,
      scriptJson: '{}',
    }, {} as never));
    expect(blockedWithoutBrief.failed).toBe(true);
    expect(blockedWithoutBrief.text).toContain('story_brief.json not found');

    const curatedOutcome = asOutcome(await sbTool.handler({
      action: 'curate_story_brief',
      track: 'douyin-companion',
      taskId,
      candidateTopic: '玩家在《曼德鸭效应》里拿塑料普通话把AI语音裁判逼疯',
      candidateSummary: '本来照着词念就能开门，结果玩家故意用方言谐音逗AI裁判，把反派变成黄鸭子。',
      candidateSourceUrl: 'https://gcores.test/articles/189999',
    }, {} as never));
    expect(curatedOutcome.failed, curatedOutcome.text).toBeFalsy();
    const curatedJson = JSON.parse(curatedOutcome.text) as {
      ok: boolean;
      verdict: string;
      briefPath?: string;
      nextStepHint?: string;
      brief?: { allowedFacts: string[]; keySceneMoments: string[]; forbiddenTangents: string[]; fourBeatArc: { turn: string } };
    };
    expect(curatedJson.ok).toBe(true);
    expect(curatedJson.verdict).toBe('APPROVED');
    expect(curatedJson.briefPath && existsSync(curatedJson.briefPath)).toBe(true);
    expect(curatedJson.brief?.allowedFacts).toHaveLength(6);
    expect(curatedJson.brief?.keySceneMoments).toHaveLength(5);
    expect(curatedJson.brief?.fourBeatArc.turn).toContain('黄鸭子');
    expect(curatedJson.nextStepHint).toContain('produce_script');

    const loaded = loadCuratedStoryBrief(join(ws, 'creator-ops', 'douyin-companion', 'posts', taskId));
    expect(loaded?.coreStoryOneLine).toContain('《曼德鸭效应》');

    const scratchDir = makeTempDir('brief-rt-');
    const savedPath = saveCuratedStoryBrief(scratchDir, loaded!);
    expect(existsSync(savedPath)).toBe(true);
    expect(loadCuratedStoryBrief(scratchDir)?.pillar).toBe('ai_vs_human');

    const violatingBeats = [
      { step: 1, connector: 'hook', sceneAction: '开场看《曼德鸭效应》', spokenBeat: '我围观人类玩《曼德鸭效应》差点笑到短路，全在比谁把语音识别逼疯。' },
      { step: 2, connector: 'but', sceneAction: '顺带评测游戏帧率画质', spokenBeat: '本来照着词念就能开门，但我先顺带评测游戏帧率画质，再看玩家拿方言逗AI裁判。' },
      { step: 3, connector: 'therefore', sceneAction: '语音识别误判', spokenBeat: '结果语音识别当场冒烟，把方言谐音认成隐藏咒语，硬把大反派变回黄鸭子。' },
      { step: 4, connector: 'payoff', sceneAction: '曦记日记互动', spokenBeat: '全网玩家连夜出方言绕口令，把奇幻冒险玩成整蛊现场，你玩游戏会先找bug吗？' },
    ];
    const tangentBlocked = asOutcome(await sbTool.handler({
      action: 'draft_script',
      track: 'douyin-companion',
      taskId,
      requireStoryBrief: true,
      scriptJson: JSON.stringify({
        pillar: 'ai_vs_human',
        logline: '玩家在《曼德鸭效应》里用方言把AI语音裁判逼疯',
        namedEntities: ['《曼德鸭效应》'],
        sourceFactAnchors: ['《曼德鸭效应》用麦克风念咒语', '方言谐音把反派变回黄鸭子'],
        openLoops: [{ question: '语音识别怎么被逼疯的？', plantedAtStep: 1, payoffAtStep: 3 }],
        beatChain: violatingBeats,
        spokenScript: violatingBeats.map((b) => b.spokenBeat).join(''),
      }),
    }, {} as never));
    expect(tangentBlocked.failed).toBe(true);
    expect(tangentBlocked.text).toContain('禁止跑偏支线');
  });

  it('Phase 0 tightening: xiDouyinDailyRef is resolved strictly for story_scene and never leaks into xhs-coffee owner_and_xi', async () => {
    const dir = makeTempDir('coopanion-p0-tight-');
    const ws = join(dir, 'workspace');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    const ownerDir = join(ws, 'creator-ops', 'assets', 'characters', 'owner');
    mkdirSync(xiDir, { recursive: true });
    mkdirSync(ownerDir, { recursive: true });
    writeFileSync(join(xiDir, 'xi_douyin_daily_ref.png'), 'stub');
    writeFileSync(join(xiDir, 'xi_head_details_expressions.png'), 'stub');
    writeFileSync(join(xiDir, 'xi_casual_body_ref.png'), 'stub');
    writeFileSync(join(ownerDir, 'owner_basebody_turnaround.png'), 'stub');
    writeFileSync(join(ownerDir, 'owner_head_hands_details.png'), 'stub');

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });
    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;

    const xhsRes = asOutcome(await promptTool.handler({
      track: 'xhs-coffee',
      castMode: 'owner_and_xi',
      sceneAction: 'Pouring a morning V60 coffee at the sunlit bar counter',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'Holding a small ceramic cup smiling beside the counter',
    }, {} as never));
    expect(xhsRes.failed, xhsRes.text).toBeFalsy();
    expect(xhsRes.text).not.toContain('xi_douyin_daily_ref');

    const dyRes = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      castMode: 'story_scene',
      sceneAction: 'Opening anchor desk observation intro',
      xiAction: 'Leaning toward camera with a playful smirk',
    }, {} as never));
    expect(dyRes.failed, dyRes.text).toBeFalsy();
    expect(dyRes.text).toContain('xi_douyin_daily_ref.png');
  });
});
