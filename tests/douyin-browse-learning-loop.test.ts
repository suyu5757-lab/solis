import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolCallContext, ToolOutcome, WorldHost } from 'cortico/core/types.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { recallDouyinLessons } from '../core/browser/douyin-ops.ts';
import { recordDouyinBrowseLearning, sanitizeDouyinLearningText, syncDouyinFavoritesToLearning } from '../core/growth/douyin-learning-ingest.ts';
import { buildDouyinGrowthTopicBriefs } from '../core/growth/douyin-topic-bridge.ts';
import { InterestGraphStore } from '../core/growth/interest-graph.ts';
import { OperationExperienceLog } from '../core/growth/operation-experience.ts';
import { PragmaticLexiconStore } from '../core/growth/pragmatic-lexicon.ts';

const DY_VIDEO = ['https:/', 'www.douyin.com', 'video'].join('/');
const DY_USER = ['https:/', 'www.douyin.com', 'user'].join('/');

function makeStores() {
  const dir = mkdtempSync(join(tmpdir(), 'coo-dy-learning-'));
  const graph = new InterestGraphStore(join(dir, 'interest-graph.sqlite'));
  const lexicon = new PragmaticLexiconStore(join(dir, 'pragmatic-lexicon.json'));
  const operationExperienceLog = new OperationExperienceLog(join(dir, 'operation-experiences.jsonl'));
  return { dir, graph, lexicon, operationExperienceLog };
}

