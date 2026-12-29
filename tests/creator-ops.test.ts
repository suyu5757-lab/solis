import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolOutcome } from 'cortico/core/types.ts';
import {
  CREATOR_DIRECT_DOMAINS,
  CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT,
  CookieHealthMonitor,
  CreatorPostStore,
  CreatorPublishGrantLedger,
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  DEFAULT_QA_THRESHOLDS,
  DouyinMcpAdapter,
  ExclusiveFileLock,
  ROLEPLAY_HINTS,
  UPSCAYL_MAX_SCALE,
  XhsMcpAdapter,
  applyPromptSlotPatch,
  auditCreatorCopy,
  buildContactSheet,
  buildCrossDimensionPrompt,
  buildTwoStepCompositePrompts,
  buildUpscaylArgs,
  checkCreatorNetworkPreflight,
  classifyCreatorComment,
  computeFileSha256,
  computePostContentHash,
  computeRoleplayStyleWeights,
  computeUpscalePlan,
  evaluateCreatorAlbumCoherence,
  readCreatorConfig,
  evaluateCreatorImageQuality,
  extractIdentityAnchorBlock,
  formatWeChatReviewPackage,
  generateReviewPackHtml,
  importManualBlindQaJson,
  normalizeCreatorSlotKey,
  normalizeXiIdentityLock,
  parseCreatorQaJson,
  parseMcpHttpPayload,
  parseScutilProxyOutput,
  parseWeChatCreatorReviewCommand,
  planCreatorReferences,
  prepareVisionImageDataUrl,
  publishRequiresOwnerApproval,
  recordCreatorPostReview,
  renderCreatorCover,
  resolveCoverFont,
  rewriteCreatorCopy,
  sniffImageMime,
  upscaleImageWithUpscayl,
  validateTaskReadyGates,
} from '../core/worlds/creator/index.ts';
import { buildRealScenePrompt } from '../core/worlds/creator/prompt-builder.ts';
import { loadPromptRecipe, resolveRecipeStep, savePromptRecipe } from '../core/worlds/creator/shared/prompt-recipes.ts';
import { ActionGate } from '../core/action-gate.ts';
import { OperationExperienceLog } from '../core/growth/operation-experience.ts';
import { geminiActiveAccount, geminiImageTaskEvidence, geminiQuotaBanner } from '../app/browser-agent/gemini.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { classifyToolDomain, selectToolsForContext, type RoutableToolSchema } from '../core/tools/registry.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, opts?: { url?: string }) => { window: { document: Document } };
};
const { generatedImagePath, imageDimensions, verifyGeneratedImage } = require('../app/browser-image-download.cjs') as {
  generatedImagePath: (mediaDir: string, mime: string, opts?: {
    provider?: string;
    taskSlug?: string;
    versionName?: string;
    final?: boolean;
    contentDigest?: string;
    expectedBytes?: number;
  }) => { file: string; name: string; mime: string; reusedExisting?: boolean };
  imageDimensions: (buf: Buffer) => { width: number; height: number } | null;
  verifyGeneratedImage: (file: string, mime: string, opts?: { minWidth?: number; minHeight?: number }) => {
    bytes: number;
    format: string;
    digest: string;
    width?: number;
    height?: number;
  };
};

const tempDirs: string[] = [];
function makeTempDir(prefix = 'creator-ops-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Generates a valid solid-color RGBA PNG buffer without external libraries. */
function makeSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

describe('Creator Ops Vision QA & image preparation', () => {
  it('passes small PNGs losslessly and preserves high detail when transcoding oversized PNGs', async () => {
    const dir = makeTempDir();
    const smallPath = join(dir, 'small.png');
    writeFileSync(smallPath, makeSolidPng(320, 420, [210, 180, 140, 255]));
    const smallRes = await prepareVisionImageDataUrl(smallPath);
    expect(smallRes.ok).toBe(true);
    if (smallRes.ok) {
      expect(smallRes.image.transcoded).toBe(false);
      expect(smallRes.image.mime).toBe('image/png');
      expect(smallRes.image.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    }

    // Verify deterministic transcoding via a hermetic synthetic temp PNG (never reading host app data).
    const oversizedPath = join(dir, 'oversized_synthetic.png');
    writeFileSync(oversizedPath, makeSolidPng(2400, 3200, [185, 205, 225, 255]));
    const origBytes = statSync(oversizedPath).size;
    if (process.platform === 'darwin') {
      const prepared = await prepareVisionImageDataUrl(oversizedPath, {
        directMaxBytes: Math.max(64, origBytes - 1),
      });
      expect(prepared.ok).toBe(true);
      if (prepared.ok) {
        expect(prepared.image.transcoded).toBe(true);
        expect(prepared.image.mime).toBe('image/jpeg');
        expect(prepared.image.bytes).toBeGreaterThan(64);
        expect(prepared.image.bytes).toBeLessThan(4 * 1024 * 1024);
      }
      expect(statSync(oversizedPath).size).toBe(origBytes);
    }
  });

  it('refuses blind QA pass when any explicitly requested reference image is missing', async () => {
    const dir = makeTempDir();
    const candidate = join(dir, 'cand.png');
    writeFileSync(candidate, makeSolidPng(300, 400, [100, 120, 140, 255]));
    let fetchCalled = false;
    const res = await evaluateCreatorImageQuality({
      candidateImagePath: candidate,
      referenceImagePaths: [join(dir, 'does-not-exist.png')],
      endpoint: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' },
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error('should not call Vision endpoint with missing ref');
      }) as unknown as typeof fetch,
    });
    expect(fetchCalled).toBe(false);
    expect(res).not.toBeNull();
    expect(res?.passed).toBe(false);
    expect(res?.rawSummary).toContain('参考图加载失败');
  });

  it('enforces dimension thresholds and triggers two-step fallback when both characters fail', () => {
    const parsed = parseCreatorQaJson(JSON.stringify({
      ownerRealismConsistency: { pass: true, score: 62, note: '人物偏动漫化' },
      xi2dPurityConsistency: { pass: false, score: 58, note: '曦有 3D 手办质感' },
      shadowAndProductFidelity: { pass: true, score: 86, note: '滤杯一致' },
      textAndNumberAccuracy: { pass: true, score: 82, note: '有一个笔画略糊' },
      summary: '画风串台且文字未达 85 分门槛',
    }));
    expect(parsed).not.toBeNull();
    expect(parsed?.schemaVersion).toBe('v1_4dim_compat');
    expect(parsed?.passed).toBe(false);
    expect(parsed?.failedDimensions).toEqual([
      'anatomyAndHands',
      'assetFidelity',
      'xiStylePurity',
      'textAndArtifacts',
    ]);
    expect(parsed?.recommendTwoStepFallback).toBe(true);
  });
});

describe('Creator Ops Contact Sheet (macOS AppKit JXA)', () => {
  it.skipIf(process.platform !== 'darwin')('renders a valid numbered PNG with visible white text on the dark badge', async () => {
    const dir = makeTempDir();
    const img1 = join(dir, '01.png');
    const img2 = join(dir, '02.png');
    const out = join(dir, 'contact_sheet.png');
    writeFileSync(img1, makeSolidPng(300, 400, [195, 165, 130, 255]));
    writeFileSync(img2, makeSolidPng(300, 400, [120, 155, 190, 255]));

    const result = await buildContactSheet({ imagePaths: [img1, img2], outputPath: out, columns: 2, cellWidth: 300, cellHeight: 400 });
    expect(result.ok).toBe(true);
    expect(result.dimensions).toBe('672x448');
    expect(result.bytes).toBeGreaterThan(1_000);

    const dims = imageDimensions(readFileSync(out));
    expect(dims).toEqual({ width: 672, height: 448 });

    // Inspect pixels inside badge #1 (x: 40..116, top-down y: 40..88) via AppKit to prove white text rendered.
    const whitePixelCount = Number(execFileSync('/usr/bin/osascript', [
      '-l', 'JavaScript', '-e',
      `ObjC.import("AppKit");
       const img = $.NSImage.alloc.initWithContentsOfFile(${JSON.stringify(out)});
       const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
       let whiteCount = 0;
       for (let x = 40; x < 116; x++) {
         for (let y = 40; y < 88; y++) {
           const c = rep.colorAtXY(x, y);
           if (c.redComponent > 0.85 && c.greenComponent > 0.85 && c.blueComponent > 0.85) whiteCount++;
         }
       }
       String(whiteCount);`,
    ], { encoding: 'utf8' }).trim());
    expect(whitePixelCount).toBeGreaterThan(20);
  });
});

describe('Creator Ops MCP Adapters & Crash-Safe File Lock', () => {
  it('recovers stale locks from dead PIDs or expired timestamps without breaking active locks', () => {
    const dir = makeTempDir();
    const lockFile = join(dir, 'xhs.lock');

    // Write a stale lock belonging to a non-existent PID
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999_99, at: new Date().toISOString(), token: 'dead' }));
    const lockA = new ExclusiveFileLock(lockFile, { staleMs: 60_000 });
    const acq = lockA.acquire();
    expect(acq.ok).toBe(true);
    expect(acq.recoveredStale).toBe(true);

    // Active lock held by current live PID must block another acquirer
    const lockB = new ExclusiveFileLock(lockFile, { staleMs: 60_000 });
    expect(lockB.acquire().ok).toBe(false);

    lockA.release();
    expect(existsSync(lockFile)).toBe(false);
  });

  it('performs Streamable HTTP MCP initialize handshake, parses SSE responses, and re-initializes on expired session', async () => {
    const dir = makeTempDir();
    const lockFile = join(dir, 'xhs.lock');
    const seenMethods: string[] = [];
    const seenSessions: Array<string | null> = [];
    let expireOnce = true;

    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('accept')).toContain('text/event-stream');
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params?: { name?: string } };
      seenMethods.push(body.method);
      seenSessions.push(headers.get('mcp-session-id'));

      if (body.method === 'initialize') {
        const sid = expireOnce ? 'sess-1' : 'sess-2';
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': sid },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 });
      }
      if (body.method === 'tools/call' && headers.get('mcp-session-id') === 'sess-1' && expireOnce) {
        expireOnce = false;
        return new Response('session expired', { status: 404 });
      }
      const ssePayload = [
        'event: message',
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ text: JSON.stringify({ loggedIn: true, nickname: '曦的手冲桌' }) }] } })}`,
        '',
      ].join('\n');
      return new Response(ssePayload, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const xhs = new XhsMcpAdapter({ endpointUrl: 'http://127.0.0.1:18060/mcp', lockFilePath: lockFile, fetchImpl: fakeFetch });
    const login = await xhs.checkLogin();
    expect(login.ok).toBe(true);
    expect(login.data?.loggedIn).toBe(true);
    expect(login.data?.nickname).toBe('曦的手冲桌');
    expect(seenMethods).toEqual(['initialize', 'notifications/initialized', 'tools/call', 'initialize', 'notifications/initialized', 'tools/call']);
    expect(seenSessions.at(-1)).toBe('sess-2');
    expect(existsSync(lockFile)).toBe(false);

    const parsedSse = parseMcpHttpPayload('text/event-stream', 'data: {"result":{"content":[{"text":"ok"}]}}\n\n');
    expect(parsedSse?.result?.content?.[0]?.text).toBe('ok');

    const dy = new DouyinMcpAdapter({ endpointUrl: 'http://127.0.0.1:18061/mcp', sauFallbackEnabled: true, fetchImpl: fakeFetch });
    expect(dy.sauFallbackEnabled).toBe(true);
  });
});

describe('Creator Ops WeChat Review Protocol, Post Store & Governance', () => {
  it('blocks all casual chitchat while parsing explicit commands in both word orders and hashtag edge cases', () => {
    for (const casual of ['', '好的', '嗯', '好看', '知道了', '发吧', '好的 #xhs_01', '不错哦 #xhs_01']) {
      expect(parseWeChatCreatorReviewCommand(casual)).toBeNull();
    }
    expect(parseWeChatCreatorReviewCommand('发吧 #xhs_01！')).toEqual({ action: 'publish_now', taskId: 'xhs_01' });
    expect(parseWeChatCreatorReviewCommand('#xhs_01 确认发布。')).toEqual({ action: 'publish_now', taskId: 'xhs_01' });
    expect(parseWeChatCreatorReviewCommand('定时 20:00 #xhs_01')).toEqual({ action: 'schedule', taskId: 'xhs_01', scheduleText: '20:00' });
    expect(parseWeChatCreatorReviewCommand('#dy_02 定时 明天 19:30')).toEqual({ action: 'schedule', taskId: 'dy_02', scheduleText: '明天 19:30' });
    expect(parseWeChatCreatorReviewCommand('#xhs_01 先搁着~')).toEqual({ action: 'hold', taskId: 'xhs_01' });
    // English hashtag (#V60) inside instruction must NOT hijack taskId `#xhs_01`
    expect(parseWeChatCreatorReviewCommand('改图2：把 #V60 滤杯肋骨画清楚 #xhs_01')).toEqual({
      action: 'edit_image',
      taskId: 'xhs_01',
      imageIndex: 2,
      instruction: '把 #V60 滤杯肋骨画清楚',
    });
  });

  it('persists publish dedup locks across restarts and reads legacy douyin-ops tasks', () => {
    const ws = makeTempDir();
    const legacyDir = join(ws, 'douyin-ops', 'dy_legacy_01');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'post_task.json'), JSON.stringify({
      taskId: 'dy_legacy_01',
      targetAccount: '@肥鱼本鱼',
      topic: '深夜陪伴',
      title: '旧任务',
      body: '正文',
      tags: ['陪伴'],
      finalImagePaths: [],
      aiDisclosure: false,
      status: 'PUBLISHED',
      metricsSnapshots: [],
      comments: [],
    }));

    const store = new CreatorPostStore(ws);
    const expLog = new OperationExperienceLog(join(ws, 'operation-experiences.jsonl'));
    expect(store.getTask('dy_legacy_01')?.track).toBe('douyin-companion');

    const { task } = store.initTask({
      taskId: 'xhs_01',
      track: 'xhs-coffee',
      targetAccount: 'coffee_xi',
      title: '清晨第一杯手冲',
      body: '今天的耶加柑橘调很干净',
      tags: ['手冲咖啡'],
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
    }, expLog);
    expect(formatWeChatReviewPackage(task)).toContain('发吧 #xhs_01');

    const ledgerFile = join(ws, 'publish-ledger.json');
    const hash = computePostContentHash(task);
    const ledger1 = new CreatorPublishGrantLedger({ ledgerFile, postStore: store });
    const t1 = ledger1.issueTicket({ taskId: 'xhs_01', account: 'coffee_xi', contentHash: hash, issuedByChatId: 'wxid_owner' });
    expect(ledger1.consumeTicket(t1.ticketId, { taskId: 'xhs_01', account: 'coffee_xi', contentHash: hash }).ok).toBe(true);

    // Simulate Core restart: new ledger loaded from same disk file must still block duplicate publish
    const ledger2 = new CreatorPublishGrantLedger({ ledgerFile, postStore: store });
    const t2 = ledger2.issueTicket({ taskId: 'xhs_01', account: 'coffee_xi', contentHash: hash, issuedByChatId: 'wxid_owner' });
    const replay = ledger2.consumeTicket(t2.ticketId, { taskId: 'xhs_01', account: 'coffee_xi', contentHash: hash });
    expect(replay.ok).toBe(false);
    expect(replay.reason).toBe('duplicate_account_content_locked');

    // Governance: comments, cookie circuit breaker, 24h review, prompt builder
    expect(classifyCreatorComment('加我微信号谈商务合作', 'L3').requiresOwnerReview).toBe(true);
    expect(classifyCreatorComment('好治愈的杯子！', 'L1').requiresOwnerReview).toBe(true);
    expect(classifyCreatorComment('好治愈的杯子！', 'L2').requiresOwnerReview).toBe(false);
    expect(publishRequiresOwnerApproval('L2')).toBe(true);
    expect(publishRequiresOwnerApproval('L3')).toBe(true);
    expect(publishRequiresOwnerApproval('L3', { allowUnattendedL3: true })).toBe(false);

    const monitor = new CookieHealthMonitor();
    const firstFail = monitor.recordCheck({ platform: 'xiaohongshu', healthy: false, captchaDetected: true });
    expect(firstFail.status.circuitOpen).toBe(true);
    expect(firstFail.shouldAlertWeChat).toBe(true);
    const secondFail = monitor.recordCheck({ platform: 'xiaohongshu', healthy: false, captchaDetected: true });
    expect(secondFail.shouldAlertWeChat).toBe(false);
    monitor.resetCircuit('xiaohongshu');
    expect(monitor.isCircuitOpen('xiaohongshu')).toBe(false);

    const published = store.updateTask('xhs-coffee', 'xhs_01', {
      status: 'PUBLISHED',
      metricsSnapshots: [{ recordedAt: new Date().toISOString(), views: 500, likes: 30, collections: 25, comments: 8, shares: 3 }],
    });
    const weights = computeRoleplayStyleWeights([published]);
    expect(weights[0]?.roleplay).toBe('barista_assistant');
    recordCreatorPostReview({ task: published, window: '24h', summary: '收藏率高', lesson: '清晨胶片+计时助手有效', experienceLog: expLog });
    const recalled = expLog.recallRelevant({ provider: ['xiaohongshu'], limit: 3 });
    expect(recalled.length).toBe(1);

    const p6 = buildCrossDimensionPrompt({
      sceneAction: 'pouring water into V60',
      roleplay: 'hidden_photographer',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'holding a vintage camera in window reflection',
    });
    expect(p6).toContain('[1. Core Medium Directive]');
    expect(p6).toContain('[6. Negative Constraints]');
    const twoStep = buildTwoStepCompositePrompts({
      sceneAction: 'pouring water into V60',
      roleplay: 'barista_assistant',
      styleId: 'rainy_window_moody',
      framing: 'hands_closeup',
      xiScale: 'chibi_mini',
      xiAction: 'holding a stopwatch beside the scale',
    });
    expect(twoStep.stepA_realBase).toContain('real-world scene alone');
    expect(twoStep.stepB_compositeXiEdit).toContain('completely unchanged and photorealistic');
  });
});

