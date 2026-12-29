import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolOutcome } from 'cortico/core/types.ts';
import {
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  readCreatorConfig,
  resolveDouyinTargetPublishWindow,
} from '../core/worlds/creator/world.ts';
import type { DouyinCliExecFn } from '../core/worlds/creator/douyin-cli-adapter.ts';
import { computeFileSha256 } from '../core/worlds/creator/shared/post-store.ts';
import type { DouyinGrowthTopicBriefs } from '../core/growth/continuous-engine.ts';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'solis-douyin-schedule-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function asOutcome(raw: unknown): ToolOutcome {
  return typeof raw === 'string' ? { text: raw } : (raw as ToolOutcome);
}

const DUMMY_CTX = {} as never;

const SAMPLE_BRIEFS: DouyinGrowthTopicBriefs = {
  candidates: [
    {
      nodeId: 'node-sched-1',
      category: 'creative',
      recommendedPillar: 'human_quirks',
      topic: '博尔赫斯与人类记忆',
      summary: '一个关于人类为什么总想记住所有事的观察。',
      stance: 'curious',
      importance: 0.85,
      sourceName: 'test-fixture',
      createdAt: Date.parse('2026-12-05T08:00:00.000Z'),
      storyPotential: 0.9,
      verticalFitScore: 0.95,
    },
  ],
  cleanAestheticRecipes: [],
  recentPublishedCategories: { aesthetic: 0, anime: 0, life: 0, science: 0, creative: 0, light_tech: 0, meme: 0 },
  softDiversitySuggestion: '',
  reflectionClusters: [],
};

function makeLocalDate(year: number, month: number, day: number, hour: number, minute: number): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function makeWorld(opts?: {
  douyinCliEnabled?: boolean;
  execFileImpl?: DouyinCliExecFn;
  browserPublisher?: ReturnType<typeof vi.fn>;
  configOverrides?: Partial<typeof DEFAULT_CREATOR_CONFIG>;
}) {
  const dir = makeTempDir();
  const ws = join(dir, 'workspace');
  const rt = join(dir, 'runtime');
  const world = new CreatorWorld({
    modelLanguage: () => 'zh',
    readConfig: () => ({
      ...DEFAULT_CREATOR_CONFIG,
      enabled: true,
      douyinAutonomousPublish: true,
      douyinAllowAutoPublishAfterCalibration: true,
      douyinMaxPostsPerDay: 1,
      douyinAccountName: '@曦の人间观察手记',
      douyinCliAccount: 'creator',
      proxyHandlesDomesticDirect: true,
      ...(opts?.configOverrides ?? {}),
    }),
    workspaceDir: ws,
    runtimeDir: rt,
    disableBackgroundTimers: true,
    douyinCliEnabled: () => opts?.douyinCliEnabled === true,
    ...(opts?.execFileImpl ? { douyinCliExecFile: opts.execFileImpl } : {}),
    ...(opts?.browserPublisher ? { douyinBrowserPublisher: opts.browserPublisher } : {}),
    getDouyinGrowthBriefs: () => SAMPLE_BRIEFS,
    resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
  });
  return { dir, world };
}

function stageReadyDouyinVideo(world: CreatorWorld, taskId: string, updatedAt: Date): { videoPath: string } {
  const taskDir = world.store.taskDir('douyin-companion', taskId);
  const srcImgPath = join(taskDir, 'src_01.png');
  const videoPath = join(taskDir, 'final', 'narrated_video.mp4');
  world.store.initTask({
    track: 'douyin-companion',
    taskId,
    targetAccount: '@曦の人间观察手记',
    title: '人类为什么半夜总想重启人生',
    body: '人类一到凌晨两点就开始列明天要改头换面的清单👀\n结果第二天十点才睁眼，\n昨晚的雄心壮志直接过期。\n你们凌晨立过最离谱的 flag 是啥？',
    tags: ['治愈系', '人间清醒', '二次元原创', '人类观察日记'],
  }, null);
  writeFileSync(srcImgPath, Buffer.from('fake-png-content-bytes-123456'));
  const synced = world.store.syncFinalImages('douyin-companion', taskId, [srcImgPath]);
  const liveSha = computeFileSha256(synced.finalImagePaths[0]!)!;
  writeFileSync(videoPath, Buffer.from('fake-mp4-video-bytes-123456'));
  world.store.updateTask('douyin-companion', taskId, {
    finalVideoPath: videoPath,
    publishMediaMode: 'video',
    qaReports: {
      final_01: {
        passed: true,
        schemaVersion: 'v3_7dim',
        failedDimensions: [],
        imageDigest: liveSha,
        dimensions: {},
        summary: 'ok',
        checkedAt: updatedAt.toISOString(),
      } as never,
    },
    status: 'READY',
    updatedAt: updatedAt.toISOString(),
  });
  return { videoPath };
}

