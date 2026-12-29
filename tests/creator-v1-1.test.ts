import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import {
  checkCreatorNetworkPreflight,
  computeFileSha256,
  computeOverlayCaptionOverlap,
  CreatorPostStore,
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  FALLBACK_MACOS_CJK_FONT,
  getCoverFontCacheStats,
  parseAlbumCoherenceJson,
  parseWeChatCreatorReviewCommand,
  renderCreatorCover,
  resolveCoverFont,
  validateStoryboardContract,
} from '../core/worlds/creator/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'creator-v1-1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSamplePng(filePath: string): Promise<void> {
  const res = await renderCreatorCover({
    outputPath: filePath,
    platform: 'douyin',
    renderMode: 'douyin_note_card',
    headline: '测试底图',
    noteLines: ['测试样例'],
    width: 720,
    height: 960,
  });
  if (!res.ok) throw new Error(`Failed to create sample PNG: ${res.error}`);
}

function makeWorld(
  workspaceDir: string,
  runtimeDir: string,
  overrides: Partial<ConstructorParameters<typeof CreatorWorld>[0]> = {},
): CreatorWorld {
  return new CreatorWorld({
    modelLanguage: () => 'zh',
    readConfig: () => ({
      ...DEFAULT_CREATOR_CONFIG,
      enabled: true,
      autonomyLevel: 'L1',
      ownerWeChatChatId: 'wxid_owner_test',
      douyinAccountName: '曦的日常',
      xhsAccountName: 'XiCafe',
    }),
    workspaceDir,
    runtimeDir,
    experienceLogFile: join(runtimeDir, 'operation-experiences.jsonl'),
    resolveRoute: async (url) => (
      url.includes('gemini.google.com')
        ? { proxy: 'http://localhost:7897', rule: 'PROXY' }
        : { proxy: null, rule: 'DIRECT' }
    ),
    disableBackgroundTimers: true,
    ...overrides,
  });
}

async function callTool(world: CreatorWorld, name: string, args: Record<string, unknown>): Promise<string> {
  const def = world.tools().find((t) => t.name === name);
  if (!def) throw new Error(`Tool not found: ${name}`);
  const ctx = { signal: new AbortController().signal, callId: 'c1', turnId: 't1', sessionId: 's1' } as never;
  const out = await def.handler(args, ctx);
  if (typeof out === 'string') return out;
  return (out as ToolOutcome).text ?? '';
}