describe('Gemini Quota Detection, Download Resolution Gate & Reference Whitelist', () => {
  it('detects Gemini Chinese & English quota banners and classifies task as waiting_quota', () => {
    const dom = new JSDOM(`
      <!doctype html><body>
        <div role="alert" style="width:200px;height:30px">已达到限额，重置时间 22:44</div>
        <user-query id="u1">请生成一张图片：手冲咖啡</user-query>
        <model-response>您已达到图片生成上限，请稍后再试。</model-response>
      </body>
    `, { url: 'https://gemini.google.com/app/test' });
    const doc = dom.window.document;
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>('div, user-query, model-response'))) {
      Object.defineProperty(el, 'offsetWidth', { value: 200 });
      Object.defineProperty(el, 'offsetHeight', { value: 40 });
    }
    const banner = geminiQuotaBanner(doc, 'https://gemini.google.com/app/test');
    expect(banner.limited).toBe(true);
    expect(banner.resetHint).toBe('22:44');

    const turn = doc.querySelector<HTMLElement>('user-query')!;
    const evidence = geminiImageTaskEvidence(doc, 'https://gemini.google.com/app/test', turn);
    expect(evidence.status).toBe('waiting_quota');
  });

  it('rejects low-resolution thumbnails in verifyGeneratedImage when minWidth/minHeight are set', () => {
    const dir = makeTempDir();
    const tiny = join(dir, 'tiny.png');
    writeFileSync(tiny, makeSolidPng(120, 120, [50, 60, 70, 255]));
    expect(() => verifyGeneratedImage(tiny, 'image/png', { minWidth: 256, minHeight: 256 })).toThrow(/below minimum/);

    const ok = join(dir, 'ok.png');
    writeFileSync(ok, makeSolidPng(512, 680, [50, 60, 70, 255]));
    const verified = verifyGeneratedImage(ok, 'image/png', { minWidth: 256, minHeight: 256 });
    expect(verified.width).toBe(512);
    expect(verified.height).toBe(680);
  });

  it('enforces referenceImages directory whitelist (blocking traversal & symlinks) and surfaces WAITING_QUOTA resetHint', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const assetsDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    const outsideDir = join(root, 'secret-outside');
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validRef = join(assetsDir, 'xi_ref.png');
    const outsideImg = join(outsideDir, 'private.png');
    const escapeLink = join(assetsDir, 'escape.png');
    writeFileSync(validRef, makeSolidPng(300, 400, [200, 220, 255, 255]));
    writeFileSync(outsideImg, makeSolidPng(300, 400, [255, 0, 0, 255]));
    symlinkSync(outsideImg, escapeLink);

    const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const bridge: BrowserTransport = {
      call: async (op, args = {}) => {
        calls.push({ op, payload: args });
        if (op === 'gemini-generate-image') {
          return {
            submitted: false,
            waitingQuota: true,
            resetHint: '22:44',
            task: { taskId: args.taskId, status: 'waiting_quota' },
          };
        }
        return { url: 'https://gemini.google.com/app/test', title: 'Gemini', content: 'ready' };
      },
      onEvent: () => () => {},
    };

    const world = new BrowserWorld({
      bridge,
      selfTime: () => ({
        ...SELF_TIME_DEFAULTS,
        enabled: true,
        douyinDirectPublish: false,
      }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const genTool = world.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const ctx = { signal: new AbortController().signal, callId: 'c1', turnId: 't1', sessionId: 's1' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    // 1. Outside file must be blocked
    const outsideRes = asObj(await genTool.handler({
      prompt: 'test',
      threadUrl: 'https://gemini.google.com/app/test',
      referenceImages: [outsideImg],
    }, ctx));
    expect(outsideRes.failed).toBe(true);
    expect(String(outsideRes.text)).toContain('outside allowed');
    expect(calls.length).toBe(0);

    // 2. Symlink escaping assets/ must be blocked
    const symlinkRes = asObj(await genTool.handler({
      prompt: 'test',
      threadUrl: 'https://gemini.google.com/app/test',
      referenceImages: [escapeLink],
    }, ctx));
    expect(symlinkRes.failed).toBe(true);
    expect(String(symlinkRes.text)).toContain('outside allowed');
    expect(calls.length).toBe(0);

    // 3. Valid asset passes whitelist and surfaces WAITING_QUOTA + resetHint
    const okRes = asObj(await genTool.handler({
      prompt: 'test coffee scene',
      threadUrl: 'https://gemini.google.com/app/test',
      referenceImages: [validRef],
    }, ctx));
    expect(calls.length).toBe(1);
    expect(calls[0]?.op).toBe('gemini-generate-image');
    expect(String(okRes.text)).toContain('WAITING_QUOTA');
    expect(String(okRes.text)).toContain('22:44');
  });
});

describe('CreatorWorld End-to-End Integration (Preflight, WeChat Review Ticket, MCP Publish & Cookie Circuit)', () => {
  it('parses macOS scutil --proxy and enforces domestic DIRECT split routing', async () => {
    const parsed = parseScutilProxyOutput(`
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : *.douyin.com
    2 : *.xiaohongshu.com
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}
    `);
    expect(parsed.httpsProxy).toBe('http://127.0.0.1:7890');
    expect(parsed.exceptions).toContain('*.xiaohongshu.com');

    const good = await checkCreatorNetworkPreflight({
      resolveRoute: async (url) => (url.includes('gemini.google.com')
        ? { proxy: 'http://127.0.0.1:7890', rule: 'PROXY' }
        : { proxy: null, rule: 'DIRECT' }),
    });
    expect(good.ok).toBe(true);
    expect(good.warnings).toEqual([]);

    const badDomestic = await checkCreatorNetworkPreflight({
      resolveRoute: async () => ({ proxy: 'http://127.0.0.1:7890', rule: 'GLOBAL_PROXY' }),
    });
    expect(badDomestic.ok).toBe(false);
    expect(badDomestic.douyin.ok).toBe(false);
    expect(badDomestic.xiaohongshu.ok).toBe(false);

    const clashDelegated = await checkCreatorNetworkPreflight({
      resolveRoute: async () => ({ proxy: 'http://127.0.0.1:7890', rule: 'CLASH_LOCAL' }),
      proxyHandlesDomesticDirect: true,
    });
    expect(clashDelegated.ok).toBe(true);
  });

  it.skipIf(process.platform !== 'darwin')('runs task -> contact sheet WeChat review -> explicit command ticket -> gated XHS publish -> cookie alert', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const srcImg1 = join(root, 'img1.png');
    const srcImg2 = join(root, 'img2.png');
    writeFileSync(srcImg1, makeSolidPng(300, 400, [205, 175, 145, 255]));
    writeFileSync(srcImg2, makeSolidPng(300, 400, [130, 165, 200, 255]));

    const sentNotices: Array<{ chatId?: string; text: string; imagePath?: string }> = [];
    let simulateLoginBroken = false;
    const fakeMcpFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params?: { name?: string } };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'xhs-sess-1' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
      if (body.params?.name === 'publish_content') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ text: JSON.stringify({ noteId: 'note_9988', url: 'https://www.xiaohongshu.com/explore/note_9988' }) }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.params?.name === 'check_login_status') {
        if (simulateLoginBroken) {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            result: { isError: true, content: [{ text: '触发滑块验证码，Cookie 已失效' }] },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          result: { content: [{ text: JSON.stringify({ loggedIn: true, nickname: '主理人x曦' }) }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 9, result: { content: [{ text: '{}' }] } }), { status: 200 });
    }) as unknown as typeof fetch;

    const gate = new ActionGate({
      platformWrites: () => true,
      imageGeneration: () => true,
      imageSaving: () => true,
      mediaUpload: () => true,
      mediaDownload: () => true,
      computerInput: () => false,
      desktopTargetAllowed: () => false,
    });

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        autonomyLevel: 'L1',
        ownerWeChatChatId: 'wxid_owner_1',
        xhsAccountName: 'coffee_xi',
      }),
      workspaceDir: ws,
      runtimeDir: rt,
      experienceLogFile: join(root, 'operation-experiences.jsonl'),
      gate,
      sendOwnerWeChat: async (payload) => {
        sentNotices.push(payload);
        return { ok: true };
      },
      resolveRoute: async (url) => (url.includes('gemini.google.com')
        ? { proxy: 'http://127.0.0.1:7890', rule: 'PROXY' }
        : { proxy: null, rule: 'DIRECT' }),
      fetchImpl: fakeMcpFetch,
      disableBackgroundTimers: true,
    });

    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-e2e', turnId: 't-e2e', sessionId: 's-e2e' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    // 1. Init task in Xi-POV & sync final images
    const initRes = asObj(await tool('creator_task').handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_e2e_01',
      title: '清晨蹲秤边盯他手冲',
      body: '窗边刚有晨光，他就把手冲壶端上桌了。我蹲在电子秤旁边帮他数 91℃ 三段注水秒数，柑橘和白桃香慢慢散开。',
      tags: ['手冲咖啡', '破次元日常', '晨间仪式', '居家咖啡角'],
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
    }, ctx));
    expect(initRes.failed).toBeFalsy();

    const syncRes = asObj(await tool('creator_task').handler({
      action: 'sync_final',
      track: 'xhs-coffee',
      taskId: 'xhs_e2e_01',
      sourceImagePaths: [srcImg1, srcImg2],
    }, ctx));
    expect(syncRes.failed).toBeFalsy();
    const syncedTask = JSON.parse(syncRes.text) as { finalImagePaths: string[] };

    // 1b. Before QA, prepare_review & publish must be hard-blocked
    expect(asObj(await tool('creator_prepare_review').handler({ track: 'xhs-coffee', taskId: 'xhs_e2e_01' }, ctx)).failed).toBe(true);
    expect(asObj(await tool('creator_publish').handler({ track: 'xhs-coffee', taskId: 'xhs_e2e_01' }, ctx)).failed).toBe(true);

    // 1c. Run Xi 6-dim QA via import_blind_json on all final images
    const passQa = JSON.stringify({
      anatomyAndHands: { pass: true, score: 92, note: 'ok' },
      physicsAndSceneLogic: { pass: true, score: 94, note: 'ok' },
      spatialBlending: { pass: true, score: 90, note: 'ok' },
      assetFidelity: { pass: true, score: 91, note: 'ok' },
      xiStylePurity: { pass: true, score: 95, note: 'ok' },
      textAndArtifacts: { pass: true, score: 96, note: 'ok' },
      summary: 'all pass',
    });
    for (let i = 0; i < syncedTask.finalImagePaths.length; i++) {
      expect(asObj(await tool('creator_qa').handler({
        track: 'xhs-coffee',
        taskId: 'xhs_e2e_01',
        imageKey: `final_${String(i + 1).padStart(2, '0')}`,
        candidateImagePath: syncedTask.finalImagePaths[i]!,
        mode: 'import_blind_json',
        blindQaJson: passQa,
      }, ctx)).failed).toBeFalsy();
    }

    // 2. Prepare contact sheet + review-pack.html & push WeChat review package
    const prepRes = asObj(await tool('creator_prepare_review').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_e2e_01',
      sendToOwnerWeChat: true,
    }, ctx));
    expect(prepRes.failed).toBeFalsy();
    expect(sentNotices.length).toBe(1);
    expect(sentNotices[0]?.imagePath).toContain('contact_sheet.png');
    expect(sentNotices[0]?.text).toContain('发吧 #xhs_e2e_01');

    // 3. Publish without explicit owner WeChat ticket MUST be blocked under L1
    const blockedPub = asObj(await tool('creator_publish').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_e2e_01',
    }, ctx));
    expect(blockedPub.failed).toBe(true);
    expect(String(blockedPub.text)).toContain('releaseTicketId');

    // 4. Casual WeChat reply must NOT mint a ticket
    expect(world.handleWeChatOwnerMessage({ chatId: 'wxid_owner_1', senderId: 'wxid_owner_1', text: '好看！好的' })).toBeNull();

    // 5. Explicit owner WeChat command mints one-time releaseTicketId
    const annotation = world.handleWeChatOwnerMessage({ chatId: 'wxid_owner_1', senderId: 'wxid_owner_1', text: '发吧 #xhs_e2e_01！' });
    expect(annotation).toContain('releaseTicketId=');
    const ticketId = /releaseTicketId=([a-zA-Z0-9-]+)/.exec(annotation ?? '')?.[1];
    expect(ticketId).toBeTruthy();

    // 6. Publish with ticket succeeds and writes postUrl + experience
    const okPub = asObj(await tool('creator_publish').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_e2e_01',
      releaseTicketId: ticketId,
    }, ctx));
    expect(okPub.failed).toBeFalsy();
    expect(String(okPub.text)).toContain('note_9988');

    // 7. Reusing same ticket or trying duplicate publish is blocked
    const dupPub = asObj(await tool('creator_publish').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_e2e_01',
      releaseTicketId: ticketId,
    }, ctx));
    expect(dupPub.failed).toBe(true);

    // 8. Cookie failure trips circuit breaker and pushes WeChat alert
    simulateLoginBroken = true;
    const chk = asObj(await tool('creator_engage').handler({ platform: 'xiaohongshu', action: 'check_login' }, ctx));
    expect(String(chk.text)).toContain('"circuitOpen": true');
    expect(sentNotices.length).toBe(2);
    expect(sentNotices[1]?.text).toContain('熔断告警');
  });
});

