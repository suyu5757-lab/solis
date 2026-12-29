import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { JsonlEventStore } from '../vendor/cortico/src/core/event-store.ts';
import { ActionGate } from '../core/action-gate.ts';
import { ActionReceiptLedger } from '../core/action-receipts.ts';
import { WeChatWorld, readWeChatConfig, type WeChatTransport } from '../core/worlds/wechat/index.ts';
import { rewriteWeChatStyleWithLocalRouter, warmupWeChatStyleRewriter } from '../core/worlds/wechat/style-rewriter.ts';

describe('WP-4 WeChat observability split & 1-token style-rewriter warmup', () => {
  it('logs debug and continues remaining bubbles on submitted_unconfirmed without triggering unsubmitted warn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-wp4-obs-'));
    try {
      const sent: string[] = [];
      const transport: WeChatTransport = {
        getStatus: async () => ({
          installed: true,
          cliPath: 'cli',
          readMcpPath: 'read',
          sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse',
          managedAccountId: 'wxid_xi',
          doctorSummary: 'ok',
          sendBackend: 'cli',
        }),
        listSessions: async () => ({ text: '[]', isError: false }),
        listContacts: async () => ({ text: '[]', isError: false }),
        getHistory: async () => ({ text: '[]', isError: false }),
        searchMessages: async () => ({ text: '[]', isError: false }),
        getImage: async () => ({ text: '[]', isError: false }),
        transcribeAudio: async () => ({ ok: false, transcript: '', rawText: '' }),
        synthesizeVoice: async () => ({ ok: false }),
        sendMessage: async (_chatId, text) => {
          sent.push(text);
          return {
            text: 'submitted_unconfirmed',
            structured: { submitted: true, status: 'submitted_unconfirmed' },
            isError: false,
            ambiguous: true,
          };
        },
        close: async () => {},
      };
      const cfg = readWeChatConfig({
        allowedPrivateUsers: ['wxid_owner'],
        ownerIds: ['wxid_owner'],
        allowedGroupChats: ['12345@chatroom'],
        requireSendApproval: false,
        humanPacingEnabled: false,
        inboundEnabled: false,
        inboundBatchWindowMs: 0,
        bubbleGapMinMs: 0,
        bubbleGapMaxMs: 0,
      });
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'wp4' });
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        readConfig: () => cfg,
        gate: new ActionGate({
          platformWrites: () => true,
          imageGeneration: () => false,
          imageSaving: () => false,
          mediaUpload: () => false,
          computerInput: () => false,
          desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        transport,
        socialDataDir: join(dir, 'wechat'),
      });
      const host = {
        store,
        cognition: { request: async () => ({ text: '第一段消息\n第二段消息' }) },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined }),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      } as unknown as WorldHost;
      await world.start(host);
      try {
        world.acceptInbound({
          chatId: '12345@chatroom',
          senderId: 'wxid_friend',
          isGroup: true,
          isMentionedMe: true,
          fromSelf: false,
          text: '@曦 测试双泡',
          timestamp: Date.now(),
        });
        await vi.waitFor(() => expect(sent).toEqual(['第一段消息', '第二段消息']));
        expect(host.log.debug).toHaveBeenCalledWith(
          'WeChat social bubble submitted without delivery ack (continuing)',
          expect.objectContaining({ submission: 'submitted' }),
        );
        expect(host.log.warn).not.toHaveBeenCalledWith(
          'WeChat social bubble ambiguous unsubmitted abort',
          expect.any(Object),
        );
      } finally {
        await world.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes /models + 1-token /chat/completions warmup, respects minIntervalMs & probeOnly, and fails silently offline', async () => {
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    const okFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ ok: true, choices: [{ message: { content: 'hi' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const urlA = 'http://style-rewriter-a.local/v1';
    const r1 = await warmupWeChatStyleRewriter({
      baseUrl: urlA,
      model: 'qwen-lora-test',
      minIntervalMs: 60_000,
      fetchImpl: okFetch,
    });
    expect(r1).toMatchObject({ ok: true, warmed: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(`${urlA}/models`);
    expect(calls[1]!.url).toBe(`${urlA}/chat/completions`);
    expect(calls[1]!.body).toMatchObject({ model: 'qwen-lora-test', max_tokens: 1, temperature: 0 });

    const r2 = await warmupWeChatStyleRewriter({
      baseUrl: urlA,
      model: 'qwen-lora-test',
      minIntervalMs: 60_000,
      fetchImpl: okFetch,
    });
    expect(r2).toMatchObject({ ok: true, skipped: true, warmed: false });
    expect(calls).toHaveLength(2);

    const urlB = 'http://style-rewriter-b.local/v1';
    const rProbe = await warmupWeChatStyleRewriter({
      baseUrl: urlB,
      probeOnly: true,
      minIntervalMs: 0,
      fetchImpl: okFetch,
    });
    expect(rProbe).toMatchObject({ ok: true, warmed: false });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.url).toBe(`${urlB}/models`);

    const failFetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const rFail = await warmupWeChatStyleRewriter({
      baseUrl: 'http://style-rewriter-c.local/v1',
      minIntervalMs: 0,
      fetchImpl: failFetch,
    });
    expect(rFail).toMatchObject({ ok: false, warmed: false });
  });

  it('includes timeoutMs and draftChars on rewrite fallback outcomes for diagnostics', async () => {
    const errFetch = vi.fn(async () => new Response('busy', { status: 503 })) as unknown as typeof fetch;
    const draft = '今天真的辛苦了，忙完赶紧早点休息吧。';
    const res = await rewriteWeChatStyleWithLocalRouter({
      draftText: draft,
      baseUrl: 'http://style-rewriter-diag.local/v1',
      model: 'qwen-lora-test',
      intentMode: 'chitchat',
      timeoutMs: 2500,
      fetchImpl: errFetch,
    });
    expect(res.route).toBe('fallback');
    expect(res.reason).toBe('http_503');
    expect(res.timeoutMs).toBe(2500);
    expect(res.draftChars).toBe(draft.length);
  });
});
