import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import {
  HASHTAG_CACHE_TTL_MS,
  HashtagVolumeCache,
  MAX_SEED_KEYWORDS,
  VERIFIED_BASELINE_HASHTAG_VOLUMES,
  buildCompactHashtagReceipt,
  extractHashtagSeeds,
  filterAndRankHashtags,
  formatViewCountZh,
} from '../core/worlds/creator/tracks/douyin/hashtag-engine.ts';
import { DouyinCliAdapter, type DouyinCliExecFn } from '../core/worlds/creator/douyin-cli-adapter.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';

const DUMMY_CTX = {
  role: 'main',
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
} as unknown as ToolCallContext;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Douyin content-aware hashtag volume engine', () => {
  it('extracts 3-route seeds from actual content and respects MAX_SEED_KEYWORDS', () => {
    const extracted = extractHashtagSeeds({
      title: '博尔赫斯早就写过，永生是个惩罚',
      spokenScript: '我最近读到博尔赫斯的《永生》，收在《阿莱夫》里。深夜台灯下合上书一直在想永生和时间。',
      namedEntities: ['博尔赫斯', '《永生》'],
      contentPillar: 'human_quirks',
      seriesTag: '人类观察日记',
      accountName: '@曦の人间观察手记',
    });

    expect(extracted.seeds.length).toBeGreaterThanOrEqual(6);
    expect(extracted.seeds.length).toBeLessThanOrEqual(MAX_SEED_KEYWORDS);
    expect(extracted.domainTags).toContain('读书');
    expect(extracted.domainTags).toContain('哲学');
    expect(extracted.moodTags).toContain('人间清醒');
    expect(extracted.entityTags).toContain('博尔赫斯');
    expect(extracted.entityTags).toContain('永生');
    expect(extracted.visualTags).toContain('二次元原创');
    expect(extracted.seriesTags).toContain('人类观察日记');
  });

  it('persists live hashtag play counts with 7-day TTL and refreshes only stale entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-hashtag-cache-'));
    tempDirs.push(dir);
    const cacheFile = join(dir, 'hashtag-volume-cache.json');
    const now = Date.parse('2026-12-05T08:00:00.000Z');

    const cache = new HashtagVolumeCache(cacheFile, HASHTAG_CACHE_TTL_MS);
    cache.upsertLive('读书', 188_413_594_512, new Date(now).toISOString());
    cache.upsertLive('博尔赫斯', 79_250_859, new Date(now - HASHTAG_CACHE_TTL_MS - 10_000).toISOString());
    cache.save();

    expect(existsSync(cacheFile)).toBe(true);
    const reloaded = new HashtagVolumeCache(cacheFile, HASHTAG_CACHE_TTL_MS);
    expect(reloaded.getFresh('读书', now + 60_000)?.viewCount).toBe(188_413_594_512);
    expect(reloaded.getFresh('博尔赫斯', now)).toBeNull();
    expect(reloaded.findMissingOrStale(['读书', '博尔赫斯', '新话题'], now)).toEqual(['博尔赫斯', '新话题']);
    expect(formatViewCountZh(188_413_594_512)).toBe('1884.1亿');
    expect(formatViewCountZh(79_250_859)).toBe('7925.1万');
  });

  it('filters generic spam, dead <5M broad tags, and synonym duplicates, then builds 4-slot funnel', () => {
    const seeds = extractHashtagSeeds({
      title: '博尔赫斯早就写过，永生是个惩罚',
      spokenScript: '深夜读完《永生》，哲学思辨拉满。',
      namedEntities: ['博尔赫斯'],
      contentPillar: 'human_quirks',
      seriesTag: '人类观察日记',
    });

    const volumeMap = new Map<string, { viewCount: number; source: 'live' | 'baseline'; parentSeed?: string }>([
      ['热点', { viewCount: 792_005_032_692, source: 'live', parentSeed: '读书' }],
      ['热点小助手', { viewCount: 43_149_776_212, source: 'live', parentSeed: '读书' }],
      ['二次元', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['二次元']!, source: 'live', parentSeed: '二次元原创' }],
      ['二次元原创', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['二次元原创']!, source: 'live', parentSeed: '二次元原创' }],
      ['读书', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['读书']!, source: 'live', parentSeed: '读书' }],
      ['读书分享', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['读书分享']!, source: 'live', parentSeed: '读书' }],
      ['人间清醒', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['人间清醒']!, source: 'live', parentSeed: '人间清醒' }],
      ['博尔赫斯', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['博尔赫斯']!, source: 'live', parentSeed: '博尔赫斯' }],
      ['人类观察日记', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['人类观察日记']!, source: 'live', parentSeed: '人类观察日记' }],
      ['冷门好书', { viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES['冷门好书']!, source: 'live', parentSeed: '读书' }],
    ]);

    const res = filterAndRankHashtags({
      seeds,
      volumeMap,
      existingTags: ['热点', '冷门好书', '博尔赫斯'],
      liveProbedCount: 10,
    });

    expect(res.recommendedTags).not.toContain('热点');
    expect(res.recommendedTags).not.toContain('热点小助手');
    expect(res.recommendedTags).not.toContain('冷门好书');
    expect(res.recommendedTags).toContain('读书');
    expect(res.recommendedTags).toContain('二次元原创');
    expect(res.recommendedTags).not.toContain('二次元'); // synonym dedup prefers 二次元原创
    expect(res.recommendedTags).not.toContain('读书分享'); // synonym dedup keeps 读书
    expect(res.recommendedTags).toContain('博尔赫斯');
    expect(res.recommendedTags).toContain('人类观察日记');
    expect(res.dropped.some((d) => d.tag === '热点' && d.reason === 'generic_spam')).toBe(true);
    expect(res.dropped.some((d) => d.tag === '冷门好书' && d.reason === 'low_volume_broad')).toBe(true);
    expect(res.auditWarnings.some((w) => w.includes('热点'))).toBe(true);
    expect(res.auditWarnings.some((w) => w.includes('冷门好书'))).toBe(true);

    const compact = buildCompactHashtagReceipt(res);
    expect(JSON.stringify(compact).length).toBeLessThanOrEqual(600);
    expect(compact.source).toBe('live+cache');
  });

  it('DouyinCliAdapter.queryHashtagVolumes uses execFile, parses JSON, and redacts secrets on error', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const execMock: DouyinCliExecFn = async (bin, args) => {
      calls.push({ bin, args });
      if (args.includes('fail_token')) {
        return {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: 'Authorization: Bearer secret_abc123 msToken=tok_999 failed',
          errorMessage: 'cookie=sessionid=xyz987 expired',
        };
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          results: [
            { keyword: '读书', suggestions: [{ name: '读书', viewCount: 188_413_594_512 }] },
          ],
        }),
        stderr: '',
      };
    };

    const adapter = new DouyinCliAdapter({
      binaries: { sau: '/opt/sau/.venv/bin/sau', douyin: '/usr/local/bin/douyin' },
      defaultAccount: 'creator',
      execFileImpl: execMock,
    });

    const okRes = await adapter.queryHashtagVolumes(['读书']);
    expect(okRes.ok).toBe(true);
    expect(okRes.submitted).toBe(false);
    expect(okRes.data?.results[0]?.suggestions[0]).toEqual({ name: '读书', viewCount: 188_413_594_512 });
    expect(calls[0]?.args[0]).toMatch(/douyin-hashtag-probe\.py$/);

    const failRes = await adapter.queryHashtagVolumes(['fail_token']);
    expect(failRes.ok).toBe(false);
    expect(failRes.submitted).toBe(false);
    expect(failRes.error).not.toContain('xyz987');
    expect(failRes.rawStderr).not.toContain('secret_abc123');
  });

  it('CreatorWorld honors dormancy (0 probes when features.douyinCli=false) and caches live probes when enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-hashtag-world-'));
    tempDirs.push(dir);
    let cliEnabled = false;
    const probeSpy = vi.fn(async (keywords: string[]) => ({
      ok: true,
      queriedAt: '2026-12-05T08:00:00.000Z',
      results: keywords.map((kw) => ({
        keyword: kw,
        suggestions: [
          { name: '热点', viewCount: 792_000_000_000 },
          { name: kw, viewCount: VERIFIED_BASELINE_HASHTAG_VOLUMES[kw] ?? 25_000_000 },
        ],
      })),
    }));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true, douyinAccountName: '@曦の人间观察手记' }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      douyinCliEnabled: () => cliEnabled,
      queryDouyinHashtagVolumesImpl: probeSpy,
      disableBackgroundTimers: true,
    });

    const tools = new Map(world.tools().map((t) => [t.name, t]));
    await tools.get('creator_task')!.handler(
      { action: 'init', track: 'douyin-companion', taskId: 'tag_test_01', topic: '博尔赫斯《永生》读书分享' },
      DUMMY_CTX,
    );

    // Dormant: 0 probes invoked
    const dormantPrompt = await tools.get('creator_storyboard')!.handler(
      { action: 'get_prompt', track: 'douyin-companion', taskId: 'tag_test_01', contentFormat: 'story_video' },
      DUMMY_CTX,
    );
    const dormantText = typeof dormantPrompt === 'string' ? dormantPrompt : dormantPrompt.text;
    expect(probeSpy).not.toHaveBeenCalled();
    expect(dormantText.length).toBeLessThanOrEqual(7500);

    // Active: probes uncached seeds once, writes cache, then hits cache on 2nd call
    cliEnabled = true;
    const activePrompt1 = await tools.get('creator_storyboard')!.handler(
      { action: 'get_prompt', track: 'douyin-companion', taskId: 'tag_test_01', contentFormat: 'story_video' },
      DUMMY_CTX,
    );
    const activeText1 = typeof activePrompt1 === 'string' ? activePrompt1 : activePrompt1.text;
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(activeText1.length).toBeLessThanOrEqual(7500);
    const parsed1 = JSON.parse(activeText1) as { hashtagRecommendations?: { recommendedTags?: string[]; source?: string } };
    expect(parsed1.hashtagRecommendations?.source).toBe('live+cache');
    expect(parsed1.hashtagRecommendations?.recommendedTags?.length).toBeGreaterThanOrEqual(4);

    // Verify cache file written cleanly on disk and 2nd call hits cache (0 extra probes)
    const cachePath = join(dir, 'workspace', 'creator-ops', 'douyin-companion', 'hashtag-volume-cache.json');
    expect(existsSync(cachePath)).toBe(true);
    expect(readFileSync(cachePath, 'utf8')).not.toContain('"热点"');

    await tools.get('creator_storyboard')!.handler(
      { action: 'get_prompt', track: 'douyin-companion', taskId: 'tag_test_01', contentFormat: 'story_video' },
      DUMMY_CTX,
    );
    expect(probeSpy).toHaveBeenCalledTimes(1);
  });
});