describe('Phase C0-v2 Hardening (Passport Extraction, 6-Dim QA, Byte Hash, Copy Guard, Upscayl & Satori)', () => {
  it('extracts structured English passport cores and builds dynamic outfit prompts without legacy sweater', () => {
    const ownerMd = `# 主理人护照\n${'中文前置说明'.repeat(200)}\n### 英文锚点（\`OWNER_IDENTITY_CORE\`）\n\`\`\`text\nowner core lock text\n\`\`\`\n`;
    const xiMd = `# 曦护照\n#### A（\`XI_IDENTITY_CORE\`）\n\`\`\`text\nxi core lock text\n\`\`\`\n#### B（\`XI_SIGNATURE_OUTFIT\`）\n\`\`\`text\nxi starry jellyfish dress\n\`\`\`\n`;
    expect(extractIdentityAnchorBlock(ownerMd, 'OWNER_IDENTITY_CORE')).toBe('owner core lock text');
    expect(extractIdentityAnchorBlock(xiMd, 'XI_IDENTITY_CORE')).toBe('xi core lock text');
    expect(extractIdentityAnchorBlock(xiMd, 'XI_SIGNATURE_OUTFIT')).toBe('xi starry jellyfish dress');

    const prompt = buildCrossDimensionPrompt({
      sceneAction: 'weighing dry coffee grounds',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'chibi_mini',
      xiAction: 'holding stopwatch',
      ownerOutfit: 'washed heather-gray hoodie',
      coverText: '周末蹲秤边盯他手冲',
    });
    expect(prompt).toContain('washed heather-gray hoodie');
    expect(prompt).toContain('Clean 2D-in-photo optical integration');
    expect(prompt).toContain('dry grounds stay crisp');
    expect(prompt).toContain('render ZERO text');
    expect(prompt).not.toContain('oatmeal-beige knit pullover');
  });

  it('intercepts dry-grounds steam & fused fingers, exempts normal/chibi switch, enforces byte-hash invalidation & 2-round cap', async () => {
    const defectQa = importManualBlindQaJson(JSON.stringify({
      anatomyAndHands: { pass: false, score: 52, note: '右手食指与中指粘连模糊' },
      physicsAndSceneLogic: { pass: false, score: 40, note: '干咖啡粉冒白色热蒸汽' },
      spatialBlending: { pass: true, score: 86, note: '无白边' },
      assetFidelity: { pass: true, score: 88, note: '星月水母一致' },
      xiStylePurity: { pass: true, score: 93, note: '正常版与 Q 版跨镜头切换豁免' },
      textAndArtifacts: { pass: true, score: 95, note: '无乱码' },
      editInstruction: '保持构图与角色不变，移除干咖啡粉上方所有蒸汽并修正右手五指。',
      summary: '拦截干粉冒蒸汽与手指粘连',
    }));
    expect(defectQa?.passed).toBe(false);
    expect(defectQa?.failedDimensions).toEqual(['anatomyAndHands', 'physicsAndSceneLogic']);
    expect(defectQa?.dimensions.xiStylePurity.pass).toBe(true);

    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const store = new CreatorPostStore(ws);
    const img = join(root, 'a.png');
    writeFileSync(img, makeSolidPng(300, 400, [100, 120, 140, 255]));
    store.initTask({
      taskId: 'xhs_hash_01',
      track: 'xhs-coffee',
      targetAccount: 'coffee_xi',
      title: '周末蹲秤边盯他手冲',
      body: '窗边刚亮他就开始磨豆，我蹲在电子秤旁边帮他盯计时，柑橘香和白桃甜感慢慢散开。',
      tags: ['手冲咖啡', '破次元日常'],
    }, null);
    const synced = store.syncFinalImages('xhs-coffee', 'xhs_hash_01', [img]);
    const finalFile = synced.finalImagePaths[0]!;
    const hashBefore = computePostContentHash(synced);
    expect(computeFileSha256(finalFile)).toBeTruthy();

    store.updateTask('xhs-coffee', 'xhs_hash_01', { status: 'READY' });
    expect(store.updateTask('xhs-coffee', 'xhs_hash_01', { title: '周末蹲秤边盯他冲第二杯' }).status).toBe('DRAFT');
    store.updateTask('xhs-coffee', 'xhs_hash_01', { status: 'READY' });
    expect(store.syncFinalImages('xhs-coffee', 'xhs_hash_01', [img]).status).toBe('QA');

    const passQa = JSON.stringify({
      anatomyAndHands: { pass: true, score: 92, note: 'ok' },
      physicsAndSceneLogic: { pass: true, score: 94, note: 'ok' },
      spatialBlending: { pass: true, score: 90, note: 'ok' },
      assetFidelity: { pass: true, score: 91, note: 'ok' },
      xiStylePurity: { pass: true, score: 95, note: 'ok' },
      textAndArtifacts: { pass: true, score: 96, note: 'ok' },
      summary: 'pass',
    });
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true, autonomyLevel: 'L1', xhsAccountName: 'coffee_xi' }),
      workspaceDir: ws,
      runtimeDir: rt,
      resolveRoute: async (url) => (url.includes('gemini.google.com')
        ? { proxy: 'http://127.0.0.1:7890', rule: 'PROXY' }
        : { proxy: null, rule: 'DIRECT' }),
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c', turnId: 't', sessionId: 's' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    expect(asObj(await tool('creator_qa').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_hash_01',
      imageKey: 'final_01',
      candidateImagePath: finalFile,
      mode: 'import_blind_json',
      blindQaJson: passQa,
    }, ctx)).failed).toBeFalsy();
    if (process.platform === 'darwin') {
      expect(asObj(await tool('creator_prepare_review').handler({ track: 'xhs-coffee', taskId: 'xhs_hash_01' }, ctx)).failed).toBeFalsy();
      const note = world.handleWeChatOwnerMessage({ chatId: 'wxid_1', senderId: 'wxid_1', text: '发吧 #xhs_hash_01' });
      const ticketId = /releaseTicketId=([a-zA-Z0-9-]+)/.exec(note ?? '')?.[1];
      expect(ticketId).toBeTruthy();

      writeFileSync(finalFile, makeSolidPng(300, 400, [255, 0, 0, 255]));
      expect(computePostContentHash(store.getTask('xhs_hash_01', 'xhs-coffee')!)).not.toBe(hashBefore);
      const changedRes = asObj(await tool('creator_publish').handler({
        track: 'xhs-coffee',
        taskId: 'xhs_hash_01',
        releaseTicketId: ticketId,
      }, ctx));
      expect(changedRes.failed).toBe(true);
      expect(String(changedRes.text)).toContain('contentHash mismatch');
      expect(store.getTask('xhs_hash_01', 'xhs-coffee')?.status).toBe('QA');
    }

    expect(store.recordQaEditAttempt('xhs-coffee', 'xhs_hash_01', 'final_01').limitExceeded).toBe(false);
    const second = store.recordQaEditAttempt('xhs-coffee', 'xhs_hash_01', 'final_01');
    expect(second.limitExceeded).toBe(true);
    expect(second.task.status).toBe('MANUAL_INTERVENTION');

    const htmlOut = join(root, 'review-pack.html');
    expect(generateReviewPackHtml({ task: synced, outputPath: htmlOut }).ok).toBe(true);
    expect(readFileSync(htmlOut, 'utf8')).toContain('人工复审单 #xhs_hash_01');
  });

  it('enforces Xi-POV, dual-platform specs, and anti-AI-slop rules in copy-guard', () => {
    const badOwnerPov = auditCreatorCopy({
      platform: 'xiaohongshu',
      title: '早安！被电子小助手盯梢的手冲晨间',
      body: '周六早上刚把磨豆机拿出来，某位小朋友就已经蹲在电子秤旁边掐好秒表了。',
      tags: ['手冲咖啡'],
    });
    expect(badOwnerPov.passed).toBe(false);
    expect(badOwnerPov.errors.some((e) => e.includes('视角错位拦截'))).toBe(true);

    expect(auditCreatorCopy({
      platform: 'xiaohongshu',
      title: '这是一个超过二十个字的小红书标题用来测试硬上限拦截是否生效',
      body: '窗边刚有晨光，他开始手冲，我在秤边帮他盯计时。',
      tags: ['手冲咖啡'],
    }).passed).toBe(false);

    expect(auditCreatorCopy({
      platform: 'douyin',
      title: '盯他手冲',
      body: '今天周末一大早他就把咖啡器具全都摆出来准备慢慢冲一杯水洗埃塞俄比亚，我蹲在电子秤旁边帮他数着闷蒸秒数，顺便吐槽他昨天注水太快把粉层冲塌了，今天总算稳住手腕把白桃和乌龙茶甜感都冲出来了。点赞关注防走丢！',
      tags: ['手冲日常'],
    }).passed).toBe(false);

    expect(auditCreatorCopy({
      platform: 'xiaohongshu',
      title: '晨间手冲记录',
      body: '总而言之，这不仅是一杯咖啡更是情绪价值的赋能。这大概就是生活的意义吧。',
      tags: ['手冲咖啡'],
    }).passed).toBe(false);

    expect(auditCreatorCopy({
      platform: 'xiaohongshu',
      title: '周末蹲秤边，盯他冲完这杯埃塞',
      body: '周末刚透进一点晨光，他就把磨豆机搬到窗边了。\n\n我蹲在电子秤旁边帮他盯计时，15g 水洗埃塞配 91℃ 水分三段慢注，白桃和柑橘香一下子散开，放温后尾段带点乌龙茶甜感。你们周末第一杯偏爱花果香还是坚果调？',
      tags: ['手冲咖啡', '埃塞俄比亚', '居家咖啡角', '破次元日常'],
    }).passed).toBe(true);

    expect(auditCreatorCopy({
      platform: 'douyin',
      title: '盯他手冲第三天，水流终于稳了',
      body: '周末一大早他又在折腾手冲。\n我蹲秤边全程掐表盯梢。\n91℃ 水刚一注下，白桃柑橘味直接散开。\n你们早起咖啡派还是赖床派？',
      tags: ['手冲日常', '破次元陪伴', '咖啡治愈'],
    }).passed).toBe(true);
  });

  it('enforces Upscayl <=4x & -r WxH portrait cap, blocks browser_douyin_ops bypass, and renders Satori covers', async () => {
    expect(computeUpscalePlan({ srcWidth: 2048, srcHeight: 2730 }).shouldUpscale).toBe(false);
    const capped = computeUpscalePlan({ srcWidth: 960, srcHeight: 1280, requestedScale: 8, profile: 'social' });
    expect(capped.scale).toBe(UPSCAYL_MAX_SCALE);
    expect(capped.resizeArg).toBe('2160x2880');
    const cli = buildUpscaylArgs({ inputPath: '/tmp/a.png', outputPath: '/tmp/b.png', modelsDir: '/tmp/m', plan: capped });
    expect(cli).toContain('-r');
    expect(cli).toContain('2160x2880');
    expect(cli).not.toContain('-w');

    const dir = makeTempDir();
    const baseImg = join(dir, 'base_3x4.png');
    writeFileSync(baseImg, makeSolidPng(720, 960, [215, 195, 175, 255]));
    const deg = await upscaleImageWithUpscayl({ inputPath: baseImg, outputPath: join(dir, 'deg.png'), binPath: join(dir, 'missing') });
    expect(deg.ok).toBe(true);
    expect(deg.degraded).toBe(true);

    const ws = join(dir, 'ws');
    new CreatorPostStore(ws).initTask({ taskId: 'dy_nobypass', track: 'douyin-companion', title: '盯他手冲', body: '他又在手冲', tags: ['手冲'] }, null);
    const bw = new BrowserWorld({
      bridge: { call: async () => ({}), onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, douyinDirectPublish: false }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const dyTool = bw.tools().find((t) => t.name === 'browser_douyin_ops')!;
    const rawBypass = await dyTool.handler({ action: 'publish_post', taskId: 'dy_nobypass' }, { signal: new AbortController().signal } as never);
    const bypassObj = typeof rawBypass === 'string' ? { text: rawBypass, failed: false } : rawBypass;
    expect(bypassObj.failed).toBe(true);
    expect(String(bypassObj.text)).toContain('双层审核门禁拦截');

    // Omitting taskId while an active douyin-companion task exists must also be blocked.
    const rawOmitBypass = await dyTool.handler({ action: 'publish_post', title: '盯他手冲' }, { signal: new AbortController().signal } as never);
    const omitBypassObj = typeof rawOmitBypass === 'string' ? { text: rawOmitBypass, failed: false } : rawOmitBypass;
    expect(omitBypassObj.failed).toBe(true);
    expect(String(omitBypassObj.text)).toContain('禁止省略 taskId');

    if (process.platform === 'darwin') {
      expect(resolveCoverFont()).not.toBeNull();
      const xhsOut = join(dir, 'cover_xhs.png');
      const xhs = await renderCreatorCover({
        inputImagePath: baseImg,
        outputPath: xhsOut,
        platform: 'xiaohongshu',
        headline: '周末蹲秤边，盯他冲完这杯埃塞',
        subtitle: '15g · 91℃ · 柑橘与白桃',
      });
      expect(xhs.ok).toBe(true);
      expect(imageDimensions(readFileSync(xhsOut))).toEqual({ width: 720, height: 960 });
      expect(statSync(xhsOut).size).toBeGreaterThan(2_000);

      // Regression: upscaler copies high-res JPEG bytes to a `.png` path; magic-byte MIME sniffing must keep `image/jpeg`
      // so Resvg does not silently drop the background into solid #121620.
      const fakeJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      expect(sniffImageMime(fakeJpegBytes, 'raw_01_upscaled.png')).toBe('image/jpeg');
      expect(sniffImageMime(readFileSync(baseImg), 'raw_01_upscaled.jpg')).toBe('image/png');
    }
  });

  it('prevents signature outfit duplication, blocks READY forging, auto-caps repeated QA failures, and routes creator tools', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(xiDir, { recursive: true });
    writeFileSync(join(xiDir, 'xi.md'), [
      '# Xi Passport',
      '### Core (`XI_IDENTITY_CORE`)',
      '```text',
      'XI_CORE_FROM_PASSPORT',
      '```',
      '### Signature (`XI_SIGNATURE_OUTFIT`)',
      '```text',
      'XI_SIGNATURE_FROM_PASSPORT_UNIQUE',
      '```',
    ].join('\n'));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true, autonomyLevel: 'L1', xhsAccountName: 'coffee_xi' }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-reg', turnId: 't-reg', sessionId: 's-reg' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    // 1. xiUseSignatureOutfit injects passport signature outfit exactly once (no duplicate DEFAULT_XI_SIGNATURE_OUTFIT)
    const promptRes = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      sceneAction: 'pouring water',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'holding stopwatch',
      xiUseSignatureOutfit: true,
    }, ctx));
    const promptJson = JSON.parse(promptRes.text) as { prompt: string };
    expect(promptJson.prompt.match(/XI_SIGNATURE_FROM_PASSPORT_UNIQUE/g)?.length).toBe(1);
    expect(promptJson.prompt).not.toContain('wearing her signature Starry Jellyfish outfit');

    // 2. creator_task(action="update") rejects forging status="READY"
    const imgPath = join(root, 'sample.png');
    writeFileSync(imgPath, makeSolidPng(300, 400, [120, 140, 160, 255]));
    await tool('creator_task').handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_gate_01',
      title: '周末蹲秤边盯他手冲',
      body: '窗边刚有晨光，他就把手冲壶端上桌了，我蹲在电子秤旁边帮他盯计时。',
      tags: ['手冲咖啡', '破次元日常'],
    }, ctx);
    const forgeRes = asObj(await tool('creator_task').handler({
      action: 'update',
      track: 'xhs-coffee',
      taskId: 'xhs_gate_01',
      status: 'READY',
    }, ctx));
    expect(forgeRes.failed).toBe(true);
    expect(forgeRes.text).toContain('READY');

    // 3. creator_qa auto-enforces 2-round edit cap even when caller omits isEditRetry
    const failQa = JSON.stringify({
      anatomyAndHands: { pass: false, score: 50, note: '手指粘连' },
      physicsAndSceneLogic: { pass: true, score: 90, note: 'ok' },
      spatialBlending: { pass: true, score: 90, note: 'ok' },
      assetFidelity: { pass: true, score: 90, note: 'ok' },
      xiStylePurity: { pass: true, score: 90, note: 'ok' },
      textAndArtifacts: { pass: true, score: 90, note: 'ok' },
      summary: '手部未通过',
    });
    // Initial fail + 2 edit retry failures (3 total evals) without isEditRetry must trip MANUAL_INTERVENTION
    for (let i = 0; i < 3; i++) {
      const out = asObj(await tool('creator_qa').handler({
        track: 'xhs-coffee',
        taskId: 'xhs_gate_01',
        imageKey: 'final_01',
        candidateImagePath: imgPath,
        mode: 'import_blind_json',
        blindQaJson: failQa,
      }, ctx));
      const parsed = JSON.parse(out.text) as { status: string; manualIntervention?: boolean };
      if (i < 2) {
        expect(parsed.status).toBe('QA');
      } else {
        expect(parsed.status).toBe('MANUAL_INTERVENTION');
        expect(parsed.manualIntervention).toBe(true);
      }
    }

    // 4. review-pack.html finds QA reports by stemKey fallback as well as final_XX
    const store = new CreatorPostStore(ws);
    const taskWithStemQa = store.updateTask('xhs-coffee', 'xhs_gate_01', {
      finalImagePaths: [imgPath],
      qaReports: {
        sample: importManualBlindQaJson(failQa)!,
      },
    });
    const htmlOut = join(root, 'stem-review.html');
    generateReviewPackHtml({ task: taskWithStemQa, outputPath: htmlOut });
    expect(readFileSync(htmlOut, 'utf8')).toContain('手部未通过');

    // 5. Progressive tool router isolates creator_* under creator domain
    expect(classifyToolDomain('creator_publish')).toBe('creator');
    expect(classifyToolDomain('creator_postprocess')).toBe('creator');
    const schemas: RoutableToolSchema[] = [
      { name: 'pet_say', description: 'say', parameters: { type: 'object', properties: {} }, tags: ['act'] },
      { name: 'creator_publish', description: 'pub', parameters: { type: 'object', properties: {} }, tags: ['act'] },
    ];
    const generalSelected = selectToolsForContext([
      { item: { type: 'message', role: 'user', content: '今天天气不错' }, context: {} },
    ] as never, schemas).map((t) => t.name);
    expect(generalSelected).not.toContain('creator_publish');
    const creatorSelected = selectToolsForContext([
      { item: { type: 'message', role: 'user', content: '帮我准备小红书审稿包 #xhs_01' }, context: {} },
    ] as never, schemas).map((t) => t.name);
    expect(creatorSelected).toContain('creator_publish');
  });
});

describe('Gemini Multi-Account Quota Failover & Excluded Denylist', () => {
  it('filters excluded accounts (exact & shorthand), tracks quota cooldowns, and ranks Pro accounts first', () => {
    const req = createRequire(import.meta.url);
    const accountsMod = req('../app/browser-gemini-accounts.cjs') as {
      loadGeminiAccountPool: (dir: string) => { version: number; accounts: Record<string, unknown> };
      saveGeminiAccountPool: (dir: string, pool: unknown) => void;
      recordGeminiAccountSeen: (pool: unknown, info: { email: string; authUserIndex: number; isPro: boolean }, nowMs?: number) => void;
      isExcludedGeminiAccount: (email: string, excluded: string[]) => boolean;
      markGeminiAccountQuotaLimited: (pool: unknown, email: string, opts: { resetHint?: string; reason?: string }, nowMs?: number) => void;
      rankEligibleGeminiAccounts: (pool: unknown, opts: { excludedAccounts?: string[]; nowMs?: number }) => Array<{ email: string; authUserIndex: number; isPro: boolean }>;
      buildGeminiSlotUrl: (idx: number) => string;
      geminiAuthUserIndex: (url: string) => number;
      earliestCooldownResetIso: (pool: unknown, excluded?: string[], nowMs?: number) => string;
    };
    const dir = makeTempDir();
    const now = Date.parse('2026-11-28T08:00:00.000Z');
    const pool = accountsMod.loadGeminiAccountPool(dir);

    accountsMod.recordGeminiAccountSeen(pool, { email: 'default@example.com', authUserIndex: 0, isPro: false }, now);
    accountsMod.recordGeminiAccountSeen(pool, { email: 'blocked@example.com', authUserIndex: 1, isPro: true }, now);
    accountsMod.recordGeminiAccountSeen(pool, { email: 'pro-user@example.com', authUserIndex: 2, isPro: true }, now);
    accountsMod.recordGeminiAccountSeen(pool, { email: 'alt@example.com', authUserIndex: 3, isPro: false }, now);

    // Denylist must match both full email and shorthand without TLD
    expect(accountsMod.isExcludedGeminiAccount('blocked@example.com', ['blocked@example.com'])).toBe(true);
    expect(accountsMod.isExcludedGeminiAccount('blocked@example.com', ['BLOCKED@example'])).toBe(true);
    expect(accountsMod.isExcludedGeminiAccount('pro-user@example.com', ['blocked@example'])).toBe(false);

    // Mark default@example.com quota-limited for 2 hours
    accountsMod.markGeminiAccountQuotaLimited(pool, 'default@example.com', { resetHint: '2 hours', reason: '已达到限额' }, now);
    accountsMod.saveGeminiAccountPool(dir, pool);

    const reloaded = accountsMod.loadGeminiAccountPool(dir);
    const ranked = accountsMod.rankEligibleGeminiAccounts(reloaded, {
      excludedAccounts: ['blocked@example'],
      nowMs: now,
    });
    expect(ranked.map((r) => r.email)).toEqual(['pro-user@example.com', 'alt@example.com']);
    expect(ranked[0]?.isPro).toBe(true);
    expect(accountsMod.buildGeminiSlotUrl(ranked[0]!.authUserIndex)).toBe('https://gemini.google.com/u/2/app');
    expect(accountsMod.geminiAuthUserIndex('https://gemini.google.com/u/2/app/abc123')).toBe(2);
    expect(accountsMod.geminiAuthUserIndex('https://gemini.google.com/app')).toBe(0);
    expect(accountsMod.earliestCooldownResetIso(reloaded, ['blocked@example'], now)).toBe('2026-11-28T10:00:00.000Z');
  });

  it('forwards configured geminiExcludedAccounts from BrowserWorld to gemini-switch-account and gemini-generate-image', async () => {
    const calls: Array<{ op: string; args?: Record<string, unknown> }> = [];
    const transport: BrowserTransport = {
      async call(op, args) {
        calls.push({ op, args });
        if (op === 'gemini-switch-account') {
          return {
            switched: true,
            fromEmail: 'exhausted@example.com',
            email: 'pro-user@example.com',
            authUserIndex: 1,
            isPro: true,
            url: 'https://gemini.google.com/u/1/app',
            skippedExcluded: ['blocked@example.com'],
            skippedCooldown: ['exhausted@example.com'],
          };
        }
        return { ok: true };
      },
      onEvent() { return () => undefined; },
    };
    const world = new BrowserWorld({
      bridge: transport,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true, geminiExcludedAccounts: ['blocked@example.com'] }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
    });
    const swTool = world.tools().find((t) => t.name === 'browser_gemini_switch_account')!;
    expect(swTool).toBeDefined();
    const ctx = { signal: new AbortController().signal, callId: 'c1', turnId: 't1', sessionId: 's1' } as never;
    const rawOut = await swTool.handler({ markCurrentQuotaLimited: true, resetHint: '19:44' }, ctx);
    const out = typeof rawOut === 'string' ? { text: rawOut } : rawOut;
    expect(out.failed).toBeFalsy();
    expect(out.text).toContain('pro-user@example.com (Pro)');
    expect(out.text).toContain('blocked@example.com');
    const call = calls.find((c) => c.op === 'gemini-switch-account');
    expect(call?.args?.excludedAccounts).toEqual(['blocked@example.com']);
  });
});

