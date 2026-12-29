import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DouyinCliAdapter,
  redactCliSecrets,
  shouldFallbackToBrowser,
  truncateCliOutput,
  type DouyinCliExecFn,
  type DouyinCliPolicy,
} from '../core/worlds/creator/douyin-cli-adapter.ts';
import {
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  readCreatorConfig,
  type CreatorWorldConfig,
} from '../core/worlds/creator/world.ts';
import { computeFileSha256 } from '../core/worlds/creator/post-store.ts';
import type { ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';

const DUMMY_CTX = {} as ToolCallContext;
function asOutcome(res: string | ToolOutcome): ToolOutcome {
  return typeof res === 'string' ? { text: res } : res;
}
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'douyin-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('DouyinCliAdapter unit tests', () => {
  it('redacts cookies, session tokens, bearer headers, and truncates long output', () => {
    const raw = 'cookie=abc123; sessionid=xyz987; Authorization: Bearer secretToken12345; {"ttwid":"topsecret","msToken":"m123"}';
    const redacted = redactCliSecrets(raw);
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('xyz987');
    expect(redacted).not.toContain('secretToken12345');
    expect(redacted).not.toContain('topsecret');
    expect(redacted).not.toContain('m123');
    expect(redacted).toContain('[REDACTED]');

    const longStr = 'a'.repeat(20_000);
    const truncated = truncateCliOutput(longStr);
    expect(truncated.length).toBeLessThanOrEqual(16_384);
    expect(truncated.endsWith('...[truncated]')).toBe(true);
  });

  it('rejects shell metacharacters in custom binary paths', () => {
    const adapter = new DouyinCliAdapter({
      binaries: {
        sau: '/usr/local/bin/sau; rm -rf /',
        douyin: '/usr/local/bin/douyin',
      },
    });
    expect(adapter.binaryFor('sau')).toBe('sau');
    expect(adapter.binaryFor('douyin-cli')).toBe('/usr/local/bin/douyin');
  });

  it('enforces pre-submit-only fallback invariant via shouldFallbackToBrowser', () => {
    expect(shouldFallbackToBrowser('cli_with_browser_fallback', { ok: false, submitted: false })).toBe(true);
    expect(shouldFallbackToBrowser('cli_with_browser_fallback', { ok: false, submitted: true })).toBe(false);
    expect(shouldFallbackToBrowser('cli_with_browser_fallback', { ok: false, submitted: false, stage: 'RISK_CONTROL' })).toBe(false);
    expect(shouldFallbackToBrowser('cli_only', { ok: false, submitted: false })).toBe(false);
    expect(shouldFallbackToBrowser('browser_only', { ok: false, submitted: false })).toBe(false);
    expect(shouldFallbackToBrowser('cli_with_browser_fallback', { ok: true, submitted: true })).toBe(false);
  });

  it('serializes mutating operations via ExclusiveFileLock and returns PRE_SUBMIT on contention', async () => {
    const dir = makeTempDir();
    const imgPath = join(dir, 'slide.png');
    const lockPath = join(dir, 'douyin-cli.lock');
    writeFileSync(imgPath, Buffer.from('fake-png-bytes'));
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'busy-holder' }));

    const neverExec = vi.fn();
    const adapter = new DouyinCliAdapter({ lockFilePath: lockPath, execFileImpl: neverExec });
    const res = await adapter.publish({
      mediaMode: 'images',
      title: 'Test',
      body: 'Body',
      tags: ['tag1'],
      images: [imgPath],
    });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('PRE_SUBMIT');
    expect(res.submitted).toBe(false);
    expect(res.error).toContain('lock busy');
    expect(neverExec).not.toHaveBeenCalled();
  });

  it('doctor reports availability for sau and douyin-cli without throwing', async () => {
    const execMock: DouyinCliExecFn = vi.fn(async (binary) => {
      if (binary === 'sau') {
        return { ok: true, stdout: 'sau 1.2.3\n', stderr: '', exitCode: 0 };
      }
      return { ok: false, stdout: '', stderr: 'spawn douyin ENOENT', exitCode: null, errorCode: 'ENOENT' };
    });
    const adapter = new DouyinCliAdapter({ execFileImpl: execMock });
    const report = await adapter.doctor();
    expect(report.ok).toBe(true);
    expect(report.providers.sau.available).toBe(true);
    expect(report.providers.sau.version).toBe('sau 1.2.3');
    expect(report.providers['douyin-cli'].available).toBe(false);
  });

  it('classifies missing media / ENOENT / auth failure as PRE_SUBMIT (submitted=false) and timeout as POST_SUBMIT_UNKNOWN (submitted=true)', async () => {
    const dir = makeTempDir();
    const imgPath = join(dir, 'slide.png');
    writeFileSync(imgPath, Buffer.from('fake-png-bytes'));

    // Missing file fails before spawning execFile
    const neverExec = vi.fn();
    const a0 = new DouyinCliAdapter({ execFileImpl: neverExec });
    const missingRes = await a0.publish({
      mediaMode: 'images',
      title: 'Test',
      body: 'Body',
      tags: ['tag1'],
      images: [join(dir, 'does-not-exist.png')],
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.submitted).toBe(false);
    expect(missingRes.stage).toBe('PRE_SUBMIT');
    expect(neverExec).not.toHaveBeenCalled();

    // Auth error -> PRE_SUBMIT
    const authFailExec: DouyinCliExecFn = vi.fn(async () => ({
      ok: false,
      stdout: '',
      stderr: 'Error: cookie expired, not logged in',
      exitCode: 1,
    }));
    const a1 = new DouyinCliAdapter({ execFileImpl: authFailExec });
    const authRes = await a1.publish({
      mediaMode: 'images',
      title: 'Test',
      body: 'Body',
      tags: ['tag1'],
      images: [imgPath],
    });
    expect(authRes.ok).toBe(false);
    expect(authRes.submitted).toBe(false);
    expect(authRes.stage).toBe('PRE_SUBMIT');

    // Timeout -> POST_SUBMIT_UNKNOWN
    const timeoutExec: DouyinCliExecFn = vi.fn(async () => ({
      ok: false,
      stdout: 'uploading...',
      stderr: 'Command timed out',
      exitCode: null,
      timedOut: true,
    }));
    const a2 = new DouyinCliAdapter({ execFileImpl: timeoutExec });
    const timeoutRes = await a2.publish({
      mediaMode: 'images',
      title: 'Test',
      body: 'Body',
      tags: ['tag1'],
      images: [imgPath],
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.submitted).toBe(true);
    expect(timeoutRes.stage).toBe('POST_SUBMIT_UNKNOWN');
  });

  it('supports research, comments, analytics, and material download commands', async () => {
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const execMock: DouyinCliExecFn = vi.fn(async (binary, args) => {
      calls.push({ binary, args });
      if (args[0] === 'search') return { ok: true, stdout: JSON.stringify({ items: [{ id: '1', title: 'hot' }] }), stderr: '', exitCode: 0 };
      if (args[0] === 'comments') return { ok: true, stdout: JSON.stringify({ comments: [{ id: 'c1', text: 'nice' }] }), stderr: '', exitCode: 0 };
      if (args[0] === 'video' || args[0] === 'hot') return { ok: true, stdout: JSON.stringify({ views: 1200, likes: 88 }), stderr: '', exitCode: 0 };
      if (args[0] === 'download') return { ok: true, stdout: JSON.stringify({ savedPath: '/tmp/ref.mp4' }), stderr: '', exitCode: 0 };
      return { ok: true, stdout: '{}', stderr: '', exitCode: 0 };
    });

    const adapter = new DouyinCliAdapter({ execFileImpl: execMock });
    const research = await adapter.searchResearch('AI观察', 5);
    expect(research.ok).toBe(true);
    expect(research.data?.items).toHaveLength(1);

    const comments = await adapter.fetchComments('aweme_1', 10);
    expect(comments.ok).toBe(true);
    expect(comments.data?.comments).toHaveLength(1);

    const analytics = await adapter.fetchAnalytics('aweme_1');
    expect(analytics.ok).toBe(true);
    expect(analytics.data?.views).toBe(1200);

    const dl = await adapter.downloadMaterial('aweme_1', '/tmp');
    expect(dl.ok).toBe(true);
    expect(dl.data?.savedPath).toBe('/tmp/ref.mp4');
    expect(calls.every((c) => c.binary === 'douyin')).toBe(true);
  });
});

