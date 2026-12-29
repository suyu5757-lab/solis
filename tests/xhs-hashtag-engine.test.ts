/**
 * Offline unit & integration tests for the Xiaohongshu content-aware hashtag volume engine.
 * Strictly zero network requests and zero real browser/CLI subprocesses.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import {
  XHS_HASHTAG_CACHE_TTL_MS,
  XhsHashtagVolumeCache,
  buildCompactXhsHashtagReceipt,
  extractXhsHashtagSeeds,
  filterAndRankXhsHashtags,
  isXhsGenericSpamTag,
} from '../core/worlds/creator/tracks/xhs/hashtag-engine.ts';
import {
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
} from '../core/worlds/creator/world.ts';
import { computeFileSha256 } from '../core/worlds/creator/post-store.ts';

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const dummyCtx = {
  role: 'main',
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
} as unknown as ToolCallContext;

describe('XHS content-aware hashtag engine', () => {
  it('extracts seeds across 3 routes (coffee lexicons, quoted entities, series anchor)', () => {
    const seeds = extractXhsHashtagSeeds({
      title: '晨间V60手冲「水洗耶加雪菲」记录',
      body: '今天用泰摩手摇磨豆机和V60滤杯做三段式注水，浅烘豆子花香特别明显，居家手冲太治愈了。',
      topic: '手冲咖啡日常',
      accountName: '曦的手冲日记',
    });

    expect(seeds.seeds.length).toBeGreaterThanOrEqual(4);
    expect(seeds.seeds.length).toBeLessThanOrEqual(12);
    expect(seeds.seeds).toContain('手冲咖啡');
    expect(seeds.seeds).toContain('耶加雪菲');
    expect(seeds.seeds.some((s) => /V60/i.test(s))).toBe(true);
    expect(seeds.seriesTags).toContain('曦的手冲日记');
  });

  it('does not leak #手冲咖啡 into cold-brew / home-coffee-corner topics and outputs cold-brew tags', () => {
    const seeds = extractXhsHashtagSeeds({
      title: '周末在居家咖啡角泡一瓶冰凉冷萃',
      body: '昨晚睡前把中烘豆磨好泡进冷萃壶放冰箱，早上倒进加冰玻璃杯里太清爽了，居家咖啡角的小确幸。',
      topic: '居家咖啡角冷萃咖啡',
    });

    expect(seeds.verticalTags).not.toContain('手冲咖啡');
    expect(seeds.seeds).not.toContain('手冲咖啡');
    expect(seeds.verticalTags).toContain('冷萃咖啡');
    expect(seeds.verticalTags).toContain('咖啡日常');
    expect(seeds.longtailTags).toContain('居家咖啡');
    expect(seeds.longtailTags).toContain('咖啡角');
  });

  it('filters 3 classes of waste tags (spam, generic, low-volume) and builds 6-8 slot XHS search funnel', () => {
    expect(isXhsGenericSpamTag('小红书助手')).toBe(true);
    expect(isXhsGenericSpamTag('笔记灵感')).toBe(true);
    expect(isXhsGenericSpamTag('薯队长')).toBe(true);
    expect(isXhsGenericSpamTag('手冲咖啡')).toBe(false);

    const seeds = extractXhsHashtagSeeds({
      title: 'V60手冲耶加雪菲教程',
      body: '浅烘水洗耶加雪菲搭配V60滤杯，居家手冲咖啡分享，手冲参数记录。',
      accountName: '曦的手冲日记',
    });

    const volumeMap = new Map<string, { viewCount: number; source: 'live' | 'baseline'; parentSeed?: string }>([
      ['手冲咖啡', { viewCount: 2_800_000_000, source: 'live' }],
      ['咖啡日常', { viewCount: 4_500_000_000, source: 'live' }],
      ['手冲咖啡教程', { viewCount: 380_000_000, source: 'live' }],
      ['居家咖啡', { viewCount: 980_000_000, source: 'live' }],
      ['氛围感日常', { viewCount: 1_680_000_000, source: 'live' }],
      ['耶加雪菲', { viewCount: 210_000_000, source: 'live' }],
      ['V60手冲', { viewCount: 85_000_000, source: 'live' }],
      ['浅烘咖啡', { viewCount: 62_000_000, source: 'live' }],
      ['小红书助手', { viewCount: 999_000_000, source: 'live' }],
      ['超冷门无流量词', { viewCount: 12_000, source: 'live' }],
    ]);

    const result = filterAndRankXhsHashtags({
      seeds,
      volumeMap,
      existingTags: ['小红书助手', '笔记灵感', '超冷门无流量词', '手冲咖啡'],
      liveProbedCount: 8,
      cacheHitCount: 0,
      usedFallbackBaseline: false,
    });

    expect(result.recommendedTags.length).toBeGreaterThanOrEqual(6);
    expect(result.recommendedTags.length).toBeLessThanOrEqual(8);
    expect(result.recommendedTags).not.toContain('小红书助手');
    expect(result.recommendedTags).not.toContain('笔记灵感');
    expect(result.recommendedTags).not.toContain('超冷门无流量词');
    expect(result.dropped.some((d) => d.tag === '小红书助手')).toBe(true);
    expect(result.dropped.some((d) => d.tag === '超冷门无流量词')).toBe(true);

    const compact = buildCompactXhsHashtagReceipt(result);
    expect(JSON.stringify(compact).length).toBeLessThanOrEqual(600);
  });

  it('persists and respects 7-day TTL in XhsHashtagVolumeCache', () => {
    const dir = makeTmpDir('xhs-tag-cache-');
    const cacheFile = join(dir, 'hashtag-volume-cache.json');
    const now = Date.parse('2026-12-05T10:00:00Z');

    const cache1 = new XhsHashtagVolumeCache(cacheFile);
    cache1.upsertLive('手冲咖啡', 2_850_000_000, new Date(now).toISOString());
    cache1.save();
    expect(existsSync(cacheFile)).toBe(true);

    const cache2 = new XhsHashtagVolumeCache(cacheFile);
    const fresh = cache2.getFresh('手冲咖啡', now + 2 * 24 * 60 * 60 * 1000);
    expect(fresh?.viewCount).toBe(2_850_000_000);
    expect(fresh?.source).toBe('live');

    const stale = cache2.getFresh('手冲咖啡', now + XHS_HASHTAG_CACHE_TTL_MS + 1000);
    expect(stale).toBeNull();
    expect(cache2.findMissingOrStale(['手冲咖啡'], now + XHS_HASHTAG_CACHE_TTL_MS + 1000)).toContain('手冲咖啡');
  });

  it('wires into CreatorWorld.creator_prepare_review with hashtag receipt, 19:30 window, and AI disclosure=off by default', async () => {
    const dir = makeTmpDir('xhs-review-tags-');
    const imgPath = join(dir, 'coffee.png');
    // Valid 1x1 PNG so contact_sheet rendering succeeds offline
    const validPng1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s0AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(imgPath, validPng1x1);

    let probedKeywords: string[] = [];
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        xhsAccountName: '曦的手冲日记',
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      xhsCliEnabled: () => true,
      queryXhsHashtagVolumesImpl: async (keywords) => {
        probedKeywords = keywords;
        return {
          ok: true,
          queriedAt: new Date().toISOString(),
          results: keywords.slice(0, 3).map((kw) => ({
            keyword: kw,
            suggestions: [{ name: kw, viewCount: 180_000_000 }],
          })),
        };
      },
      disableBackgroundTimers: true,
    });

    world.store.initTask({
      taskId: 'xhs_tag_01',
      track: 'xhs-coffee',
      targetAccount: '曦的手冲日记',
      topic: 'V60手冲耶加雪菲',
      title: '晨间V60耶加雪菲手冲笔记',
      body: '今天他在家用V60滤杯冲了一杯水洗耶加雪菲，我在旁边闻到柑橘和白花香气很清爽，三段式注水很稳。',
      tags: ['手冲咖啡', '耶加雪菲', 'V60手冲', '手冲咖啡教程', '精品咖啡', '居家手冲'],
    }, null);
    const synced = world.store.syncFinalImages('xhs-coffee', 'xhs_tag_01', [imgPath]);
    const digest = computeFileSha256(synced.finalImagePaths[0]!)!;
    const passDim = { pass: true, score: 95, note: 'ok' };
    world.store.updateTask('xhs-coffee', 'xhs_tag_01', {
      qaReports: {
        final_01: {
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
        },
      },
    });

    const tools = new Map(world.tools().map((t) => [t.name, t]));
    const res = await tools.get('creator_prepare_review')!.handler(
      { track: 'xhs-coffee', taskId: 'xhs_tag_01', skipAlbumCoherence: true },
      dummyCtx,
    );
    expect(typeof res === 'object' && res.failed).toBeFalsy();
    const parsed = JSON.parse(typeof res === 'string' ? res : res.text);
    expect(parsed.ok).toBe(true);
    expect(probedKeywords.length).toBeGreaterThan(0);
    expect(parsed.xhsHashtagRecommendations).toBeTruthy();
    expect(parsed.xhsHashtagRecommendations.recommendedTags.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(parsed.xhsHashtagRecommendations).length).toBeLessThanOrEqual(600);
    expect(parsed.reviewText).toContain('建议发布窗口：19:30');
    expect(parsed.reviewText).toContain('AI声明：关闭');
  });
});