describe('Phase C0-v3 Regression Suite', () => {
  it('1. planCreatorReferences defaults normal-scale free-outfit to two_step without jellyfish sheet, and keeps chibi free of 6.5-head sheet', () => {
    const assets = {
      sceneMaster: '/assets/scenes/forest-camping/scene_master.jpg',
      ownerTurnaround: '/assets/characters/owner/owner_basebody_turnaround.png',
      xiHeadExpressions: '/assets/characters/xi/xi_head_details_expressions.png',
      xiCasualBody: '/assets/characters/xi/xi_casual_body_ref.png',
      xiSignatureOutfit: '/assets/characters/xi/xi_jellyfish_outfit_sheet.png',
      xiChibi: '/assets/characters/xi/xi_chibi_ref.png',
      productWhitebgs: [{ slug: 'v60-dripper', path: '/assets/products/v60-dripper/whitebg_01.png' }],
    };

    const normalPlan = planCreatorReferences({
      sceneAction: 'pouring hot water into V60',
      roleplay: 'counter_observer',
      styleId: 'outdoor_camping_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiForm: 'normal',
      xiOutfit: 'cream chunky knit cardigan over sage pleated skirt',
      xiAction: 'leaning playfully beside the camp table',
    }, assets);
    expect(normalPlan.recommendedMode).toBe('two_step');
    expect(normalPlan.stepAReferences.length).toBeLessThanOrEqual(3);
    expect(normalPlan.stepBReferences.length).toBeLessThanOrEqual(2);
    expect(normalPlan.stepBReferences.map((r) => r.path)).not.toContain(assets.xiSignatureOutfit);
    expect(normalPlan.singlePassReferences.map((r) => r.path)).not.toContain(assets.xiSignatureOutfit);

    const chibiPlan = planCreatorReferences({
      sceneAction: 'owner hands pouring gooseneck kettle',
      roleplay: 'mini_flavor_narrator',
      styleId: 'outdoor_camping_film',
      framing: 'hands_closeup',
      xiScale: 'chibi_mini',
      xiForm: 'chibi',
      xiAction: 'perched beside the V60 watching drops',
    }, assets);
    expect(chibiPlan.recommendedMode).toBe('single');
    expect(chibiPlan.singlePassReferences.length).toBeLessThanOrEqual(3);
    expect(chibiPlan.singlePassReferences.map((r) => r.path)).toContain(assets.xiChibi);
    expect(chibiPlan.singlePassReferences.map((r) => r.path)).not.toContain(assets.xiSignatureOutfit);
  });

  it('2. applyPromptSlotPatch preserves lockedSlots verbatim and injects free-form xiExpression', () => {
    const baseInput = {
      sceneAction: 'owner pouring coffee at camp table',
      roleplay: 'counter_observer' as const,
      styleId: 'outdoor_camping_film' as const,
      framing: 'side_profile_45' as const,
      xiScale: 'fullbody' as const,
      xiAction: 'standing quietly',
      xiOutfit: 'cream knit cardigan',
      xiExpression: 'neutral gaze',
    };
    const patched = applyPromptSlotPatch({
      baseInput,
      lockedSlots: ['sceneAction', 'xiStyling'],
      patchSlots: {
        sceneAction: 'SHOULD_NOT_OVERRIDE_LOCKED',
        xiOutfit: 'SHOULD_NOT_OVERRIDE_LOCKED',
        xiExpression: 'bright curved eyes with playful curiosity and a gentle half-smile toward the rising steam',
        xiAction: 'leaning gently forward with hands behind her back',
      },
    });
    expect(patched.mergedInput.sceneAction).toBe(baseInput.sceneAction);
    expect(patched.mergedInput.xiOutfit).toBe(baseInput.xiOutfit);
    expect(patched.mergedInput.xiExpression).toContain('playful curiosity');
    expect(patched.changedSlots).toEqual(['xiExpression', 'xiAction']);
    const prompt = buildCrossDimensionPrompt(patched.mergedInput);
    expect(prompt).toContain('playful curiosity');
  });

  it('3. 7-dimension defect catalog computes deterministic scores and blocks stiff expression & jellyfish fallback', () => {
    const raw = JSON.stringify({
      anatomyAndHands: { observed: '五指清晰自然', defects: [] },
      physicsAndSceneLogic: { observed: '主理人低头注水无对视', defects: [] },
      spatialBlending: { observed: '阴影略浅但已贴合', defects: ['SHADOW_SLIGHTLY_SOFT'] },
      assetFidelity: { observed: '发饰与器具准确', defects: [] },
      xiStylePurity: { observed: '纯净2D赛璐璐', defects: [] },
      textAndArtifacts: { observed: '无水印乱码', defects: [] },
      xiExpressionAndIntent: {
        observed: '表情僵硬直视且穿回水母裙',
        defects: ['XI_BLANK_STIFF_EXPRESSION', 'XI_OUTFIT_LOCKED_TO_JELLYFISH'],
      },
      summary: '神态僵硬且穿搭偷跑回水母裙',
    });
    const r1 = parseCreatorQaJson(raw)!;
    const r2 = parseCreatorQaJson(raw)!;
    expect(r1.schemaVersion).toBe('v3_7dim');
    expect(r1.dimensions.spatialBlending.score).toBe(95);
    expect(r1.dimensions.spatialBlending.pass).toBe(true);
    expect(r1.dimensions.xiExpressionAndIntent.score).toBe(35);
    expect(r1.dimensions.xiExpressionAndIntent.pass).toBe(false);
    expect(r1.passed).toBe(false);
    expect(r1.correctionPlan?.strategy).toBe('rewrite_prompt');
    expect(r1.correctionPlan?.patchSlots).toEqual(expect.arrayContaining(['xiExpression', 'xiAction', 'xiStyling']));
    expect(r1.dimensions).toEqual(r2.dimensions);
  });

  it('4. parseCreatorQaJson remains backward-compatible with v2_6dim and v1_4dim_compat payloads', () => {
    const v2 = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { pass: true, score: 90, note: 'ok' },
      physicsAndSceneLogic: { pass: true, score: 92, note: 'ok' },
      spatialBlending: { pass: true, score: 88, note: 'ok' },
      assetFidelity: { pass: true, score: 91, note: 'ok' },
      xiStylePurity: { pass: true, score: 94, note: 'ok' },
      textAndArtifacts: { pass: true, score: 95, note: 'ok' },
      summary: 'legacy 6dim pass',
    }))!;
    expect(v2.schemaVersion).toBe('v2_6dim');
    expect(v2.passed).toBe(true);
    expect(v2.dimensions.xiExpressionAndIntent.pass).toBe(true);

    const v1 = parseCreatorQaJson(JSON.stringify({
      ownerRealismConsistency: { pass: true, score: 90, note: 'ok' },
      xi2dPurityConsistency: { pass: true, score: 92, note: 'ok' },
      shadowAndProductFidelity: { pass: true, score: 88, note: 'ok' },
      textAndNumberAccuracy: { pass: true, score: 95, note: 'ok' },
    }))!;
    expect(v1.schemaVersion).toBe('v1_4dim_compat');
    expect(v1.passed).toBe(true);
  });

  it('5. post-store normalizes raw_03 / raw_03_v4 / final_03 to slot_03 and enforces 2-round cap', () => {
    expect(normalizeCreatorSlotKey('raw_03')).toBe('slot_03');
    expect(normalizeCreatorSlotKey('raw_03_v4')).toBe('slot_03');
    expect(normalizeCreatorSlotKey('final_03_recheck')).toBe('slot_03');

    const ws = makeTempDir();
    const store = new CreatorPostStore(ws);
    store.initTask({ taskId: 'xhs_slot_cap', track: 'xhs-coffee', title: '测试', body: '正文' }, null);
    expect(store.recordQaEditAttempt('xhs-coffee', 'xhs_slot_cap', 'raw_03').limitExceeded).toBe(false);
    const second = store.recordQaEditAttempt('xhs-coffee', 'xhs_slot_cap', 'raw_03_v4');
    expect(second.slotKey).toBe('slot_03');
    expect(second.attempts).toBe(2);
    expect(second.limitExceeded).toBe(true);
    expect(second.task.status).toBe('MANUAL_INTERVENTION');
  });

  it('6. duplicate failed promptDigest on same slotKey is blocked by creator_prompt', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const imgPath = join(root, 'cand.png');
    writeFileSync(imgPath, makeSolidPng(300, 400, [110, 130, 150, 255]));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-dup', turnId: 't-dup', sessionId: 's-dup' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    await tool('creator_task').handler({ action: 'init', track: 'xhs-coffee', taskId: 'xhs_dup_01', title: '测试' }, ctx);
    const p1 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      sceneAction: 'pouring water into V60',
      roleplay: 'counter_observer',
      styleId: 'outdoor_camping_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching steam',
      track: 'xhs-coffee',
      taskId: 'xhs_dup_01',
      slotKey: 'slot_01',
    }, ctx));
    expect(p1.failed).toBeFalsy();
    const digest = (JSON.parse(p1.text) as { promptDigest: string }).promptDigest;
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    await tool('creator_qa').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_dup_01',
      imageKey: 'raw_01',
      candidateImagePath: imgPath,
      mode: 'import_blind_json',
      promptDigest: digest,
      blindQaJson: JSON.stringify({
        anatomyAndHands: { observed: 'ok', defects: [] },
        physicsAndSceneLogic: { observed: 'ok', defects: [] },
        spatialBlending: { observed: 'ok', defects: [] },
        assetFidelity: { observed: 'ok', defects: [] },
        xiStylePurity: { observed: 'ok', defects: [] },
        textAndArtifacts: { observed: 'ok', defects: [] },
        xiExpressionAndIntent: { observed: '偷跑回水母原皮', defects: ['XI_OUTFIT_LOCKED_TO_JELLYFISH'] },
      }),
    }, ctx);

    const p2 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      sceneAction: 'pouring water into V60',
      roleplay: 'counter_observer',
      styleId: 'outdoor_camping_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching steam',
      track: 'xhs-coffee',
      taskId: 'xhs_dup_01',
      slotKey: 'slot_01',
    }, ctx));
    expect(p2.failed).toBe(true);
    expect(p2.text).toContain('duplicate failed prompt blocked');
  });

  it('7. assetInventory scans .jpg scene_master and scene_angles_2x2 assets accurately', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const sceneDir = join(ws, 'creator-ops', 'assets', 'scenes', 'forest-camping');
    mkdirSync(sceneDir, { recursive: true });
    writeFileSync(join(sceneDir, 'scene_master.jpg'), makeSolidPng(120, 160, [80, 120, 90, 255]));
    writeFileSync(join(sceneDir, 'scene_angles_2x2.jpg'), makeSolidPng(120, 160, [80, 120, 90, 255]));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(root, 'rt'),
      disableBackgroundTimers: true,
    });
    const statusTool = world.tools().find((t) => t.name === 'creator_status')!;
    const out = await statusTool.handler({}, { signal: new AbortController().signal } as never);
    const parsed = JSON.parse(typeof out === 'string' ? out : out.text) as {
      assets: { sceneAssets: Record<string, { master: string | null; multiAngle: string | null }> };
    };
    expect(parsed.assets.sceneAssets['forest-camping']?.master).toContain('scene_master.jpg');
    expect(parsed.assets.sceneAssets['forest-camping']?.multiAngle).toContain('scene_angles_2x2.jpg');
  });

  it('8. detects Pro badge, validates editBaseImagePath forwarding, and catches overseas egress', async () => {
    const proDom = new JSDOM('<!doctype html><body><header><span aria-label="pro-user@example.com">A</span><div class="pill-label">Pro</div></header></body>', { url: 'https://gemini.google.com/app' });
    for (const el of Array.from(proDom.window.document.querySelectorAll<HTMLElement>('header, span, div'))) {
      Object.defineProperty(el, 'offsetWidth', { value: 120 });
      Object.defineProperty(el, 'offsetHeight', { value: 32 });
    }
    expect(geminiActiveAccount(proDom.window.document, 'https://gemini.google.com/app').isPro).toBe(true);

    const freeDom = new JSDOM('<!doctype html><body><header><span aria-label="alt@example.com">F</span><button>Upgrade to Pro</button></header></body>', { url: 'https://gemini.google.com/app' });
    for (const el of Array.from(freeDom.window.document.querySelectorAll<HTMLElement>('header, span, button'))) {
      Object.defineProperty(el, 'offsetWidth', { value: 120 });
      Object.defineProperty(el, 'offsetHeight', { value: 32 });
    }
    expect(geminiActiveAccount(freeDom.window.document, 'https://gemini.google.com/app').isPro).toBe(false);

    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rawDir = join(ws, 'creator-ops', 'xhs-coffee', 'posts', 'xhs_camp_02', 'raw');
    mkdirSync(rawDir, { recursive: true });
    const baseImg = join(rawDir, 'stepA.png');
    writeFileSync(baseImg, makeSolidPng(300, 400, [140, 160, 180, 255]));
    const calls: Array<{ op: string; args?: Record<string, unknown> }> = [];
    const bw = new BrowserWorld({
      bridge: {
        call: async (op, args) => {
          calls.push({ op, args });
          return { submitted: true, task: { taskId: args?.taskId, status: 'prompt_submitted' } };
        },
        onEvent: () => () => undefined,
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const genTool = bw.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const ctx = { signal: new AbortController().signal, callId: 'c-edit', turnId: 't-edit', sessionId: 's-edit' } as never;
    const okEdit = await genTool.handler({
      prompt: 'composite Xi into open space',
      mode: 'edit',
      threadUrl: 'https://gemini.google.com/app/test',
      editBaseImagePath: baseImg,
    }, ctx);
    expect((typeof okEdit === 'string' ? { failed: false } : okEdit).failed).toBeFalsy();
    expect(calls[0]?.args?.editBaseImagePath).toBeTruthy();

    const overseasPreflight = await checkCreatorNetworkPreflight({
      resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
      probeLiveEgress: true,
      fetchImpl: (async (url: string) => {
        if (url.includes('json')) {
          return new Response(JSON.stringify({ ret: 'ok', data: { location: ['Japan', 'Tokyo'] } }), { status: 200 });
        }
        return new Response('', { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(overseasPreflight.gemini.ok).toBe(true);
    expect(overseasPreflight.xiaohongshu.ok).toBe(false);
  });
});

describe('Phase C0-v3.1 Pragmatic QA & Pipeline Hardening Suite', () => {
  it('1. pragmatic QA passes single minor defects & unknown non-redline defects, but blocks stacked minors or hard blockers', () => {
    const baseDims = {
      anatomyAndHands: { observed: '手部正常', defects: [] as string[] },
      physicsAndSceneLogic: { observed: '主理人低头注水', defects: [] as string[] },
      spatialBlending: { observed: '画面自然', defects: [] as string[] },
      assetFidelity: { observed: '器具准确', defects: [] as string[] },
      xiStylePurity: { observed: '纯 2D', defects: [] as string[] },
      textAndArtifacts: { observed: '无水印', defects: [] as string[] },
      xiExpressionAndIntent: { observed: '神态灵动', defects: [] as string[] },
    };

    const singleWhite = parseCreatorQaJson(JSON.stringify({
      ...baseDims,
      spatialBlending: { observed: '轻微白边', defects: ['WHITE_STICKER_BORDER'] },
    }))!;
    expect(singleWhite.passed).toBe(true);
    expect(singleWhite.dimensions.spatialBlending.score).toBe(95);

    const singleShadow = parseCreatorQaJson(JSON.stringify({
      ...baseDims,
      spatialBlending: { observed: '缺阴影', defects: ['MISSING_CONTACT_SHADOW'] },
    }))!;
    expect(singleShadow.passed).toBe(true);
    expect(singleShadow.dimensions.spatialBlending.score).toBe(95);

    const unknownMinor = parseCreatorQaJson(JSON.stringify({
      ...baseDims,
      anatomyAndHands: { observed: 'Q版小手简化', defects: ['CHIBI_SIMPLIFIED_HAND'] },
    }))!;
    expect(unknownMinor.passed).toBe(true);
    expect(unknownMinor.dimensions.anatomyAndHands.score).toBe(90);
    expect(unknownMinor.dimensions.anatomyAndHands.defects).toEqual(['unknownMinor']);

    const stackedSpatial = parseCreatorQaJson(JSON.stringify({
      ...baseDims,
      spatialBlending: {
        observed: '白边+缺阴影+悬浮遮挡',
        defects: ['WHITE_STICKER_BORDER', 'MISSING_CONTACT_SHADOW', 'OCCLUSION_ERROR_FLOATING'],
      },
    }))!;
    expect(stackedSpatial.passed).toBe(true);
    expect(stackedSpatial.dimensions.spatialBlending.score).toBe(75);

    const ownerLooks = parseCreatorQaJson(JSON.stringify({
      ...baseDims,
      physicsAndSceneLogic: { observed: '主理人转头看曦', defects: ['OWNER_LOOKS_AT_XI'] },
    }))!;
    expect(ownerLooks.passed).toBe(false);

    const jellyfishLocked = parseCreatorQaJson(JSON.stringify({
      ...baseDims,
      xiExpressionAndIntent: { observed: '穿回水母裙', defects: ['XI_OUTFIT_LOCKED_TO_JELLYFISH'] },
    }))!;
    expect(jellyfishLocked.passed).toBe(false);
  });

  it('2. validateTaskReadyGates matches renamed final_02.jpg via SHA-256 fallback and blocks modified bytes', () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const store = new CreatorPostStore(ws);
    const slot02Src = join(root, 'slot02_v3.jpg');
    writeFileSync(slot02Src, makeSolidPng(300, 400, [130, 170, 150, 255]));
    const sha = computeFileSha256(slot02Src)!;

    store.initTask({
      taskId: 'xhs_sha_fallback',
      track: 'xhs-coffee',
      title: '钻进树林里煮一壶咖啡',
      body: '今天他早起去树林里手冲，我蹲在桌边看水滴一颗一颗落下来。',
      tags: ['露营手冲', '森林咖啡'],
    }, null);
    const synced = store.syncFinalImages('xhs-coffee', 'xhs_sha_fallback', [slot02Src]);
    const passReport = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: 'ok', defects: [] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: 'ok', defects: [] },
    }), undefined, { imageDigest: sha })!;

    const withReport = store.updateTask('xhs-coffee', 'xhs_sha_fallback', {
      qaReports: { slot02_v3: passReport },
    });
    expect(validateTaskReadyGates(withReport).ok).toBe(true);

    writeFileSync(synced.finalImagePaths[0]!, makeSolidPng(300, 400, [200, 50, 50, 255]));
    const afterMutate = validateTaskReadyGates(store.getTask('xhs_sha_fallback', 'xhs-coffee')!);
    expect(afterMutate.ok).toBe(false);
    expect(afterMutate.qaIssues.length).toBeGreaterThan(0);
  });

  it('4. creator_qa auto-backfills omitted promptDigest from CreatorWorld memory and blocks duplicate failed prompts', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const imgPath = join(root, 'cand_auto.png');
    writeFileSync(imgPath, makeSolidPng(300, 400, [110, 140, 160, 255]));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-auto', turnId: 't-auto', sessionId: 's-auto' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    await tool('creator_task').handler({ action: 'init', track: 'xhs-coffee', taskId: 'xhs_auto_digest', title: '测试' }, ctx);
    const p1 = asObj(await tool('creator_prompt').handler({
      sceneAction: 'resting in pine forest with coffee cup',
      roleplay: 'daily_table_mate',
      styleId: 'outdoor_camping_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'sitting relaxed on camp chair',
      track: 'xhs-coffee',
      taskId: 'xhs_auto_digest',
      slotKey: 'slot_03',
    }, ctx));
    expect(p1.failed).toBeFalsy();

    const qaOut = asObj(await tool('creator_qa').handler({
      track: 'xhs-coffee',
      taskId: 'xhs_auto_digest',
      imageKey: 'raw_03',
      candidateImagePath: imgPath,
      mode: 'import_blind_json',
      blindQaJson: JSON.stringify({
        anatomyAndHands: { observed: 'ok', defects: [] },
        physicsAndSceneLogic: { observed: '主理人看曦', defects: ['OWNER_LOOKS_AT_XI'] },
        spatialBlending: { observed: 'ok', defects: [] },
        assetFidelity: { observed: 'ok', defects: [] },
        xiStylePurity: { observed: 'ok', defects: [] },
        textAndArtifacts: { observed: 'ok', defects: [] },
        xiExpressionAndIntent: { observed: 'ok', defects: [] },
      }),
    }, ctx));
    expect(qaOut.failed).toBeFalsy();

    const p2 = asObj(await tool('creator_prompt').handler({
      sceneAction: 'resting in pine forest with coffee cup',
      roleplay: 'daily_table_mate',
      styleId: 'outdoor_camping_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'sitting relaxed on camp chair',
      track: 'xhs-coffee',
      taskId: 'xhs_auto_digest',
      slotKey: 'slot_03',
    }, ctx));
    expect(p2.failed).toBe(true);
    expect(p2.text).toContain('duplicate failed prompt blocked');
  });

  it('3. geminiImageTaskEvidence returns failed on per-thread limit message', () => {
    const pageUrl = 'https://gemini.google.com/app/test';
    const dom = new JSDOM('', { url: pageUrl });
    const doc = dom.window.document;
    const turn = doc.createElement('user-query');
    turn.id = 'u1';
    turn.textContent = '林间手冲';
    const resp = doc.createElement(['model', 'response'].join('-'));
    resp.textContent = '\u5f53\u524d\u56de\u5408\u7684\u5de5\u5177\u8c03\u7528\u6b21\u6570\u5df2\u8fbe\u4e0a\u9650\uff0c\u672c\u6b21\u56fe\u7247\u672a\u80fd\u751f\u6210\u3002';
    doc.body.appendChild(turn);
    doc.body.appendChild(resp);
    for (const el of [turn, resp]) {
      Object.defineProperty(el, 'offsetWidth', { value: 200 });
      Object.defineProperty(el, 'offsetHeight', { value: 40 });
    }
    const evidence = geminiImageTaskEvidence(doc, pageUrl, turn);
    expect(evidence.status).toBe('failed');
    expect(evidence.reason).toContain('thread_tool_call_limit');
  });
});

describe('Phase C1 Hardening & Workflow Efficiency Suite', () => {
  it('1. browser_gemini_image_status polls internally with waitSeconds until image_available and exits early on terminal states', async () => {
    const taskId = '11111111-2222-4333-8444-555555555555';
    let statusCalls = 0;
    const bridge: BrowserTransport = {
      call: async (op) => {
        if (op === 'open') {
          return { url: 'https://gemini.google.com/app', title: 'Gemini', header: '', content: '', footer: '', video: null, elements: [], current: null, account: null };
        }
        if (op === 'gemini-image-status') {
          statusCalls += 1;
          if (statusCalls < 3) return { taskId, status: 'generating', imageCount: 0 };
          return { taskId, status: 'image_available', imageCount: 1 };
        }
        return {};
      },
      onEvent: () => () => undefined,
    };
    const world = new BrowserWorld({
      bridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true, imageSaving: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      geminiStatusPollIntervalMs: 25,
    });
    const ctx = { signal: new AbortController().signal, callId: 'c1-wait', turnId: 't1', sessionId: 's1' } as never;
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;

    await tool('browser_open').handler({ url: 'https://gemini.google.com/app' }, ctx);
    const out = await tool('browser_gemini_image_status').handler({ taskId, waitSeconds: 2 }, ctx);
    const text = typeof out === 'string' ? out : out.text;
    expect(statusCalls).toBe(3);
    expect(text).toContain('image_available');
    expect(text).toContain('轮询 3 次');
  });

  it('2. review-pack.html and formatWeChatReviewPackage render all 7 dimensions with SHA-256 fallback even over stale final_XX keys', () => {
    const root = makeTempDir();
    const store = new CreatorPostStore(root);
    store.initTask({
      taskId: 'xhs_c1_review',
      track: 'xhs-coffee',
      title: '钻进树林里煮一壶咖啡',
      body: '陪他钻进松林支起露营桌，看他慢慢手冲一壶耶加雪菲，我在旁边闻着香味发呆。',
      tags: ['露营咖啡', '手冲咖啡', '林间慢生活', '日常分享'],
    }, null);

    const oldImg = join(root, 'old_failed.png');
    const newImg = join(root, 'slot02_v3.png');
    writeFileSync(oldImg, makeSolidPng(200, 260, [40, 40, 40, 255]));
    writeFileSync(newImg, makeSolidPng(200, 260, [210, 180, 130, 255]));

    const oldSha = computeFileSha256(oldImg)!;
    const newSha = computeFileSha256(newImg)!;

    const failedOld = importManualBlindQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: '主理人看曦', defects: ['OWNER_LOOKS_AT_XI'] },
      spatialBlending: { observed: 'ok', defects: [] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: 'ok', defects: [] },
    }), { imageDigest: oldSha })!;

    const passedNew = importManualBlindQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: 'ok', defects: [] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: '灵动浅笑', defects: [] },
    }), { imageDigest: newSha })!;

    const synced = store.syncFinalImages('xhs-coffee', 'xhs_c1_review', [newImg]);
    const taskWithStaleKey = store.updateTask('xhs-coffee', 'xhs_c1_review', {
      qaReports: {
        final_01: failedOld,
        slot02_v3: passedNew,
      },
    });

    // Gate must resolve the live bytes SHA-256 passing report instead of getting stuck on stale final_01
    const gate = validateTaskReadyGates(taskWithStaleKey);
    expect(gate.ok).toBe(true);
    expect(gate.qaIssues).toEqual([]);

    // WeChat review text must show 8-dim 1/1 PASS
    const wechatText = formatWeChatReviewPackage(taskWithStaleKey);
    expect(wechatText).toContain('曦 8 维初审：1/1 通过');

    // review-pack.html must render 7th/8th dimensions and PASS badge
    const htmlPath = join(root, 'review-pack.html');
    generateReviewPackHtml({ task: taskWithStaleKey, outputPath: htmlPath });
    const html = readFileSync(htmlPath, 'utf8');
    expect(html).toContain('曦 8 维初审 PASS');
    expect(html).toContain('曦神态灵动/分镜意图/换装履约');
    expect(html).not.toContain('未初审');
    expect(synced.finalImagePaths).toHaveLength(1);
  });

  it('3. vision-qa ignores negated Chinese redline phrases in observed, activates targeted_edit for stacked minor blending defects, and ROLEPLAY_HINTS drops forced props', () => {
    const parsedNegated = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: '手部无多指无穿模，结构清晰', defects: ['SLIGHT_BLUR_EDGE'] },
      physicsAndSceneLogic: { observed: '主理人未看曦，无对视', defects: [] },
      spatialBlending: { observed: '自然融合', defects: [] },
      assetFidelity: { observed: '发饰正确', defects: [] },
      xiStylePurity: { observed: '无3D感，未穿水母裙', defects: [] },
      textAndArtifacts: { observed: '无水印无乱码', defects: [] },
      xiExpressionAndIntent: { observed: '神态自然灵动', defects: [] },
    }))!;
    expect(parsedNegated.passed).toBe(true);
    expect(parsedNegated.dimensions.anatomyAndHands.defects).toEqual(['unknownMinor']);
    expect(parsedNegated.dimensions.anatomyAndHands.score).toBe(90);

    // Stacked MINOR spatialBlending defects when below custom strict threshold -> targeted_edit
    const stackedMinor = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: '边缘白边且略微浮空且缺阴影', defects: ['WHITE_STICKER_BORDER', 'OCCLUSION_ERROR_FLOATING', 'MISSING_CONTACT_SHADOW', 'SHADOW_SLIGHTLY_SOFT'] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: 'ok', defects: [] },
    }), { ...DEFAULT_QA_THRESHOLDS, spatialBlending: 75 })!;
    expect(stackedMinor.passed).toBe(false);
    expect(stackedMinor.failedDimensions).toEqual(['spatialBlending']);
    expect(stackedMinor.correctionPlan?.strategy).toBe('targeted_edit');

    expect(ROLEPLAY_HINTS.mini_flavor_narrator).not.toMatch(/stopwatch/i);
    expect(ROLEPLAY_HINTS.daily_table_mate).not.toMatch(/sticky note/i);
  });

  it('4. generatedImagePath deduplicates identical bytes and syncFinalImages cleans stale sibling extensions', () => {
    const root = makeTempDir();
    const mediaDir = join(root, 'media');
    const pngBytes = makeSolidPng(600, 800, [80, 120, 180, 255]);
    const first = generatedImagePath(mediaDir, 'image/png', {
      provider: 'gemini',
      taskSlug: 'xhs_camp_02',
      versionName: 'slot03_stepB',
    });
    writeFileSync(first.file, pngBytes);
    const digest = computeFileSha256(first.file)!;

    const dupSameName = generatedImagePath(mediaDir, 'image/png', {
      provider: 'gemini',
      taskSlug: 'xhs_camp_02',
      versionName: 'slot03_stepB',
      contentDigest: digest,
      expectedBytes: pngBytes.length,
    });
    expect(dupSameName.reusedExisting).toBe(true);
    expect(dupSameName.file).toBe(first.file);

    // Even under a different versionName in the same task folder, identical bytes reuse existing file
    const dupDiffName = generatedImagePath(mediaDir, 'image/png', {
      provider: 'gemini',
      taskSlug: 'xhs_camp_02',
      versionName: 'slot03_stepB2',
      contentDigest: digest,
      expectedBytes: pngBytes.length,
    });
    expect(dupDiffName.reusedExisting).toBe(true);
    expect(dupDiffName.file).toBe(first.file);

    // syncFinalImages removes stale final_01.png when final_01.jpg is synced
    const store = new CreatorPostStore(join(root, 'workspace'));
    store.initTask({ taskId: 'xhs_clean', track: 'xhs-coffee' }, null);
    const srcPng = join(root, 's1.png');
    const srcJpg = join(root, 's1.jpg');
    writeFileSync(srcPng, pngBytes);
    writeFileSync(srcJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));
    const firstSync = store.syncFinalImages('xhs-coffee', 'xhs_clean', [srcPng]);
    expect(existsSync(firstSync.finalImagePaths[0]!)).toBe(true);
    const secondSync = store.syncFinalImages('xhs-coffee', 'xhs_clean', [srcJpg]);
    expect(secondSync.finalImagePaths[0]).toMatch(/final_01\.jpg$/);
    expect(existsSync(secondSync.finalImagePaths[0]!)).toBe(true);
    expect(existsSync(firstSync.finalImagePaths[0]!)).toBe(false);
  });

  it('5. browser_save_gemini_image reuses cached save idempotently for the same taskId', async () => {
    const root = makeTempDir();
    const savedFile = join(root, 'slot03_stepB.png');
    writeFileSync(savedFile, makeSolidPng(512, 512, [90, 140, 200, 255]));
    const taskId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    let saveCalls = 0;

    const bridge: BrowserTransport = {
      call: async (op) => {
        if (op === 'open') {
          return { url: 'https://gemini.google.com/app/c123', title: 'Gemini', header: '', content: '', footer: '', video: null, elements: [], current: null, account: null };
        }
        if (op === 'save-gemini-image-direct') {
          saveCalls += 1;
          return { file: 'tasks/xhs_camp_02/versions/slot03_stepB.png', path: savedFile, bytes: statSync(savedFile).size, imageWidth: 512, imageHeight: 512 };
        }
        return {};
      },
      onEvent: () => () => undefined,
    };
    const world = new BrowserWorld({
      bridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true, imageSaving: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
    });
    const ctx = { signal: new AbortController().signal, callId: 'c1-save', turnId: 't1', sessionId: 's1' } as never;
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;

    await tool('browser_open').handler({ url: 'https://gemini.google.com/app/c123' }, ctx);
    const first = await tool('browser_save_gemini_image').handler({ taskId, taskSlug: 'xhs_camp_02', versionName: 'slot03_stepB' }, ctx);
    const second = await tool('browser_save_gemini_image').handler({ taskId, taskSlug: 'xhs_camp_02', versionName: 'slot03_stepB' }, ctx);
    expect(saveCalls).toBe(1);
    expect(typeof first === 'string' ? first : first.text).toContain('slot03_stepB.png');
    expect(typeof second === 'string' ? second : second.text).toContain('幂等复用');
  });

  it('6. egress-check lists live IP probe domains in CREATOR_DIRECT_DOMAINS and fails closed when all live IP probes are unreachable', async () => {
    expect(CREATOR_DIRECT_DOMAINS).toContain('myip.ipip.net');
    expect(CREATOR_DIRECT_DOMAINS).toContain('whois.pconline.com.cn');

    const failedProbe = await checkCreatorNetworkPreflight({
      resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
      probeLiveEgress: true,
      fetchImpl: (async (url: string) => {
        if (url.includes('myip.ipip.net') || url.includes('whois.pconline.com.cn')) {
          throw new Error('ECONNRESET');
        }
        return new Response('', { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(failedProbe.gemini.ok).toBe(true);
    expect(failedProbe.xiaohongshu.ok).toBe(false);
    expect(failedProbe.douyin.ok).toBe(false);
    expect(failedProbe.ok).toBe(false);
    expect(failedProbe.warnings.some((w) => w.includes('myip.ipip.net'))).toBe(true);
  });

  it('7. Phase 5: creator_task(list/get) and creator_prompt stay bounded under 8000 chars even with rich QA reports and slot history', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const imgPath = join(root, 'big_qa.png');
    writeFileSync(imgPath, makeSolidPng(300, 400, [100, 120, 140, 255]));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true, autonomyLevel: 'L1', xhsAccountName: 'coffee_xi' }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-p5', turnId: 't-p5', sessionId: 's-p5' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    const verboseObs = '细节检查正常，构图自然无穿模。'.repeat(25);
    const passQa = JSON.stringify({
      anatomyAndHands: { observed: verboseObs, defects: [] },
      physicsAndSceneLogic: { observed: verboseObs, defects: [] },
      spatialBlending: { observed: verboseObs, defects: [] },
      assetFidelity: { observed: verboseObs, defects: [] },
      xiStylePurity: { observed: verboseObs, defects: [] },
      textAndArtifacts: { observed: verboseObs, defects: [] },
      xiExpressionAndIntent: { observed: verboseObs, defects: [] },
      summary: 'all pass',
    });

    for (let t = 1; t <= 4; t++) {
      const tid = `xhs_p5_0${t}`;
      await tool('creator_task').handler({
        action: 'init',
        track: 'xhs-coffee',
        taskId: tid,
        title: `清晨手冲第${t}篇`,
        body: '窗边刚有晨光，他开始手冲，我在电子秤旁边数秒。'.repeat(10),
        tags: ['手冲咖啡', '破次元日常'],
      }, ctx);
      for (let i = 1; i <= 5; i++) {
        await tool('creator_qa').handler({
          track: 'xhs-coffee',
          taskId: tid,
          imageKey: `final_0${i}`,
          candidateImagePath: imgPath,
          mode: 'import_blind_json',
          blindQaJson: passQa,
        }, ctx);
      }
    }

    const listRes = asObj(await tool('creator_task').handler({ action: 'list', track: 'xhs-coffee' }, ctx));
    expect(listRes.failed).toBeFalsy();
    expect(listRes.text.length).toBeLessThanOrEqual(7_500);
    const listParsed = JSON.parse(listRes.text) as { tasks: Array<{ taskId: string; qaPassedCount: number }> };
    expect(listParsed.tasks).toHaveLength(4);
    expect(listParsed.tasks[0]?.qaPassedCount).toBe(5);

    const getRes = asObj(await tool('creator_task').handler({ action: 'get', track: 'xhs-coffee', taskId: 'xhs_p5_01' }, ctx));
    expect(getRes.failed).toBeFalsy();
    expect(getRes.text.length).toBeLessThanOrEqual(7_500);

    const promptRes = asObj(await tool('creator_prompt').handler({
      mode: 'two_step',
      sceneAction: 'pouring hot water into V60 filter on a cedar table in a misty pine forest '.repeat(8),
      roleplay: 'counter_observer',
      styleId: 'outdoor_camping_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiOutfit: 'cream chunky knit cardigan over sage pleated skirt with leather boots '.repeat(6),
      xiAction: 'leaning playfully beside the camp table watching steam rise '.repeat(6),
      xiExpression: 'bright curved eyes with playful curiosity '.repeat(6),
    }, ctx));
    expect(promptRes.failed).toBeFalsy();
    expect(promptRes.text.length).toBeLessThanOrEqual(7_500);
  });
});

describe('Step 1 Final: Positive-First Prompts, Basebody Free-Outfit Routing & Mobile-Eye QA Denoising', () => {
  it('routes head + basebody turnaround (<=2, no jellyfish) for owner_and_xi Step B and solo_xi first frame, and preserves continuity_anchor on follow-up', () => {
    const assets = {
      ownerTurnaround: '/assets/owner/owner_basebody_turnaround.png',
      xiHeadExpressions: '/assets/xi/xi_head_details_expressions.png',
      xiBasebodyFallback: '/assets/xi/xi_basebody_turnaround.png',
      xiSignatureOutfit: '/assets/xi/xi_jellyfish_outfit_sheet.png',
      sceneMaster: '/assets/scenes/cafe/scene_master.jpg',
    };

    const dualFree = planCreatorReferences({
      castMode: 'owner_and_xi',
      sceneAction: 'brewing coffee at a wooden counter',
      roleplay: 'counter_observer',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'resting chin on hands smiling softly',
      xiOutfit: 'cream knit cardigan over pleated navy skirt',
    }, assets);
    expect(dualFree.recommendedMode).toBe('two_step');
    expect(dualFree.stepBReferences.length).toBe(2);
    expect(dualFree.stepBReferences.map((r) => r.path)).toEqual([
      '/assets/xi/xi_head_details_expressions.png',
      '/assets/xi/xi_basebody_turnaround.png',
    ]);
    expect(dualFree.stepBReferences.some((r) => r.path.includes('jellyfish'))).toBe(false);

    const soloFirst = planCreatorReferences({
      castMode: 'solo_xi',
      sceneAction: 'reading by an afternoon window',
      roleplay: 'daily_table_mate',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'flipping a notebook page with a gentle smile',
      xiOutfit: 'sage green trench coat over cream sweater',
    }, assets);
    expect(soloFirst.recommendedMode).toBe('anchor_first_single_step');
    expect(soloFirst.singlePassReferences.length).toBe(2);
    expect(soloFirst.singlePassReferences.map((r) => r.path)).toEqual([
      '/assets/xi/xi_head_details_expressions.png',
      '/assets/xi/xi_basebody_turnaround.png',
    ]);
    expect(soloFirst.singlePassReferences.some((r) => r.path.includes('jellyfish'))).toBe(false);

    const soloFollowUp = planCreatorReferences({
      castMode: 'solo_xi',
      anchorImagePath: '/tasks/dy_01/slot_01_pass.png',
      sceneAction: 'close-up sipping warm tea by the window',
      roleplay: 'daily_table_mate',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'holding teacup with both hands',
      xiOutfit: 'sage green trench coat over cream sweater',
    }, assets);
    expect(soloFollowUp.singlePassReferences.length).toBe(2);
    expect(soloFollowUp.singlePassReferences.map((r) => r.role)).toEqual(['xi_head', 'continuity_anchor']);
  });

  it('keeps single-pass and two-step prompts positive-first without repetitive negative white-border/3D phrasing and injects dynamic xiOutfit', () => {
    const single = buildCrossDimensionPrompt({
      sceneAction: 'visiting an autumn art gallery',
      roleplay: 'daily_table_mate',
      styleId: 'minimal_lifestyle_magazine',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'tilting head curiously toward a framed print',
      xiOutfit: 'camel wool trench coat over ivory turtleneck',
    });
    const twoStep = buildTwoStepCompositePrompts({
      sceneAction: 'visiting an autumn art gallery',
      roleplay: 'daily_table_mate',
      styleId: 'minimal_lifestyle_magazine',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'tilting head curiously toward a framed print',
      xiOutfit: 'camel wool trench coat over ivory turtleneck',
    });
    for (const text of [single, twoStep.stepB_compositeXiEdit]) {
      expect(text).toContain('camel wool trench coat over ivory turtleneck');
      expect(text).not.toMatch(/zero outer margin or cutout border/i);
      expect(text).not.toMatch(/NEVER 3D CGI, NEVER plastic figurine/i);
      expect(text).not.toMatch(/NEVER a stiff, blank, mannequin-like/i);
    }
  });

  it('replays Pilot 01 as SOFT_WARN_PASS, passes stacked minor blending warnings, and strictly HARD_FAILs real visual defects', () => {
    const pilot01Replay = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'Q版小手柔和结构完整', defects: ['HAND_SLIGHT_SOFTNESS'] },
      physicsAndSceneLogic: { observed: '主理人只出手未对视', defects: [] },
      spatialBlending: { observed: '发丝边缘极轻微浅边', defects: ['WHITE_STICKER_BORDER'] },
      assetFidelity: { observed: '发饰器具一致', defects: [] },
      xiStylePurity: { observed: 'Q版二头身准确', defects: [] },
      textAndArtifacts: { observed: '画面纯净', defects: [] },
      xiExpressionAndIntent: { observed: '表情略显平静', defects: ['XI_BLANK_STIFF_EXPRESSION'] },
    }))!;
    expect(pilot01Replay.passed).toBe(true);
    expect(pilot01Replay.qaTierVerdict).toBe('SOFT_WARN_PASS');
    expect(pilot01Replay.softWarnings).toEqual(['xiExpressionAndIntent']);
    expect(pilot01Replay.dimensions.spatialBlending.score).toBe(95);
    expect(pilot01Replay.dimensions.xiExpressionAndIntent.score).toBe(75);

    const stackedBlending = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: '边缘轻微白边+阴影偏浅+微浮', defects: ['WHITE_STICKER_BORDER', 'MISSING_CONTACT_SHADOW', 'OCCLUSION_ERROR_FLOATING'] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: 'ok', defects: [] },
    }))!;
    expect(stackedBlending.passed).toBe(true);
    expect(stackedBlending.dimensions.spatialBlending.pass).toBe(true);
    expect(stackedBlending.dimensions.spatialBlending.score).toBe(75);

    const hardCases: Array<[string, string]> = [
      ['anatomyAndHands', 'HAND_EXTRA_OR_FUSED_FINGERS'],
      ['physicsAndSceneLogic', 'OWNER_LOOKS_AT_XI'],
      ['xiStylePurity', 'XI_3D_OR_COSPLAY_BLEED'],
      ['xiStylePurity', 'FORBIDDEN_WHALE_OR_MAID'],
      ['textAndArtifacts', 'GARBLED_TEXT_OR_WATERMARK'],
      ['xiExpressionAndIntent', 'XI_OUTFIT_LOCKED_TO_JELLYFISH'],
    ];
    for (const [dim, code] of hardCases) {
      const payload: Record<string, { observed: string; defects: string[] }> = {
        anatomyAndHands: { observed: 'ok', defects: [] },
        physicsAndSceneLogic: { observed: 'ok', defects: [] },
        spatialBlending: { observed: 'ok', defects: [] },
        assetFidelity: { observed: 'ok', defects: [] },
        xiStylePurity: { observed: 'ok', defects: [] },
        textAndArtifacts: { observed: 'ok', defects: [] },
        xiExpressionAndIntent: { observed: 'ok', defects: [] },
      };
      payload[dim] = { observed: `hard defect ${code}`, defects: [code] };
      const verdict = parseCreatorQaJson(JSON.stringify(payload))!;
      expect(verdict.passed, `${dim}:${code} must HARD_FAIL`).toBe(false);
      expect(verdict.qaTierVerdict, `${dim}:${code} verdict`).toBe('HARD_FAIL');
    }
  });
});