function makePassingQaReport(imageDigest: string) {
  return {
    passed: true,
    schemaVersion: 'v3_7dim' as const,
    failedDimensions: [],
    dimensions: {},
    imageDigest,
    rawSummary: '7维初审全部通过',
    channel: 'manual_blind_json' as const,
    checkedAt: new Date().toISOString(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Coopanion v1.1 Creator Upgrade Suite (C1 / C1.5 / C2-1)', () => {
  it('C1-0 (CONF-02): CreatorWorld tool receipts stay <= 7500 chars and always valid JSON', async () => {
    const ws = makeTempDir('ws-c1-0-');
    const rt = makeTempDir('rt-c1-0-');
    const world = makeWorld(ws, rt);
    const taskId = 'dy_json_bound_01';

    await callTool(world, 'creator_task', {
      action: 'init',
      track: 'douyin-companion',
      taskId,
      title: '今天学会了折纸船',
      body: '傍晚台灯亮起来的时候，我对着桌面折了三只小纸船。窗外的风轻轻吹进来，感觉今天又多了一点安静的成就感，明天也想把这份心情留给你。',
      tags: ['曦的日常', '桌面治愈', '晚安'],
      music: '晚风轻快',
    });

    const contract = {
      seriesTag: '曦的成长日记',
      bgmMood: '晚风轻快',
      continuityLock: {
        xiOutfit: '浅蓝白条纹针织开衫与藏青短裙',
        environment: '温馨书桌前',
        lighting: '傍晚室内暖黄台灯侧光',
      },
      captionCopy: {
        title: '今天学会了折纸船',
        body: '傍晚台灯亮起来的时候，我对着桌面折了三只小纸船。窗外的风轻轻吹进来，感觉今天又多了一点安静的成就感，明天也想把这份心情留给你。',
        tags: ['曦的日常', '桌面治愈', '晚安'],
      },
      slides: [
        {
          slotIndex: 1,
          role: 'anchor_cover',
          castMode: 'solo_xi',
          shotType: '中景正面',
          ownerAction: '无',
          xiExpression: '温柔微笑',
          xiPoseAndAction: '坐在书桌前双手托起刚折好的白色纸船',
          compositionSafeArea: '下方留白给字幕',
          overlayText: '折好啦',
        },
        {
          slotIndex: 2,
          role: 'emotion_detail',
          castMode: 'solo_xi',
          shotType: '近景侧颜',
          ownerAction: '无',
          xiExpression: '专注认真',
          xiPoseAndAction: '低头轻轻对齐纸船边角',
          compositionSafeArea: '下方留白给字幕',
          overlayText: '一点点对齐边角',
        },
        {
          slotIndex: 3,
          role: 'note_card',
          castMode: 'solo_xi',
          shotType: '手账卡片',
          ownerAction: '无',
          xiExpression: '平静',
          xiPoseAndAction: '纯文字卡片',
          compositionSafeArea: '居中留白',
          overlayText: '慢一点也没关系',
        },
      ],
    };

    const raw = await callTool(world, 'creator_storyboard', {
      action: 'validate_and_save',
      track: 'douyin-companion',
      taskId,
      contractJson: JSON.stringify(contract),
    });

    expect(raw.length).toBeLessThanOrEqual(7500);
    const parsed = JSON.parse(raw) as { ok: boolean; storyboardPath: string; slideCount: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.slideCount).toBe(3);
    expect(existsSync(parsed.storyboardPath)).toBe(true);
  });

  it('C1-1 (CONF-01): resolveCoverFont loads dual-weight Regular + Bold when both exist', () => {
    const fontsDir = makeTempDir('fonts-c1-1-');
    if (!existsSync(FALLBACK_MACOS_CJK_FONT)) return;
    const bytes = readFileSync(FALLBACK_MACOS_CJK_FONT);
    writeFileSync(join(fontsDir, 'SourceHanSansSC-Regular.otf'), bytes);
    writeFileSync(join(fontsDir, 'SourceHanSansSC-Bold.otf'), bytes);

    const resolved = resolveCoverFont({ fontsDir });
    expect(resolved).not.toBeNull();
    expect(resolved?.isFallback).toBe(false);
    expect(resolved?.singleWeightFallback).toBe(false);
    expect(resolved?.regularPath.endsWith('SourceHanSansSC-Regular.otf')).toBe(true);
    expect(resolved?.boldPath.endsWith('SourceHanSansSC-Bold.otf')).toBe(true);
  });

  it('C1-2 (CONF-04): creator_publish(douyin) handles PRE_PUBLISH_ABORT rollback, POST_SUBMIT_UNKNOWN, and success + experienceLog', async () => {
    const ws = makeTempDir('ws-c1-2-');
    const rt = makeTempDir('rt-c1-2-');
    const sampleImg = join(ws, 'sample.png');
    await createSamplePng(sampleImg);

    const seedReadyAndGrant = (world: CreatorWorld, taskId: string, bodySuffix: string): string => {
      const store = new CreatorPostStore(ws);
      store.initTask({
        track: 'douyin-companion',
        taskId,
        targetAccount: '曦的日常',
        title: `晚风和纸船 ${bodySuffix}`,
        body: `傍晚台灯亮起来的时候，我坐在书桌前折了三只小纸船，窗外的风轻轻吹进来，感觉今天又多了一点安静的成就感（${bodySuffix}）。`,
        tags: ['曦的日常', '晚安'],
        music: '晚风轻快',
      }, null);
      const synced = store.syncFinalImages('douyin-companion', taskId, [sampleImg]);
      const finalImg = synced.finalImagePaths[0]!;
      const sha = computeFileSha256(finalImg)!;
      const reviewHtml = join(store.taskDir('douyin-companion', taskId), 'review-pack.html');
      writeFileSync(reviewHtml, '<html>ok</html>', 'utf8');
      store.updateTask('douyin-companion', taskId, {
        status: 'READY',
        reviewPackHtmlPath: reviewHtml,
        contactSheetPath: finalImg,
        qaReports: { final_01: makePassingQaReport(sha) as never },
      });
      const reply = world.handleWeChatOwnerMessage({
        chatId: 'wxid_owner_test',
        senderId: 'wxid_owner_test',
        text: `发吧 #${taskId}`,
      });
      expect(reply).toBeTruthy();
      const match = /releaseTicketId=([a-zA-Z0-9_-]+)/.exec(reply ?? '');
      expect(match?.[1]).toBeTruthy();
      return match![1]!;
    };

    // Case 1: PRE_PUBLISH_ABORT rolls back PUBLISHING -> READY
    const abortPublisher = vi.fn().mockResolvedValue({
      ok: false,
      stage: 'PRE_PUBLISH_ABORT',
      error: '配乐未成功导入（预览仍显示原声 00:00）',
    });
    const worldAbort = makeWorld(ws, rt, { douyinBrowserPublisher: abortPublisher });
    const ticketAbort = seedReadyAndGrant(worldAbort, 'dy_abort_01', 'A');
    const abortResp = JSON.parse(
      await callTool(worldAbort, 'creator_publish', {
        track: 'douyin-companion',
        taskId: 'dy_abort_01',
        releaseTicketId: ticketAbort,
      }),
    ) as { ok: boolean; stage?: string; status?: string };
    expect(abortResp.ok).toBe(false);
    expect(abortResp.stage).toBe('PRE_PUBLISH_ABORT');
    expect(abortResp.status).toBe('READY');
    expect(abortPublisher).toHaveBeenCalledTimes(1);
    expect(new CreatorPostStore(ws).getTask('dy_abort_01', 'douyin-companion')?.status).toBe('READY');

    // Case 2: POST_SUBMIT_UNKNOWN transitions PUBLISHING -> UNKNOWN
    const unknownPublisher = vi.fn().mockResolvedValue({
      ok: false,
      stage: 'POST_SUBMIT_UNKNOWN',
      status: 'UNKNOWN',
      error: '点击发布后回读超时',
    });
    const worldUnknown = makeWorld(ws, rt, { douyinBrowserPublisher: unknownPublisher });
    const ticketUnknown = seedReadyAndGrant(worldUnknown, 'dy_unknown_01', 'B');
    const unknownResp = JSON.parse(
      await callTool(worldUnknown, 'creator_publish', {
        track: 'douyin-companion',
        taskId: 'dy_unknown_01',
        releaseTicketId: ticketUnknown,
      }),
    ) as { ok: boolean; stage?: string; status?: string };
    expect(unknownResp.ok).toBe(false);
    expect(unknownResp.stage).toBe('POST_SUBMIT_UNKNOWN');
    expect(unknownResp.status).toBe('UNKNOWN');
    expect(new CreatorPostStore(ws).getTask('dy_unknown_01', 'douyin-companion')?.status).toBe('UNKNOWN');

    // Case 3: Success updates store to PUBLISHED + writes douyin_publish experience log
    const okPublisher = vi.fn().mockResolvedValue({
      ok: true,
      status: 'PUBLISHED',
      postId: '7441009988',
      postUrl: 'https://creator.douyin.com/creator-micro/content/manage',
      reviewStatus: '已发布',
    });
    const worldOk = makeWorld(ws, rt, { douyinBrowserPublisher: okPublisher });
    const ticketOk = seedReadyAndGrant(worldOk, 'dy_ok_01', 'C');
    const okResp = JSON.parse(
      await callTool(worldOk, 'creator_publish', {
        track: 'douyin-companion',
        taskId: 'dy_ok_01',
        releaseTicketId: ticketOk,
      }),
    ) as { ok: boolean; channel?: string; task?: { status?: string; postId?: string } };
    expect(okResp.ok).toBe(true);
    expect(okResp.channel).toBe('browser_bridge');
    expect(okResp.task?.status).toBe('PUBLISHED');
    expect(okResp.task?.postId).toBe('7441009988');
    const expLog = readFileSync(join(rt, 'operation-experiences.jsonl'), 'utf8');
    expect(expLog).toContain('"category":"douyin_publish"');
    expect(expLog).toContain('dy_ok_01');
  });

  it('C1.5-1 (CONF-07): storyboard validator detects overlay-caption repetition and allows coffee scenes', () => {
    const overlap = computeOverlayCaptionOverlap(
      '今天在窗边泡了一杯手冲咖啡',
      '今天在窗边泡了一杯手冲咖啡，阳光洒在木桌上很舒服，微风轻轻吹过，感觉整个人都慢下来了。',
    );
    expect(overlap).toBeGreaterThanOrEqual(0.72);

    const validCoffeeResult = validateStoryboardContract({
      seriesTag: '曦的日常',
      bgmMood: '慵懒爵士',
      continuityLock: {
        xiOutfit: '米白色针织开衫',
        environment: '街角咖啡馆窗边',
        lighting: '午后窗边自然侧逆光',
      },
      captionCopy: {
        title: '午后窗边慢慢发呆',
        body: '下午三点的阳光刚好落在木桌上，端着热拿铁听窗外行人走过，和主人一起聊了好多奇怪又可爱的小计划，这一刻想存进相册。',
        tags: ['曦的日常', '午后时光'],
      },
      slides: [
        {
          slotIndex: 1,
          role: 'anchor_cover',
          castMode: 'owner_and_xi',
          shotType: '中景双人',
          ownerAction: '微笑举起咖啡杯',
          xiExpression: '开心眯眼笑',
          xiPoseAndAction: '坐在窗边轻轻碰杯',
          compositionSafeArea: '底部留白',
          overlayText: '偷得浮生半日闲',
        },
        {
          slotIndex: 2,
          role: 'emotion_detail',
          castMode: 'solo_xi',
          shotType: '近景侧颜',
          ownerAction: '无',
          xiExpression: '安静出神',
          xiPoseAndAction: '托着下巴望向窗外光斑',
          compositionSafeArea: '底部留白',
          overlayText: '光斑落在指尖上',
        },
      ],
    });
    expect(validCoffeeResult.ok).toBe(true);
    expect(validCoffeeResult.errors).toEqual([]);
  });

  it('C1.5-2 (CONF-03/10): castMode solo_xi skips owner refs, blocks unapproved slot_01, and routes anchor_first_single_step', async () => {
    const ws = makeTempDir('ws-c1-5-2-');
    const rt = makeTempDir('rt-c1-5-2-');
    const charsDir = join(ws, 'creator-ops', 'assets', 'characters');
    mkdirSync(join(charsDir, 'owner'), { recursive: true });
    mkdirSync(join(charsDir, 'xi'), { recursive: true });
    writeFileSync(
      join(charsDir, 'owner', 'owner.md'),
      '## OWNER_IDENTITY_CORE\n```text\nOWNER_UNIQUE_MARKER_GLASSES\n```\n',
      'utf8',
    );
    writeFileSync(
      join(charsDir, 'xi', 'xi.md'),
      '## XI_IDENTITY_CORE\n```text\nXI_SILVER_BLUE_HAIR_ANCHOR\n```\n',
      'utf8',
    );
    await createSamplePng(join(charsDir, 'owner', 'owner_basebody_turnaround.png'));
    await createSamplePng(join(charsDir, 'xi', 'xi_head_details_expressions.png'));
    await createSamplePng(join(charsDir, 'xi', 'xi_basebody_turnaround.png'));
    await createSamplePng(join(charsDir, 'xi', 'xi_jellyfish_outfit_sheet.png'));

    const world = makeWorld(ws, rt);

    const slot1Res = JSON.parse(
      await callTool(world, 'creator_prompt', {
        track: 'douyin-companion',
        castMode: 'solo_xi',
        slotKey: 'slot_01',
        sceneAction: '曦在傍晚书桌前折纸船',
        xiAction: '微笑着轻轻托起纸船',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
      }),
    ) as {
      castMode: string;
      recommendedMode: string;
      prompt: string;
      referenceRouting: { singlePassReferences: Array<{ role: string; path: string }> };
    };
    expect(slot1Res.castMode).toBe('solo_xi');
    expect(slot1Res.recommendedMode).toBe('anchor_first_single_step');
    expect(slot1Res.prompt).not.toContain('OWNER_UNIQUE_MARKER_GLASSES');
    expect(slot1Res.prompt).toContain('XI_SILVER_BLUE_HAIR_ANCHOR');
    expect(slot1Res.referenceRouting.singlePassReferences.some((r) => r.role === 'owner')).toBe(false);
    expect(slot1Res.referenceRouting.singlePassReferences.length).toBe(2);
    expect(slot1Res.referenceRouting.singlePassReferences.map((r) => r.role)).toEqual(['xi_head', 'xi_body']);
    expect(slot1Res.referenceRouting.singlePassReferences.some((r) => r.path.includes('xi_basebody_turnaround'))).toBe(true);
    expect(slot1Res.referenceRouting.singlePassReferences.some((r) => r.path.includes('jellyfish'))).toBe(false);

    // Passing anchorImagePath when slot_01 has NOT passed 7-dim QA must be blocked
    const taskId = 'dy_anchor_gate_01';
    const anchorPath = join(ws, 'slot_01_raw.png');
    await createSamplePng(anchorPath);
    const store = new CreatorPostStore(ws);
    store.initTask({
      track: 'douyin-companion',
      taskId,
      targetAccount: '曦的日常',
      title: '锚点测试',
      body: '测试锚点未过审阻断',
      tags: ['测试'],
    }, null);

    const blockedRes = JSON.parse(
      await callTool(world, 'creator_prompt', {
        track: 'douyin-companion',
        taskId,
        castMode: 'solo_xi',
        slotKey: 'slot_02',
        anchorImagePath: anchorPath,
        sceneAction: '近景特写曦整理纸船',
        xiAction: '低头微笑',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
      }),
    ) as { ok: boolean; error?: string };
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.error).toContain('slot_01');
  });

  it('C1.5-3 (CONF-06/08): edit_overlay_text priority regex, 0-input note card, and 1s clean-base rerender keeping READY', async () => {
    const cmd1 = parseWeChatCreatorReviewCommand('改图2字：晚风刚好吹过来 #dy_test_01');
    expect(cmd1?.action).toBe('edit_overlay_text');
    if (cmd1?.action === 'edit_overlay_text') {
      expect(cmd1.taskId).toBe('dy_test_01');
      expect(cmd1.slotIndex).toBe(2);
      expect(cmd1.newText).toBe('晚风刚好吹过来');
    }

    const cmd2 = parseWeChatCreatorReviewCommand('改第2张字：其实慢一点也很好 #dy_test_01');
    expect(cmd2?.action).toBe('edit_overlay_text');
    if (cmd2?.action === 'edit_overlay_text') {
      expect(cmd2.slotIndex).toBe(2);
      expect(cmd2.newText).toBe('其实慢一点也很好');
    }

    const outDir = makeTempDir('out-c1-5-3-');
    const noteCardPath = join(outDir, 'note_card.png');
    const noteRes = await renderCreatorCover({
      outputPath: noteCardPath,
      platform: 'douyin',
      renderMode: 'douyin_note_card',
      headline: '今晚的小心得',
      noteLines: ['1. 认真折好一只纸船', '2. 把温柔留给明天'],
      dateLabel: '2026.11.29 · 曦的日记',
    });
    expect(noteRes.ok).toBe(true);
    expect(existsSync(noteCardPath)).toBe(true);

    const ws = makeTempDir('ws-c1-5-3-');
    const rt = makeTempDir('rt-c1-5-3-');
    const world = makeWorld(ws, rt);
    const taskId = 'dy_rerender_01';
    const cleanImg1 = join(ws, 'clean_01.png');
    const finalImg1 = join(ws, 'final_01.png');
    await createSamplePng(cleanImg1);

    const initSub = await renderCreatorCover({
      inputImagePath: cleanImg1,
      outputPath: finalImg1,
      platform: 'douyin',
      renderMode: 'douyin_subtitle',
      headline: '旧的字幕文案',
    });
    expect(initSub.ok).toBe(true);

    const store = new CreatorPostStore(ws);
    store.initTask({
      track: 'douyin-companion',
      taskId,
      targetAccount: '曦的日常',
      title: '今天学会了折纸船',
      body: '傍晚台灯亮起来的时候，我坐在书桌前折了三只小纸船，窗外的风轻轻吹进来，感觉今天又多了一点安静的成就感。',
      tags: ['曦的日常', '晚安'],
    }, null);
    const synced = store.syncFinalImages('douyin-companion', taskId, [finalImg1]);
    const oldDigest = computeFileSha256(synced.finalImagePaths[0]!)!;
    const oldHash = synced.contentHash;
    store.updateTask('douyin-companion', taskId, {
      status: 'READY',
      cleanBaseImagePaths: { slot_01: cleanImg1 },
      overlayTexts: { slot_01: '旧的字幕文案' },
      qaReports: { final_01: makePassingQaReport(oldDigest) as never },
    });

    const t0 = Date.now();
    const rerenderResp = JSON.parse(
      await callTool(world, 'creator_postprocess', {
        action: 'rerender_overlay_text',
        track: 'douyin-companion',
        taskId,
        slotIndex: 1,
        newText: '换成新的温柔字幕啦',
      }),
    ) as { ok: boolean; status?: string; oldDigest?: string; newDigest?: string; contentHash?: string };
    const elapsed = Date.now() - t0;

    expect(rerenderResp.ok).toBe(true);
    expect(rerenderResp.status).toBe('READY');
    expect(rerenderResp.newDigest).toBeTruthy();
    expect(rerenderResp.newDigest).not.toBe(oldDigest);
    expect(rerenderResp.contentHash).not.toBe(oldHash);
    expect(elapsed).toBeLessThan(5000);
  });

  it('C1.5-4 (CONF-09/10): parseAlbumCoherenceJson restricts BLOCKER strictly to 2 codes', () => {
    const soft = parseAlbumCoherenceJson(
      JSON.stringify({
        summary: '整体很自然，色调略有细微变化',
        blockers: ['MINOR_COLOR_SHIFT'],
        notes: ['第2张略偏暖色'],
      }),
    );
    expect(soft).not.toBeNull();
    expect(soft?.passed).toBe(true);
    expect(soft?.blockers).toEqual([]);
    expect(soft?.notes.length).toBeGreaterThanOrEqual(1);

    const hard = parseAlbumCoherenceJson(
      JSON.stringify({
        summary: '文案写暴雨夜但图片是正午大晴天',
        blockers: ['COPY_EMOTION_CONTRADICTION'],
        notes: [],
      }),
    );
    expect(hard).not.toBeNull();
    expect(hard?.passed).toBe(false);
    expect(hard?.blockers).toEqual(['COPY_EMOTION_CONTRADICTION']);
  });

  it('C2-1 (CONF-11): egress-check concurrently probes https://creator.douyin.com when probeLiveEgress=true', async () => {
    const probedUrls: string[] = [];
    const mockFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      probedUrls.push(url);
      if (url.includes('myip.ipip.net')) {
        return new Response(JSON.stringify({ data: { location: ['中国', '上海', '上海'] } }), { status: 200 });
      }
      return new Response('', { status: 200 });
    });

    const result = await checkCreatorNetworkPreflight({
      resolveRoute: async (url) => ({
        proxy: url.includes('gemini') ? 'http://localhost:7897' : null,
        rule: url.includes('gemini') ? 'proxy' : 'direct',
      }),
      probeLiveEgress: true,
      fetchImpl: mockFetch,
    });

    expect(probedUrls.some((u) => u.startsWith('https://creator.douyin.com'))).toBe(true);
    expect(result.douyin.probeDetail).toContain('HTTP 200');
    expect(result.douyin.egressLocation).toContain('中国');
    expect(result.ok).toBe(true);
  });

  // ── v1.1.1-patch Regression Tests (Step A: 5 targeted cases) ──

  it('P0-1: submittedClick=false rolls back to READY without reusing ticket; submittedClick=true forces POST_SUBMIT_UNKNOWN', async () => {
    const ws = makeTempDir('ws-p0-1-');
    const rt = makeTempDir('rt-p0-1-');
    const sampleImg = join(ws, 'sample.png');
    await createSamplePng(sampleImg);

    const seedTaskAndTicket = (world: CreatorWorld, taskId: string, suffix: string): string => {
      const store = new CreatorPostStore(ws);
      store.initTask({
        track: 'douyin-companion',
        taskId,
        targetAccount: '曦的日常',
        title: `晚风测试 ${suffix}`,
        body: `傍晚台灯亮起来的时候，我坐在书桌前折了三只小纸船，窗外的风轻轻吹进来，感觉今天又多了一点安静的成就感（${suffix}）。`,
        tags: ['曦的日常', '晚安'],
        music: '晚风轻快',
      }, null);
      const synced = store.syncFinalImages('douyin-companion', taskId, [sampleImg]);
      const finalImg = synced.finalImagePaths[0]!;
      const sha = computeFileSha256(finalImg)!;
      const reviewHtml = join(store.taskDir('douyin-companion', taskId), 'review-pack.html');
      writeFileSync(reviewHtml, '<html>ok</html>', 'utf8');
      store.updateTask('douyin-companion', taskId, {
        status: 'READY',
        reviewPackHtmlPath: reviewHtml,
        contactSheetPath: finalImg,
        qaReports: { final_01: makePassingQaReport(sha) as never },
      });
      const reply = world.handleWeChatOwnerMessage({
        chatId: 'wxid_owner_test',
        senderId: 'wxid_owner_test',
        text: `发吧 #${taskId}`,
      });
      const match = /releaseTicketId=([a-zA-Z0-9_-]+)/.exec(reply ?? '');
      expect(match?.[1]).toBeTruthy();
      return match![1]!;
    };

    // Case A: submittedClick === false -> PRE_PUBLISH_ABORT -> READY, old ticket CANNOT be reused
    const bwPreClick = new BrowserWorld({
      bridge: {
        call: async (op) => {
          if (op === 'douyin-prepare-post') return { status: 'OK', music: { imported: true, durationSec: 30 } };
          if (op === 'douyin-publish-post') return { ok: false, status: 'FAILED', submittedClick: false, error: '中文配乐未就绪' };
          return {};
        },
        onEvent: () => () => {},
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, douyinDirectPublish: false }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const worldA = makeWorld(ws, rt, {
      douyinBrowserPublisher: (req) => bwPreClick.executeVerifiedCreatorDouyinPublish(req),
    });
    const ticketA = seedTaskAndTicket(worldA, 'dy_p01_pre', 'P1');
    const resA = JSON.parse(
      await callTool(worldA, 'creator_publish', { track: 'douyin-companion', taskId: 'dy_p01_pre', releaseTicketId: ticketA }),
    ) as { ok: boolean; stage?: string; status?: string; error?: string };
    expect(resA.ok).toBe(false);
    expect(resA.stage).toBe('PRE_PUBLISH_ABORT');
    expect(resA.status).toBe('READY');
    expect(resA.error).toContain('重新在微信发出口令放行');
    expect(new CreatorPostStore(ws).getTask('dy_p01_pre', 'douyin-companion')?.status).toBe('READY');

    // Attempt to reuse the already-consumed ticketA MUST fail
    const reuseRaw = await callTool(worldA, 'creator_publish', {
      track: 'douyin-companion',
      taskId: 'dy_p01_pre',
      releaseTicketId: ticketA,
    });
    expect(reuseRaw).toContain('release_ticket_already_consumed');

    // Case B: submittedClick === true (even with FAILED & 'music' keyword) -> POST_SUBMIT_UNKNOWN -> UNKNOWN
    const bwPostClick = new BrowserWorld({
      bridge: {
        call: async (op) => {
          if (op === 'douyin-prepare-post') return { status: 'OK', music: { imported: true, durationSec: 30 } };
          if (op === 'douyin-publish-post') return { ok: false, status: 'FAILED', submittedClick: true, error: 'music toast error after click' };
          return {};
        },
        onEvent: () => () => {},
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, douyinDirectPublish: false }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const worldB = makeWorld(ws, rt, {
      douyinBrowserPublisher: (req) => bwPostClick.executeVerifiedCreatorDouyinPublish(req),
    });
    const ticketB = seedTaskAndTicket(worldB, 'dy_p01_post', 'P2');
    const resB = JSON.parse(
      await callTool(worldB, 'creator_publish', { track: 'douyin-companion', taskId: 'dy_p01_post', releaseTicketId: ticketB }),
    ) as { ok: boolean; stage?: string; status?: string };
    expect(resB.ok).toBe(false);
    expect(resB.stage).toBe('POST_SUBMIT_UNKNOWN');
    expect(resB.status).toBe('UNKNOWN');
    expect(new CreatorPostStore(ws).getTask('dy_p01_post', 'douyin-companion')?.status).toBe('UNKNOWN');
  });

  it('P1-1: resolveApprovedAnchorPath returns passed v1 image instead of newer failed v2 latestImagePath', async () => {
    const ws = makeTempDir('ws-p1-1-');
    const rt = makeTempDir('rt-p1-1-');
    const v1Img = join(ws, 'slot_01_v1_pass.png');
    const v2Img = join(ws, 'slot_01_v2_fail.png');
    await createSamplePng(v1Img);
    await createSamplePng(v2Img);

    const store = new CreatorPostStore(ws);
    store.initTask({
      track: 'douyin-companion',
      taskId: 'dy_anchor_v1v2',
      targetAccount: '曦的日常',
      title: '锚点回退测试',
      body: '测试 v1 过审但 v2 失败时不会误取 v2。',
      tags: ['测试'],
    }, null);
    store.recordSlotAttempt('douyin-companion', 'dy_anchor_v1v2', {
      imageKey: 'raw_01_v1',
      slotKey: 'slot_01',
      imagePath: v1Img,
      mode: 'single',
      passed: true,
      failedDimensions: [],
    });
    store.recordSlotAttempt('douyin-companion', 'dy_anchor_v1v2', {
      imageKey: 'raw_01_v2',
      slotKey: 'slot_01',
      imagePath: v2Img,
      mode: 'edit',
      passed: false,
      failedDimensions: ['anatomyAndHands'],
    });

    const world = makeWorld(ws, rt);
    const task = store.getTask('dy_anchor_v1v2', 'douyin-companion')!;
    expect(task.slotHistory?.slot_01?.latestImagePath).toBe(v2Img);
    expect(world.resolveApprovedAnchorPath(task, 'slot_01')).toBe(v1Img);
  });

  it('P0-2: rerenderLocks serializes concurrent rerenders, blocks 发吧 while active, revokes stale tickets, and stamps digestUpdatedBy', async () => {
    const ws = makeTempDir('ws-p0-2-');
    const rt = makeTempDir('rt-p0-2-');
    const world = makeWorld(ws, rt);
    const taskId = 'dy_mutex_01';
    const clean1 = join(ws, 'clean_01.png');
    const final1 = join(ws, 'final_01.png');
    await createSamplePng(clean1);
    await renderCreatorCover({
      inputImagePath: clean1,
      outputPath: final1,
      platform: 'douyin',
      renderMode: 'cover',
      headline: '初始标题',
    });

    const store = new CreatorPostStore(ws);
    store.initTask({
      track: 'douyin-companion',
      taskId,
      targetAccount: '曦的日常',
      title: '初始标题',
      body: '傍晚台灯亮起来的时候，我坐在书桌前折了三只小纸船，窗外的风轻轻吹进来，感觉今天又多了一点安静的成就感。',
      tags: ['曦的日常', '晚安'],
    }, null);
    const synced = store.syncFinalImages('douyin-companion', taskId, [final1]);
    const oldDigest = computeFileSha256(synced.finalImagePaths[0]!)!;
    store.updateTask('douyin-companion', taskId, {
      status: 'READY',
      cleanBaseImagePaths: { slot_01: clean1 },
      overlayTexts: { slot_01: '初始标题' },
      qaReports: { final_01: makePassingQaReport(oldDigest) as never },
    });

    // Issue a pending ticket BEFORE rerender
    const grantReply = world.handleWeChatOwnerMessage({
      chatId: 'wxid_owner_test',
      senderId: 'wxid_owner_test',
      text: `发吧 #${taskId}`,
    });
    const staleTicketId = /releaseTicketId=([a-zA-Z0-9_-]+)/.exec(grantReply ?? '')?.[1];
    expect(staleTicketId).toBeTruthy();

    // Fire two concurrent rerenders and verify 发吧 is blocked while in-flight
    const p1 = world.reRenderOverlayTextFromCleanBase({
      track: 'douyin-companion',
      taskId,
      slotIndex: 1,
      newText: '第一次改字标题',
    });
    const p2 = world.reRenderOverlayTextFromCleanBase({
      track: 'douyin-companion',
      taskId,
      slotIndex: 1,
      newText: '第二次改字标题',
    });
    const blockedDuringRerender = world.handleWeChatOwnerMessage({
      chatId: 'wxid_owner_test',
      senderId: 'wxid_owner_test',
      text: `发吧 #${taskId}`,
    });
    expect(blockedDuringRerender).toContain('并发拦截');

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r1.revokedTicketCount).toBe(1);
    expect(r2.ok).toBe(true);
    expect(r2.status).toBe('READY');

    const refreshed = store.getTask(taskId, 'douyin-companion')!;
    expect(refreshed.overlayTexts?.slot_01).toBe('第二次改字标题');
    expect(refreshed.qaReports?.final_01?.digestUpdatedBy).toBe('deterministic_satori_rerender');
    expect(refreshed.qaReports?.final_01?.digestUpdatedAt).toBeTruthy();

    // Stale ticket issued before rerender MUST be rejected as revoked
    const publishWithStale = await callTool(world, 'creator_publish', {
      track: 'douyin-companion',
      taskId,
      releaseTicketId: staleTicketId,
    });
    expect(publishWithStale).toContain('release_ticket_revoked');
  });

  it('P0-2 regex: review-protocol rejects space-only casual feedback and parses colon/verb forms', () => {
    expect(parseWeChatCreatorReviewCommand('改图2字 调小一点 #dy_test_01')).toBeNull();
    const c1 = parseWeChatCreatorReviewCommand('改图2字：晚风刚好吹过来 #dy_test_01');
    expect(c1).toEqual({ action: 'edit_overlay_text', taskId: 'dy_test_01', slotIndex: 2, newText: '晚风刚好吹过来' });
    const c2 = parseWeChatCreatorReviewCommand('改第2张字改成晚风刚好吹过来 #dy_test_01');
    expect(c2).toEqual({ action: 'edit_overlay_text', taskId: 'dy_test_01', slotIndex: 2, newText: '晚风刚好吹过来' });
  });

  it('P2: cover-renderer hits process-level font Buffer cache and egress-check treats HTTP 302 as reachable', async () => {
    const outDir = makeTempDir('out-p2-');
    const p1 = join(outDir, 'card1.png');
    const p2 = join(outDir, 'card2.png');
    const beforeHits = getCoverFontCacheStats().hits;
    const r1 = await renderCreatorCover({
      outputPath: p1,
      platform: 'douyin',
      renderMode: 'douyin_note_card',
      headline: '字体缓存测试一',
      noteLines: ['第一张测试卡片'],
    });
    const r2 = await renderCreatorCover({
      outputPath: p2,
      platform: 'douyin',
      renderMode: 'douyin_note_card',
      headline: '字体缓存测试二',
      noteLines: ['第二张测试卡片'],
    });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(getCoverFontCacheStats().hits).toBeGreaterThan(beforeHits);

    const mockFetch302: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('myip.ipip.net')) {
        return new Response(JSON.stringify({ data: { location: ['中国', '上海', '上海'] } }), { status: 200 });
      }
      if (url.startsWith('https://creator.douyin.com')) {
        return new Response('', { status: 302, headers: { location: 'https://creator.douyin.com/login' } });
      }
      return new Response('', { status: 200 });
    });
    const preflight302 = await checkCreatorNetworkPreflight({
      resolveRoute: async (url) => ({
        proxy: url.includes('gemini') ? 'http://localhost:7897' : null,
        rule: url.includes('gemini') ? 'proxy' : 'direct',
      }),
      probeLiveEgress: true,
      fetchImpl: mockFetch302,
    });
    expect(preflight302.douyin.ok).toBe(true);
    expect(preflight302.douyin.probeDetail).toContain('HTTP 302');
  });

  it('Step 2 Growth -> Douyin Bridge: storyboard inlines BGM/narrative/growthBriefs on douyin-companion, isolates xhs-coffee, and tracks reserved->published consumption', async () => {
    const ws = makeTempDir('ws-step2-');
    const rt = makeTempDir('rt-step2-');
    const playbooksDir = join(ws, 'creator-ops', 'douyin-companion', 'playbooks');
    mkdirSync(playbooksDir, { recursive: true });
    writeFileSync(
      join(playbooksDir, 'bgm-mood-library.json'),
      JSON.stringify({
        tracks: [
          { id: 'bgm_01', mood: '深夜治愈钢琴', query: '深夜 治愈 钢琴 纯音乐', scenes: ['夜晚书桌'] },
        ],
      }),
      'utf8',
    );
    writeFileSync(
      join(playbooksDir, 'narrative-patterns.json'),
      JSON.stringify({
        patterns: [
          { id: 'late_night_quiet_companion', title: '深夜安静陪伴', slideCount: 3 },
        ],
      }),
      'utf8',
    );

    const mockBriefs = {
      candidates: [
        {
          nodeId: 'node_growth_01',
          category: 'science' as const,
          topic: '深海热液生态系统',
          summary: '深海生命不靠阳光而靠化能合成',
          stance: 'curious' as const,
          importance: 0.85,
          sourceName: '泛科学',
          createdAt: Date.now(),
        },
      ],
      recentPublishedCategories: { aesthetic: 0, anime: 0, life: 0, science: 0, creative: 0, light_tech: 0, meme: 0 },
      softDiversitySuggestion: '自由挑选或混搭日常',
      reflectionClusters: [],
      cleanAestheticRecipes: [],
    };
    const consumedCalls: Array<{ nodeIds: string[]; taskId: string; status: string; postId?: string | null }> = [];

    const world = makeWorld(ws, rt, {
      getDouyinGrowthBriefs: () => mockBriefs,
      markDouyinGrowthConsumed: (input) => { consumedCalls.push(input); },
    });

    // 1. douyin-companion storyboard returns growthTopicBriefs + inline bgmMoodOptions + narrativePatterns
    const dyPrompt = JSON.parse(
      await callTool(world, 'creator_storyboard', {
        action: 'get_prompt',
        track: 'douyin-companion',
        growthLimit: 5,
      }),
    ) as {
      bgmLibraryLoaded: boolean;
      narrativePatternsLoaded: boolean;
      bgmMoodOptions?: Array<{ id: string; mood: string }>;
      narrativePatterns?: Array<{ id: string }>;
      growthTopicBriefs?: { candidates: Array<{ nodeId: string }> };
    };
    expect(dyPrompt.bgmLibraryLoaded).toBe(true);
    expect(dyPrompt.narrativePatternsLoaded).toBe(true);
    expect(dyPrompt.bgmMoodOptions?.[0]?.id).toBe('bgm_01');
    expect(dyPrompt.narrativePatterns?.[0]?.id).toBe('late_night_quiet_companion');
    expect(dyPrompt.growthTopicBriefs?.candidates[0]?.nodeId).toBe('node_growth_01');

    // 2. xhs-coffee storyboard strictly omits growthTopicBriefs
    const xhsPrompt = JSON.parse(
      await callTool(world, 'creator_storyboard', {
        action: 'get_prompt',
        track: 'xhs-coffee',
      }),
    ) as { growthTopicBriefs?: unknown };
    expect(xhsPrompt.growthTopicBriefs).toBeUndefined();

    // 3. creator_task(init) on douyin-companion persists sourceGrowthNodeIds & fires reserved callback;
    //    updating to PUBLISHED fires published callback
    const initRes = JSON.parse(
      await callTool(world, 'creator_task', {
        action: 'init',
        track: 'douyin-companion',
        taskId: 'dy_growth_bridge_01',
        topic: '深海热液生态系统',
        sourceGrowthNodeIds: ['node_growth_01'],
        sourceGrowthCategory: 'science',
      }),
    ) as { task: { sourceGrowthNodeIds?: string[]; sourceGrowthCategory?: string } };
    expect(initRes.task.sourceGrowthNodeIds).toEqual(['node_growth_01']);
    expect(initRes.task.sourceGrowthCategory).toBe('science');
    expect(consumedCalls[0]).toMatchObject({
      nodeIds: ['node_growth_01'],
      taskId: 'dy_growth_bridge_01',
      status: 'reserved',
    });

    await callTool(world, 'creator_task', {
      action: 'update',
      track: 'douyin-companion',
      taskId: 'dy_growth_bridge_01',
      status: 'PUBLISHED',
    });
    expect(consumedCalls[1]).toMatchObject({
      nodeIds: ['node_growth_01'],
      taskId: 'dy_growth_bridge_01',
      status: 'published',
    });
  });

  it('Step 3: track-level Douyin autonomy publishes without ticket, shares on WeChat, syncs UNDER_REVIEW growth consumption, blocks XHS, and enforces daily cap', async () => {
    const ws = makeTempDir('ws-step3-autonomy-');
    const rt = makeTempDir('rt-step3-autonomy-');
    const img1 = join(ws, 's1.png');
    const img2 = join(ws, 's2.png');
    await createSamplePng(img1);
    await createSamplePng(img2);
    writeFileSync(img2, Buffer.concat([readFileSync(img2), Buffer.from('v2')]));

    const shares: Array<{ chatId?: string; text: string }> = [];
    const consumed: Array<{ nodeIds: string[]; taskId: string; status: string; postId?: string | null }> = [];
    const reqs: Array<{ releaseTicketId: string; fallbackSaveDraftOnAbort?: boolean }> = [];

    const world = makeWorld(ws, rt, {
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        autonomyLevel: 'L1',
        douyinAutonomousPublish: true,
        douyinMaxPostsPerDay: 1,
        douyinPostPublishShare: true,
        ownerWeChatChatId: 'owner_chat_1',
        douyinAccountName: '曦的日常',
        xhsAccountName: 'XiCafe',
      }),
      sendOwnerWeChat: async (p) => { shares.push(p); return { ok: true }; },
      markDouyinGrowthConsumed: (i) => { consumed.push(i); },
      douyinBrowserPublisher: async (req) => {
        reqs.push({ releaseTicketId: req.releaseTicketId, fallbackSaveDraftOnAbort: req.fallbackSaveDraftOnAbort });
        return {
          ok: true,
          status: 'UNDER_REVIEW',
          postId: '7449001122',
          postUrl: 'https://creator.douyin.com/creator-micro/content/manage',
          reviewStatus: '审核中',
        };
      },
    });

    const store = new CreatorPostStore(ws);
    const seedReady = (track: 'douyin-companion' | 'xhs-coffee', taskId: string, img: string, title: string, body: string, extra: Record<string, unknown> = {}) => {
      store.initTask({
        track,
        taskId,
        targetAccount: track === 'douyin-companion' ? '曦的日常' : 'XiCafe',
        title,
        body,
        tags: track === 'douyin-companion' ? ['曦的日常', '晚风'] : ['手冲咖啡', '破次元日常'],
        ...extra,
      }, null);
      const synced = store.syncFinalImages(track, taskId, [img]);
      const sha = computeFileSha256(synced.finalImagePaths[0]!)!;
      store.updateTask(track, taskId, {
        status: 'READY',
        qaReports: { final_01: makePassingQaReport(sha) as never },
      });
    };

    seedReady('douyin-companion', 'dy_auto_01', img1, '傍晚折纸船的小确幸', '台灯刚亮起来。\n我折了三只小纸船。\n窗外晚风轻轻吹进来。', {
      music: '晚风轻快',
      sourceGrowthNodeIds: ['node_auto_01'],
    });
    const pub1 = JSON.parse(await callTool(world, 'creator_publish', { track: 'douyin-companion', taskId: 'dy_auto_01' })) as { ok: boolean; task?: { status?: string } };
    expect(pub1.ok).toBe(true);
    expect(pub1.task?.status).toBe('UNDER_REVIEW');
    expect(reqs[0]).toEqual({ releaseTicketId: 'douyin_autonomous_grant', fallbackSaveDraftOnAbort: true });
    expect(shares.length).toBe(1);
    expect(shares[0]?.text).toContain('刚在抖音发了条新图文「傍晚折纸船的小确幸」');
    expect(consumed.at(-1)).toMatchObject({ nodeIds: ['node_auto_01'], taskId: 'dy_auto_01', status: 'published', postId: '7449001122' });

    seedReady('douyin-companion', 'dy_auto_02', img2, '夜里听雨的小插曲', '窗外忽然下起小雨。\n我趴在桌角听雨滴。\n今晚早点休息吧。', { music: '雨夜钢琴' });
    const pub2 = await callTool(world, 'creator_publish', { track: 'douyin-companion', taskId: 'dy_auto_02' });
    expect(pub2).toContain('douyin autonomous daily post limit reached');

    seedReady('xhs-coffee', 'xhs_iso_01', img1, '清晨蹲秤边盯他手冲', '窗边刚透进晨光，他就把手冲壶端上桌了，我蹲在电子秤旁边帮他盯计时。');
    const xhsPub = await callTool(world, 'creator_publish', { track: 'xhs-coffee', taskId: 'xhs_iso_01' });
    expect(xhsPub).toContain('requires an explicit owner WeChat releaseTicketId');
  });

  it('Step 3: fallbackSaveDraftOnAbort saves draft on PRE_PUBLISH_ABORT and never rolls back on POST_SUBMIT_UNKNOWN', async () => {
    const ws = makeTempDir('ws-step3-draft-');
    const sampleImg = join(ws, 'sample.png');
    await createSamplePng(sampleImg);
    const store = new CreatorPostStore(ws);

    const seedPublishing = (taskId: string) => {
      store.initTask({
        track: 'douyin-companion',
        taskId,
        targetAccount: '曦的日常',
        title: `草稿降级 ${taskId}`,
        body: '测试草稿降级逻辑。\n保证图片和文案不丢失。',
        tags: ['曦的日常'],
        music: '晚风轻快',
      }, null);
      store.syncFinalImages('douyin-companion', taskId, [sampleImg]);
      return store.updateTask('douyin-companion', taskId, { status: 'PUBLISHING' });
    };

    let draftCalls1 = 0;
    const bw1 = new BrowserWorld({
      bridge: {
        call: async (op) => {
          if (op === 'douyin-prepare-post') return { status: 'OK', music: { imported: true, durationSec: 25 } };
          if (op === 'douyin-publish-post') return { ok: false, status: 'FAILED', submittedClick: false, error: 'publish_btn_disabled' };
          if (op === 'douyin-save-draft') { draftCalls1 += 1; return { ok: true, saved: true, statusMessages: ['草稿已保存'] }; }
          return {};
        },
        onEvent: () => () => {},
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, douyinDirectPublish: false }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const t1 = seedPublishing('dy_draft_abort_01');
    const r1 = await bw1.executeVerifiedCreatorDouyinPublish({
      taskId: t1.taskId,
      releaseTicketId: 'douyin_autonomous_grant',
      contentHash: t1.contentHash!,
      expectedAccount: '曦的日常',
      title: t1.title,
      body: t1.body,
      tags: t1.tags,
      images: t1.finalImagePaths,
      music: '晚风轻快',
      fallbackSaveDraftOnAbort: true,
    });
    expect(r1.ok).toBe(false);
    expect(r1.stage).toBe('PRE_PUBLISH_ABORT');
    expect(r1.draftSaved).toBe(true);
    expect(draftCalls1).toBe(1);

    let draftCalls2 = 0;
    const bw2 = new BrowserWorld({
      bridge: {
        call: async (op) => {
          if (op === 'douyin-prepare-post') return { status: 'OK', music: { imported: true, durationSec: 25 } };
          if (op === 'douyin-publish-post') return { ok: false, status: 'FAILED', submittedClick: true, error: 'network_timeout_after_click' };
          if (op === 'douyin-save-draft') { draftCalls2 += 1; return { ok: true, saved: true }; }
          return {};
        },
        onEvent: () => () => {},
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, douyinDirectPublish: false }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: ws,
    });
    const t2 = seedPublishing('dy_draft_unknown_01');
    const r2 = await bw2.executeVerifiedCreatorDouyinPublish({
      taskId: t2.taskId,
      releaseTicketId: 'douyin_autonomous_grant',
      contentHash: t2.contentHash!,
      expectedAccount: '曦的日常',
      title: t2.title,
      body: t2.body,
      tags: t2.tags,
      images: t2.finalImagePaths,
      music: '晚风轻快',
      fallbackSaveDraftOnAbort: true,
    });
    expect(r2.ok).toBe(false);
    expect(r2.stage).toBe('POST_SUBMIT_UNKNOWN');
    expect(r2.status).toBe('UNKNOWN');
    expect(r2.draftSaved).toBeUndefined();
    expect(draftCalls2).toBe(0);
  });

  it('Step 3: getAutonomousDouyinOpportunity respects late-night window, daily cap, cookie circuit, and in-progress tasks', async () => {
    const ws = makeTempDir('ws-step3-opp-');
    const rt = makeTempDir('rt-step3-opp-');
    let autonomousEnabled = true;
    const fakeBrokenFetch = (async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ text: '触发滑块验证码' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

    const world = makeWorld(ws, rt, {
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        douyinAutonomousPublish: autonomousEnabled,
        douyinMaxPostsPerDay: 1,
      }),
      getDouyinGrowthBriefs: () => ({
        candidates: [{
          nodeId: 'n1',
          category: 'science',
          topic: '极光成因',
          summary: '太阳风与地磁场碰撞',
          stance: 'curious',
          importance: 0.8,
          sourceName: '科普',
          createdAt: Date.now(),
        }],
        recentPublishedCategories: { aesthetic: 0, anime: 0, life: 0, science: 0, creative: 0, light_tech: 0, meme: 0 },
        softDiversitySuggestion: '',
        reflectionClusters: [],
        cleanAestheticRecipes: [],
      }),
      fetchImpl: fakeBrokenFetch,
    });

    const daytime = new Date(2026, 11, 1, 14, 30, 0);
    const lateNight = new Date(2026, 11, 1, 3, 30, 0);

    expect(world.getAutonomousDouyinOpportunity(lateNight)).toBeNull();
    const hint = world.getAutonomousDouyinOpportunity(daytime);
    expect(hint).toContain('今日已发 0/1');
    expect(hint).toContain('故事池有 1 条新灵感');

    autonomousEnabled = false;
    expect(world.getAutonomousDouyinOpportunity(daytime)).toBeNull();
    autonomousEnabled = true;

    const store = new CreatorPostStore(ws);
    store.initTask({ track: 'douyin-companion', taskId: 'dy_opp_01', title: '测试中' }, null);
    store.updateTask('douyin-companion', 'dy_opp_01', { status: 'GENERATING' });
    expect(world.getAutonomousDouyinOpportunity(daytime)).toBeNull();

    store.updateTask('douyin-companion', 'dy_opp_01', { status: 'PUBLISHED', publishedAt: daytime.toISOString() });
    expect(world.getAutonomousDouyinOpportunity(daytime)).toBeNull();

    const nextDay = new Date(2026, 11, 2, 14, 30, 0);
    expect(world.getAutonomousDouyinOpportunity(nextDay)).toBeTruthy();
    await callTool(world, 'creator_engage', { platform: 'douyin', action: 'check_login' });
    expect(world.getAutonomousDouyinOpportunity(nextDay)).toBeNull();
  });
});
