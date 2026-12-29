import { describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionGate } from '../core/action-gate.ts';
import { ActionReceiptLedger } from '../core/action-receipts.ts';
import { JsonlEventStore } from '../vendor/cortico/src/core/event-store.ts';
import type { WorldHost } from 'cortico/core/types.ts';
import {
  InboundMessageBatcher,
  WeChatWorld,
  readWeChatConfig,
  type WeChatInboundMessage,
  type WeChatTransport,
} from '../core/worlds/wechat/index.ts';
import { WeChatUseStdioTransport } from '../core/worlds/wechat/transport.ts';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function makeStressHarness(opts: {
  allowedGroupChats?: string[];
  allowedPrivateUsers?: string[];
  inboundBatchWindowMs?: number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-stress-test-'));
  const media = join(dir, 'media');
  mkdirSync(media);
  const cfg = readWeChatConfig({
    allowedPrivateUsers: opts.allowedPrivateUsers ?? ['wxid_owner', 'wxid_friend_dm'],
    ownerIds: ['wxid_owner'],
    allowedGroupChats: opts.allowedGroupChats ?? ['group_a@chatroom', 'group_b@chatroom'],
    requireSendApproval: false,
    humanPacingEnabled: false,
    inboundEnabled: false,
    inboundBatchWindowMs: opts.inboundBatchWindowMs ?? 30,
    sendDelayMs: 0,
    bubbleGapMinMs: 0,
    bubbleGapMaxMs: 0,
  });
  const receipts = new ActionReceiptLedger(join(dir, 'receipts.json'));
  const gate = new ActionGate({
    platformWrites: () => true,
    imageGeneration: () => true,
    imageSaving: () => true,
    mediaUpload: () => true,
    computerInput: () => true,
    desktopTargetAllowed: () => false,
    wechatSendAllowed: () => true,
  });
  const sent: Array<{ chatId: string; text: string; at: number }> = [];
  const empty = async () => ({ text: '[]', isError: false });
  const transport: WeChatTransport = {
    getStatus: async () => ({
      installed: true,
      cliPath: 'cli',
      readMcpPath: 'read',
      sendMcpPath: 'send',
      replicaBundleId: cfg.replicaBundleId,
      managedAccountId: 'wxid_xi',
      submissionReady: true,
      sendBackend: 'cli',
      doctorSummary: 'ready',
    }),
    listSessions: empty,
    listContacts: empty,
    getHistory: empty,
    searchMessages: empty,
    getImage: async ({ serverId }) => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        isError: false,
        text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64, serverId }] }),
      };
    },
    transcribeAudio: async (serverId) => {
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, transcript: `语音内容_${serverId}`, rawText: `语音内容_${serverId}` };
    },
    synthesizeVoice: async () => ({ ok: false, error: 'not needed' }),
    sendMessage: async (chatId, text) => {
      await new Promise((r) => setTimeout(r, 20));
      sent.push({ chatId, text, at: Date.now() });
      return {
        text: JSON.stringify({ status: 'submitted_unconfirmed', submitted: true }),
        structured: { status: 'submitted_unconfirmed', submitted: true },
        isError: false,
        ambiguous: true,
      };
    },
    close: async () => {},
  };
  const world = new WeChatWorld({
    modelLanguage: () => 'zh',
    readConfig: () => cfg,
    gate,
    receipts: () => receipts,
    confirmSend: async () => true,
    transport,
    outboundRoots: () => [media],
    socialDataDir: join(dir, 'wechat'),
  });
  return { dir, cfg, world, sent, transport };
}

function makeSocialHost(
  dir: string,
  request: (req: { brief: string; tools: string[] }) => Promise<{ text: string } | { error: string }>,
): WorldHost {
  const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'stress' });
  return {
    pushEvent: async (e: Parameters<WorldHost['pushEvent']>[0]) => { store.append({ ...e, origin: e.origin ?? 'external', blobs: undefined }); },
    store,
    cognition: { request: async (req: { brief: string; tools: string[] }) => request(req) },
    log: { info() {}, warn() {}, error() {}, debug() {}, emit() {} },
  } as unknown as WorldHost;
}