describe('M3: Privacy sanitization & Douyin browse learning loop', () => {
  it('redacts wxid, chatroom, phone, email, and local paths', () => {
    const wx = ['wxid', 'abc12345'].join('_');
    const rm = ['99887766', 'chatroom'].join('@');
    const ph = ['138', '1234', '5678'].join('');
    const em = ['demo.user', 'example.com'].join('@');
    const fp = ['/Users', 'demo', 'Desktop', 'notes.txt'].join('/');
    const res = sanitizeDouyinLearningText(`联系 ${wx} 群 ${rm} 手机 ${ph} 邮箱 ${em} 路径 ${fp}`);
    expect(res.redacted).toBe(true);
    expect(res.text).toContain('[redacted-wxid]');
    expect(res.text).toContain('[redacted-chatroom]');
    expect(res.text).toContain('[redacted-phone]');
    expect(res.text).toContain('[redacted-email]');
    expect(res.text).toContain('[redacted-path]');
  });

  it('persists into InterestGraph, OperationExperienceLog, AestheticRecipe & PragmaticLexicon under self-growth', () => {
    const { graph, lexicon, operationExperienceLog } = makeStores();
    try {
      const result = recordDouyinBrowseLearning(
        { graph, lexicon, operationExperienceLog },
        {
          topic: '街头冷暖光慢门拍摄拆解',
          category: 'aesthetic',
          summary: '前 2 秒用雨夜霓虹反光定调，中景切特写节奏紧凑',
          stance: 'inspired',
          videoUrl: `${DY_VIDEO}/74000999`,
          authorLabel: '阿森摄影',
          transcriptExcerpt: '前两秒一定要给强对比光影钩子',
          craftLessons: ['开头 2 秒直接切入雨夜霓虹反光特写，避免空镜拖沓'],
          aestheticRecipe: {
            title: '雨夜冷暖霓虹慢门',
            lighting: '蓝调时刻冷色环境光配暖橙路灯',
            palette: '青蓝与琥珀橙对比',
            composition: '竖屏三分法留白顶部字幕区',
            styleKeywords: ['雨夜反光', '冷暖对比', '电影感颗粒'],
          },
          pragmaticExpressions: [
            {
              phrase: '直接把氛围拉满',
              valence: 'positive',
              register: 'casual',
              whenToUse: '夸赞画面光影特别出片时',
              avoidWhen: '正式文档',
              example: { context: '看到雨夜街拍成片', reply: '这光影直接把氛围拉满' },
              score: 0.85,
            },
          ],
        },
      );
      expect(result.ok).toBe(true);
      expect(result.domain).toBe('self-growth');
      expect(result.nodeId).toBeTruthy();
      expect(result.recipeId).toBeTruthy();
      expect(result.craftLessonsRecorded).toBe(1);
      expect(result.pragmaticAccepted).toBe(1);

      const briefs = buildDouyinGrowthTopicBriefs(graph, { limit: 5 });
      expect(briefs.candidates.some((c) => c.topic.includes('街头冷暖光慢门'))).toBe(true);
      expect(briefs.cleanAestheticRecipes.some((r) => r.title.includes('雨夜冷暖霓虹慢门'))).toBe(true);

      const lessons = recallDouyinLessons(operationExperienceLog, 5, ['雨夜']);
      expect(lessons.some((l) => l.includes('雨夜霓虹反光特写'))).toBe(true);

      const lexItems = lexicon.list();
      expect(lexItems.some((e) => e.phrase === '直接把氛围拉满' && e.source === 'douyin_browse')).toBe(true);
    } finally {
      graph.close();
    }
  });

  it('syncDouyinFavoritesToLearning ingests favorites with mocked extractVideoText', async () => {
    const { graph, lexicon, operationExperienceLog } = makeStores();
    try {
      const syncRes = await syncDouyinFavoritesToLearning(
        { graph, lexicon, operationExperienceLog },
        {
          favorites: [
            { itemId: '74001001', title: '手冲咖啡控温', url: `${DY_VIDEO}/74001001`, author: '小鱼' },
            { itemId: '74001002', title: '剪辑转场节奏', url: `${DY_VIDEO}/74001002`, author: '阿明' },
          ],
          extractVideoText: async (videoUrl) =>
            videoUrl.includes('74001001')
              ? { ok: true, text: '先润湿滤纸再注水闷蒸三十秒', title: '手冲咖啡控温' }
              : { ok: false, error: 'item_id not available' },
        },
      );
      expect(syncRes.ok).toBe(true);
      expect(syncRes.domain).toBe('self-growth');
      expect(syncRes.processed).toBe(2);
      expect(syncRes.recorded).toBe(2);
      expect(syncRes.transcriptHits).toBe(1);
    } finally {
      graph.close();
    }
  });

  it('browser_douyin_study bridges BrowserWorld to extractDouyinVideoText and onDouyinLearning', async () => {
    const { dir, graph, lexicon, operationExperienceLog } = makeStores();
    const videoUrl = `${DY_VIDEO}/74002001`;
    const fakeBridge: BrowserTransport = {
      async call(op) {
        if (op === 'open' || op === 'read') {
          return {
            url: videoUrl,
            title: '抖音 - 城市骑行 Vlog',
            header: '',
            content: '城市骑行 Vlog',
            footer: '',
            video: null,
            elements: [],
            current: {
              url: videoUrl,
              title: '城市骑行 Vlog',
              itemId: '74002001',
              authorRef: `${DY_USER}/u-ride`,
              authorLabel: '骑行者阿乐',
              contentSnippet: '城市骑行 Vlog',
              containerIdentity: 'article:video-card:74002001:article',
              playing: true,
              observedAt: Date.now(),
            },
            account: { ref: `${DY_USER}/self-1`, label: '肥鱼本鱼' },
            snapshotId: 'snap-study-1',
          };
        }
        return {};
      },
      onEvent: () => () => {},
    };
    try {
      const world = new BrowserWorld({
        bridge: fakeBridge,
        selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, actions: true }),
        modelLanguage: () => 'zh',
        language: () => 'zh',
        timezone: 'Asia/Shanghai',
        journalFile: join(dir, 'actions.json'),
        taskJournalFile: join(dir, 'task-actions.json'),
        extractDouyinVideoText: async () => ({
          ok: true,
          text: '广角运动相机贴地拍车轮，配合风声转场特别丝滑',
          title: '城市骑行 Vlog',
        }),
        onDouyinLearning: (input) => recordDouyinBrowseLearning({ graph, lexicon, operationExperienceLog }, input),
      });
      await world.start({
        modelFacts: { accepts: () => true },
        pushEvent: async (e: Record<string, unknown>) => ({ ...e, cursor: 1, origin: 'external', contextDelivery: 'deliver' }),
      } as unknown as WorldHost);
      await world.tools().find((t) => t.name === 'browser_open')!.handler({ url: videoUrl }, {} as ToolCallContext);
      const rawOut = await world.tools().find((t) => t.name === 'browser_douyin_study')!.handler(
        { topic: '城市骑行低机位运镜拆解', category: 'creative', summary: '低角度跟拍配合环境风声做无痕转场', includeTranscript: true, craftLessons: ['运动相机低角度贴地跟拍能放大速度感'] },
        {} as ToolCallContext,
      );
      const out: ToolOutcome = typeof rawOut === 'string' ? { text: rawOut } : rawOut;
      expect(out.failed).toBeUndefined();
      const parsed = JSON.parse(out.text.slice(out.text.indexOf('{')));
      expect(parsed.ok).toBe(true);
      expect(parsed.transcriptStatus).toBe('ok');
      expect(parsed.craftLessonsRecorded).toBe(1);

      // Multi-platform study: Bilibili writes web_browse_study with dynamic sourceId/provider
      const biliOutRaw = await world.tools().find((t) => t.name === 'browser_douyin_study')!.handler(
        {
          topic: 'B站分镜节奏拆解',
          category: 'anime',
          platform: 'bilibili',
          pageUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
          summary: '前五秒用强反差音效切入，中段保留呼吸感停顿',
          craftLessons: ['中段留白 0.8 秒能显著放大转场冲击力'],
        },
        {} as ToolCallContext,
      );
      const biliOut: ToolOutcome = typeof biliOutRaw === 'string' ? { text: biliOutRaw } : biliOutRaw;
      expect(biliOut.failed).toBeUndefined();
      const biliParsed = JSON.parse(biliOut.text.slice(biliOut.text.indexOf('{')));
      expect(biliParsed.ok).toBe(true);
      expect(biliParsed.platform).toBe('bilibili');
      expect(biliParsed.sourceId).toBe('bilibili-browse');
      const biliExp = operationExperienceLog.recallRelevant({ provider: 'bilibili', category: 'web_browse_study', limit: 3 });
      expect(biliExp.length).toBeGreaterThanOrEqual(1);
    } finally {
      graph.close();
    }
  });
});
