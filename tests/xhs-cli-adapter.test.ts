/**
 * Offline unit & integration tests for XhsCliAdapter and CreatorWorld XHS CLI routing.
 * Strictly zero network requests and zero real platform writes.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import {
  DEFAULT_XHS_CLI_POLICY,
  XhsCliAdapter,
  normalizeXhsCliPolicy,
  redactCliSecrets,
  shouldFallbackXhsToMcp,
  type XhsCliExecFn,
  type XhsCliExecOutcome,
} from '../core/worlds/creator/tracks/xhs/xhs-cli-adapter.ts';
import {
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
} from '../core/worlds/creator/world.ts';
import {
  computeFileSha256,
  computePostContentHash,
} from '../core/worlds/creator/post-store.ts';

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const dummyCtx = {
  role: 'main',
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
} as unknown as ToolCallContext;

function makeOkOutcome(stdout: string, stderr = ''): XhsCliExecOutcome {
  return { ok: true, exitCode: 0, stdout, stderr, timedOut: false };
}

function makeFailOutcome(opts: { exitCode?: number; stdout?: string; stderr?: string; errorCode?: string; errorMessage?: string; timedOut?: boolean }): XhsCliExecOutcome {
  return {
    ok: false,
    exitCode: opts.exitCode ?? 1,
    stdout: opts.stdout ?? '',
    stderr: opts.stderr ?? '',
    timedOut: opts.timedOut ?? false,
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
  };
}

function prepareReadyXhsTask(world: CreatorWorld, dir: string, taskId: string): { taskDir: string; imagePath: string; contentHash: string } {
  const imgPath = join(dir, 'sample_coffee.png');
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(128, 0x42),
  ]);
  writeFileSync(imgPath, pngBytes);

  world.store.initTask({
    taskId,
    track: 'xhs-coffee',
    targetAccount: '曦的手冲日常',
    topic: '耶加雪菲手冲',
    title: '晨间V60耶加雪菲手冲记录',
    body: '我在桌边看着他今天用V60滤杯冲了一杯水洗耶加雪菲，92度水温三段式注水，柑橘和茉莉花香很干净，尾韵带一点清甜。',
    tags: ['手冲咖啡', '耶加雪菲', 'V60手冲', '手冲咖啡教程', '精品咖啡', '居家手冲'],
  }, null);
  const synced = world.store.syncFinalImages('xhs-coffee', taskId, [imgPath]);
  const finalImg = synced.finalImagePaths[0]!;
  const digest = computeFileSha256(finalImg)!;
  const passDim = { pass: true, score: 95, note: 'ok' };
  const qaPass = {
    schemaVersion: 'v3_7dim' as const,
    passed: true,
    failedDimensions: [],
    dimensions: {
      anatomyAndHands: passDim,
      physicsAndSceneLogic: passDim,
      spatialBlending: passDim,
      assetFidelity: passDim,
      xiStylePurity: passDim,
      textAndArtifacts: passDim,
      xiExpressionAndIntent: passDim,
    },
    editInstruction: '',
    recommendTwoStepFallback: false,
    imageDigest: digest,
    channel: 'manual_blind_json' as const,
    rawSummary: 'pass',
  };
  const updated = world.store.updateTask('xhs-coffee', taskId, {
    qaReports: { final_01: qaPass },
    status: 'READY',
  });
  return {
    taskDir: world.store.taskDir('xhs-coffee', taskId),
    imagePath: finalImg,
    contentHash: computePostContentHash(updated),
  };
}

describe('XhsCliAdapter unit tests', () => {
  it('normalizes policy defaults and validates overrides', () => {
    expect(normalizeXhsCliPolicy(undefined)).toEqual(DEFAULT_XHS_CLI_POLICY);
    expect(normalizeXhsCliPolicy({
      publish: 'cli_only',
      engage: 'mcp_only',
      research: 'invalid_mode',
    })).toEqual({
      publish: 'cli_only',
      engage: 'mcp_only',
      research: 'cli_with_mcp_fallback',
    });
  });

  it('redacts sensitive output tokens', () => {
    const sample = 'a1=18f90000000000000000; token=abcdef1234567890';
    const safe = redactCliSecrets(sample);
    expect(safe).not.toContain('18f90000000000000000');
    expect(safe).toContain('[REDACTED]');
  });

  it('enforces pre-submit-only fallback invariant via shouldFallbackXhsToMcp', () => {
    expect(shouldFallbackXhsToMcp('cli_with_mcp_fallback', {
      ok: false, stage: 'PRE_SUBMIT', submitted: false,
    })).toBe(true);

    expect(shouldFallbackXhsToMcp('cli_with_mcp_fallback', {
      ok: false, stage: 'POST_SUBMIT_UNKNOWN', submitted: true,
    })).toBe(false);

    expect(shouldFallbackXhsToMcp('cli_with_mcp_fallback', {
      ok: false, stage: 'RISK_CONTROL', submitted: false,
    })).toBe(false);

    expect(shouldFallbackXhsToMcp('cli_only', {
      ok: false, stage: 'PRE_SUBMIT', submitted: false,
    })).toBe(false);
    expect(shouldFallbackXhsToMcp('mcp_only', {
      ok: false, stage: 'PRE_SUBMIT', submitted: false,
    })).toBe(false);
  });

  it('invokes sau xiaohongshu with --headless and explicit account on publish', async () => {
    const dir = makeTmpDir('xhs-cli-pub-');
    const img1 = join(dir, 'img1.png');
    const img2 = join(dir, 'img2.png');
    writeFileSync(img1, Buffer.alloc(64, 1));
    writeFileSync(img2, Buffer.alloc(64, 2));
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const execMock: XhsCliExecFn = async (bin, args) => {
      calls.push({ bin, args });
      return makeOkOutcome(JSON.stringify({ note_id: 'note_6688', url: 'https://example.invalid/note/6688' }));
    };

    const adapter = new XhsCliAdapter({
      binaries: { sau: '/usr/local/bin/sau', xhs: '/usr/local/bin/xhs' },
      defaultAccount: 'xhs_coffee_main',
      lockFilePath: join(dir, 'xhs-cli.lock'),
      execFileImpl: execMock,
    });

    const res = await adapter.publish({
      mediaMode: 'images',
      title: '手冲耶加雪菲',
      body: '三段式注水记录',
      tags: ['手冲咖啡', '耶加雪菲'],
      images: [img1, img2],
      scheduledAt: '2026-12-06 19:30',
    });

    expect(res.ok).toBe(true);
    expect(res.stage).toBe('COMPLETED');
    expect(res.submitted).toBe(true);
    expect(res.data?.noteId).toBe('note_6688');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bin).toBe('/usr/local/bin/sau');
    expect(calls[0]!.args).toContain('xiaohongshu');
    expect(calls[0]!.args).toContain('--headless');
    expect(calls[0]!.args).toContain('--account');
    expect(calls[0]!.args).toContain('xhs_coffee_main');
    expect(calls[0]!.args).toContain('--schedule');
  });

  it('classifies timeout after submit as POST_SUBMIT_UNKNOWN and risk block as RISK_CONTROL', async () => {
    const dir = makeTmpDir('xhs-cli-stages-');
    const img1 = join(dir, 'img1.png');
    writeFileSync(img1, Buffer.alloc(64, 1));
    const adapterTimeout = new XhsCliAdapter({
      lockFilePath: join(dir, 'lock1.lock'),
      execFileImpl: async () => makeFailOutcome({ timedOut: true, errorMessage: 'timed out after clicking publish' }),
    });
    const resTimeout = await adapterTimeout.publish({
      mediaMode: 'images',
      title: '测试标题',
      body: '测试正文',
      tags: ['手冲咖啡'],
      images: [img1],
    });
    expect(resTimeout.ok).toBe(false);
    expect(resTimeout.stage).toBe('POST_SUBMIT_UNKNOWN');
    expect(resTimeout.submitted).toBe(true);

    const adapterRisk = new XhsCliAdapter({
      lockFilePath: join(dir, 'lock2.lock'),
      execFileImpl: async () => makeFailOutcome({ stderr: '触发风控拦截，请人工处理' }),
    });
    const resRisk = await adapterRisk.publish({
      mediaMode: 'images',
      title: '测试标题',
      body: '测试正文',
      tags: ['手冲咖啡'],
      images: [img1],
    });
    expect(resRisk.ok).toBe(false);
    expect(resRisk.stage).toBe('RISK_CONTROL');
  });

  it('degrades gracefully when local topic probe script is absent', async () => {
    const dir = makeTmpDir('xhs-cli-probe-');
    const adapter = new XhsCliAdapter({
      binaries: { sau: '/nonexistent/sau' },
      lockFilePath: join(dir, 'xhs-cli.lock'),
      execFileImpl: async () => makeOkOutcome('{}'),
    });
    const res = await adapter.queryTopicVolumes(['手冲咖啡']);
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('PRE_SUBMIT');
    expect(res.submitted).toBe(false);
  });

  it('routes ops calls (searchNotes / getNoteDetail / fetchComments / replyComment) via xhs-cli', async () => {
    const dir = makeTmpDir('xhs-cli-ops-');
    const seenArgs: (readonly string[])[] = [];
    const adapter = new XhsCliAdapter({
      binaries: { xhs: '/usr/local/bin/xhs' },
      lockFilePath: join(dir, 'xhs-cli.lock'),
      execFileImpl: async (_bin, args) => {
        seenArgs.push(args);
        if (args[0] === 'search') return makeOkOutcome(JSON.stringify({ items: [{ id: 'f1', title: '手冲咖啡' }] }));
        if (args[0] === 'read') return makeOkOutcome(JSON.stringify({ id: 'f1', desc: '水洗耶加雪菲' }));
        if (args[0] === 'comments' && args[1] === 'reply') return makeOkOutcome(JSON.stringify({ reply_id: 'r1' }));
        if (args[0] === 'comments') return makeOkOutcome(JSON.stringify({ comments: [{ id: 'c1', text: '好喝' }] }));
        return makeOkOutcome(JSON.stringify({ ok: true }));
      },
    });

    const search = await adapter.searchNotes('手冲咖啡', 5);
    expect(search.ok).toBe(true);
    expect(search.data?.feeds).toHaveLength(1);

    const detail = await adapter.getNoteDetail('f1', 'tok_123');
    expect(detail.ok).toBe(true);
    expect(detail.data?.id).toBe('f1');

    const comments = await adapter.fetchComments('f1', 10);
    expect(comments.ok).toBe(true);
    expect(comments.data?.comments).toHaveLength(1);

    const reply = await adapter.replyComment({ noteId: 'f1', commentId: 'c1', text: '谢谢喜欢～' });
    expect(reply.ok).toBe(true);
    expect(seenArgs.map((a) => a[0])).toEqual(['search', 'read', 'comments', 'comments']);
  });
});

describe('CreatorWorld XHS CLI integration & safety invariants', () => {
  it('enforces mandatory WeChat releaseTicketId even when features.xhsCli is enabled', async () => {
    const dir = makeTmpDir('xhs-world-gate-');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        autonomyLevel: 'L1',
        xhsAccountName: '曦的手冲日常',
        xhsCliAccount: 'xhs_coffee_main',
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      xhsCliEnabled: () => true,
      xhsCliExecFile: async () => makeOkOutcome(JSON.stringify({ note_id: 'should_not_run' })),
      resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
      disableBackgroundTimers: true,
    });

    prepareReadyXhsTask(world, dir, 'xhs_gate_01');
    const tools = new Map(world.tools().map((t) => [t.name, t]));
    const res = await tools.get('creator_publish')!.handler(
      { track: 'xhs-coffee', taskId: 'xhs_gate_01' },
      dummyCtx,
    );
    expect(typeof res === 'object' && res.failed).toBe(true);
    expect(typeof res === 'string' ? res : res.text).toContain('releaseTicketId');
  });

  it('publishes via XhsCliAdapter first, falls back to MCP ONLY on PRE_SUBMIT, and NEVER on POST_SUBMIT_UNKNOWN or RISK_CONTROL', async () => {
    const dir = makeTmpDir('xhs-world-pub-');
    let cliMode: 'ok' | 'pre_submit' | 'post_submit' | 'risk' = 'ok';
    let mcpToolCalls = 0;
    const alerts: string[] = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      try {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { method?: string } : null;
        if (body?.method === 'tools/call') mcpToolCalls += 1;
      } catch {
        // ignore non-JSON body
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: JSON.stringify({ noteId: 'mcp_note_1', url: 'https://example.invalid/mcp_note_1' }) }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        autonomyLevel: 'L1',
        xhsAccountName: '曦的手冲日常',
        xhsCliAccount: 'xhs_coffee_main',
        ownerWeChatChatId: 'owner_wx',
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      xhsCliEnabled: () => true,
      xhsCliExecFile: async () => {
        if (cliMode === 'ok') return makeOkOutcome(JSON.stringify({ note_id: 'cli_note_1', url: 'https://example.invalid/cli_note_1' }));
        if (cliMode === 'pre_submit') return makeFailOutcome({ errorCode: 'ENOENT', errorMessage: 'sau not found' });
        if (cliMode === 'post_submit') return makeFailOutcome({ timedOut: true, errorMessage: 'timed out' });
        return makeFailOutcome({ stderr: '触发风控拦截' });
      },
      fetchImpl: mockFetch,
      resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
      sendOwnerWeChat: async ({ text }) => {
        alerts.push(text);
        return { ok: true };
      },
      disableBackgroundTimers: true,
    });
    const tools = new Map(world.tools().map((t) => [t.name, t]));

    const t1 = prepareReadyXhsTask(world, dir, 'xhs_cli_ok');
    const tk1 = world.ledger.issueTicket({ taskId: 'xhs_cli_ok', account: '曦的手冲日常', contentHash: t1.contentHash, issuedByChatId: 'owner_wx' });
    cliMode = 'ok';
    const r1 = await tools.get('creator_publish')!.handler({ track: 'xhs-coffee', taskId: 'xhs_cli_ok', releaseTicketId: tk1.ticketId }, dummyCtx);
    const p1 = JSON.parse(typeof r1 === 'string' ? r1 : r1.text);
    expect(p1.ok).toBe(true);
    expect(p1.channel).toBe('xhs_cli');
    expect(mcpToolCalls).toBe(0);

    const t2 = prepareReadyXhsTask(world, dir, 'xhs_cli_fallback');
    world.store.updateTask('xhs-coffee', 'xhs_cli_fallback', { title: '午后冰手冲哥伦比亚记录' });
    const h2 = computePostContentHash(world.store.getTask('xhs_cli_fallback', 'xhs-coffee')!);
    const tk2 = world.ledger.issueTicket({ taskId: 'xhs_cli_fallback', account: '曦的手冲日常', contentHash: h2, issuedByChatId: 'owner_wx' });
    cliMode = 'pre_submit';
    const r2 = await tools.get('creator_publish')!.handler({ track: 'xhs-coffee', taskId: 'xhs_cli_fallback', releaseTicketId: tk2.ticketId }, dummyCtx);
    const p2 = JSON.parse(typeof r2 === 'string' ? r2 : r2.text);
    expect(p2.ok).toBe(true);
    expect(p2.channel).toBe('xhs_mcp');
    expect(mcpToolCalls).toBe(1);
    expect(t2.taskDir).toBeTruthy();

    prepareReadyXhsTask(world, dir, 'xhs_cli_post_unknown');
    world.store.updateTask('xhs-coffee', 'xhs_cli_post_unknown', { title: '晚间手冲瑰夏实验记录' });
    const h3 = computePostContentHash(world.store.getTask('xhs_cli_post_unknown', 'xhs-coffee')!);
    const tk3 = world.ledger.issueTicket({ taskId: 'xhs_cli_post_unknown', account: '曦的手冲日常', contentHash: h3, issuedByChatId: 'owner_wx' });
    cliMode = 'post_submit';
    const r3 = await tools.get('creator_publish')!.handler({ track: 'xhs-coffee', taskId: 'xhs_cli_post_unknown', releaseTicketId: tk3.ticketId }, dummyCtx);
    expect(typeof r3 === 'object' && r3.failed).toBe(true);
    expect(mcpToolCalls).toBe(1);
    expect(world.store.getTask('xhs_cli_post_unknown', 'xhs-coffee')?.status).toBe('UNKNOWN');

    prepareReadyXhsTask(world, dir, 'xhs_cli_risk');
    world.store.updateTask('xhs-coffee', 'xhs_cli_risk', { title: '手冲肯尼亚水洗风味笔记' });
    const h4 = computePostContentHash(world.store.getTask('xhs_cli_risk', 'xhs-coffee')!);
    const tk4 = world.ledger.issueTicket({ taskId: 'xhs_cli_risk', account: '曦的手冲日常', contentHash: h4, issuedByChatId: 'owner_wx' });
    cliMode = 'risk';
    const r4 = await tools.get('creator_publish')!.handler({ track: 'xhs-coffee', taskId: 'xhs_cli_risk', releaseTicketId: tk4.ticketId }, dummyCtx);
    expect(typeof r4 === 'object' && r4.failed).toBe(true);
    expect(mcpToolCalls).toBe(1);
    expect(world.cookieMonitor.isCircuitOpen('xiaohongshu')).toBe(true);
    expect(alerts.length).toBeGreaterThanOrEqual(1);
  });

  it('routes creator_engage on xiaohongshu through xhs_cli first and trips circuit breaker on RISK_CONTROL', async () => {
    const dir = makeTmpDir('xhs-world-engage-');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T14:00:00+08:00'));

    let triggerRisk = false;
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        autonomyLevel: 'L2',
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      xhsCliEnabled: () => true,
      xhsCliExecFile: async (_bin, args) => {
        if (triggerRisk) return makeFailOutcome({ stderr: '触发风控拦截' });
        if (args[0] === 'search') return makeOkOutcome(JSON.stringify({ items: [{ id: 'n1', title: '手冲' }] }));
        if (args[0] === 'read') return makeOkOutcome(JSON.stringify({ id: 'n1', title: '手冲详情' }));
        if (args[0] === 'comments' && args[1] === 'reply') return makeOkOutcome(JSON.stringify({ reply_id: 'rep_1' }));
        if (args[0] === 'comments') return makeOkOutcome(JSON.stringify({ comments: [{ id: 'c1', content: '赞' }] }));
        return makeOkOutcome(JSON.stringify({ logged_in: true }));
      },
      disableBackgroundTimers: true,
    });
    const tools = new Map(world.tools().map((t) => [t.name, t]));

    const sRes = await tools.get('creator_engage')!.handler({ platform: 'xiaohongshu', action: 'search_feeds', keyword: '手冲咖啡' }, dummyCtx);
    expect(JSON.parse(typeof sRes === 'string' ? sRes : sRes.text).channel).toBe('xhs_cli');

    const dRes = await tools.get('creator_engage')!.handler({ platform: 'xiaohongshu', action: 'get_feed_detail', feedId: 'n1' }, dummyCtx);
    expect(JSON.parse(typeof dRes === 'string' ? dRes : dRes.text).channel).toBe('xhs_cli');

    const cRes = await tools.get('creator_engage')!.handler({ platform: 'xiaohongshu', action: 'fetch_comments', feedId: 'n1' }, dummyCtx);
    expect(JSON.parse(typeof cRes === 'string' ? cRes : cRes.text).channel).toBe('xhs_cli');

    const rRes = await tools.get('creator_engage')!.handler({
      platform: 'xiaohongshu',
      action: 'reply_comment',
      feedId: 'n1',
      commentId: 'c1',
      inboundCommentText: '好好喝的样子！',
      replyText: '谢谢喜欢呀～',
      ownerApproved: true,
    }, dummyCtx);
    expect(JSON.parse(typeof rRes === 'string' ? rRes : rRes.text).channel).toBe('xhs_cli');

    triggerRisk = true;
    const riskRes = await tools.get('creator_engage')!.handler({ platform: 'xiaohongshu', action: 'search_feeds', keyword: '手冲咖啡' }, dummyCtx);
    expect(typeof riskRes === 'object' && riskRes.failed).toBe(true);
    expect(world.cookieMonitor.isCircuitOpen('xiaohongshu')).toBe(true);
  });
});