describe('WeChat High-Burst Stress & Resilience Suite', () => {
  it('Scenario 1: anti-starvation maxWaitMs + latest-wins turn coalescing handles a 30-message rapid flood without LLM avalanche', async () => {
    // 1a. Verify InboundMessageBatcher enforces maxWaitMs so continuous rapid bursts never starve
    const batchFlushes: Array<{ count: number; text: string; elapsed: number }> = [];
    const tStart = Date.now();
    const batcher = new InboundMessageBatcher(
      () => 50,
      (merged, count) => { batchFlushes.push({ count, text: merged.text, elapsed: Date.now() - tStart }); },
      () => 140,
    );
    const baseMsg: WeChatInboundMessage = {
      chatId: 'group_a@chatroom', senderId: 'wxid_owner', isGroup: true, isMentionedMe: true, fromSelf: false, text: 'ping',
    };
    for (let i = 1; i <= 8; i++) {
      batcher.enqueue({ ...baseMsg, text: `连发消息#${i}` });
      await new Promise((r) => setTimeout(r, 25)); // faster than 50ms debounce window!
    }
    await vi.waitFor(() => expect(batchFlushes.length).toBeGreaterThanOrEqual(1), { timeout: 1_500 });
    expect(batchFlushes[0]!.elapsed).toBeLessThan(350);
    batcher.clearAll();

    // 1b. Flood 30 rapid messages into an active group while cognition+send takes 60ms per turn
    const h = makeStressHarness({ inboundBatchWindowMs: 60 });
    const briefs: Array<{ history: Array<{ role: string; text: string }> }> = [];
    let llmCalls = 0;
    const host = makeSocialHost(h.dir, async (req) => {
      llmCalls += 1;
      const parsed = JSON.parse(req.brief) as { history: Array<{ role: string; text: string }> };
      briefs.push(parsed);
      await new Promise((r) => setTimeout(r, 45));
      return { text: `合批回复#${llmCalls}（收到最新进度）` };
    });
    await h.world.start(host);
    try {
      const t0 = Date.now();
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '@曦 压测开始#0', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0,
      });
      // Fire 29 more messages rapidly (every 15ms) across 3 speakers
      const observePromises: Array<Promise<void>> = [];
      for (let i = 1; i <= 29; i++) {
        const speaker = i % 3 === 0 ? { id: 'wxid_u2', name: '阿明' } : i % 3 === 1 ? { id: 'wxid_owner', name: '哥' } : { id: 'wxid_u3', name: '小雨' };
        observePromises.push(h.world.observeGroupMessage({
          chatId: 'group_a@chatroom', senderId: speaker.id, senderName: speaker.name,
          text: `高频刷屏消息#${i}`, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + i * 10,
        }));
        await new Promise((r) => setTimeout(r, 12));
      }
      await Promise.all(observePromises);

      // Wait for coalesced drain to complete and deliver a reply covering the final message (#29)
      await vi.waitFor(() => {
        const lastHist = briefs[briefs.length - 1]?.history ?? [];
        expect(lastHist.some((m) => m.text.includes('高频刷屏消息#29'))).toBe(true);
        expect(h.sent.some((s) => s.text.includes(`合批回复#${briefs.length}`))).toBe(true);
      }, { timeout: 5_000 });

      // Each speaker repeats within 60ms; per-speaker batching and coalescing bound the total turns.
      expect(llmCalls).toBeGreaterThanOrEqual(1);
      expect(llmCalls).toBeLessThanOrEqual(6);
      expect(h.sent.length).toBeGreaterThanOrEqual(1);
      expect(h.sent.length).toBeLessThanOrEqual(llmCalls);
    } finally {
      await h.world.stop();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it('Scenario 2: mixed multi-speaker burst (text + 5 images + 3 voices + 2 pats + @other) with priority CLI lock (send preempts queued image gets, zero LLDB overlap)', async () => {
    // 2a. Verify WeChatUseStdioTransport priority CLI lock: high-priority send preempts queued normal-priority image gets with zero overlap
    const cliDir = mkdtempSync(join(tmpdir(), 'wechat-stress-cli-'));
    const cmd = join(cliDir, 'wechat-prio-fixture');
    const traceFile = join(cliDir, 'trace.jsonl');
    const imgFile = join(cliDir, 'img.png');
    writeFileSync(imgFile, Buffer.from(TINY_PNG_B64, 'base64'));
    writeFileSync(cmd, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const op = args.includes('image')
  ? 'image:' + args[args.indexOf('get') + 1]
  : (args.includes('--dry-run') ? 'send-dry' : 'send');
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ phase: 'start', op }) + '\n');
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ phase: 'end', op }) + '\n');
  if (op.startsWith('image:')) {
    console.log(JSON.stringify({ absolutePath: ${JSON.stringify(imgFile)}, mime: 'image/png' }));
  } else if (op === 'send-dry') {
    console.log(JSON.stringify({ ok: true, dry_run: true, expected_account: 'wxid_xi', resolved_wxid: 'group_a@chatroom' }));
  } else {
    console.log(JSON.stringify({ status: 'submitted_unconfirmed', submitted: true, request_id: 'prio-send' }));
  }
}, 25);
`);
    chmodSync(cmd, 0o700);
    const cliTransport = new WeChatUseStdioTransport(() => ({
      cliCommand: cmd, readMcpCommand: 'unused', sendMcpCommand: 'unused',
      replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
    }));
    try {
      // Queue 4 image decrypts first, then 1 high-priority send right behind them
      const img1 = cliTransport.getImage({ chatId: 'group_a@chatroom', localId: '1', serverId: 's1' });
      const img2 = cliTransport.getImage({ chatId: 'group_a@chatroom', localId: '2', serverId: 's2' });
      const img3 = cliTransport.getImage({ chatId: 'group_a@chatroom', localId: '3', serverId: 's3' });
      const img4 = cliTransport.getImage({ chatId: 'group_a@chatroom', localId: '4', serverId: 's4' });
      const hiSend = cliTransport.sendMessage('group_a@chatroom', '高优回复', {
        backend: 'cli', expectedAccount: 'wxid_xi', requestId: 'prio-send',
      });
      const results = await Promise.all([img1, img2, img3, img4, hiSend]);
      expect(results[4]).toMatchObject({ isError: false, ambiguous: true });

      const events = readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { phase: string; op: string });
      // Strict zero overlap: every 'start' must be immediately followed by matching 'end'
      for (let i = 0; i < events.length; i += 2) {
        expect(events[i]?.phase).toBe('start');
        expect(events[i + 1]?.phase).toBe('end');
        expect(events[i + 1]?.op).toBe(events[i]?.op);
      }
      const order = events.filter((e) => e.phase === 'start').map((e) => e.op);
      // image:1 was already running, then high-priority send-dry/send MUST preempt image:2/3/4!
      expect(order[0]).toBe('image:1');
      expect(order.indexOf('send-dry')).toBeLessThan(order.indexOf('image:2'));
      expect(order.indexOf('send')).toBeLessThan(order.indexOf('image:2'));
    } finally {
      await cliTransport.close();
      rmSync(cliDir, { recursive: true, force: true });
    }

    // 2b. Full mixed group burst on WeChatWorld (5 images + 3 voices + 2 pats + @other + texts)
    const h = makeStressHarness({ inboundBatchWindowMs: 25 });
    let imageFetchCalls = 0;
    const origGetImage = h.transport.getImage;
    h.transport.getImage = async (params) => {
      imageFetchCalls += 1;
      return origGetImage(params);
    };
    const briefs: Array<{ history: Array<{ text: string }> }> = [];
    let replyN = 0;
    const host = makeSocialHost(h.dir, async (req) => {
      briefs.push(JSON.parse(req.brief) as { history: Array<{ text: string }> });
      replyN += 1;
      return { text: `混合洪峰回复#${replyN}` };
    });
    await h.world.start(host);
    try {
      const t0 = Date.now();
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '@曦 看看下面这波图和语音', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0,
      });
      const ops: Array<Promise<void>> = [];
      // 5 images (including 1 duplicate serverId to verify in-flight dedup)
      for (const sid of ['img_1', 'img_1', 'img_2', 'img_3', 'img_4', 'img_5']) {
        ops.push(h.world.observeGroupMessage({
          chatId: 'group_a@chatroom', senderId: 'wxid_u2', senderName: '阿明',
          text: '[图片]', msgType: 3, serverId: sid, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 50,
        }));
      }
      // 3 voices
      for (const vid of ['v_1', 'v_2', 'v_3']) {
        ops.push(h.world.observeGroupMessage({
          chatId: 'group_a@chatroom', senderId: 'wxid_u3', senderName: '小雨',
          text: '[语音]', msgType: 34, serverId: vid, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 100,
        }));
      }
      // 1 message addressed to someone else (should not crash or exit Engaged)
      ops.push(h.world.observeGroupMessage({
        chatId: 'group_a@chatroom', senderId: 'wxid_u2', senderName: '阿明',
        text: '@小红 你来一下', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 120,
      }));
      // 2 pats
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '"哥" 拍了拍 "曦"', isGroup: true, isMentionedMe: false, isPattedMe: true, fromSelf: false, timestamp: t0 + 150,
      });
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_u2', senderName: '阿明',
        text: '"阿明" 拍了拍 "曦"', isGroup: true, isMentionedMe: false, isPattedMe: true, fromSelf: false, timestamp: t0 + 170,
      });

      await Promise.all(ops);
      await vi.waitFor(() => {
        const lastHist = briefs[briefs.length - 1]?.history ?? [];
        expect(lastHist.some((m) => m.text.includes('语音内容_v_3'))).toBe(true);
      }, { timeout: 5_000 });
      await vi.waitFor(() => expect(h.sent.length).toBeGreaterThanOrEqual(1), { timeout: 3_000 });
      // Duplicate serverId 'img_1' must NOT trigger redundant fetch beyond 5 unique images
      expect(imageFetchCalls).toBeLessThanOrEqual(5);
    } finally {
      await h.world.stop();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it('Scenario 3: concurrent multi-chat bursts (2 groups + 1 external DM) maintain strict cross-chat isolation', async () => {
    const h = makeStressHarness({
      allowedGroupChats: ['group_a@chatroom', 'group_b@chatroom'],
      allowedPrivateUsers: ['wxid_owner', 'wxid_friend_dm'],
      inboundBatchWindowMs: 20,
    });
    const briefsByChat = new Map<string, string[]>();
    let n = 0;
    const host = makeSocialHost(h.dir, async (req) => {
      const payload = JSON.parse(req.brief) as { chatId: string; history: Array<{ text: string }> };
      const allText = payload.history.map((m) => m.text).join('\n');
      const list = briefsByChat.get(payload.chatId) ?? [];
      list.push(allText);
      briefsByChat.set(payload.chatId, list);
      n += 1;
      return { text: `reply_${payload.chatId}_${n}` };
    });
    await h.world.start(host);
    try {
      const t0 = Date.now();
      for (let i = 0; i < 8; i++) {
        h.world.acceptInbound({
          chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
          text: i === 0 ? '@曦 SECRET_ALPHA_0' : `SECRET_ALPHA_${i}`,
          isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0 + i * 10,
        });
        h.world.acceptInbound({
          chatId: 'group_b@chatroom', senderId: 'wxid_u2', senderName: '阿明',
          text: i === 0 ? '@曦 SECRET_BETA_0' : `SECRET_BETA_${i}`,
          isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0 + i * 10,
        });
        h.world.acceptInbound({
          chatId: 'wxid_friend_dm', senderId: 'wxid_friend_dm', senderName: '好友',
          text: `SECRET_DM_${i}`,
          isGroup: false, isMentionedMe: false, fromSelf: false, timestamp: t0 + i * 10,
        });
        await new Promise((r) => setTimeout(r, 8));
      }

      await vi.waitFor(() => {
        expect(h.sent.some((s) => s.chatId === 'group_a@chatroom')).toBe(true);
        expect(h.sent.some((s) => s.chatId === 'group_b@chatroom')).toBe(true);
        expect(h.sent.some((s) => s.chatId === 'wxid_friend_dm')).toBe(true);
      }, { timeout: 5_000 });

      const alphaCombined = (briefsByChat.get('group_a@chatroom') ?? []).join('\n');
      const betaCombined = (briefsByChat.get('group_b@chatroom') ?? []).join('\n');
      const dmCombined = (briefsByChat.get('wxid_friend_dm') ?? []).join('\n');
      expect(alphaCombined).toContain('SECRET_ALPHA');
      expect(alphaCombined).not.toContain('SECRET_BETA');
      expect(alphaCombined).not.toContain('SECRET_DM');
      expect(betaCombined).toContain('SECRET_BETA');
      expect(betaCombined).not.toContain('SECRET_ALPHA');
      expect(dmCombined).toContain('SECRET_DM');
      expect(dmCombined).not.toContain('SECRET_ALPHA');
    } finally {
      await h.world.stop();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it('Scenario 4: mid-burst emergency mute cancels coalesced pending turns cleanly, and transient send errors recover on resume', async () => {
    const h = makeStressHarness({ inboundBatchWindowMs: 20 });
    let failNextSend = true;
    const origSend = h.transport.sendMessage;
    h.transport.sendMessage = async (chatId, text, opts) => {
      if (failNextSend) {
        failNextSend = false;
        return { text: 'transient timeout', isError: true, ambiguous: false };
      }
      return origSend(chatId, text, opts);
    };
    let n = 0;
    const host = makeSocialHost(h.dir, async () => {
      await new Promise((r) => setTimeout(r, 40));
      n += 1;
      return { text: `压测恢复回复#${n}` };
    });
    await h.world.start(host);
    try {
      const t0 = Date.now();
      // First burst hits a transient send error; wait for that failed turn to settle, then follow-up recovers cleanly
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '@曦 第一条测试瞬断恢复', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0,
      });
      await new Promise((r) => setTimeout(r, 110));
      await h.world.observeGroupMessage({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '第二条应该能正常发出来', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 120,
      });
      await vi.waitFor(() => expect(h.sent.length).toBe(1), { timeout: 3_000 });

      // Now flood 6 messages and immediately fire emergency mute ("先别回了")
      for (let i = 0; i < 6; i++) {
        void h.world.observeGroupMessage({
          chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
          text: `即将静音前的刷屏#${i}`, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 200 + i * 10,
        });
      }
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '@曦 先别回了，安静会儿', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0 + 300,
      });
      await new Promise((r) => setTimeout(r, 250));
      // Zero extra messages sent after mute
      expect(h.sent.length).toBe(1);

      // Resume and confirm instant recovery
      h.world.acceptInbound({
        chatId: 'group_a@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '@曦 可以回了，继续聊', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0 + 600,
      });
      await vi.waitFor(() => expect(h.sent.length).toBe(2), { timeout: 3_000 });
    } finally {
      await h.world.stop();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });
});