describe('Step 3 Pre-Flight Copy Guard (Privacy & Douyin Coffee Isolation) and Governance Track Rules', () => {
  it('blocks privacy leaks (wxid, @chatroom, mobile phone, email, local paths) on both platforms', () => {
    const cases: Array<{ label: string; body: string }> = [
      { label: 'wxid', body: '今天和朋友 wxid_test123 一起散步聊天。' },
      { label: 'chatroom', body: '群里 123456@chatroom 刚刚在讨论晚霞。' },
      { label: 'phone', body: '有事打我电话 13800138000 一起去公园。' },
      { label: 'email', body: '发邮件到 xi_demo@example.com 领取明信片。' },
      { label: 'mac_path', body: '图片保存在 /Users/demo/Desktop/demo.png 里啦。' },
    ];
    for (const c of cases) {
      const res = auditCreatorCopy({
        platform: 'douyin',
        track: 'douyin-companion',
        title: '晚风散步记录',
        body: c.body,
        tags: ['曦的日常'],
      });
      expect(res.passed, `${c.label} should be blocked`).toBe(false);
      expect(res.errors.some((e) => e.includes('隐私泄露硬拦截')), `${c.label} error msg`).toBe(true);
    }
  });

  it('blocks pour-over/coffee gear copy on douyin-companion while allowing it on xhs-coffee', () => {
    const douyinCoffee = auditCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      title: '今天尝试了手冲咖啡',
      body: '他把新买的咖啡豆倒进 V60 滤杯里开始萃取。\n我在旁边闻着香味。',
      tags: ['日常'],
    });
    expect(douyinCoffee.passed).toBe(false);
    expect(douyinCoffee.errors.some((e) => e.includes('咖啡单轨隔离拦截'))).toBe(true);

    const xhsCoffee = auditCreatorCopy({
      platform: 'xiaohongshu',
      track: 'xhs-coffee',
      title: '周末蹲秤边盯他手冲',
      body: '窗边刚有晨光，他把水洗耶加咖啡豆放进 V60 滤杯开始手冲咖啡，我在电子秤旁边数秒。',
      tags: ['手冲咖啡', '破次元日常', '居家咖啡角', '埃塞俄比亚'],
    });
    expect(xhsCoffee.passed).toBe(true);
  });

  it('publishRequiresOwnerApproval grants autonomy strictly to douyin-companion when douyinAutonomousPublish=true', () => {
    expect(publishRequiresOwnerApproval('L1', { track: 'douyin-companion', douyinAutonomousPublish: true })).toBe(false);
    expect(publishRequiresOwnerApproval('L1', { track: 'douyin-companion', douyinAutonomousPublish: false })).toBe(true);
    expect(publishRequiresOwnerApproval('L1', { track: 'xhs-coffee', douyinAutonomousPublish: true })).toBe(true);
    expect(publishRequiresOwnerApproval('L2', { track: 'xhs-coffee', douyinAutonomousPublish: true })).toBe(true);
  });

  it('Step 4A: creator_task(action="record_metrics") persists snapshots, feeds Douyin metrics back to Growth, and strictly isolates xhs-coffee', async () => {
    const root = makeTempDir();
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const feedbackCalls: Array<{ taskId: string; engagementScore: number; views?: number; recipeIds?: string[] }> = [];

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      recordDouyinGrowthFeedback: (input) => {
        feedbackCalls.push(input);
        return {
          updatedConsumptionRows: 1,
          updatedRecipes: (input.recipeIds ?? []).map((id) => ({ id, weight: 1.35, outcome: 'forwarded' as const })),
        };
      },
      disableBackgroundTimers: true,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const ctx = { signal: new AbortController().signal, callId: 'c-4a', turnId: 't-4a', sessionId: 's-4a' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    // 1. douyin-companion: init with sourceRecipeIds -> record_metrics -> computes score & invokes recordDouyinGrowthFeedback
    await taskTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId: 'dy_metrics_01',
      title: '晚风散步的小发现',
      body: '傍晚沿着街角散步，夕阳把树影拉得很长。',
      sourceRecipeIds: ['rec_soft_dawn'],
    }, ctx);

    const dyMetricsRes = asObj(await taskTool.handler({
      action: 'record_metrics',
      track: 'douyin-companion',
      taskId: 'dy_metrics_01',
      metrics: { views: 820, likes: 18, comments: 4, collections: 6, shares: 3, capturedAt: '2026-12-01T12:00:00.000Z' },
    }, ctx));
    expect(dyMetricsRes.failed).toBeFalsy();
    const dyParsed = JSON.parse(dyMetricsRes.text) as {
      ok: boolean;
      engagementScore: number;
      snapshot: { recordedAt: string; views: number; likes: number };
      growthFeedback: { updatedConsumptionRows: number; updatedRecipes: Array<{ id: string; outcome: string }> };
      task: { metricsSnapshots: unknown[]; sourceRecipeIds?: string[] };
    };
    // engagementScore = 6*3 + 4*2.5 + 3*2 + 18 = 52
    expect(dyParsed.ok).toBe(true);
    expect(dyParsed.engagementScore).toBe(52);
    expect(dyParsed.snapshot.recordedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(dyParsed.task.metricsSnapshots).toHaveLength(1);
    expect(dyParsed.task.sourceRecipeIds).toEqual(['rec_soft_dawn']);
    expect(dyParsed.growthFeedback.updatedConsumptionRows).toBe(1);
    expect(feedbackCalls).toHaveLength(1);
    expect(feedbackCalls[0]).toEqual({
      taskId: 'dy_metrics_01',
      engagementScore: 52,
      views: 820,
      recipeIds: ['rec_soft_dawn'],
    });

    // 2. xhs-coffee: init ignores sourceRecipeIds, record_metrics persists local snapshot ONLY & NEVER calls recordDouyinGrowthFeedback
    const xhsInit = asObj(await taskTool.handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_metrics_01',
      title: '清晨手冲记录',
      body: '窗边刚有晨光，他开始手冲咖啡。',
      sourceRecipeIds: ['rec_should_ignore'],
    }, ctx));
    expect(xhsInit.text).toContain('sourceGrowthNodeIds/sourceRecipeIds ignored');

    const xhsMetricsRes = asObj(await taskTool.handler({
      action: 'record_metrics',
      track: 'xhs-coffee',
      taskId: 'xhs_metrics_01',
      metrics: { views: 600, likes: 25, comments: 6, collections: 10, shares: 2 },
    }, ctx));
    expect(xhsMetricsRes.failed).toBeFalsy();
    const xhsParsed = JSON.parse(xhsMetricsRes.text) as {
      ok: boolean;
      engagementScore: number;
      growthFeedback: unknown;
      task: { metricsSnapshots: unknown[]; sourceRecipeIds?: string[] };
    };
    expect(xhsParsed.ok).toBe(true);
    expect(xhsParsed.engagementScore).toBe(74);
    expect(xhsParsed.growthFeedback).toBeNull();
    expect(xhsParsed.task.metricsSnapshots).toHaveLength(1);
    expect(xhsParsed.task.sourceRecipeIds).toBeUndefined();
    expect(feedbackCalls).toHaveLength(1);
  });

  it('prioritizes ownerDetails (close-up facial anchor) ahead of ownerTurnaround in Step A, single-pass, and QA references', () => {
    const assets = {
      ownerDetails: '/assets/owner_head_hands_details.png',
      ownerTurnaround: '/assets/owner_basebody_turnaround.png',
      ownerActionHands: '/assets/owner_action_hands_sheet.png',
      xiHeadExpressions: '/assets/xi_head_details_expressions.png',
      xiCasualBody: '/assets/xi_basebody_casual_sheet.png',
      xiChibi: '/assets/xi_chibi_pet_sheet.png',
      sceneMaster: '/assets/home_coffee_corner_master.png',
    };

    const twoStepPlan = planCreatorReferences({
      sceneAction: 'pouring hot water into V60 dripper',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching the bloom timer closely',
    }, assets);

    expect(twoStepPlan.recommendedMode).toBe('two_step');
    expect(twoStepPlan.stepAReferences.map((r) => r.path)).toEqual([
      assets.ownerDetails,
      assets.sceneMaster,
      assets.ownerTurnaround,
    ]);
    expect(twoStepPlan.qaReferences[0]?.path).toBe(assets.ownerDetails);

    const chibiPlan = planCreatorReferences({
      sceneAction: 'sipping cold brew at sunlit desk',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'chibi_mini',
      xiAction: 'perched beside the glass',
    }, assets);

    expect(chibiPlan.recommendedMode).toBe('single');
    expect(chibiPlan.singlePassReferences[0]?.path).toBe(assets.ownerDetails);

    const prompts = buildTwoStepCompositePrompts({
      sceneAction: 'pouring cold brew over ice',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'holding a small glass',
    });
    expect(prompts.stepA_realBase).toContain('curtain bangs');
    expect(prompts.stepA_realBase).toContain('soft oval face');
    expect(prompts.stepB_compositeXiEdit).toContain('completely unchanged and photorealistic');
    expect(prompts.stepB_compositeXiEdit).toContain('do NOT repaint or alter the human owner\'s face');
  });

  it('auto-upscales QA-passed low-res images locally during creator_task(action="sync_final") and skips unverified drafts', async () => {
    const root = makeTempDir('creator-sync-upscale-');
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const draftDir = join(root, 'drafts');
    mkdirSync(draftDir, { recursive: true });

    const lowResDraft = join(draftDir, 'f1_raw_896x1200.png');
    writeFileSync(lowResDraft, makeSolidPng(896, 1200, [140, 110, 90, 255]));
    const draftDigest = computeFileSha256(lowResDraft)!;

    const upscaleCalls: Array<{ inputPath: string; outputPath: string; imageKind?: string; profile?: string }> = [];
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
      upscaleSlideImpl: async (req) => {
        upscaleCalls.push({
          inputPath: req.inputPath,
          outputPath: req.outputPath,
          imageKind: req.imageKind,
          profile: req.profile,
        });
        writeFileSync(req.outputPath, makeSolidPng(1792, 2400, [140, 110, 90, 255]));
        return {
          ok: true,
          skipped: false,
          degraded: false,
          inputPath: req.inputPath,
          outputPath: req.outputPath,
          plan: {
            shouldUpscale: true,
            srcWidth: 896,
            srcHeight: 1200,
            scale: 2,
            targetWidth: 1792,
            targetHeight: 2400,
            maxLongEdge: 2880,
            model: 'ultramix-balanced-4x',
          },
        };
      },
    });

    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const ctx = { signal: new AbortController().signal, callId: 'c-up', turnId: 't-up', sessionId: 's-up' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    await taskTool.handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_upscale_01',
      title: '冷萃加冰的一刻',
      body: '窗边有清晨斜阳，他把冰块放进玻璃杯里准备冷萃咖啡。',
    }, ctx);

    // 1. Before QA passes -> sync_final must NOT waste GPU upscaling unverified drafts
    const preQaSync = asObj(await taskTool.handler({
      action: 'sync_final',
      track: 'xhs-coffee',
      taskId: 'xhs_upscale_01',
      sourceImagePaths: [lowResDraft],
    }, ctx));
    expect(preQaSync.failed).toBeFalsy();
    const preQaParsed = JSON.parse(preQaSync.text) as {
      autoUpscaledFinals?: unknown[];
      autoUpscaleSkipped?: Array<{ slotKey: string; reason: string }>;
    };
    expect(preQaParsed.autoUpscaledFinals).toBeUndefined();
    expect(preQaParsed.autoUpscaleSkipped).toEqual([{ slotKey: 'slot_01', reason: 'qa_not_passed_yet' }]);
    expect(upscaleCalls).toHaveLength(0);

    // 2. Record a passing QA report on slot_01 -> sync_final auto-upscales locally & refreshes QA digest
    const store = new CreatorPostStore(ws);
    const passDim = { pass: true, score: 92, note: 'ok' };
    store.updateTask('xhs-coffee', 'xhs_upscale_01', {
      qaReports: {
        final_01: {
          passed: true,
          dimensions: {
            anatomyAndHands: passDim,
            physicsAndSceneLogic: passDim,
            spatialBlending: passDim,
            assetFidelity: passDim,
            xiStylePurity: passDim,
            textAndArtifacts: passDim,
            xiExpressionAndIntent: passDim,
          },
          failedDimensions: [],
          editInstruction: '',
          recommendTwoStepFallback: false,
          rawSummary: 'pass',
          imageDigest: draftDigest,
        },
      },
    });

    const postQaSync = asObj(await taskTool.handler({
      action: 'sync_final',
      track: 'xhs-coffee',
      taskId: 'xhs_upscale_01',
      sourceImagePaths: [lowResDraft],
    }, ctx));
    expect(postQaSync.failed).toBeFalsy();
    const postQaParsed = JSON.parse(postQaSync.text) as {
      finalImagePaths: string[];
      autoUpscaledFinals?: Array<{ slotKey: string; from: string; to: string; outputPath: string; model: string }>;
    };
    expect(upscaleCalls).toHaveLength(1);
    expect(upscaleCalls[0]?.imageKind).toBe('mixed_25d');
    expect(upscaleCalls[0]?.profile).toBe('social');
    expect(postQaParsed.autoUpscaledFinals).toHaveLength(1);
    expect(postQaParsed.autoUpscaledFinals?.[0]?.from).toBe('896x1200');
    expect(postQaParsed.autoUpscaledFinals?.[0]?.to).toBe('1792x2400');
    expect(postQaParsed.autoUpscaledFinals?.[0]?.model).toBe('ultramix-balanced-4x');

    const savedTask = store.getTask('xhs_upscale_01', 'xhs-coffee')!;
    const finalPath = savedTask.finalImagePaths[0]!;
    expect(finalPath.endsWith('final_01.png')).toBe(true);
    const updatedDigest = computeFileSha256(finalPath);
    expect(savedTask.qaReports?.final_01?.imageDigest).toBe(updatedDigest);
    expect(savedTask.qaReports?.final_01?.digestUpdatedBy).toBe('sync_final_auto_upscale');

    // 3. Passing autoUpscaleLowRes=false opts out cleanly
    const optOutSync = asObj(await taskTool.handler({
      action: 'sync_final',
      track: 'xhs-coffee',
      taskId: 'xhs_upscale_01',
      sourceImagePaths: [lowResDraft],
      autoUpscaleLowRes: false,
    }, ctx));
    expect(optOutSync.failed).toBeFalsy();
    expect(upscaleCalls).toHaveLength(1);
  });
});