describe('Douyin daily publish schedule (Mon-Sat 20:00 / Sun 18:00) & mandatory AI disclosure', () => {
  it('resolves Mon-Sat 20:00 and Sunday 18:00 schedule windows and normalizes config defaults', () => {
    const cfg = readCreatorConfig({});
    expect(cfg.douyinPublishTimeMonSat).toBe('20:00');
    expect(cfg.douyinPublishTimeSun).toBe('18:00');
    expect(cfg.douyinRequireAiDisclosure).toBe(true);

    // 2026-12-05 is Saturday
    const satPrep = resolveDouyinTargetPublishWindow(makeLocalDate(2026, 12, 5, 14, 0), cfg);
    expect(satPrep.isSunday).toBe(false);
    expect(satPrep.targetTimeText).toBe('20:00');
    expect(satPrep.isPrepWindow).toBe(true);
    expect(satPrep.isReleaseWindow).toBe(false);

    const satBefore = resolveDouyinTargetPublishWindow(makeLocalDate(2026, 12, 5, 19, 59), cfg);
    expect(satBefore.isPrepWindow).toBe(false);
    expect(satBefore.isReleaseWindow).toBe(false);

    const satRelease = resolveDouyinTargetPublishWindow(makeLocalDate(2026, 12, 5, 20, 0), cfg);
    expect(satRelease.isReleaseWindow).toBe(true);

    // 2026-12-06 is Sunday
    const sunPrep = resolveDouyinTargetPublishWindow(makeLocalDate(2026, 12, 6, 11, 0), cfg);
    expect(sunPrep.isSunday).toBe(true);
    expect(sunPrep.targetTimeText).toBe('18:00');
    expect(sunPrep.isPrepWindow).toBe(true);
    expect(sunPrep.isReleaseWindow).toBe(false);

    const sunCutoff = resolveDouyinTargetPublishWindow(makeLocalDate(2026, 12, 6, 17, 40), cfg);
    expect(sunCutoff.isPrepWindow).toBe(false);
    expect(sunCutoff.isReleaseWindow).toBe(false);

    const sunRelease = resolveDouyinTargetPublishWindow(makeLocalDate(2026, 12, 6, 18, 0), cfg);
    expect(sunRelease.isReleaseWindow).toBe(true);
  });

  it('starts daytime prep early with v4 READY buffer pool (target=2), holds quietly once buffer is full, and triggers scheduled publish at 20:00 Mon-Sat / 18:00 Sun', () => {
    const { world } = makeWorld();

    // Saturday 10:30 AM: starts new daytime prep with pure v4 workflow (zero v3 prompt leaks)
    const satMorning = makeLocalDate(2026, 12, 5, 10, 30);
    const prepTrigger = world.getAutonomousDouyinStoryTrigger(satMorning, { idleSeconds: 300 });
    expect(prepTrigger?.kind).toBe('new_story_video');
    expect(prepTrigger?.prompt).toContain('20:00');
    expect(prepTrigger?.prompt).toContain('停在 READY');
    expect(prepTrigger?.prompt).toContain('切勿提前调用 creator_publish');
    expect(prepTrigger?.prompt).toContain('内容由AI生成');
    expect(prepTrigger?.prompt).toContain('curate_story_brief');
    expect(prepTrigger?.prompt).toContain('produce_script');
    expect(prepTrigger?.prompt).toContain('produce_storyboard');
    expect(prepTrigger?.prompt).toContain('6–40 帧弹性安全边界');
    expect(prepTrigger?.prompt).toContain('xi_douyin_daily_ref.png');
    expect(prepTrigger?.prompt).not.toContain('draft_script');
    expect(prepTrigger?.prompt).not.toContain('review_script');
    expect(prepTrigger?.prompt).not.toContain('validate_and_save');
    expect(prepTrigger?.prompt).not.toContain('10–14 帧');
    expect(prepTrigger?.prompt).not.toContain('xi_portrait_ref.png');
    expect(prepTrigger?.prompt).not.toContain('hydrate_story_source');

    // With 1 READY video (buffer 1/2), scheduler still triggers a 2nd prep after cooldown
    stageReadyDouyinVideo(world, 'dy_sched_sat', makeLocalDate(2026, 12, 5, 14, 0));
    const secondPrep = world.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 5, 15, 0), { idleSeconds: 600 });
    expect(secondPrep?.kind).toBe('new_story_video');
    expect(secondPrep?.prompt).toContain('1/2');

    // Once 2 READY videos reach the buffer pool (target=2), scheduler holds quietly before 20:00
    stageReadyDouyinVideo(world, 'dy_sched_sat_2', makeLocalDate(2026, 12, 5, 15, 30));
    expect(world.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 5, 16, 30), { idleSeconds: 600 })).toBeNull();
    expect(world.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 5, 19, 59), { idleSeconds: 600 })).toBeNull();
    expect(world.getAutonomousDouyinOpportunity(makeLocalDate(2026, 12, 5, 16, 30))).toBeNull();

    // At 20:00 Saturday: immediately triggers Priority-0 scheduled publish for oldest READY video
    const satRelease = world.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 5, 20, 0), { idleSeconds: 10 });
    expect(satRelease?.kind).toBe('publish_ready_scheduled');
    expect(satRelease?.taskId).toBe('dy_sched_sat');
    expect(satRelease?.prompt).toContain('creator_publish');
    expect(satRelease?.prompt).toContain('20:00');
    expect(satRelease?.prompt).toContain('内容由AI生成');

    // Sunday: holds when buffer is full at 17:59, triggers scheduled publish at 18:00
    const { world: sunWorld } = makeWorld();
    stageReadyDouyinVideo(sunWorld, 'dy_sched_sun', makeLocalDate(2026, 12, 6, 13, 0));
    stageReadyDouyinVideo(sunWorld, 'dy_sched_sun_2', makeLocalDate(2026, 12, 6, 14, 0));
    expect(sunWorld.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 6, 17, 59), { idleSeconds: 600 })).toBeNull();
    const sunRelease = sunWorld.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 6, 18, 0), { idleSeconds: 10 });
    expect(sunRelease?.kind).toBe('publish_ready_scheduled');
    expect(sunRelease?.taskId).toBe('dy_sched_sun');
    expect(sunRelease?.prompt).toContain('18:00');

    // v3 Calibration Mode Safety Gate: default douyinAllowAutoPublishAfterCalibration=false blocks auto-publish even at 20:00
    expect(DEFAULT_CREATOR_CONFIG.douyinAllowAutoPublishAfterCalibration).toBe(false);
    const { world: calWorld } = makeWorld({ configOverrides: { douyinAllowAutoPublishAfterCalibration: false } });
    stageReadyDouyinVideo(calWorld, 'dy_cal_hold', makeLocalDate(2026, 12, 5, 14, 0));
    expect(calWorld.getAutonomousDouyinStoryTrigger(makeLocalDate(2026, 12, 5, 20, 0), { idleSeconds: 10 })).toBeNull();
  });

  it('defaults aiDisclosure=true on douyin-companion (isolated from xhs-coffee) and passes --declaration 内容由AI生成 to sau CLI & aiDisclosure=true to browser fallback', async () => {
    const capturedCalls: Array<{ bin: string; args: readonly string[] }> = [];
    const execMock: DouyinCliExecFn = vi.fn(async (bin, args) => {
      capturedCalls.push({ bin, args });
      return {
        ok: true,
        stdout: JSON.stringify({ postId: 'aweme-ai-decl-1', status: 'PUBLISHED' }),
        stderr: '',
        exitCode: 0,
      };
    });
    const { world } = makeWorld({ douyinCliEnabled: true, execFileImpl: execMock });

    const dyInit = world.store.initTask({ track: 'douyin-companion', taskId: 'dy_ai_default' }, null);
    const xhsInit = world.store.initTask({ track: 'xhs-coffee', taskId: 'xhs_ai_default' }, null);
    expect(dyInit.task.aiDisclosure).toBe(true);
    expect(xhsInit.task.aiDisclosure).toBe(false);

    stageReadyDouyinVideo(world, 'dy_ai_cli_pub', makeLocalDate(2026, 12, 5, 15, 0));
    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const res = asOutcome(await publishTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_ai_cli_pub',
      mediaMode: 'video',
    }, DUMMY_CTX));
    expect(res.failed).toBeFalsy();
    expect(capturedCalls).toHaveLength(1);
    const args = capturedCalls[0]!.args;
    const declIdx = args.indexOf('--declaration');
    expect(declIdx).toBeGreaterThan(-1);
    expect(args[declIdx + 1]).toBe('内容由AI生成');
    expect(args).toContain('--headless');
    expect(world.store.getTask('dy_ai_cli_pub', 'douyin-companion')?.aiDisclosure).toBe(true);

    // Browser fallback path also enforces aiDisclosure=true even if legacy task had aiDisclosure=false
    const browserPub = vi.fn(async (_req: { aiDisclosure?: boolean }) => ({ ok: true, status: 'PUBLISHED' as const, postId: 'aweme-browser-ai-1' }));
    const { world: browserWorld } = makeWorld({ douyinCliEnabled: false, browserPublisher: browserPub });
    stageReadyDouyinVideo(browserWorld, 'dy_ai_browser_pub', makeLocalDate(2026, 12, 5, 15, 0));
    browserWorld.store.updateTask('douyin-companion', 'dy_ai_browser_pub', { aiDisclosure: false });
    const bTool = browserWorld.tools().find((t) => t.name === 'creator_publish')!;
    const bRes = asOutcome(await bTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_ai_browser_pub',
      mediaMode: 'video',
    }, DUMMY_CTX));
    expect(bRes.failed).toBeFalsy();
    expect(browserPub).toHaveBeenCalledTimes(1);
    expect(browserPub.mock.calls[0]?.[0]?.aiDisclosure).toBe(true);
  });
});
