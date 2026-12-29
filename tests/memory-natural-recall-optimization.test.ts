import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { planRecall } from '../core/memory/router.ts';
import { DEFAULT_ACTIVATION_RANK_INFLUENCE, formatRecallDetailed } from '../core/memory/format.ts';
import { formatMemoryExcerptStamp, HindsightMemory } from '../core/memory/hindsight.ts';
import { closeMemoryStateStores } from '../core/memory/state-store.ts';

const tempRoots: string[] = [];
const makeTempRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'coopanion-recall-opt-'));
  tempRoots.push(dir);
  return dir;
};

afterEach(() => {
  closeMemoryStateStores();
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('natural recall and low-activation optimization', () => {
  it('routes implicit preference, continuation and recommendation statements to standard instead of fast', () => {
    expect(planRecall('按老样子继续做抖音图文').route).toBe('standard');
    expect(planRecall('帮我推荐一家咖啡店').route).toBe('standard');
    expect(planRecall('我习惯晚上写完复盘再睡').route).toBe('standard');
    expect(planRecall('continue as usual').route).toBe('standard');
  });

  it('keeps ordinary short greetings, confirmations, and context-bound reactions on fast route', () => {
    expect(planRecall('你好').route).toBe('fast');
    expect(planRecall('可以').route).toBe('fast');
    expect(planRecall('好的').route).toBe('fast');
    expect(planRecall('怎么了？').route).toBe('fast');
    expect(planRecall('为什么呀？').route).toBe('fast');
    expect(planRecall('好了吗？').route).toBe('fast');
    expect(planRecall('试试看').route).toBe('fast');
    expect(planRecall('今天工作有点累').route).toBe('fast');
    expect(planRecall('昨天我买了一个新键盘').route).toBe('fast');
  });

  it('formats memory excerpt timestamps consistently while preserving local offset clock time', () => {
    expect(formatMemoryExcerptStamp('2026-12-01T22:35:12.044+08:00')).toBe('2026-12-01 22:35');
    expect(formatMemoryExcerptStamp('2026-11-28')).toBe('2026-11-28');
    expect(formatMemoryExcerptStamp('2026-12-01T14:35:00.000Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatMemoryExcerptStamp(null)).toBeNull();
    expect(formatMemoryExcerptStamp('')).toBeNull();
  });

  it('uses calibrated activation influence so a higher-relevance low-activation memory beats a lower-relevance recent item', () => {
    expect(DEFAULT_ACTIVATION_RANK_INFLUENCE).toBe(0.18);
    const formatted = formatRecallDetailed([
      {
        id: 'older-high-rel',
        text: 'User prefers oat milk latte with light ice.',
        type: 'world',
        document_id: 'user:main:100',
        activationWeight: 0.05,
      },
      {
        id: 'older-second',
        text: 'User prefers hand-pour autumn coffee photography.',
        type: 'world',
        document_id: 'user:main:101',
        activationWeight: 0.05,
      },
      {
        id: 'recent-lower-rel',
        text: 'User mentioned drinking water today.',
        type: 'world',
        document_id: 'user:main:999',
        activationWeight: 0.95,
      },
    ], { maxItems: 2, coverageWeight: 0.5 });
    expect(formatted.trace.includedResultIds).toEqual(['older-high-rel', 'older-second']);
  });

  it('stamps verified excerpts with recorded_at and filters stale unrelated sources on standard turns only', async () => {
    const root = makeTempRoot();
    const bankId = 'test-bank';
    const endpoint = 'http://127.0.0.1:18888';
    const memory = new HindsightMemory();
    memory.configure(root, { warn: () => {} }, { enabled: true, apiUrl: endpoint, bankId, autostart: false });

    const docs = new Map([
      ['user:main:100', {
        id: 'user:main:100',
        bank_id: bankId,
        original_text: 'The person said to Xi (曦): 我想要一个治愈系的蓝白头像。',
        updated_at: '2026-11-20T10:00:00+08:00',
        content_hash: 'hash-100',
        document_metadata: { source_actor: 'user', kind: 'event', status: 'completed', said_at: '2026-11-20T10:00:00+08:00' },
      }],
      ['user:main:200', {
        id: 'user:main:200',
        bank_id: bankId,
        original_text: 'The person said to Xi (曦): 抖音短视频封面要保持清爽质感。',
        updated_at: '2026-11-20T11:30:00+08:00',
        content_hash: 'hash-200',
        document_metadata: { source_actor: 'user', kind: 'event', status: 'completed', said_at: '2026-11-20T11:30:00+08:00' },
      }],
      ['user:main:300', {
        id: 'user:main:300',
        bank_id: bankId,
        original_text: 'The person said to Xi (曦): 刚修完内置浏览器连接，可以重新试下。',
        updated_at: '2026-12-01T23:50:00+08:00',
        content_hash: 'hash-300',
        document_metadata: { source_actor: 'user', kind: 'event', status: 'completed', said_at: '2026-12-01T23:50:00+08:00' },
      }],
    ]);
    const internal = memory as unknown as {
      ready: boolean;
      booting: Promise<void> | null;
      unavailableUntil: number;
      ensureStarted: () => Promise<boolean>;
      client: { getDocument: (b: string, id: string) => Promise<unknown> };
    };
    internal.client = { getDocument: async (_b: string, id: string) => docs.get(id) ?? null };
    await internal.booting?.catch(() => {});
    internal.booting = null;
    internal.unavailableUntil = 0;
    internal.ready = true;
    internal.ensureStarted = async () => true;

    const nowMs = Date.parse('2026-12-02T00:10:00+08:00');

    // Standard turn: stale unrelated (100) is dropped, stale overlapping (200) and recent (300) are kept with timestamps
    const mixed = await memory.verifiedSourceExcerptsForDocuments(['user:main:100', 'user:main:200', 'user:main:300'], {
      query: '抖音视频的封面风格继续按之前做',
      route: 'standard',
      nowMs,
    });
    expect(mixed).not.toBeNull();
    expect(mixed!.text).not.toContain('蓝白头像');
    expect(mixed!.text).toContain('recorded_at:2026-11-20 11:30, source_id:user:main:200');
    expect(mixed!.text).toContain('recorded_at:2026-12-01 23:50, source_id:user:main:300');
    for (const seg of mixed!.sourceSegments) {
      expect(mixed!.text.slice(seg.start, seg.end)).toBe(docs.get(seg.documentId)!.original_text);
    }

    // Standard turn where ALL validated candidates are stale & unrelated -> suppressedAsNoise
    const suppressed = await memory.verifiedSourceExcerptsForDocuments(['user:main:100'], {
      query: '帮我检查一下视频生成进度',
      route: 'standard',
      nowMs,
    });
    expect(suppressed).toEqual({ text: '', evidence: [], sourceSegments: [], suppressedAsNoise: true });

    // Deep turn keeps stale sources unfiltered so explicit memory lookup never loses recall
    const deep = await memory.verifiedSourceExcerptsForDocuments(['user:main:100'], {
      query: '你记得我之前说过什么吗？',
      route: 'deep',
      nowMs,
    });
    expect(deep?.text).toContain('recorded_at:2026-11-20 10:00, source_id:user:main:100');
    expect(deep?.text).toContain('蓝白头像');
  });

  it('disambiguates retainUser documentId when an older event reused the same cursor', () => {
    const root = makeTempRoot();
    const memory = new HindsightMemory();
    memory.configure(root, { warn: () => {} }, { enabled: true, apiUrl: 'http://127.0.0.1:18888', bankId: 'test-bank', autostart: false });
    (memory as unknown as { drain: () => Promise<void> }).drain = async () => {};

    const first = memory.retainUser('十一月的旧消息', { session: 'main', cursor: 11976, timestamp: '2026-11-16T10:20:00+08:00' });
    expect(first).toBe('user:main:11976');

    // Exact replay stays idempotent on the same documentId
    const replay = memory.retainUser('十一月的旧消息', { session: 'main', cursor: 11976, timestamp: '2026-11-16T10:20:00+08:00' });
    expect(replay).toBe('user:main:11976');

    // Different message after cursor reset gets disambiguated instead of being silently dropped
    const collided = memory.retainUser('十二月的新消息', { session: 'main', cursor: 11976, timestamp: '2026-12-01T22:55:00+08:00' });
    expect(collided).toMatch(/^user:main:11976:[a-f0-9]{8}$/);
  });
});