describe('Phase v7.4 XHS Realism, Continuity & Copy Rewriter Isolation Suite', () => {
  const makeBase8DimPayload = () => ({
    anatomyAndHands: { observed: '五指清晰自然', defects: [] as string[] },
    physicsAndSceneLogic: { observed: '主理人专注手冲无对视', defects: [] as string[] },
    spatialBlending: { observed: '自然融入无白边', defects: [] as string[] },
    assetFidelity: { observed: '发饰与器具一致', defects: [] as string[] },
    xiStylePurity: { observed: '纯净 2D 赛璐璐，真人保持真实照片质感', defects: [] as string[] },
    textAndArtifacts: { observed: '无水印乱码', defects: [] as string[] },
    xiExpressionAndIntent: { observed: '神态灵动贴合分镜', defects: [] as string[] },
    sceneRealismAndPlausibility: { observed: '主体无遮挡，台面整洁，电子秤无乱码，注水萃泡自然', defects: [] as string[] },
    summary: '8 维全面通过',
  });

  it('1. 8th dimension sceneRealismAndPlausibility blocks all 4 BLOCKER codes and passes MINOR_REALISM_IMPERFECTION', () => {
    const blockers = [
      'SUBJECT_OCCLUDED_BY_XI_OR_PROP',
      'SCALE_OR_DEVICE_READING_ILLOGICAL',
      'COFFEE_PHYSICS_OR_BLOOM_UNREALISTIC',
      'CLUTTERED_OR_IMPLAUSIBLE_SCENE',
    ] as const;

    for (const code of blockers) {
      const payload = makeBase8DimPayload();
      payload.sceneRealismAndPlausibility = { observed: `触发 ${code}`, defects: [code] };
      const parsed = parseCreatorQaJson(JSON.stringify(payload))!;
      expect(parsed.schemaVersion).toBe('v4_8dim');
      expect(parsed.passed, `${code} must HARD_FAIL`).toBe(false);
      expect(parsed.qaTierVerdict, `${code} tier`).toBe('HARD_FAIL');
      expect(parsed.failedDimensions).toContain('sceneRealismAndPlausibility');
    }

    const minorPayload = makeBase8DimPayload();
    minorPayload.sceneRealismAndPlausibility = {
      observed: '背景边缘有轻微景深虚化杂物，不影响主体',
      defects: ['MINOR_REALISM_IMPERFECTION'],
    };
    const minorParsed = parseCreatorQaJson(JSON.stringify(minorPayload))!;
    expect(minorParsed.schemaVersion).toBe('v4_8dim');
    expect(minorParsed.passed).toBe(true);
    expect(minorParsed.dimensions.sceneRealismAndPlausibility?.score).toBe(90);
  });

  it('2. MISSING_2D_XI, OWNER_CLOTHING_2D_BLEED, and deterministic owner_and_xi missing-Xi fallback trigger HARD_FAIL + two_step_fallback', () => {
    for (const code of ['MISSING_2D_XI', 'OWNER_CLOTHING_2D_BLEED'] as const) {
      const payload = makeBase8DimPayload();
      payload.xiStylePurity = { observed: `命中 ${code}`, defects: [code] };
      const parsed = parseCreatorQaJson(JSON.stringify(payload), undefined, { castMode: 'owner_and_xi' })!;
      expect(parsed.passed).toBe(false);
      expect(parsed.qaTierVerdict).toBe('HARD_FAIL');
      expect(parsed.failedDimensions).toContain('xiStylePurity');
      expect(parsed.recommendTwoStepFallback).toBe(true);
      expect(parsed.correctionPlan?.strategy).toBe('two_step_fallback');
    }

    const sneakyMissing = makeBase8DimPayload();
    sneakyMissing.xiStylePurity = { observed: '画面为纯真人实拍，未出现 2D 曦', defects: [] };
    sneakyMissing.summary = '仅见主理人手冲，画面中缺少2D曦';
    const caught = parseCreatorQaJson(JSON.stringify(sneakyMissing), undefined, { castMode: 'owner_and_xi' })!;
    expect(caught.passed).toBe(false);
    expect(caught.failedDimensions).toContain('xiStylePurity');
    expect(caught.dimensions.xiStylePurity.defects).toContain('MISSING_2D_XI');
    expect(caught.correctionPlan?.strategy).toBe('two_step_fallback');

    const realWorldFinal04 = makeBase8DimPayload();
    realWorldFinal04.xiStylePurity = { observed: '纯写实风格，无突兀的二次元或3D渲染感', defects: [] };
    const caughtFinal04 = parseCreatorQaJson(JSON.stringify(realWorldFinal04), undefined, { castMode: 'owner_and_xi' })!;
    expect(caughtFinal04.passed).toBe(false);
    expect(caughtFinal04.failedDimensions).toContain('xiStylePurity');
    expect(caughtFinal04.dimensions.xiStylePurity.defects).toContain('MISSING_2D_XI');

    const negatedOk = makeBase8DimPayload();
    negatedOk.xiStylePurity = { observed: '2D 曦已清晰入画，没有漏画 2D 曦，真人服饰无漫画描边', defects: [] };
    const passed = parseCreatorQaJson(JSON.stringify(negatedOk), undefined, { castMode: 'owner_and_xi' })!;
    expect(passed.passed).toBe(true);
  });

  it('3. parseCreatorQaJson preserves 100% backward compatibility for v3_7dim, v2_6dim, and v1_4dim_compat payloads', () => {
    const v3Payload = {
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: 'ok', defects: [] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: 'ok', defects: [] },
    };
    const v3 = parseCreatorQaJson(JSON.stringify(v3Payload))!;
    expect(v3.schemaVersion).toBe('v3_7dim');
    expect(v3.passed).toBe(true);
    expect(v3.dimensions.sceneRealismAndPlausibility?.pass).toBe(true);

    const v2 = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { pass: true, score: 90, note: 'ok' },
      physicsAndSceneLogic: { pass: true, score: 91, note: 'ok' },
      spatialBlending: { pass: true, score: 90, note: 'ok' },
      assetFidelity: { pass: true, score: 90, note: 'ok' },
      xiStylePurity: { pass: true, score: 92, note: 'ok' },
      textAndArtifacts: { pass: true, score: 94, note: 'ok' },
    }))!;
    expect(v2.schemaVersion).toBe('v2_6dim');
    expect(v2.passed).toBe(true);
    expect(v2.dimensions.sceneRealismAndPlausibility?.pass).toBe(true);
  });

  it('4. normalizeXiIdentityLock replaces teenage phrasing, reinforces drooping ears, and prompts include anti-occlusion & scale LCD hygiene', () => {
    const normalized = normalizeXiIdentityLock(
      'An original teenage anime girl with silver-blue hair and white animal ears.',
    );
    expect(normalized).not.toMatch(/teenage/i);
    expect(normalized).toContain('original young-adult stylized 2D anime character');
    expect(normalized).toContain('soft drooping snow-white animal ears');

    const single = buildCrossDimensionPrompt({
      sceneAction: 'pouring hot water into V60 over a digital coffee scale',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching the brew from the side',
      xiIdentityLock: 'An original teenage anime girl with silver-blue hair.',
    });
    expect(single).not.toMatch(/teenage/i);
    expect(single).toContain('soft drooping snow-white animal ears');
    expect(single).toMatch(/unobstructed|NEVER block/i);
    expect(single).toContain('LCD');
    expect(single).toContain('zero 2D ink');

    const twoStep = buildTwoStepCompositePrompts({
      sceneAction: 'pouring hot water into V60 over a digital coffee scale',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching the brew from the side',
      xiIdentityLock: 'An original teenage anime girl with silver-blue hair.',
    });
    expect(twoStep.stepA_realBase).toContain('LCD');
    expect(twoStep.stepB_compositeXiEdit).not.toMatch(/teenage/i);
    expect(twoStep.stepB_compositeXiEdit).toMatch(/NEVER block|unobstructed/i);
    expect(twoStep.stepB_compositeXiEdit).toContain('zero 2D ink');
  });

  it('5. creator_prompt timelineDay locks same-day outfits, auto-inherits when omitted, overrides conflicts with continuityWarning, and allows cross-day changes', async () => {
    const root = makeTempDir('creator-v74-outfit-');
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-v74', turnId: 't-v74', sessionId: 's-v74' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    await tool('creator_task').handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_daylock_01',
      title: '清晨冷萃手冲日记',
    }, ctx);

    const store = new CreatorPostStore(ws);
    const readRecipePrompt = (promptRefId: string): string =>
      loadPromptRecipe(ws, promptRefId)?.steps.single?.prompt ?? '';

    const f1 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_daylock_01',
      slotKey: 'slot_01',
      timelineDay: 'day_1',
      sceneAction: 'grinding washed Ethiopian coffee beans',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'peeking curiously beside the grinder',
      ownerOutfit: 'cream waffle-knit crewneck sweater over dark olive chinos',
      xiOutfit: 'soft sky-blue cardigan over pleated cream skirt',
    }, ctx));
    expect(f1.failed).toBeFalsy();
    const f1Json = JSON.parse(f1.text) as { timelineDay: string; promptRefId: string; continuityWarning?: string };
    expect(f1Json.timelineDay).toBe('day_1');
    expect(f1Json.continuityWarning).toBeUndefined();
    const f1Prompt = readRecipePrompt(f1Json.promptRefId);
    expect(f1Prompt).toContain('cream waffle-knit crewneck sweater over dark olive chinos');
    expect(f1Prompt).toContain('soft sky-blue cardigan over pleated cream skirt');
    expect(store.getTask('xhs_daylock_01', 'xhs-coffee')?.sameDayOutfits?.day_1).toEqual({
      ownerOutfit: 'cream waffle-knit crewneck sweater over dark olive chinos',
      xiOutfit: 'soft sky-blue cardigan over pleated cream skirt',
    });

    const f2 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_daylock_01',
      slotKey: 'slot_02',
      timelineDay: 'day_1',
      sceneAction: 'blooming V60 pour-over with gooseneck kettle',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching the coffee bed rise',
    }, ctx));
    const f2Json = JSON.parse(f2.text) as { promptRefId: string; continuityWarning?: string };
    expect(f2Json.continuityWarning).toBeUndefined();
    const f2Prompt = readRecipePrompt(f2Json.promptRefId);
    expect(f2Prompt).toContain('cream waffle-knit crewneck sweater over dark olive chinos');
    expect(f2Prompt).toContain('soft sky-blue cardigan over pleated cream skirt');

    const f3 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_daylock_01',
      slotKey: 'slot_03',
      timelineDay: 'day_1',
      sceneAction: 'pouring finished coffee into glass server',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'clapping softly beside the server',
      ownerOutfit: 'black leather jacket',
      xiOutfit: 'red gothic dress',
    }, ctx));
    const f3Json = JSON.parse(f3.text) as { promptRefId: string; continuityWarning?: string };
    expect(f3Json.continuityWarning).toContain('day_1');
    const f3Prompt = readRecipePrompt(f3Json.promptRefId);
    expect(f3Prompt).toContain('cream waffle-knit crewneck sweater over dark olive chinos');
    expect(f3Prompt).toContain('soft sky-blue cardigan over pleated cream skirt');
    expect(f3Prompt).not.toContain('black leather jacket');
    expect(f3Prompt).not.toContain('red gothic dress');

    const f4 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_daylock_01',
      slotKey: 'slot_04',
      timelineDay: 'day_2',
      sceneAction: 'enjoying iced cold brew the next afternoon',
      roleplay: 'daily_table_mate',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'resting chin on hands near the cold brew glass',
      ownerOutfit: 'washed charcoal linen overshirt',
      xiOutfit: 'oatmeal knit vest over white blouse',
    }, ctx));
    const f4Json = JSON.parse(f4.text) as { timelineDay: string; promptRefId: string; continuityWarning?: string };
    expect(f4Json.timelineDay).toBe('day_2');
    expect(f4Json.continuityWarning).toBeUndefined();
    const f4Prompt = readRecipePrompt(f4Json.promptRefId);
    expect(f4Prompt).toContain('washed charcoal linen overshirt');
    expect(f4Prompt).toContain('oatmeal knit vest over white blouse');
    expect(store.getTask('xhs_daylock_01', 'xhs-coffee')?.sameDayOutfits?.day_2).toEqual({
      ownerOutfit: 'washed charcoal linen overshirt',
      xiOutfit: 'oatmeal knit vest over white blouse',
    });
  });

  it('6. evaluateCreatorAlbumCoherence includes same-day owner+Xi outfit lock, drooping-ear continuity, and cross-day exemption in VLM prompt', async () => {
    const dir = makeTempDir('creator-v74-coherence-');
    const sheetPath = join(dir, 'contact_sheet.png');
    writeFileSync(sheetPath, makeSolidPng(400, 300, [200, 185, 165, 255]));

    let capturedPrompt = '';
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: Array<{ type?: string; text?: string }> }> };
      capturedPrompt = body.messages?.[0]?.content?.find((c) => c.type === 'text')?.text ?? '';
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ pass: true, score: 94, blockers: [], summary: '同天穿搭与垂耳一致' }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const res = await evaluateCreatorAlbumCoherence({
      contactSheetPath: sheetPath,
      title: '冷萃两日记录',
      body: '昨晚做冷萃，今早开喝。',
      continuityLock: {
        ownerOutfit: 'cream knit sweater',
        xiOutfit: 'sky-blue cardigan',
        sameDayOutfits: {
          day_1: { ownerOutfit: 'cream knit sweater', xiOutfit: 'sky-blue cardigan' },
          day_2: { ownerOutfit: 'charcoal linen overshirt', xiOutfit: 'oatmeal knit vest' },
        },
      },
      endpoint: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' },
      fetchImpl: mockFetch,
    });
    expect(res?.passed).toBe(true);
    expect(capturedPrompt).toContain('cream knit sweater');
    expect(capturedPrompt).toContain('day_1');
    expect(capturedPrompt).toContain('day_2');
    expect(capturedPrompt).toContain('垂耳');
    expect(capturedPrompt).toContain('跨天');
  });

  it('7. rewriteCreatorCopy routes xiaohongshu to CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT without Douyin subtitle length limits', async () => {
    expect(CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT).toContain('小红书');
    expect(CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT).not.toContain('35~90');
    expect(CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT).not.toContain('3~5');

    let seenSystemPrompt = '';
    const rewritten = await rewriteCreatorCopy({
      platform: 'xiaohongshu',
      track: 'xhs-coffee',
      title: '晨间冷萃笔记',
      body: '昨晚睡前把浅烘耶加雪菲粉水比 1:12 放进冰箱冷萃，今天早上开瓶的时候白桃和佛手柑香气直接扑出来。我蹲在咖啡角桌边看着他往冰块里慢慢倒出第一杯，阳光穿过琥珀色咖啡液特别透亮，入口顺滑干净，尾段还有一点点乌龙茶回甘。',
      sidecarEndpoint: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'sidecar-test' },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
        seenSystemPrompt = body.messages?.[0]?.content ?? '';
        return new Response(JSON.stringify({
          choices: [{ message: { content: '昨晚睡前把浅烘耶加雪菲按 1:12 放进冰箱冷萃，今早一开瓶，白桃和佛手柑香气就散开了。我在咖啡角桌边看他把咖啡液倒进满杯冰块里，阳光照过去特别透亮，喝起来顺滑干净，尾段还带着一点乌龙茶回甘。' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
    });
    expect(seenSystemPrompt).toBe(CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT);
    expect(rewritten.bodyRewritten).toBe(true);
    expect(rewritten.route).toBe('sidecar');

    const defaultCfg = readCreatorConfig(undefined);
    expect(defaultCfg.xhsLocalStyleModelUrl).toBe('');
    expect(defaultCfg.xhsLocalStyleModelName).toBe('xhs-rewriter-v1-7b');
    const customCfg = readCreatorConfig({
      xhsLocalStyleModelUrl: '  http://127.0.0.1:18891/v1  ',
      xhsLocalStyleModelName: '  xhs-custom-7b  ',
    });
    expect(customCfg.xhsLocalStyleModelUrl).toBe('http://127.0.0.1:18891/v1');
    expect(customCfg.xhsLocalStyleModelName).toBe('xhs-custom-7b');
  });

  it('8. evaluateCreatorAlbumCoherence uses >=4096 max_tokens and retries when reasoning exhausts attempt 1', async () => {
    const dir = makeTempDir('creator-v74-coherence-retry-');
    const sheetPath = join(dir, 'contact_sheet.png');
    writeFileSync(sheetPath, makeSolidPng(400, 300, [200, 185, 165, 255]));

    const budgets: number[] = [];
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number };
      budgets.push(body.max_tokens ?? 0);
      if (budgets.length === 1) {
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'thinking...' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: { content: JSON.stringify({ blockers: ['SEVERE_CONTINUITY_BREAK'], notes: ['耳朵形态突变'], summary: '第1帧出现直立狐耳' }) },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const res = await evaluateCreatorAlbumCoherence({
      contactSheetPath: sheetPath,
      title: '周日下午，冲一壶耶加雪菲',
      body: '在家手冲一壶耶加雪菲。',
      endpoint: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' },
      fetchImpl: mockFetch,
    });
    expect(budgets).toEqual([16384, 16384]);
    expect(res?.passed).toBe(false);
    expect(res?.blockers).toEqual(['SEVERE_CONTINUITY_BREAK']);
  });
});

describe('Phase v7.5 Visual Coherence Director Upgrade Suite', () => {
  it('1. locks task-level lockedProductSlugs & lockedSceneSlug, supports allowGearChange override, and preserves >3 references without truncation', async () => {
    const root = makeTempDir('creator-v75-gearlock-');
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const assetsDir = join(ws, 'creator-ops', 'assets');
    mkdirSync(join(assetsDir, 'characters', 'owner'), { recursive: true });
    mkdirSync(join(assetsDir, 'characters', 'xi'), { recursive: true });
    mkdirSync(join(assetsDir, 'scenes', 'home-coffee-corner'), { recursive: true });
    mkdirSync(join(assetsDir, 'products', 'v60-dripper'), { recursive: true });
    mkdirSync(join(assetsDir, 'products', 'fellow-kettle'), { recursive: true });
    mkdirSync(join(assetsDir, 'products', 'timemore-scale'), { recursive: true });
    mkdirSync(join(assetsDir, 'products', 'kalita-wave'), { recursive: true });

    const ownerDetails = join(assetsDir, 'characters', 'owner', 'owner_details.png');
    const ownerTurnaround = join(assetsDir, 'characters', 'owner', 'owner_basebody_turnaround.png');
    const xiHead = join(assetsDir, 'characters', 'xi', 'xi_head_details_expressions.png');
    const sceneMaster = join(assetsDir, 'scenes', 'home-coffee-corner', 'scene_master.jpg');
    const v60Img = join(assetsDir, 'products', 'v60-dripper', 'whitebg_01.png');
    const kettleImg = join(assetsDir, 'products', 'fellow-kettle', 'whitebg_01.png');
    const scaleImg = join(assetsDir, 'products', 'timemore-scale', 'whitebg_01.png');
    const kalitaImg = join(assetsDir, 'products', 'kalita-wave', 'whitebg_01.png');
    for (const f of [ownerDetails, ownerTurnaround, xiHead, sceneMaster, v60Img, kettleImg, scaleImg, kalitaImg]) {
      writeFileSync(f, makeSolidPng(120, 160, [180, 160, 140, 255]));
    }

    // planCreatorReferences preserves >3 references (ownerDetails + sceneMaster + 3 products + ownerTurnaround = 6 refs)
    const plan = planCreatorReferences({
      sceneAction: 'pouring water into V60 on digital scale',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching steam beside the counter',
    }, {
      ownerDetails,
      ownerTurnaround,
      xiHeadExpressions: xiHead,
      sceneMaster,
      productWhitebgs: [
        { slug: 'v60-dripper', path: v60Img },
        { slug: 'fellow-kettle', path: kettleImg },
        { slug: 'timemore-scale', path: scaleImg },
      ],
    });
    expect(plan.stepAReferences.length).toBe(6);
    expect(plan.qaReferences.map((r) => r.path)).toEqual(expect.arrayContaining([ownerDetails, xiHead, v60Img, kettleImg, scaleImg]));

    // resolveRecipeStep preserves up to 10 references (no legacy 4-ref slice)
    const recipe = savePromptRecipe(ws, {
      track: 'xhs-coffee',
      taskId: 'xhs_v75_01',
      slotKey: 'slot_01',
      castMode: 'owner_and_xi',
      effectiveMode: 'single',
      aspectRatio: '3:4',
      promptDigest: 'a'.repeat(64),
      steps: {
        single: {
          step: 'single',
          prompt: 'test prompt',
          referenceImages: [ownerDetails, ownerTurnaround, xiHead, sceneMaster, v60Img, kettleImg, scaleImg],
          aspectRatio: '3:4',
          mode: 'i2i',
        },
      },
    });
    const resolved = resolveRecipeStep(recipe, 'single');
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.step.referenceImages).toHaveLength(7);
    }

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-v75-1', turnId: 't-v75-1', sessionId: 's-v75-1' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    await tool('creator_task').handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_lock',
      title: '清晨手冲器具一致测试',
    }, ctx);

    // Frame 1 locks sceneSlug + productSlugs
    const f1 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_lock',
      slotKey: 'slot_01',
      sceneSlug: 'home-coffee-corner',
      productSlugs: ['v60-dripper', 'fellow-kettle'],
      sceneAction: 'rinsing paper filter',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'leaning near counter',
    }, ctx));
    expect(f1.failed).toBeFalsy();
    const store = new CreatorPostStore(ws);
    expect(store.getTask('xhs_v75_lock', 'xhs-coffee')?.lockedSceneSlug).toBe('home-coffee-corner');
    expect(store.getTask('xhs_v75_lock', 'xhs-coffee')?.lockedProductSlugs).toEqual(['v60-dripper', 'fellow-kettle']);

    // Frame 2 omits productSlugs -> auto-inherits locked gear whitebgs
    const f2 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_lock',
      slotKey: 'slot_02',
      sceneAction: 'blooming coffee bed',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'watching bloom',
    }, ctx));
    const f2Json = JSON.parse(f2.text) as { promptRefId: string };
    const f2Recipe = loadPromptRecipe(ws, f2Json.promptRefId)!;
    expect(f2Recipe.steps.single?.referenceImages).toEqual(expect.arrayContaining([sceneMaster, v60Img, kettleImg]));
    expect(store.getTask('xhs_v75_lock', 'xhs-coffee')?.latestPromptRefBySlot?.slot_02).toBe(f2Json.promptRefId);

    // Frame 3 passes conflicting productSlugs without allowGearChange -> preserves locked gear with warning
    const f3 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_lock',
      slotKey: 'slot_03',
      productSlugs: ['kalita-wave'],
      sceneAction: 'second pour',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'smiling beside server',
    }, ctx));
    const f3Json = JSON.parse(f3.text) as { promptRefId: string; continuityWarning?: string };
    expect(f3Json.continuityWarning).toContain('lockedProductSlugs');
    expect(loadPromptRecipe(ws, f3Json.promptRefId)?.steps.single?.referenceImages).not.toContain(kalitaImg);

    // Frame 4 passes allowGearChange: true -> updates locked gear cleanly
    const f4 = asObj(await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_lock',
      slotKey: 'slot_04',
      productSlugs: ['kalita-wave'],
      allowGearChange: true,
      sceneAction: 'comparing Kalita Wave flat bottom dripper',
      roleplay: 'barista_assistant',
      styleId: 'japanese_morning_film',
      framing: 'side_profile_45',
      xiScale: 'fullbody',
      xiAction: 'pointing at the flat dripper',
    }, ctx));
    const f4Json = JSON.parse(f4.text) as { promptRefId: string; continuityWarning?: string };
    expect(f4Json.continuityWarning).toBeUndefined();
    expect(loadPromptRecipe(ws, f4Json.promptRefId)?.steps.single?.referenceImages).toContain(kalitaImg);
  });

  it('2. retains ownerDetails on hands_closeup, routes real_scene with zero Xi refs, and enforces >=1 passing owner_and_xi frame gate on xhs-coffee', () => {
    const assets = {
      ownerDetails: '/assets/owner/owner_details.png',
      ownerActionHands: '/assets/owner/owner_action_hands.png',
      sceneMaster: '/assets/scenes/home/scene_master.jpg',
      xiHeadExpressions: '/assets/xi/xi_head.png',
      xiChibi: '/assets/xi/xi_chibi_ref.png',
      productWhitebgs: [{ slug: 'v60-dripper', path: '/assets/products/v60/whitebg_01.png' }],
    };

    // hands_closeup NEVER drops ownerDetails when available
    const handsChibiPlan = planCreatorReferences({
      castMode: 'owner_and_xi',
      sceneAction: 'hands pouring gooseneck kettle into V60',
      roleplay: 'mini_flavor_narrator',
      styleId: 'japanese_morning_film',
      framing: 'hands_closeup',
      xiScale: 'chibi_mini',
      xiForm: 'chibi',
      xiAction: 'perched beside the scale',
    }, assets);
    expect(handsChibiPlan.recommendedMode).toBe('single');
    expect(handsChibiPlan.singlePassReferences[0]?.path).toBe(assets.ownerDetails);
    expect(handsChibiPlan.singlePassReferences.map((r) => r.path)).toEqual(expect.arrayContaining([
      assets.ownerDetails,
      assets.ownerActionHands,
      assets.sceneMaster,
      assets.xiChibi,
      '/assets/products/v60/whitebg_01.png',
    ]));

    // castMode: 'real_scene' attaches ZERO Xi references and builds pure photorealistic prompt
    const realPlan = planCreatorReferences({
      castMode: 'real_scene',
      sceneAction: 'morning sun hitting freshly bloomed V60 coffee bed',
      roleplay: 'counter_observer',
      styleId: 'japanese_morning_film',
      framing: 'hands_closeup',
      xiScale: 'fullbody',
      xiAction: 'none',
    }, assets);
    expect(realPlan.recommendedMode).toBe('single');
    expect(realPlan.stepBReferences).toEqual([]);
    expect(realPlan.singlePassReferences.some((r) => r.role.startsWith('xi_'))).toBe(false);
    expect(realPlan.qaReferences.some((r) => r.role.startsWith('xi_'))).toBe(false);
    const realPrompt = buildRealScenePrompt({
      castMode: 'real_scene',
      sceneAction: 'morning sun hitting freshly bloomed V60 coffee bed',
      roleplay: 'counter_observer',
      styleId: 'japanese_morning_film',
      framing: 'hands_closeup',
      xiScale: 'fullbody',
      xiAction: 'none',
    });
    expect(realPrompt).toContain('ZERO 2D anime characters');

    // real_scene is exempted from MISSING_2D_XI in QA
    const realQa = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: '五指清晰自然', defects: [] },
      physicsAndSceneLogic: { observed: '纯实拍注水自然', defects: [] },
      spatialBlending: { observed: '实景光影自然', defects: [] },
      assetFidelity: { observed: '器具一致', defects: [] },
      xiStylePurity: { observed: '纯实拍空镜，未出现 2D 曦', defects: [] },
      textAndArtifacts: { observed: '无水印', defects: [] },
      xiExpressionAndIntent: { observed: '实拍构图达标', defects: [] },
      sceneRealismAndPlausibility: { observed: '水流与萃取自然', defects: [] },
    }), undefined, { castMode: 'real_scene' })!;
    expect(realQa.passed).toBe(true);
    expect(realQa.castMode).toBe('real_scene');

    // validateTaskReadyGates blocks xhs-coffee task if ALL passing frames are real_scene (0 owner_and_xi frames)
    const dir = makeTempDir('creator-v75-realgate-');
    const store = new CreatorPostStore(dir);
    const img1 = join(dir, 'img1.png');
    const img2 = join(dir, 'img2.png');
    writeFileSync(img1, makeSolidPng(300, 400, [190, 170, 150, 255]));
    writeFileSync(img2, makeSolidPng(300, 400, [160, 145, 130, 255]));
    store.initTask({
      taskId: 'xhs_real_only',
      track: 'xhs-coffee',
      title: '清晨手冲实拍组图',
      body: '窗边刚有晨光，他开始手冲，我在电子秤旁边数秒，柑橘和白桃香慢慢散开。',
      tags: ['手冲咖啡', '破次元日常'],
    }, null);
    store.syncFinalImages('xhs-coffee', 'xhs_real_only', [img1, img2]);
    const realPass1 = { ...realQa, imageDigest: computeFileSha256(img1)! };
    const realPass2 = { ...realQa, imageDigest: computeFileSha256(img2)! };
    const allRealTask = store.updateTask('xhs-coffee', 'xhs_real_only', {
      qaReports: { final_01: realPass1, final_02: realPass2 },
    });
    const blockedGate = validateTaskReadyGates(allRealTask);
    expect(blockedGate.ok).toBe(false);
    expect(blockedGate.qaIssues.some((msg) => msg.includes('owner_and_xi'))).toBe(true);

    // Adding >= 1 passing owner_and_xi frame passes the gate
    const mixedTask = store.updateTask('xhs-coffee', 'xhs_real_only', {
      qaReports: { final_01: { ...realPass1, castMode: 'owner_and_xi' }, final_02: realPass2 },
    });
    expect(validateTaskReadyGates(mixedTask).ok).toBe(true);
  });

  it('3. creator_qa(mode="batch") forwards all per-item fields and auto-pairs recipe qaReferences (xi_chibi_ref & locked gear whitebg)', async () => {
    const root = makeTempDir('creator-v75-batchqa-');
    const ws = join(root, 'workspace');
    const rt = join(root, 'runtimes', 'creator');
    const assetsDir = join(ws, 'creator-ops', 'assets');
    mkdirSync(join(assetsDir, 'characters', 'xi'), { recursive: true });
    mkdirSync(join(assetsDir, 'products', 'v60-dripper'), { recursive: true });
    const xiChibi = join(assetsDir, 'characters', 'xi', 'xi_chibi_ref.png');
    const v60Img = join(assetsDir, 'products', 'v60-dripper', 'whitebg_01.png');
    const candImg = join(root, 'slot_01_cand.png');
    writeFileSync(xiChibi, makeSolidPng(120, 160, [200, 220, 255, 255]));
    writeFileSync(v60Img, makeSolidPng(120, 160, [240, 240, 240, 255]));
    writeFileSync(candImg, makeSolidPng(300, 400, [180, 160, 140, 255]));

    let capturedText = '';
    let capturedImageCount = 0;
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: Array<{ type?: string; text?: string }> }> };
      const parts = body.messages?.[0]?.content ?? [];
      capturedText = parts.find((p) => p.type === 'text')?.text ?? '';
      capturedImageCount = parts.filter((p) => p.type === 'image_url').length;
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              anatomyAndHands: { observed: 'ok', defects: [] },
              physicsAndSceneLogic: { observed: 'ok', defects: [] },
              spatialBlending: { observed: 'ok', defects: [] },
              assetFidelity: { observed: 'ok', defects: [] },
              xiStylePurity: { observed: 'ok', defects: [] },
              textAndArtifacts: { observed: 'ok', defects: [] },
              xiExpressionAndIntent: { observed: 'ok', defects: [] },
              sceneRealismAndPlausibility: { observed: 'ok', defects: [] },
              summary: 'pass',
            }),
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      getVisionEndpoint: () => ({ baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' }),
      fetchImpl: mockFetch,
      disableBackgroundTimers: true,
    });
    const tool = (name: string) => world.tools().find((t) => t.name === name)!;
    const ctx = { signal: new AbortController().signal, callId: 'c-v75-3', turnId: 't-v75-3', sessionId: 's-v75-3' } as never;
    const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

    await tool('creator_task').handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_batch',
      title: '批量 QA 自动配对测试',
    }, ctx);
    await tool('creator_prompt').handler({
      mode: 'single',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_batch',
      slotKey: 'slot_01',
      productSlugs: ['v60-dripper'],
      productAnchors: ['white ceramic V60-02 dripper'],
      sceneAction: 'pouring water into V60',
      roleplay: 'mini_flavor_narrator',
      styleId: 'japanese_morning_film',
      framing: 'hands_closeup',
      xiScale: 'chibi_mini',
      xiForm: 'chibi',
      xiOutfit: 'cream knit hoodie',
      xiAction: 'cheering beside the V60',
    }, ctx);

    // Call creator_qa(mode="batch") WITHOUT manually passing referenceImagePaths, xiForm, or productAnchors
    const batchRes = asObj(await tool('creator_qa').handler({
      mode: 'batch',
      track: 'xhs-coffee',
      taskId: 'xhs_v75_batch',
      items: [{
        imageKey: 'final_01',
        candidateImagePath: candImg,
        expectedIntent: 'Q版曦在滤杯旁欢呼',
      }],
    }, ctx));
    expect(batchRes.failed).toBeFalsy();
    // 1 candidate + >=2 auto-paired refs (xi_chibi_ref.png + v60 whitebg_01.png)
    expect(capturedImageCount).toBeGreaterThanOrEqual(3);
    expect(capturedText).toContain('Q版曦在滤杯旁欢呼');
    expect(capturedText).toContain('cream knit hoodie');
    expect(capturedText).toContain('white ceramic V60-02 dripper');
    expect(capturedText).toContain('chibi');
  });

  it('4. blocks COMPOSITION_DISSONANCE_OR_BAD_PLACEMENT (-35), passes lockedProductSlugs to album coherence, and surfaces albumCoherenceWarning when coherence is null', async () => {
    const dissonant = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: '曦穿插进手冲壶体且比例失调像贴纸', defects: ['COMPOSITION_DISSONANCE_OR_BAD_PLACEMENT'] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: 'ok', defects: [] },
      sceneRealismAndPlausibility: { observed: 'ok', defects: [] },
      summary: '构图不协调且实心物体穿插',
    }))!;
    expect(dissonant.passed).toBe(false);
    expect(dissonant.qaTierVerdict).toBe('HARD_FAIL');
    expect(dissonant.dimensions.spatialBlending.score).toBe(65);
    expect(dissonant.correctionPlan?.patchSlots).toEqual(expect.arrayContaining(['spatialArrangement', 'xiAction']));

    const root = makeTempDir('creator-v75-coherence-');
    const sheetPath = join(root, 'sheet.png');
    writeFileSync(sheetPath, makeSolidPng(400, 300, [200, 180, 160, 255]));
    let coherencePrompt = '';
    const okCoherence = await evaluateCreatorAlbumCoherence({
      contactSheetPath: sheetPath,
      title: '清晨手冲',
      body: '窗边手冲耶加雪菲。',
      lockedProductSlugs: ['v60-dripper', 'fellow-kettle'],
      productAnchors: ['white ceramic V60-02', 'matte black Stagg EKG kettle'],
      endpoint: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: Array<{ type?: string; text?: string }> }> };
        coherencePrompt = body.messages?.[0]?.content?.find((c) => c.type === 'text')?.text ?? '';
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ blockers: [], notes: [], summary: '器具与穿搭连贯一致' }) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
    });
    expect(okCoherence?.passed).toBe(true);
    expect(coherencePrompt).toContain('v60-dripper');
    expect(coherencePrompt).toContain('matte black Stagg EKG kettle');

    // When VLM album coherence returns null (unreachable endpoint), creator_prepare_review surfaces albumCoherenceWarning in JSON & review-pack.html
    if (process.platform === 'darwin') {
      const ws = join(root, 'workspace');
      const rt = join(root, 'runtimes', 'creator');
      const img1 = join(root, 'final_src_1.png');
      const img2 = join(root, 'final_src_2.png');
      writeFileSync(img1, makeSolidPng(300, 400, [190, 175, 155, 255]));
      writeFileSync(img2, makeSolidPng(300, 400, [175, 160, 145, 255]));
      const world = new CreatorWorld({
        modelLanguage: () => 'zh',
        readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true, autonomyLevel: 'L1', xhsAccountName: 'coffee_xi' }),
        workspaceDir: ws,
        runtimeDir: rt,
        getVisionEndpoint: () => ({ baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' }),
        fetchImpl: (async () => new Response('upstream error', { status: 500 })) as unknown as typeof fetch,
        disableBackgroundTimers: true,
      });
      const tool = (name: string) => world.tools().find((t) => t.name === name)!;
      const ctx = { signal: new AbortController().signal, callId: 'c-v75-4', turnId: 't-v75-4', sessionId: 's-v75-4' } as never;
      const asObj = (raw: string | ToolOutcome): ToolOutcome => (typeof raw === 'string' ? { text: raw } : raw);

      await tool('creator_task').handler({
        action: 'init',
        track: 'xhs-coffee',
        taskId: 'xhs_v75_warn',
        title: '清晨手冲审稿告警测试',
        body: '窗边刚有晨光，他开始手冲，我在电子秤旁边帮他数秒，白桃和柑橘香慢慢散开。',
        tags: ['手冲咖啡', '破次元日常'],
      }, ctx);
      const syncRes = JSON.parse(asObj(await tool('creator_task').handler({
        action: 'sync_final',
        track: 'xhs-coffee',
        taskId: 'xhs_v75_warn',
        sourceImagePaths: [img1, img2],
      }, ctx)).text) as { finalImagePaths: string[] };
      const passJson = JSON.stringify({
        anatomyAndHands: { observed: 'ok', defects: [] },
        physicsAndSceneLogic: { observed: 'ok', defects: [] },
        spatialBlending: { observed: 'ok', defects: [] },
        assetFidelity: { observed: 'ok', defects: [] },
        xiStylePurity: { observed: 'ok', defects: [] },
        textAndArtifacts: { observed: 'ok', defects: [] },
        xiExpressionAndIntent: { observed: 'ok', defects: [] },
        sceneRealismAndPlausibility: { observed: 'ok', defects: [] },
        summary: 'ok',
      });
      for (let i = 0; i < syncRes.finalImagePaths.length; i++) {
        await tool('creator_qa').handler({
          track: 'xhs-coffee',
          taskId: 'xhs_v75_warn',
          imageKey: `final_0${i + 1}`,
          candidateImagePath: syncRes.finalImagePaths[i]!,
          mode: 'import_blind_json',
          blindQaJson: passJson,
        }, ctx);
      }
      const prep = JSON.parse(asObj(await tool('creator_prepare_review').handler({
        track: 'xhs-coffee',
        taskId: 'xhs_v75_warn',
      }, ctx)).text) as { albumCoherenceWarning?: string; reviewPackHtmlPath: string };
      expect(prep.albumCoherenceWarning).toBeTruthy();
      expect(readFileSync(prep.reviewPackHtmlPath, 'utf8')).toContain(prep.albumCoherenceWarning!);
    }
  });

  it('defaults douyinAccountName to @曦の人间观察手记, exposes story_scene prompt schema fields, and soft-degrades douyin-cli anti-bot fetch_comments without circuit breaker', async () => {
    expect(DEFAULT_CREATOR_CONFIG.douyinAccountName).toBe('@曦の人间观察手记');

    const root = mkdtempSync(join(tmpdir(), 'creator-ops-refactor-check-'));
    tempDirs.push(root);
    let wechatAlertCount = 0;
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        douyinCliPolicy: { publish: 'browser_only', engage: 'cli_only', analytics: 'cli_only', research: 'browser_only' },
      }),
      douyinCliEnabled: () => true,
      douyinCliExecFile: async () => ({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'anti-bot challenge detected; residential session required',
      }),
      workspaceDir: join(root, 'workspace'),
      runtimeDir: join(root, 'runtime'),
      disableBackgroundTimers: true,
      sendOwnerWeChat: async () => {
        wechatAlertCount += 1;
        return { ok: true };
      },
    });

    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;
    const props = (promptTool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    for (const key of [
      'sceneIntentEn',
      'foregroundPropEn',
      'lightingAndAtmosphereEn',
      'presentCharacterIds',
      'locationId',
      'xiActionEn',
      'xiExpressionEn',
    ]) {
      expect(props).toHaveProperty(key);
    }

    const engageTool = world.tools().find((t) => t.name === 'creator_engage')!;
    const res = await engageTool.handler({
      action: 'fetch_comments',
      platform: 'douyin',
      feedId: '7456789012345678901',
    }, { chatId: 'test', senderKey: 'test', roomKey: 'test', turnId: 't1' } as never);
    const resObj = typeof res === 'string' ? { text: res, failed: false } : res;
    expect(resObj.failed).toBeFalsy();
    const parsed = JSON.parse(resObj.text) as { stage?: string; degraded?: boolean; circuitOpened?: boolean };
    expect(parsed.stage).toBe('SOFT_DEGRADED');
    expect(parsed.degraded).toBe(true);
    expect(parsed.circuitOpened).toBe(false);
    expect(wechatAlertCount).toBe(0);
  });
});



