import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { ContentFilterEngine } from '../core/growth/content-filter.ts';
import { buildDouyinGrowthTopicBriefs } from '../core/growth/douyin-topic-bridge.ts';
import { InterestGraphStore } from '../core/growth/interest-graph.ts';
import {
  Tier2ReadOnlyObserver,
  createVisionSidecarAestheticExtractor,
  isCleanAestheticRecipe,
  sanitizeAestheticKeyword,
} from '../core/growth/tier2-observer.ts';
import { buildCrossDimensionPrompt, buildSoloXiAnchorPrompt } from '../core/worlds/creator/prompt-builder.ts';
import { parseStoryboardContract } from '../core/worlds/creator/storyboard-planner.ts';
import { CreatorWorld, readCreatorConfig } from '../core/worlds/creator/world.ts';
import { ActionGate } from '../core/action-gate.ts';

function asOutcome(res: string | ToolOutcome): ToolOutcome {
  return typeof res === 'string' ? { text: res } : res;
}

describe('WP-6 aesthetic growth loop end-to-end wiring', () => {
  it('sanitizes Bilibili metadata prefixes, skips pure text diagrams, and delivers clean recipes to both Douyin bridge and Anime Studio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aesthetic-loop-'));
    try {
      const graph = new InterestGraphStore(join(dir, 'interest-graph.sqlite'));
      const filter = new ContentFilterEngine(dir, graph);
      graph.registerSource({
        sourceId: 'bilibili-popular-readonly',
        name: 'Bilibili 热门视觉与动画只读观察',
        tier: 'tier2_isolated',
        sourceType: 'community',
        endpoint: 'https://api.bilibili.com/x/web-interface/popular?ps=12&pn=1',
        trustScore: 85,
      });

      // Seed a legacy dirty row (matching the real-world production failure mode) to verify Anime Studio filtering.
      graph.saveAestheticRecipe({
        title: '这是一张科普概念对比图，左侧宇宙右侧普朗克长度',
        lighting: 'soft diffused natural light',
        palette: 'balanced low-saturation pastel palette',
        composition: 'clean framing with generous negative space',
        styleKeywords: ['分区：科学科普。热门亮点：百万播放', 'anime illustration aesthetic'],
        negativeKeywords: ['watermark'],
        sourceId: 'bilibili-popular-readonly',
      });

      expect(sanitizeAestheticKeyword('分区：动画。热门亮点：百万播放。黄昏窗光手绘分镜…')).toBe('黄昏窗光手绘分镜');

      const seenImages: string[] = [];
      const observer = new Tier2ReadOnlyObserver(graph, filter, {
        quarantinedReader: async ({ title }) => ({
          decision: 'accept',
          scores: { toxicity_score: 0.01, slop_score: 0.05, injection_risk: 0.01, value_score: 0.85 },
          reject_reasons: [],
          extracted_card: {
            topic: title,
            category: 'aesthetic',
            summary: `${title} 的画面光影与构图观察`,
            next_frontier_queries: [],
            is_ephemeral_meme: false,
          },
        }),
        aestheticExtractor: async ({ filePath, cleanedSubtitle }) => {
          seenImages.push(filePath);
          return {
            title: '黄昏窗边胶片逆光少女',
            lighting: '夕阳逆光',
            palette: '暖色调胶片',
            composition: '柔和景深留白',
            styleKeywords: ['分区：动画。热门亮点：百万播放', cleanedSubtitle.slice(0, 24), '暖色调'],
            negativeKeywords: ['watermark'],
          };
        },
      });

      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, ...new Array(1200).fill(0x20)]);
      const fetchImpl = (async (url: string | URL) => {
        const u = String(url);
        if (u.includes('api.bilibili.com')) {
          return new Response(JSON.stringify({
            code: 0,
            data: {
              list: [
                {
                  bvid: 'BV1sci0001',
                  title: '普朗克长度科普对比',
                  tname: '科学科普',
                  rcmd_reason: { content: '百万播放' },
                  desc: '纯粹文字对比数据图表',
                  pic: 'https://i0.hdslb.com/sci.png',
                },
                {
                  bvid: 'BV1ani0002',
                  title: '黄昏窗边手绘动画短片',
                  tname: '动画',
                  rcmd_reason: { content: '百万播放' },
                  desc: '夕阳逆光穿透窗帘的暖色手绘光影练习',
                  pic: 'https://i0.hdslb.com/ani.png',
                },
              ],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(fakePng, { status: 200, headers: { 'content-type': 'image/png' } });
      }) as unknown as typeof fetch;

      const pass = await observer.runReadOnlySamplingPass({ fetchImpl, maxSamples: 1 });
      expect(pass.ran).toBe(true);
      expect(pass.recipesCreated).toBe(1);
      expect(seenImages).toHaveLength(1);

      // Must survive douyin-topic-bridge cleanliness filter AND Anime Studio hint filter (excluding legacy dirty row).
      const briefs = buildDouyinGrowthTopicBriefs(graph);
      expect(briefs.cleanAestheticRecipes).toHaveLength(1);
      expect(briefs.cleanAestheticRecipes[0]!.title).toBe('黄昏窗边胶片逆光少女');
      expect(briefs.cleanAestheticRecipes[0]!.styleKeywords.some((k) => /分区：|热门亮点：|百万播放/.test(k))).toBe(false);

      const animeHint = observer.formatAnimeStudioRecipesHint(3);
      expect(animeHint).toContain('黄昏窗边胶片逆光少女');
      expect(animeHint).not.toContain('科普概念对比图');

      // Vision extractor rejects pure text/science diagram screenshots with no visual cues (real loopback HTTP server).
      const srv = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '这是一张科普概念对比图，白底黑字展示宇宙与普朗克长度。' } }],
        }));
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      try {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const extractor = createVisionSidecarAestheticExtractor({
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: 'vision-test',
          apiKey: 'test',
        });
        const diagFile = join(dir, 'diag.png');
        writeFileSync(diagFile, fakePng);
        const extractedDiag = await extractor({ filePath: diagFile, cleanedSubtitle: '分区：科学科普' });
        expect(extractedDiag).toBeNull();
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      expect(isCleanAestheticRecipe({
        title: '黄昏逆光人像',
        lighting: '夕阳逆光',
        palette: '暖色调',
        composition: '景深留白',
        style_keywords: ['夕阳逆光', '暖色调'],
      })).toBe(true);

      graph.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-binds storyboard adoptedRecipeIds into douyin task sourceRecipeIds and injects recipe cues into creator_prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'creator-aesthetic-wiring-'));
    try {
      const cleanRecipe = {
        id: 'rec_sunset_01',
        title: '黄昏窗边暖调逆光',
        lighting: '夕阳暖光逆光',
        palette: '莫兰迪奶油暖色调',
        composition: '前景虚化与顶部留白',
        styleKeywords: ['夕阳暖光', '莫兰迪'],
        weight: 1.4,
      };
      const world = new CreatorWorld({
        workspaceDir: dir,
        runtimeDir: dir,
        modelLanguage: () => 'zh',
        readConfig: () => readCreatorConfig({
          enabled: true,
          autonomyLevel: 'L1',
          allowUnattendedL3: false,
          douyinAutonomousPublish: false,
          douyinMaxPostsPerDay: 1,
          douyinPostPublishShare: true,
          reviewChatId: 'wxid_owner',
          activeTracks: ['douyin-companion', 'xhs-coffee'],
        }),
        gate: new ActionGate({
          platformWrites: () => false,
          imageGeneration: () => false,
          imageSaving: () => false,
          mediaUpload: () => false,
          computerInput: () => false,
          desktopTargetAllowed: () => false,
          wechatSendAllowed: () => false,
        }),
        getDouyinGrowthBriefs: () => ({
          candidates: [],
          recentPublishedCategories: { aesthetic: 0, anime: 0, life: 0, science: 0, creative: 0, light_tech: 0, meme: 0 },
          softDiversitySuggestion: '',
          reflectionClusters: [],
          cleanAestheticRecipes: [cleanRecipe],
        }),
      });

      const tools = new Map(world.tools().map((t) => [t.name, t.handler]));
      const initRes = asOutcome(await tools.get('creator_task')!({
        action: 'init',
        track: 'douyin-companion',
        taskId: 'dy_aesthetic_test',
        title: '傍晚窗边小发呆',
      }, {} as never));
      expect(initRes.failed).toBeFalsy();

      const contractJson = JSON.stringify({
        seriesTag: '黄昏切片',
        bgmMood: '深夜治愈钢琴',
        artDirection: {
          styleFamily: 'film_warm',
          visualPhilosophy: '暖调胶片与温柔留白',
          adoptedRecipeIds: ['rec_sunset_01'],
        },
        continuityLock: {
          xiOutfit: '米白色针织开衫配深蓝百褶裙',
          environment: '傍晚书桌窗边',
          lighting: '夕阳暖光与室内柔和台灯',
        },
        captionCopy: {
          title: '傍晚窗边小发呆',
          body: '今天夕阳好温柔。\n顺手拍了一张窗边的影子。\n把刚学到的暖调逆光拿来试了试。\n感觉整个房间都慢了下来。',
          tags: ['日常切片', '黄昏光影', '陪伴日记'],
        },
        slides: [
          {
            slotIndex: 1,
            role: 'anchor_cover',
            slotKind: 'ai_photo',
            templateId: 'photo_magazine_cover',
            themeId: 'film_warm',
            castMode: 'solo_xi',
            shotType: '温暖中景抓拍',
            ownerAction: '',
            xiExpression: '微微侧头望向窗外夕阳，眼神柔和带一点笑意',
            xiPoseAndAction: '单手托腮靠在木质窗台边',
            compositionSafeArea: '顶部 25% 留白',
            overlayText: '傍晚刚好慢下来',
          },
          {
            slotIndex: 2,
            role: 'story_detail',
            slotKind: 'styled_card',
            templateId: 'card_journal_note',
            themeId: 'film_warm',
            castMode: 'solo_xi',
            shotType: '手账日记卡',
            ownerAction: '',
            xiExpression: '',
            xiPoseAndAction: '',
            compositionSafeArea: '四周留白',
            overlayText: '把暖光存进今天的卡片里',
          },
        ],
      });

      const parsed = parseStoryboardContract(contractJson);
      expect(parsed?.artDirection?.adoptedRecipeIds).toEqual(['rec_sunset_01']);

      const saveRes = asOutcome(await tools.get('creator_storyboard')!({
        action: 'validate_and_save',
        track: 'douyin-companion',
        taskId: 'dy_aesthetic_test',
        contractJson,
      }, {} as never));
      expect(saveRes.failed).toBeFalsy();

      const getRes = asOutcome(await tools.get('creator_task')!({
        action: 'get',
        track: 'douyin-companion',
        taskId: 'dy_aesthetic_test',
      }, {} as never));
      expect(getRes.text).toContain('rec_sunset_01');

      const promptRes = asOutcome(await tools.get('creator_prompt')!({
        track: 'douyin-companion',
        taskId: 'dy_aesthetic_test',
        slotKey: 'slot_01',
        castMode: 'solo_xi',
        sceneAction: 'sitting beside a warm sunset window desk',
        roleplay: 'daily_table_mate',
        styleId: 'japanese_morning_film',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: 'resting chin lightly on hand looking at sunset light',
      }, {} as never));
      expect(promptRes.failed).toBeFalsy();
      expect(promptRes.text).toContain('夕阳暖光逆光');
      expect(promptRes.text).toContain('莫兰迪奶油暖色调');
      expect(promptRes.text).toContain('前景虚化与顶部留白');

      // Direct prompt-builder verification for both solo_xi and cross-dimension single pass.
      const single = buildCrossDimensionPrompt({
        sceneAction: 'brewing evening tea',
        roleplay: 'daily_table_mate',
        styleId: 'japanese_morning_film',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: 'smiling gently',
        aestheticRecipeHint: cleanRecipe,
      });
      expect(single).toContain('Visual aesthetic cues (lighting inspiration: 夕阳暖光逆光');
      const solo = buildSoloXiAnchorPrompt({
        sceneAction: 'window sunset',
        roleplay: 'daily_table_mate',
        styleId: 'japanese_morning_film',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: 'looking out window',
        castMode: 'solo_xi',
        aestheticRecipeHint: cleanRecipe,
      });
      expect(solo).toContain('palette harmony: 莫兰迪奶油暖色调');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
