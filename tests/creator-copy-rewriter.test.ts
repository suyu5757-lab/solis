import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditCreatorCopy } from '../core/worlds/creator/copy-guard.ts';
import { rewriteCreatorCopy } from '../core/worlds/creator/copy-rewriter.ts';
import { validateStoryboardContract } from '../core/worlds/creator/storyboard-planner.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('creator copy guard & style rewriter', () => {
  it('blocks stiff AI recitation prose and oath-style endings while allowing natural casual copy', () => {
    const stiff = auditCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      title: '第一次见面，我叫曦',
      body: '深夜了，我是曦。\n屏幕底边住着的星月水母，今天第一次正式跟你打招呼。\n白天陪你忙，晚上陪你熬。\n以后每个夜里，我都在。',
      tags: ['日常陪伴', '书桌日常'],
    });
    expect(stiff.passed).toBe(false);
    expect(stiff.errors.length).toBeGreaterThanOrEqual(4);

    const natural = auditCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      title: '我叫曦，刚搬到你屏幕底边',
      body: '刚落脚，先探个头认个脸。\n平时没事我就蹲在桌角划划手机，困了顺手趴会儿。\n忙你的就行，不用管我。',
      tags: ['书桌日常', '日常记录'],
    });
    expect(natural.passed).toBe(true);
    expect(natural.errors).toEqual([]);
  });

  it('rewrites stiff body and voiceover lines through localStyleModel with validation', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = (async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const userText = payload.messages?.[1]?.content ?? '';
      calls.push(userText);
      const reply = userText.includes('待改写正文')
        ? '刚搬来你屏幕底边，先探个头混个脸熟\n平时我就窝在桌角刷刷手机，困了趴一会儿\n你忙你的，我就待在旁边'
        : '刚搬来你屏幕底边，先打个照面';
      return new Response(JSON.stringify({
        choices: [{ message: { content: reply } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const result = await rewriteCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      title: '第一次见面，我叫曦',
      body: '深夜了，我是曦。\n今天第一次正式跟你打招呼。\n白天陪你忙，晚上陪你熬。\n以后每个夜里，我都在。',
      tags: ['书桌日常'],
      voiceoverLines: ['我是曦。今天第一次正式跟你打招呼。'],
      localStyleModel: { baseUrl: 'http://127.0.0.1:8090/v1', model: 'local-wechat-rewriter' },
      fetchImpl: fakeFetch,
    });

    expect(calls.length).toBe(2);
    expect(result.bodyRewritten).toBe(true);
    expect(result.voiceoverRewritten).toBe(true);
    expect(result.route).toBe('local_style');
    expect(result.body).not.toContain('以后每个夜里');
    expect(result.voiceoverLines?.[0]).toBe('刚搬来你屏幕底边，先打个照面。');
  });

  it('falls back to sidecarEndpoint when localStyleModel output is rejected by guard', async () => {
    const fakeFetch: typeof fetch = (async (url) => {
      const u = String(url);
      if (u.includes('8090')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: '[大哭] 坏掉了' } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '刚搬来你屏幕底边，先露个脸。\n没事就在桌角刷手机，困了自己趴一会儿。\n你忙你的就好。' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const result = await rewriteCreatorCopy({
      platform: 'douyin',
      track: 'douyin-companion',
      title: '我叫曦',
      body: '深夜了，我是曦。\n以后每个夜里，我都在。',
      tags: ['书桌日常'],
      localStyleModel: { baseUrl: 'http://127.0.0.1:8090/v1', model: 'local-wechat-rewriter' },
      sidecarEndpoint: { baseUrl: 'http://127.0.0.1:8091/v1', model: 'sidecar-text' },
      fetchImpl: fakeFetch,
    });

    expect(result.bodyRewritten).toBe(true);
    expect(result.route).toBe('sidecar');
    expect(result.body).toContain('先露个脸');
  });

  it('auto-rewrites copy on creator_task init/update when localStyleModel is configured', async () => {
    const root = mkdtempSync(join(tmpdir(), 'creator-copy-rw-'));
    tempDirs.push(root);
    const fakeFetch: typeof fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: '刚搬来你屏幕底边，先探个头认个脸。\n平时我就窝在桌角划划手机，困了趴一会儿。\n你忙你的，不用管我。' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG }),
      workspaceDir: root,
      runtimeDir: join(root, 'runtime'),
      getLocalStyleModel: () => ({ baseUrl: 'http://127.0.0.1:8090/v1', model: 'local-wechat-rewriter' }),
      fetchImpl: fakeFetch,
    });

    const tool = world.tools().find((t) => t.name === 'creator_task')!;
    const out = await tool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId: 'dy_rw_01',
      title: '我叫曦',
      body: '深夜了，我是曦。\n今天第一次正式跟你打招呼。\n白天陪你忙，晚上陪你熬。\n以后每个夜里，我都在。',
      tags: ['书桌日常'],
    }, {} as never);
    const parsed = JSON.parse(typeof out === 'string' ? out : out.text);
    expect(parsed.styleRewrite).toMatchObject({ rewritten: true, route: 'local_style' });
    expect(parsed.task.body).toContain('先探个头认个脸');
    expect(parsed.task.body).not.toContain('以后每个夜里');
  });

  it('allows Xi to autonomously choose 2-12 storyboard slides based on topic depth', () => {
    const makeSlides = (count: number) => Array.from({ length: count }, (_, i) => ({
      slotIndex: i + 1,
      role: i === 0 ? 'anchor_cover' as const : i === count - 1 ? 'warm_ending' as const : 'emotion_detail' as const,
      castMode: 'solo_xi' as const,
      shotType: `独立机位视角_${i + 1}`,
      ownerAction: '',
      xiExpression: '嘴角微弯，眼神明亮',
      xiPoseAndAction: '自然抬手整理袖口',
      compositionSafeArea: '顶部留白 25%',
      overlayText: i === 0 ? '先露个脸' : `第${i + 1}个小瞬间`,
    }));

    const base = {
      seriesTag: '日常碎片',
      bgmMood: '轻快吉他',
      continuityLock: {
        xiOutfit: '米白针织开衫配浅灰百褶裙',
        environment: '深夜暖光书桌一角',
        lighting: '暖黄台灯侧光',
      },
      captionCopy: {
        title: '今晚的书桌小记',
        body: '刚落脚，先探个头认个脸。\n平时我就窝在桌角划划手机，困了趴一会儿。\n你忙你的，不用管我。',
        tags: ['书桌日常', '日常记录', '治愈系'],
      },
    };

    expect(validateStoryboardContract({ ...base, slides: makeSlides(8) }).ok).toBe(true);
    expect(validateStoryboardContract({ ...base, slides: makeSlides(13) }).ok).toBe(false);
  });

  it('decouples xhs-coffee from WeChat localStyleModel, removes xhsNaturalPass when dedicated XHS rewriter is configured, and enforces numeric + zero-person-哥 guards', async () => {
    const root = mkdtempSync(join(tmpdir(), 'creator-xhs-decouple-'));
    tempDirs.push(root);

    // 1. When xhsLocalStyleModelUrl is empty, XHS must NEVER fall back to WeChat getLocalStyleModel
    const wechatHitUrls: string[] = [];
    const worldIsolated = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, xhsLocalStyleModelUrl: '' }),
      workspaceDir: root,
      runtimeDir: join(root, 'runtime-iso'),
      getLocalStyleModel: () => ({ baseUrl: 'http://mock-wechat.local/v1', model: 'wechat-rewriter-v4-r2-3b' }),
      fetchImpl: (async (url) => {
        wechatHitUrls.push(String(url));
        return new Response(JSON.stringify({ choices: [{ message: { content: '不应触发' } }] }), { status: 200 });
      }) as typeof fetch,
    });
    const toolIso = worldIsolated.tools().find((t) => t.name === 'creator_task')!;
    await toolIso.handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_iso_01',
      title: '哥伦比亚手冲记录',
      body: '家人们谁懂啊！15g哥伦比亚粉波旁配225g水，92℃闷蒸30秒，绝绝子！',
      tags: ['手冲咖啡'],
      forceStyleRewrite: true,
    }, {} as never);
    expect(wechatHitUrls).toEqual([]);

    // 2. When xhsLocalStyleModelUrl is configured, even natural XHS copy passes through dedicated XHS rewriter (no xhsNaturalPass bypass)
    const xhsCalls: Array<{ url: string; model: string }> = [];
    const worldDedicated = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        xhsLocalStyleModelUrl: 'http://mock-xhs.local/v1',
        xhsLocalStyleModelName: 'xhs-rewriter-v1-7b',
      }),
      workspaceDir: root,
      runtimeDir: join(root, 'runtime-ded'),
      getLocalStyleModel: () => ({ baseUrl: 'http://mock-wechat.local/v1', model: 'wechat-rewriter-v4-r2-3b' }),
      fetchImpl: (async (url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        xhsCalls.push({ url: String(url), model: String(body.model ?? '') });
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: '下午三点拆了那包哥伦比亚粉波旁，15g粉配225g水，92℃闷蒸30秒，西柚香很清亮，顺手跟哥们分了一半。',
            },
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });
    const toolDed = worldDedicated.tools().find((t) => t.name === 'creator_task')!;
    const dedOut = await toolDed.handler({
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_ded_01',
      title: '下午三点的哥伦比亚',
      body: '下午三点冲了一杯哥伦比亚粉波旁，15g粉配225g水，92℃闷蒸30秒，喝起来西柚香挺明显，跟哥们分着喝完了。',
      tags: ['手冲咖啡'],
    }, {} as never);
    const dedParsed = JSON.parse(typeof dedOut === 'string' ? dedOut : dedOut.text);
    expect(xhsCalls).toHaveLength(1);
    expect(xhsCalls[0]?.url).toContain('mock-xhs.local');
    expect(xhsCalls[0]?.model).toBe('xhs-rewriter-v1-7b');
    expect(dedParsed.styleRewrite).toMatchObject({ rewritten: true, route: 'local_style' });

    // 3. Numeric fidelity guard rejects dropped coffee parameters
    const driftRes = await rewriteCreatorCopy({
      platform: 'xiaohongshu',
      track: 'xhs-coffee',
      title: '参数保真测试',
      body: '今天用15g哥伦比亚豆配225g水，92℃水温闷蒸30秒，喝起来非常清爽。',
      tags: ['手冲咖啡'],
      localStyleModel: { baseUrl: 'http://mock-xhs.local/v1', model: 'xhs-rewriter-v1-7b' },
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{ message: { content: '今天用18g哥伦比亚豆配225g水，92℃水温闷蒸30秒，喝起来非常清爽。' } }],
      }), { status: 200 })) as typeof fetch,
    });
    expect(driftRes.bodyRewritten).toBe(false);
    expect(driftRes.reason).toContain('xhs_numeric_drift:15');

    // 4. Zero-person-哥 guard rejects person-哥 while allowing 哥伦比亚/哥斯达黎加/哥本哈根/哥们
    const geLeakRes = await rewriteCreatorCopy({
      platform: 'xiaohongshu',
      track: 'xhs-coffee',
      title: '零人称哥测试',
      body: '今天用15g哥伦比亚豆配225g水，92℃水温冲完，他在旁边喝了一口说很甜。',
      tags: ['手冲咖啡'],
      localStyleModel: { baseUrl: 'http://mock-xhs.local/v1', model: 'xhs-rewriter-v1-7b' },
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{ message: { content: '今天用15g哥伦比亚豆配225g水，92℃水温冲完，哥在旁边喝了一口说很甜。' } }],
      }), { status: 200 })) as typeof fetch,
    });
    expect(geLeakRes.bodyRewritten).toBe(false);
    expect(geLeakRes.reason).toContain('xhs_person_ge_leak');

    // 5. douyin-companion still routes to WeChat getLocalStyleModel (:18890) without interference
    const douyinHitUrls: string[] = [];
    const worldDouyin = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, xhsLocalStyleModelUrl: '' }),
      workspaceDir: root,
      runtimeDir: join(root, 'runtime-dy'),
      getLocalStyleModel: () => ({ baseUrl: 'http://mock-wechat-18890.local/v1', model: 'wechat-rewriter-v4-r2-3b' }),
      fetchImpl: (async (url) => {
        douyinHitUrls.push(String(url));
        return new Response(JSON.stringify({
          choices: [{ message: { content: '下午在家手冲了一杯咖啡\n窗边晒太阳特别舒服' } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });
    const dyTool = worldDouyin.tools().find((t) => t.name === 'creator_task')!;
    await dyTool.handler({
      action: 'init',
      track: 'douyin-companion',
      taskId: 'dy_keep_wechat_01',
      title: '下午晒太阳',
      body: '在快节奏的都市生活中，今天想和大家分享一下下午喝咖啡的治愈时光。',
      tags: ['日常'],
    }, {} as never);
    expect(douyinHitUrls.some((u) => u.includes('mock-wechat-18890.local'))).toBe(true);

    // 6. creator_task(action="update") runs dedicated XHS rewriter when configured, honors skipStyleRewrite, and does NOT fall back to cloud sidecar on clean drafts when :18891 is offline
    const updOut = await toolDed.handler({
      action: 'update',
      track: 'xhs-coffee',
      taskId: 'xhs_ded_01',
      body: '下午四点又冲了一杯哥伦比亚粉波旁，15g粉配225g水，92℃闷蒸30秒，还是西柚香很清亮，跟哥们分着喝完了。',
    }, {} as never);
    const updParsed = JSON.parse(typeof updOut === 'string' ? updOut : updOut.text);
    expect(xhsCalls).toHaveLength(2);
    expect(updParsed.styleRewrite).toMatchObject({ rewritten: true, route: 'local_style' });

    await toolDed.handler({
      action: 'update',
      track: 'xhs-coffee',
      taskId: 'xhs_ded_01',
      body: '下午五点再测一遍15g粉配225g水，92℃闷蒸30秒，甜感依旧在线。',
      skipStyleRewrite: true,
    }, {} as never);
    expect(xhsCalls).toHaveLength(2);

    const offlineHits: string[] = [];
    const worldOfflineXhs = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        xhsLocalStyleModelUrl: 'http://mock-xhs-offline.local/v1',
        xhsLocalStyleModelName: 'xhs-rewriter-v1-7b',
      }),
      workspaceDir: root,
      runtimeDir: join(root, 'runtime-off'),
      getVisionEndpoint: () => ({ baseUrl: 'http://mock-cloud-sidecar.local/v1', model: 'cloud-sidecar' }),
      fetchImpl: (async (url) => {
        offlineHits.push(String(url));
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    const cleanOffline = await worldOfflineXhs.maybeRewriteCopy({
      track: 'xhs-coffee',
      title: '自然手冲记录',
      body: '下午三点他冲了一杯15g哥伦比亚水洗，225g水91℃两分十分钟落壶，我蹲在桌边闻着白桃香挺舒服。',
      tags: ['手冲咖啡'],
    });
    expect(cleanOffline?.bodyRewritten).toBe(false);
    expect(offlineHits.some((u) => u.includes('mock-xhs-offline.local'))).toBe(true);
    expect(offlineHits.some((u) => u.includes('mock-cloud-sidecar.local'))).toBe(false);

    // 7. normalizeBodyOutput strips accidental 标题：/正文： prefix lines and xiaohongshu supports >15s timeoutMs
    const prefixStripped = await rewriteCreatorCopy({
      platform: 'xiaohongshu',
      track: 'xhs-coffee',
      title: '午后手冲耶加雪菲',
      body: '午后他冲了一杯水洗耶加雪菲，15g粉配240g水，92℃水温冲了两分半，柠檬糖酸甜特别干净。',
      tags: ['手冲咖啡'],
      timeoutMs: 30_000,
      localStyleModel: { baseUrl: 'http://mock-xhs.local/v1', model: 'xhs-rewriter-v1-7b' },
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{
          message: {
            content: '标题：午后手冲耶加雪菲\n正文：午后他用15g粉配240g水、92℃冲了这杯水洗耶加雪菲，两分半出杯，喝起来是干净的柠檬糖酸甜。\n#手冲咖啡 #耶加雪菲',
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
    });
    expect(prefixStripped.bodyRewritten).toBe(true);
    expect(prefixStripped.body).not.toContain('标题：');
    expect(prefixStripped.body).not.toContain('正文：');
    expect(prefixStripped.body).not.toContain('#手冲咖啡');
    expect(prefixStripped.body).toContain('15g粉配240g水');
  });
});
