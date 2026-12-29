/**
 * Step 5 Visual Aesthetic & Multi-Format Graphic Design Engine Tests.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CREATOR_TEMPLATE_CATALOG,
  CREATOR_VISUAL_THEMES,
  CREATOR_VISUAL_THEME_IDS,
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  DEFAULT_QA_THRESHOLDS,
  adaptPhotoOverlayTone,
  buildCreatorTemplateNode,
  buildProgrammaticCardPassQa,
  buildSoloXiAnchorPrompt,
  buildThemeCssVariables,
  computeScaledSafeZone,
  estimateImageRegionLuminance,
  formatBalancedSubtitleLines,
  parseCreatorQaJson,
  parseStoryboardContract,
  readImageDimensions,
  renderCreatorCover,
  renderCreatorTemplate,
  resolveCreatorVisualTheme,
  sanitizeForbiddenLegacyMotifs,
  validateStoryboardContract,
  validateTaskReadyGates,
  type CreatorTemplateId,
  type SatoriNode,
} from '../core/worlds/creator/index.ts';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * stride + 1 + x * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const tempDirs: string[] = [];
function makeTempDir(prefix = 'creator-visual-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Step 5A.1: Design Tokens, Safe Zones & Luminance Adaptation', () => {
  it('provides all 5 restrained Chinese themes and falls back safely', () => {
    expect(CREATOR_VISUAL_THEME_IDS).toHaveLength(5);
    for (const id of CREATOR_VISUAL_THEME_IDS) {
      const t = resolveCreatorVisualTheme(id);
      expect(t.id).toBe(id);
      expect(t.canvasBg).toMatch(/^#[0-9A-F]{6}$/i);
    }
    expect(resolveCreatorVisualTheme('nonexistent').id).toBe('editorial_cream');
  });

  it('scales Douyin vs Xiaohongshu safe zones and generates CSS variables', () => {
    const dy = computeScaledSafeZone('douyin', 1080, 1440);
    const xhs = computeScaledSafeZone('xiaohongshu', 1080, 1440);
    expect(dy.bottom).toBeGreaterThan(xhs.bottom);
    expect(dy.right).toBeGreaterThan(xhs.right);
    const css = buildThemeCssVariables('midnight_amber', 'douyin', 1080, 1440);
    expect(css).toContain('--creator-bg: #15171D;');
    expect(css).toContain(`--creator-safe-bottom: ${dy.bottom}px;`);
  });

  it('estimates PNG luminance and adapts overlay tone gently', () => {
    const dir = makeTempDir();
    const brightPath = join(dir, 'bright.png');
    const darkPath = join(dir, 'dark.png');
    writeFileSync(brightPath, makeSolidPng(120, 160, 245, 242, 236));
    writeFileSync(darkPath, makeSolidPng(120, 160, 24, 28, 36));
    const brightLum = estimateImageRegionLuminance(brightPath, 'top');
    const darkLum = estimateImageRegionLuminance(darkPath, 'top');
    expect(brightLum).not.toBeNull();
    expect(darkLum).not.toBeNull();
    expect(brightLum!).toBeGreaterThan(220);
    expect(darkLum!).toBeLessThan(50);

    const theme = CREATOR_VISUAL_THEMES.editorial_cream;
    const brightTone = adaptPhotoOverlayTone(theme, 'top', brightLum);
    const darkTone = adaptPhotoOverlayTone(theme, 'top', darkLum);
    expect(brightTone.textColor).toBe(theme.inkPrimary);
    expect(darkTone.textColor).toBe(theme.photoTextLight);
    expect(estimateImageRegionLuminance(join(dir, 'missing.png'), 'top')).toBeNull();
  });
});

describe('Step 5A.2: All 9 Satori Templates + Legacy Compatibility', () => {
  it('renders legacy modes and all 9 parameterized templates to valid PNGs', async () => {
    const dir = makeTempDir();
    const baseImg = join(dir, 'base.png');
    const baseImg2 = join(dir, 'base2.png');
    const baseImg3 = join(dir, 'base3.png');
    writeFileSync(baseImg, makeSolidPng(720, 960, 48, 56, 72));
    writeFileSync(baseImg2, makeSolidPng(720, 960, 180, 140, 110));
    writeFileSync(baseImg3, makeSolidPng(720, 960, 90, 120, 98));

    // Legacy backward compatibility
    const legacyCover = await renderCreatorCover({
      inputImagePath: baseImg,
      outputPath: join(dir, 'legacy_cover.png'),
      platform: 'douyin',
      renderMode: 'cover',
      headline: '深夜小想法',
      badgeText: '陪伴切片',
    });
    expect(legacyCover.ok).toBe(true);
    expect(readImageDimensions(legacyCover.outputPath)?.width).toBe(720);

    const allTemplateIds = Object.keys(CREATOR_TEMPLATE_CATALOG) as CreatorTemplateId[];
    expect(allTemplateIds).toHaveLength(9);

    for (const templateId of allTemplateIds) {
      const meta = CREATOR_TEMPLATE_CATALOG[templateId];
      const out = join(dir, `${templateId}.png`);
      const res = await renderCreatorTemplate({
        outputPath: out,
        platform: 'douyin',
        templateId,
        themeId: templateId.startsWith('info_') ? 'minimal_slate' : 'editorial_cream',
        width: 720,
        height: 960,
        ...(meta.requiresBaseImage ? { inputImagePath: baseImg } : {}),
        ...(meta.requiresCollageImages ? { collageImagePaths: [baseImg, baseImg2, baseImg3] } : {}),
        cardData: {
          eyebrow: '成长切片',
          headline: '今晚把思绪理清了一点',
          subtitle: '慢下来反而更容易看见细节',
          quote: '好设计不是堆满元素，而是把呼吸感留给真正重要的一句话。',
          attribution: '— 曦的晚间观察',
          dateLabel: '2026.12.01',
          bodyLines: ['留出底部与右侧安全区', '主副标题保持清晰字重对比', '一页只讲清一个核心念头'],
          leftColumn: { title: '容易踩坑', items: ['字号塞满边缘', '撞上抖音按钮'] },
          rightColumn: { title: '更舒服的做法', items: ['克制留白', '安全区自动避让'] },
          steps: [
            { title: '先定整体主题色', detail: '整组保持统一调性' },
            { title: '混排图文节奏', detail: 'AI 照片与信息卡穿插' },
          ],
          footerNote: '曦 · Visual Design Engine',
        },
      });
      expect(res.ok, `${templateId}: ${res.error ?? ''}`).toBe(true);
      const dims = readImageDimensions(out);
      expect(dims?.width).toBe(720);
      expect(dims?.height).toBe(960);
    }
  }, 30_000);

  it('enforces border-box on all padded/bordered containers across all 9 templates and prevents root padding overflow', () => {
    const allTemplateIds = Object.keys(CREATOR_TEMPLATE_CATALOG) as CreatorTemplateId[];
    const dummyUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const walk = (node: SatoriNode, depth: number, templateId: string) => {
      const style = (node.props?.style ?? {}) as Record<string, unknown>;
      const hasPadding = Object.keys(style).some((k) => k === 'padding' || k.startsWith('padding'));
      const hasBorder = Object.keys(style).some((k) => k === 'border' || k.startsWith('borderTop') || k.startsWith('borderBottom') || k.startsWith('borderLeft') || k.startsWith('borderRight'));
      if (depth === 0) {
        expect(hasPadding, `${templateId} root must not carry padding alongside fixed width/height`).toBe(false);
        expect(style.boxSizing, `${templateId} root must declare border-box`).toBe('border-box');
      }
      if (hasPadding || hasBorder) {
        expect(style.boxSizing, `${templateId} padded/bordered node must declare boxSizing: border-box`).toBe('border-box');
      }
      const children = node.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          if (child && typeof child === 'object' && 'props' in child) {
            walk(child as SatoriNode, depth + 1, templateId);
          }
        }
      }
    };

    for (const templateId of allTemplateIds) {
      const node = buildCreatorTemplateNode({
        templateId,
        themeId: 'editorial_cream',
        platform: 'douyin',
        width: 1080,
        height: 1440,
        fontFamily: 'sans-serif',
        baseImageDataUri: dummyUri,
        collageImageDataUris: [dummyUri, dummyUri, dummyUri],
        cardData: {
          eyebrow: '测试',
          headline: '测试主标题',
          subtitle: '其实不用急着赶路，风吹过来的时候就已经很好了',
          quote: '把呼吸感留给真正重要的一句话',
          dateLabel: '2026.12.01',
          bodyLines: ['第一条', '第二条'],
          leftColumn: { title: '左栏', items: ['条目一'] },
          rightColumn: { title: '右栏', items: ['条目二'] },
          steps: [{ title: '步骤一', detail: '说明一' }],
          footerNote: '页脚',
        },
      });
      walk(node, 0, templateId);
    }
  });

  it('balances cinema subtitle lines without 1-2 char orphan tails', () => {
    const balanced = formatBalancedSubtitleLines('其实不用急着赶路，风吹过来的时候就已经很好了');
    expect(balanced).toEqual(['其实不用急着赶路，', '风吹过来的时候就已经很好了']);
    expect([...balanced[1]!].length).toBeGreaterThanOrEqual(3);

    expect(formatBalancedSubtitleLines('安静待一会儿也很值钱')).toEqual(['安静待一会儿也很值钱']);

    const noPunct = formatBalancedSubtitleLines('今晚的风吹过窗台感觉整个人都彻底放松下来了');
    expect(noPunct).toHaveLength(2);
    expect([...noPunct[1]!].length).toBeGreaterThanOrEqual(3);

    const veryLong = formatBalancedSubtitleLines('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六', 16);
    expect(veryLong).toHaveLength(2);
    expect(veryLong[1]!.endsWith('…')).toBe(true);
  });
});

describe('Step 5A.3: Storyboard Mixed-Format & Zero QA Tightening', () => {
  it('validates mixed-format StoryboardContract and exempts non-ai_photo from xiExpression', () => {
    const contract = parseStoryboardContract(JSON.stringify({
      seriesTag: '成长日记',
      bgmMood: '深夜治愈钢琴',
      artDirection: {
        styleFamily: 'editorial_cream',
        visualPhilosophy: '暖白留白搭配极简信息卡，节奏轻盈',
        rhythmNote: '封面AI图 → 对比信息卡 → 金句收尾',
      },
      continuityLock: {
        xiOutfit: '米白色宽松针织开衫配深灰百褶裙',
        environment: '安静暖光书桌前',
        lighting: '傍晚暖黄台灯',
      },
      captionCopy: {
        title: '今晚整理完的三个小习惯',
        body: '刚才把桌面收拾干净了。\n顺手把最近觉得很管用的三个小节奏记在卡片里。\n不用一下子做到完美，先挑一件最顺手的开始就好。',
        tags: ['成长日记', '日常碎片', '慢节奏'],
      },
      slides: [
        {
          slotIndex: 1,
          role: 'anchor_cover',
          slotKind: 'ai_photo',
          templateId: 'photo_magazine_cover',
          themeId: 'editorial_cream',
          castMode: 'solo_xi',
          shotType: '书桌暖光中景抓拍',
          ownerAction: '',
          xiExpression: '微微歪头轻笑，眼神温柔放松',
          xiPoseAndAction: '右手轻托下巴，左手翻开笔记本',
          compositionSafeArea: '顶部25%留白',
          overlayText: '慢慢来比较快',
        },
        {
          slotIndex: 2,
          role: 'emotion_detail',
          slotKind: 'infographic',
          templateId: 'info_checklist_steps',
          themeId: 'editorial_cream',
          castMode: 'solo_xi',
          shotType: '步骤清单信息卡',
          ownerAction: '',
          xiExpression: '',
          xiPoseAndAction: '',
          compositionSafeArea: '全屏卡片安全区',
          overlayText: '三步理顺今晚节奏',
        },
      ],
    }));
    expect(contract).not.toBeNull();
    expect(contract!.artDirection?.styleFamily).toBe('editorial_cream');
    const validation = validateStoryboardContract(contract!);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it('preserves existing naked-eye QA thresholds and adds deterministic buildProgrammaticCardPassQa', () => {
    expect(DEFAULT_QA_THRESHOLDS.spatialBlending).toBe(65);
    const softPassQa = parseCreatorQaJson(JSON.stringify({
      anatomyAndHands: { observed: 'ok', defects: [] },
      physicsAndSceneLogic: { observed: 'ok', defects: [] },
      spatialBlending: { observed: 'ok', defects: [] },
      assetFidelity: { observed: 'ok', defects: [] },
      xiStylePurity: { observed: 'ok', defects: [] },
      textAndArtifacts: { observed: 'ok', defects: [] },
      xiExpressionAndIntent: { observed: '偏克制', defects: ['XI_INTENT_MISMATCH'] },
      summary: '整体自然',
    }));
    expect(softPassQa?.passed).toBe(true);
    expect(softPassQa?.qaTierVerdict).toBe('SOFT_WARN_PASS');

    const dir = makeTempDir();
    const pngPath = join(dir, 'card.png');
    writeFileSync(pngPath, makeSolidPng(720, 960, 246, 242, 234));
    const qa = buildProgrammaticCardPassQa(pngPath, { label: 'card_journal_note' });
    expect(qa).not.toBeNull();
    expect(qa!.passed).toBe(true);
    expect(qa!.qaTierVerdict).toBe('PASS');
    expect(qa!.channel).toBe('programmatic_card_verified');
    expect(qa!.imageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(buildProgrammaticCardPassQa(join(dir, 'missing.png'))).toBeNull();
  });
});

describe('Step 5A + 5B Integration: Postprocess, 1s Re-render, Tier 2 Fallback & Douyin Visual Feedback', () => {
  it('supports programmatic cards, 1s rerender without cleanBaseImagePaths, Tier 2 fallback, and Douyin-only style hints', async () => {
    const ws = makeTempDir('creator-ws-');
    const rt = makeTempDir('creator-rt-');
    const basePhoto = join(ws, 'sample_photo.png');
    writeFileSync(basePhoto, makeSolidPng(720, 960, 60, 70, 88));

    let tier2Calls = 0;
    let tier2ShouldSucceed = true;
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: rt,
      disableBackgroundTimers: true,
      creativeCanvasRenderer: async (req) => {
        tier2Calls += 1;
        if (!tier2ShouldSucceed) return { ok: false, error: 'simulated_timeout' };
        mkdirSync(join(ws, 'creator-ops', 'douyin-companion', 'posts', 'dy_v5_test', 'processed'), { recursive: true });
        writeFileSync(req.outputPath, makeSolidPng(req.width ?? 720, req.height ?? 960, 30, 34, 44));
        return { ok: true, outputPath: req.outputPath, width: req.width ?? 720, height: req.height ?? 960, bytes: 1024 };
      },
    });
    const tools = Object.fromEntries(world.tools().map((t) => [t.name, t.handler]));
    const ctx = { callId: 't1', role: 'main' as const, log: { emit: () => {} } } as unknown as Parameters<NonNullable<(typeof tools)['creator_task']>>[1];
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const out = await tools[name]!(args, ctx);
      return typeof out === 'string' ? { text: out, failed: false } : out;
    };

    await callTool('creator_task', {
      action: 'init',
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      title: '今晚的小发现',
      body: '刚才把桌面收拾干净了。\n顺手记了几条很舒服的排版小习惯。\n留白真的能让整页都安静下来。',
      tags: ['日常切片', '排版灵感', '慢生活'],
    });

    // 1. Render styled_card to slot 1 -> auto programmatic QA PASS
    const cardRes = await callTool('creator_postprocess', {
      action: 'render_styled_card',
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      templateId: 'card_manifesto_quote',
      themeId: 'midnight_amber',
      width: 720,
      height: 960,
      cardData: { quote: '把呼吸感留给真正重要的一句话', eyebrow: '晚间碎片' },
      syncToFinalIndex: 1,
    });
    expect(cardRes.failed).not.toBe(true);
    const cardJson = JSON.parse(cardRes.text);
    expect(cardJson.ok).toBe(true);
    expect(cardJson.slotRenderSpec.slotKind).toBe('styled_card');

    // 2. Render creative_canvas to slot 2 (Tier 2 success)
    const tier2Res = await callTool('creator_postprocess', {
      action: 'render_creative_canvas',
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      themeId: 'midnight_amber',
      width: 720,
      height: 960,
      headline: '深夜海报',
      creativeHtml: '<div style="padding:64px"><h1>深夜海报</h1></div>',
      syncToFinalIndex: 2,
    });
    expect(tier2Res.failed).not.toBe(true);
    expect(tier2Calls).toBe(1);
    expect(JSON.parse(tier2Res.text).cover.renderTier).toBe('tier2_electron');

    // 3. Render creative_canvas to slot 3 (Tier 2 failure -> automatic Tier 1 Satori fallback)
    tier2ShouldSucceed = false;
    const fallbackRes = await callTool('creator_postprocess', {
      action: 'render_creative_canvas',
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      themeId: 'midnight_amber',
      width: 720,
      height: 960,
      headline: '降级海报也稳稳出图',
      creativeHtml: '<div>timeout</div>',
      syncToFinalIndex: 3,
    });
    expect(fallbackRes.failed).not.toBe(true);
    const fallbackJson = JSON.parse(fallbackRes.text);
    expect(fallbackJson.cover.renderTier).toBe('tier1_satori_fallback');
    expect(fallbackJson.fallbackReason).toBe('simulated_timeout');

    // 4. All 3 programmatic slots pass validateTaskReadyGates without VLM QA
    const getRes = await callTool('creator_task', { action: 'get', track: 'douyin-companion', taskId: 'dy_v5_test' });
    const taskSnapshot = JSON.parse(getRes.text);
    expect(taskSnapshot.finalImagePaths).toHaveLength(3);
    expect(taskSnapshot.visualThemeId).toBe('midnight_amber');
    expect(taskSnapshot.templateIdsUsed).toContain('card_manifesto_quote');

    const prepRes = await callTool('creator_prepare_review', {
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      skipAlbumCoherence: true,
    });
    expect(prepRes.failed).not.toBe(true);
    expect(JSON.parse(prepRes.text).task.status).toBe('READY');

    // 5. 1-second rerender on programmatic styled_card slot 1 WITHOUT cleanBaseImagePaths
    const rerenderRes = await callTool('creator_postprocess', {
      action: 'rerender_overlay_text',
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      slotIndex: 1,
      newText: '留白让整页安静下来',
    });
    expect(rerenderRes.failed).not.toBe(true);
    const rerenderJson = JSON.parse(rerenderRes.text);
    expect(rerenderJson.ok).toBe(true);
    expect(rerenderJson.status).toBe('READY');
    expect(rerenderJson.newDigest).not.toBe(rerenderJson.oldDigest);

    // 6. Record metrics -> Douyin storyboard get_prompt surfaces visualStyleRecommendation, xhs-coffee stays isolated
    const metRes = await callTool('creator_task', {
      action: 'record_metrics',
      track: 'douyin-companion',
      taskId: 'dy_v5_test',
      metrics: { views: 1200, likes: 48, comments: 9, collections: 22, shares: 6 },
    });
    expect(metRes.failed).not.toBe(true);

    const dyPromptRes = await callTool('creator_storyboard', { action: 'get_prompt', track: 'douyin-companion' });
    const dyPromptJson = JSON.parse(dyPromptRes.text);
    expect(dyPromptJson.visualStyleRecommendation?.topThemes?.[0]?.themeId).toBe('midnight_amber');

    const xhsPromptRes = await callTool('creator_storyboard', { action: 'get_prompt', track: 'xhs-coffee' });
    const xhsPromptJson = JSON.parse(xhsPromptRes.text);
    expect(xhsPromptJson.visualStyleRecommendation).toBeUndefined();
  }, 30_000);

  it('auto-routes Douyin render_cover/render_subtitle/render_note_card to Step 5 templates & inherits storyboard.json', async () => {
    const ws = makeTempDir();
    const rawImg = join(ws, 'raw_01.png');
    writeFileSync(rawImg, makeSolidPng(720, 960, 28, 36, 48));

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(ws, 'runtime'),
      disableBackgroundTimers: true,
    });
    const tools = Object.fromEntries(world.tools().map((t) => [t.name, t.handler]));
    const ctx = { callId: 't2', role: 'main' as const, log: { emit: () => {} } } as unknown as Parameters<NonNullable<(typeof tools)['creator_task']>>[1];
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const out = await tools[name]!(args, ctx);
      return typeof out === 'string' ? { text: out, failed: false } : out;
    };

    await callTool('creator_task', {
      action: 'init',
      track: 'douyin-companion',
      taskId: 'dy_auto_s5',
      targetAccount: '@test',
      topic: '默认接通 Step 5',
      title: '自动走新模板',
      body: '今晚把桌面收拾干净了。\n顺手试试新的胶片和字幕排版。\n留白多一点整个画面都会安静下来。\n感觉比之前清爽耐看多了。',
      tags: ['日常', '排版', '测试'],
    });

    // Save storyboard specifying slot 1 = photo_polaroid_film + film_warm
    const sbJson = JSON.stringify({
      seriesTag: '日常切片',
      bgmMood: '轻快吉他',
      artDirection: { styleFamily: 'film_warm', visualPhilosophy: '暖胶片留白' },
      continuityLock: { xiOutfit: '米白针织开衫', environment: '夜晚书桌', lighting: '暖黄台灯' },
      captionCopy: {
        title: '自动走新模板',
        body: '今晚把桌面收拾干净了。\n顺手试试新的胶片和字幕排版。\n留白多一点整个画面都会安静下来。\n感觉比之前清爽耐看多了。',
        tags: ['日常', '排版', '测试'],
      },
      slides: [
        {
          slotIndex: 1,
          role: 'anchor_cover',
          slotKind: 'ai_photo',
          templateId: 'photo_polaroid_film',
          themeId: 'film_warm',
          castMode: 'solo_xi',
          shotType: '中景抓拍',
          ownerAction: '',
          xiExpression: '柔和微笑',
          xiPoseAndAction: '轻轻靠着桌沿',
          compositionSafeArea: '顶部留白',
          overlayText: '暖风刚好吹过来',
        },
        {
          slotIndex: 2,
          role: 'emotion_detail',
          slotKind: 'ai_photo',
          castMode: 'solo_xi',
          shotType: '头肩近景',
          ownerAction: '',
          xiExpression: '眼睛微弯',
          xiPoseAndAction: '单手托腮',
          compositionSafeArea: '底部留白',
          overlayText: '其实不用急着赶路，风吹过来的时候就已经很好了',
        },
      ],
    });
    const sbRes = await callTool('creator_storyboard', {
      action: 'validate_and_save',
      track: 'douyin-companion',
      taskId: 'dy_auto_s5',
      contractJson: sbJson,
    });
    expect(sbRes.failed).not.toBe(true);

    // Call render_cover WITHOUT passing templateId/themeId -> should inherit photo_polaroid_film + film_warm from storyboard
    const covRes = await callTool('creator_postprocess', {
      action: 'render_cover',
      track: 'douyin-companion',
      taskId: 'dy_auto_s5',
      inputImagePath: rawImg,
      headline: '自动走新模板',
      syncToFinalIndex: 1,
    });
    expect(covRes.failed).not.toBe(true);
    const covJson = JSON.parse(covRes.text);
    expect(covJson.cover.templateId).toBe('photo_polaroid_film');
    expect(covJson.cover.themeId).toBe('film_warm');

    // Call render_subtitle WITHOUT templateId -> should default to Step 5 photo_cinema_subtitle & inherit artDirection theme
    const subRes = await callTool('creator_postprocess', {
      action: 'render_subtitle',
      track: 'douyin-companion',
      taskId: 'dy_auto_s5',
      inputImagePath: rawImg,
      subtitle: '其实不用急着赶路，风吹过来的时候就已经很好了',
      syncToFinalIndex: 2,
    });
    expect(subRes.failed).not.toBe(true);
    const subJson = JSON.parse(subRes.text);
    expect(subJson.cover.templateId).toBe('photo_cinema_subtitle');
    expect(subJson.cover.themeId).toBe('film_warm');

    // Call render_note_card WITHOUT templateId -> should default to Step 5 card_journal_note
    const noteRes = await callTool('creator_postprocess', {
      action: 'render_note_card',
      track: 'douyin-companion',
      taskId: 'dy_auto_s5',
      headline: '今日手账',
      noteLines: ['第一条记录', '第二条记录'],
      syncToFinalIndex: 3,
    });
    expect(noteRes.failed).not.toBe(true);
    const noteJson = JSON.parse(noteRes.text);
    expect(noteJson.cover.templateId).toBe('card_journal_note');
  }, 30_000);

  it('strips legacy whale-fin / whale-tail motifs from Xi prompts', () => {
    expect(sanitizeForbiddenLegacyMotifs('月白色短裙，蓝白星月纹饰，身后鲸鳍与鲸尾')).toBe('月白色短裙，蓝白星月纹饰');
    expect(sanitizeForbiddenLegacyMotifs('大肥鱼造型带着小鲸尾和 whale tail')).toBe('造型和');
    const prompt = buildSoloXiAnchorPrompt({
      sceneAction: 'night desk',
      roleplay: 'daily_table_mate',
      styleId: 'late_night_desk_companion',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: '微笑挥手，身后鲸尾轻轻摆动',
      xiOutfit: '月白色星月短裙，身后鲸鳍与鲸尾',
    });
    expect(prompt).not.toMatch(/鲸鳍|鲸尾/);
    expect(prompt).toContain('no whale fins or tail');
  });
});