describe('CreatorWorld Douyin CLI dormancy & publish fallback integration', () => {
  function setupReadyDouyinTask(opts: {
    douyinCliEnabled: boolean;
    policy?: Partial<DouyinCliPolicy>;
    execFileImpl: DouyinCliExecFn;
    browserPublisher: ReturnType<typeof vi.fn>;
  }) {
    const dir = makeTempDir();
    const cfg: CreatorWorldConfig = {
      ...DEFAULT_CREATOR_CONFIG,
      enabled: true,
      douyinAutonomousPublish: true,
      douyinMaxPostsPerDay: 3,
      douyinPostPublishShare: false,
      proxyHandlesDomesticDirect: true,
      douyinCliPolicy: readCreatorConfig({ douyinCliPolicy: opts.policy }).douyinCliPolicy,
    };
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => cfg,
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
      resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
      douyinCliEnabled: () => opts.douyinCliEnabled,
      douyinCliExecFile: opts.execFileImpl,
      douyinBrowserPublisher: opts.browserPublisher,
    });

    const imgPath = join(dir, 'final_01.png');
    writeFileSync(imgPath, Buffer.from('fake-final-png-image-bytes-for-test'));
    world.store.initTask({
      taskId: 'dy-cli-test-1',
      track: 'douyin-companion',
      targetAccount: '@test-account',
      title: '今天观察到人类一个超好笑的小习惯',
      body: '今天又在观察人类了，结果发现大家居然都会这样，我真的笑出声。',
      tags: ['人类观察', 'AI日常'],
    }, null);
    const synced = world.store.syncFinalImages('douyin-companion', 'dy-cli-test-1', [imgPath]);
    const liveSha = computeFileSha256(synced.finalImagePaths[0]!)!;
    world.store.updateTask('douyin-companion', 'dy-cli-test-1', {
      status: 'READY',
      qaReports: {
        final_01: {
          passed: true,
          schemaVersion: 'v3_7dim',
          failedDimensions: [],
          imageDigest: liveSha,
          dimensions: {} as never,
          editInstruction: '',
          recommendTwoStepFallback: false,
          rawSummary: 'passed',
        },
      },
    });
    return { world };
  }

  it('spawns 0 CLI processes when features.douyinCli is false (dormant)', async () => {
    const execMock = vi.fn();
    const browserPub = vi.fn(async () => ({ ok: true as const, status: 'PUBLISHED' as const, postId: 'browser_1' }));
    const { world } = setupReadyDouyinTask({
      douyinCliEnabled: false,
      execFileImpl: execMock,
      browserPublisher: browserPub,
    });

    const statusTool = world.tools().find((t) => t.name === 'creator_status')!;
    const statusRes = asOutcome(await statusTool.handler({ includePreflight: true }, DUMMY_CTX));
    expect(statusRes.failed).toBeFalsy();
    expect(JSON.parse(statusRes.text).douyinCli).toBeUndefined();

    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const pubRes = asOutcome(await publishTool.handler({ track: 'douyin-companion', taskId: 'dy-cli-test-1' }, DUMMY_CTX));
    expect(pubRes.failed).toBeFalsy();
    expect(execMock).not.toHaveBeenCalled();
    expect(browserPub).toHaveBeenCalledTimes(1);
  });

  it('falls back to browser ONLY on pre-submit CLI error under cli_with_browser_fallback', async () => {
    const execMock: DouyinCliExecFn = vi.fn(async () => ({
      ok: false,
      stdout: '',
      stderr: 'spawn sau ENOENT',
      exitCode: null,
      errorCode: 'ENOENT',
    }));
    const browserPub = vi.fn(async () => ({ ok: true as const, status: 'PUBLISHED' as const, postId: 'browser_fallback_1' }));
    const { world } = setupReadyDouyinTask({
      douyinCliEnabled: true,
      policy: { publish: 'cli_with_browser_fallback' },
      execFileImpl: execMock,
      browserPublisher: browserPub,
    });

    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const pubRes = asOutcome(await publishTool.handler({ track: 'douyin-companion', taskId: 'dy-cli-test-1' }, DUMMY_CTX));
    expect(pubRes.failed).toBeFalsy();
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(browserPub).toHaveBeenCalledTimes(1);
    expect(JSON.parse(pubRes.text).channel).toBe('browser_bridge');
  });

  it('BLOCKS browser fallback and marks task UNKNOWN on post-submit CLI timeout/unknown failure', async () => {
    const execMock: DouyinCliExecFn = vi.fn(async () => ({
      ok: false,
      stdout: 'uploading media...',
      stderr: 'ETIMEDOUT',
      exitCode: null,
      timedOut: true,
    }));
    const browserPub = vi.fn(async () => ({ ok: true as const, status: 'PUBLISHED' as const, postId: 'should_never_run' }));
    const { world } = setupReadyDouyinTask({
      douyinCliEnabled: true,
      policy: { publish: 'cli_with_browser_fallback' },
      execFileImpl: execMock,
      browserPublisher: browserPub,
    });

    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const pubRes = asOutcome(await publishTool.handler({ track: 'douyin-companion', taskId: 'dy-cli-test-1' }, DUMMY_CTX));
    expect(pubRes.failed).toBe(true);
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(browserPub).not.toHaveBeenCalled();
    const parsed = JSON.parse(pubRes.text);
    expect(parsed.stage).toBe('POST_SUBMIT_UNKNOWN');
    expect(parsed.submitted).toBe(true);
    expect(world.store.getTask('dy-cli-test-1', 'douyin-companion')?.status).toBe('UNKNOWN');
  });

  it('honors cli_only policy (no browser fallback on pre-submit error, rolls back to READY)', async () => {
    const execMock: DouyinCliExecFn = vi.fn(async () => ({
      ok: false,
      stdout: '',
      stderr: 'not logged in',
      exitCode: 1,
    }));
    const browserPub = vi.fn();
    const { world } = setupReadyDouyinTask({
      douyinCliEnabled: true,
      policy: { publish: 'cli_only' },
      execFileImpl: execMock,
      browserPublisher: browserPub,
    });

    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const pubRes = asOutcome(await publishTool.handler({ track: 'douyin-companion', taskId: 'dy-cli-test-1' }, DUMMY_CTX));
    expect(pubRes.failed).toBe(true);
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(browserPub).not.toHaveBeenCalled();
    expect(world.store.getTask('dy-cli-test-1', 'douyin-companion')?.status).toBe('READY');
  });

  it('trips cookie circuit-breaker and blocks browser fallback on RISK_CONTROL', async () => {
    const execMock: DouyinCliExecFn = vi.fn(async () => ({
      ok: false,
      stdout: '',
      stderr: '触发安全验证：请完成滑块验证码',
      exitCode: 1,
    }));
    const browserPub = vi.fn();
    const { world } = setupReadyDouyinTask({
      douyinCliEnabled: true,
      policy: { publish: 'cli_with_browser_fallback' },
      execFileImpl: execMock,
      browserPublisher: browserPub,
    });

    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const pubRes = asOutcome(await publishTool.handler({ track: 'douyin-companion', taskId: 'dy-cli-test-1' }, DUMMY_CTX));
    expect(pubRes.failed).toBe(true);
    expect(browserPub).not.toHaveBeenCalled();
    expect(JSON.parse(pubRes.text).stage).toBe('RISK_CONTROL');
    expect(world.cookieMonitor.isCircuitOpen('douyin')).toBe(true);
  });

  it('attaches live Douyin CLI analytics in creator_analytics only when features.douyinCli is true', async () => {
    const execMock: DouyinCliExecFn = vi.fn(async () => ({
      ok: true,
      stdout: JSON.stringify({ views: 4321, likes: 321 }),
      stderr: '',
      exitCode: 0,
    }));
    const { world: dormantWorld } = setupReadyDouyinTask({
      douyinCliEnabled: false,
      execFileImpl: execMock,
      browserPublisher: vi.fn(),
    });
    const dormantRes = asOutcome(await dormantWorld.tools().find((t) => t.name === 'creator_analytics')!.handler({ track: 'douyin-companion' }, DUMMY_CTX));
    expect(JSON.parse(dormantRes.text).douyinCliAnalytics).toBeUndefined();
    expect(execMock).not.toHaveBeenCalled();

    const { world: activeWorld } = setupReadyDouyinTask({
      douyinCliEnabled: true,
      execFileImpl: execMock,
      browserPublisher: vi.fn(),
    });
    const activeRes = asOutcome(await activeWorld.tools().find((t) => t.name === 'creator_analytics')!.handler({ track: 'douyin-companion' }, DUMMY_CTX));
    const parsed = JSON.parse(activeRes.text);
    expect(parsed.douyinCliAnalytics?.ok).toBe(true);
    expect(parsed.douyinCliAnalytics?.data?.views).toBe(4321);
    expect(execMock).toHaveBeenCalledTimes(1);
  });

  it('passes douyinCliAccount (not display handle targetAccount) and --headless to sau publish, and treats Chinese cookie-missing as PRE_SUBMIT', async () => {
    const capturedCalls: Array<{ bin: string; args: readonly string[] }> = [];
    const execMock: DouyinCliExecFn = vi.fn(async (bin, args) => {
      capturedCalls.push({ bin, args });
      return {
        ok: true,
        stdout: JSON.stringify({ postId: 'aweme-headless-1', status: 'PUBLISHED' }),
        stderr: '',
        exitCode: 0,
      };
    });
    const { world } = setupReadyDouyinTask({
      douyinCliEnabled: true,
      policy: { publish: 'cli_only' },
      execFileImpl: execMock,
      browserPublisher: vi.fn(),
    });
    world.store.updateTask('douyin-companion', 'dy-cli-test-1', { targetAccount: '@曦の人间观察手记' });
    const origReadConfig = world.opts.readConfig;
    world.opts.readConfig = () => ({ ...origReadConfig(), douyinCliAccount: 'creator' });

    const publishTool = world.tools().find((t) => t.name === 'creator_publish')!;
    const pubRes = asOutcome(await publishTool.handler({ track: 'douyin-companion', taskId: 'dy-cli-test-1' }, DUMMY_CTX));
    expect(pubRes.failed).toBeFalsy();
    expect(capturedCalls).toHaveLength(1);
    const args = capturedCalls[0]!.args;
    const accIdx = args.indexOf('--account');
    expect(accIdx).toBeGreaterThan(-1);
    expect(args[accIdx + 1]).toBe('creator');
    expect(args).not.toContain('@曦の人间观察手记');
    expect(args).toContain('--headless');

    const dir = makeTempDir();
    const imgPath = join(dir, 'slide.png');
    writeFileSync(imgPath, Buffer.from('fake-png-bytes'));
    const cnCookieFail = new DouyinCliAdapter({
      defaultAccount: 'creator',
      execFileImpl: vi.fn(async () => ({
        ok: false,
        stdout: '[-] cookie文件不存在或已失效，需要重新登录',
        stderr: '',
        exitCode: 1,
      })),
    });
    const failRes = await cnCookieFail.publish({
      mediaMode: 'images',
      title: 'Test',
      body: 'Body',
      tags: ['读书'],
      images: [imgPath],
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.stage).toBe('PRE_SUBMIT');
    expect(failRes.submitted).toBe(false);
  });
});
