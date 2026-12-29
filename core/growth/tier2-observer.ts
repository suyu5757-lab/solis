/**
 * Tier-2 Read-Only Aesthetic & Meme Observer (Phase G3):
 * - Strictly read-only interface: exposes ZERO platform write operations (no like, comment, follow, post, or DM).
 * - Reuses the decoupled read-only Vision Sidecar (`describeImageWithVisionEndpoint` + `stripWatermarkOnlyOcr`)
 *   to extract structured `AestheticRecipe` cards from sampled frames into `interest-graph.sqlite` for Anime Studio.
 * - Forces all Tier-2 trending memes/slang through L2 toxicity check + L3 24-48h Quarantine Buffer before
 *   they can ever be recalled by WeChat expression (`recallReadyWeChatMemes`).
 */
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeImageWithVisionEndpoint, stripWatermarkOnlyOcr, type WeChatVisionEndpoint } from '../worlds/wechat/vision.ts';
import { assertGrowthDomainAllowed, assertReadOnlyExternalAction } from './constitution-lock.ts';
import type { ContentFilterEngine, QuarantinedReaderFn } from './content-filter.ts';
import type { AestheticRecipe, InterestGraphStore, InterestNode } from './interest-graph.ts';

export interface Tier2SampleFrame {
  sourceId: string;
  url: string;
  title: string;
  subtitleText?: string;
  frameImagePath?: string;
  sourceTag?: string;
  isMemeCandidate?: boolean;
}

export interface Tier2ObservationResult {
  sourceId: string;
  accepted: boolean;
  quarantined: boolean;
  reasonCode?: string;
  recipe?: AestheticRecipe;
  memeNode?: InterestNode;
}

export interface ExtractedAestheticFields {
  title: string;
  lighting: string;
  palette: string;
  composition: string;
  styleKeywords: string[];
  negativeKeywords: string[];
}

export type FrameAestheticExtractor = (input: {
  filePath: string;
  cleanedSubtitle: string;
}) => Promise<ExtractedAestheticFields | null>;

const DIRTY_AESTHETIC_TOKEN_RE = /分区：|热门亮点：|百万播放|(?:…|\.\.\.)$|[：:、，,（(【\[]$/;
const NON_AESTHETIC_DIAGRAM_RE = /概念对比图|文字截图|数据图表|柱状图|折线图|表格截图|白底黑字|PPT|思维导图|流程图|科普对比/;
const PREFERRED_VISUAL_TNAME_RE = /动画|国创|绘画|手书|手工|摄影|影视|时尚|日常|生活|美食|设计|艺术|美妆|旅行|Vlog|二次元|建筑|家居/i;

const LIGHTING_CUE_RE = /(?:逆光|柔光|晨光|暖光|自然光|夕阳|黄昏|窗光|霓虹|冷光|台灯|剪影|背光|侧光|电影光|日光|阴影|backlight|golden hour|rim light|soft light|natural light|warm light|cool light|neon)/i;
const PALETTE_CUE_RE = /(?:低饱和|高饱和|暖色调?|冷色调?|莫兰迪|蓝绿|蓝紫|米白|粉彩|复古|胶片色?|黑白|奶油色?|暗调|明亮|清新|靛蓝|翠绿|焦糖|pastel|warm palette|cool tone|monochrome|muted|vibrant|cinematic)/i;
const COMPOSITION_CUE_RE = /(?:留白|特写|居中|三分法?|广角|对称|仰拍|俯拍|景深|虚化|前景|对角线|半身|远景|中景|大景|极简构图|竖构图|close-up|wide shot|bokeh|centered|minimalist|negative space|symmetr)/i;

/** Strips Bilibili metadata wrappers (`分区：…`, `热门亮点：…`, `百万播放`) and trailing truncation punctuation. */
export function sanitizeAestheticKeyword(raw: string): string {
  const cleaned = stripWatermarkOnlyOcr(String(raw ?? ''))
    .replace(/分区：[^。；;\n]*[。；;\n]?/g, ' ')
    .replace(/热门亮点：[^。；;\n]*[。；;\n]?/g, ' ')
    .replace(/百万播放/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[：:、，,（(【\[….\s]+$/g, '')
    .trim();
  if (!cleaned || cleaned.length < 2 || DIRTY_AESTHETIC_TOKEN_RE.test(cleaned)) return '';
  return cleaned;
}

/** Shared cleanliness predicate aligned with `douyin-topic-bridge.ts` so saved recipes never self-destruct downstream. */
export function isCleanAestheticRecipe(recipe: Pick<AestheticRecipe, 'title' | 'lighting' | 'palette' | 'composition' | 'style_keywords'>): boolean {
  const fields = [recipe.title, recipe.lighting, recipe.palette, recipe.composition];
  if (fields.some((f) => !f || f.trim().length < 3 || DIRTY_AESTHETIC_TOKEN_RE.test(f.trim()))) return false;
  if (NON_AESTHETIC_DIAGRAM_RE.test(recipe.title)) return false;
  return !recipe.style_keywords.some((kw) => DIRTY_AESTHETIC_TOKEN_RE.test(String(kw ?? '').trim()));
}

/**
 * Default Vision Sidecar extractor using the existing read-only `describeImageWithVisionEndpoint`
 * while stripping platform watermarks and rejecting non-aesthetic text/diagram screenshots before saving to `aesthetic_recipes`.
 */
export function createVisionSidecarAestheticExtractor(endpoint: WeChatVisionEndpoint): FrameAestheticExtractor {
  return async ({ filePath, cleanedSubtitle }) => {
    const res = await describeImageWithVisionEndpoint({
      filePath,
      purpose: 'photo',
      detail: true,
      endpoint,
    });
    if (!res?.caption) return null;
    const cleanCaption = stripWatermarkOnlyOcr(res.caption).replace(/\s+/g, ' ').trim();
    if (!cleanCaption) return null;

    const lightingHit = LIGHTING_CUE_RE.exec(cleanCaption)?.[0];
    const paletteHit = PALETTE_CUE_RE.exec(cleanCaption)?.[0];
    const compositionHit = COMPOSITION_CUE_RE.exec(cleanCaption)?.[0];

    // Skip pure text/science comparison diagrams that carry zero photographic/illustration visual cues.
    if (NON_AESTHETIC_DIAGRAM_RE.test(cleanCaption) && !lightingHit && !paletteHit && !compositionHit) {
      return null;
    }

    const cleanTitle = sanitizeAestheticKeyword(cleanCaption.slice(0, 36)) || cleanCaption.slice(0, 32).replace(/[：:、，,（(【\[….\s]+$/g, '');
    const subtitleHint = sanitizeAestheticKeyword(cleanedSubtitle).slice(0, 20);
    const styleKeywords = [
      ...res.emotionTags.map((t) => sanitizeAestheticKeyword(t)).filter(Boolean),
      ...(lightingHit ? [lightingHit] : []),
      ...(paletteHit ? [paletteHit] : []),
      ...(compositionHit ? [compositionHit] : []),
      ...(subtitleHint ? [subtitleHint] : []),
      'anime illustration aesthetic',
    ].filter((kw, idx, arr) => kw.length >= 2 && arr.indexOf(kw) === idx).slice(0, 8);

    return {
      title: cleanTitle,
      lighting: lightingHit ?? 'soft diffused natural light',
      palette: paletteHit ?? 'balanced low-saturation pastel palette',
      composition: compositionHit ?? 'clean framing with generous negative space',
      styleKeywords,
      negativeKeywords: ['watermark', 'platform logo', 'douyin id', 'lowres', 'text overlay'],
    };
  };
}

export class Tier2ReadOnlyObserver {
  private readonly now: () => number;

  constructor(
    private readonly graph: InterestGraphStore,
    private readonly filter: ContentFilterEngine,
    opts?: {
      now?: () => number;
      quarantinedReader?: QuarantinedReaderFn;
      aestheticExtractor?: FrameAestheticExtractor;
    },
  ) {
    this.now = opts?.now ?? (() => Date.now());
    this.quarantinedReader = opts?.quarantinedReader;
    this.aestheticExtractor = opts?.aestheticExtractor;
  }

  private readonly quarantinedReader?: QuarantinedReaderFn;
  private readonly aestheticExtractor?: FrameAestheticExtractor;

  /**
   * Read-only observation of a sampled Tier-2 video frame & subtitle.
   * Strips watermarks, runs L0-L3 funnel, extracts procedural `AestheticRecipe` for Anime Studio,
   * and quarantines any meme candidate for 24-48h before WeChat recall.
   */
  async observeSample(sample: Tier2SampleFrame): Promise<Tier2ObservationResult> {
    assertGrowthDomainAllowed('self-growth');
    assertReadOnlyExternalAction('read_tier2_sample');

    const cleanedTitle = stripWatermarkOnlyOcr(this.filter.stripWatermarks(sample.title));
    const cleanedSubtitle = stripWatermarkOnlyOcr(this.filter.stripWatermarks(sample.subtitleText ?? ''));

    // Ensure source is registered as Tier-2 isolated if present
    const src = this.graph.getSource(sample.sourceId);
    if (!src || src.tier !== 'tier2_isolated') {
      return { sourceId: sample.sourceId, accepted: false, quarantined: false, reasonCode: 'not_tier2_isolated_source' };
    }

    const evalRes = await this.filter.evaluateArticle(
      {
        sourceId: sample.sourceId,
        url: sample.url,
        title: cleanedTitle || '审美观察样本',
        body: cleanedSubtitle || cleanedTitle || '视觉构图与光影观察样本',
        categoryHint: sample.isMemeCandidate ? 'meme' : 'aesthetic',
        isEphemeralMeme: sample.isMemeCandidate === true,
      },
      { quarantinedReader: this.quarantinedReader },
    );

    if (!evalRes.passed || !evalRes.extractedCard) {
      return {
        sourceId: sample.sourceId,
        accepted: false,
        quarantined: false,
        reasonCode: evalRes.reasonCode ?? 'filtered',
      };
    }

    // Extract structured Aesthetic Recipe via read-only Vision Sidecar or L2 hint
    let recipe: AestheticRecipe | undefined;
    if (sample.frameImagePath && this.aestheticExtractor) {
      const extracted = await this.aestheticExtractor({
        filePath: sample.frameImagePath,
        cleanedSubtitle,
      });
      if (extracted) {
        const sanitizedKeywords = extracted.styleKeywords
          .map((kw) => sanitizeAestheticKeyword(kw))
          .filter(Boolean);
        const sanitizedTitle = sanitizeAestheticKeyword(extracted.title) || sanitizeAestheticKeyword(cleanedTitle) || 'Tier-2 审美配方';
        const candidate = {
          title: sanitizedTitle,
          lighting: stripWatermarkOnlyOcr(extracted.lighting).trim(),
          palette: stripWatermarkOnlyOcr(extracted.palette).trim(),
          composition: stripWatermarkOnlyOcr(extracted.composition).trim(),
          style_keywords: sanitizedKeywords,
        };
        if (isCleanAestheticRecipe(candidate)) {
          recipe = this.graph.saveAestheticRecipe({
            title: candidate.title,
            lighting: candidate.lighting,
            palette: candidate.palette,
            composition: candidate.composition,
            styleKeywords: sanitizedKeywords,
            negativeKeywords: [...new Set([...extracted.negativeKeywords, 'watermark', 'douyin id', 'xiaohongshu id'])],
            sourceId: sample.sourceId,
            sourceTag: sample.sourceTag ?? 'tier2_aesthetic',
          });
        }
      }
    } else if (evalRes.extractedCard.aesthetic_recipe_hint) {
      const hint = evalRes.extractedCard.aesthetic_recipe_hint;
      recipe = this.graph.saveAestheticRecipe({
        title: evalRes.extractedCard.topic,
        lighting: hint.lighting,
        palette: hint.palette,
        composition: hint.composition,
        styleKeywords: [evalRes.extractedCard.topic, 'clean composition'],
        negativeKeywords: ['watermark', 'platform logo', 'text overlay'],
        sourceId: sample.sourceId,
        sourceTag: sample.sourceTag ?? 'tier2_aesthetic',
      });
    }

    // Force Tier-2 memes/nodes into L3 Quarantine Buffer (24-48h, clamped to [24h, 48h])
    const rules = this.filter.getRules();
    const quarantineHours = Math.max(24, Math.min(48, rules.thresholds.tier2QuarantineHours));
    const quarantineUntil = this.now() + quarantineHours * 3_600_000;

    const upserted = this.graph.upsertInterestNode({
      topic: evalRes.extractedCard.topic,
      category: sample.isMemeCandidate ? 'meme' : evalRes.extractedCard.category,
      summary: evalRes.extractedCard.summary,
      importance: evalRes.scores?.value_score ?? 0.72,
      sourceId: sample.sourceId,
      sourceUrl: sample.url,
      quarantineUntil,
    });

    return {
      sourceId: sample.sourceId,
      accepted: true,
      quarantined: true,
      ...(recipe ? { recipe } : {}),
      memeNode: upserted.node,
    };
  }

  /**
   * Returns only matured, non-quarantined memes eligible for WeChat expression.
   * Any meme still within its 24-48h L3 Quarantine Buffer is strictly excluded.
   */
  recallReadyWeChatMemes(limit = 5): InterestNode[] {
    return this.graph.listNodes({
      activeOnly: true,
      excludeQuarantined: true,
      category: 'meme',
      limit,
    });
  }

  /** Formats top learned clean aesthetic recipes for Anime Studio prompt inspiration. */
  formatAnimeStudioRecipesHint(limit = 3): string {
    const recipes = this.graph
      .listAestheticRecipes(Math.max(limit * 3, 10))
      .filter((r) => isCleanAestheticRecipe(r))
      .slice(0, limit);
    if (recipes.length === 0) return '';
    return recipes
      .map((r) => `${r.title}（光影: ${r.lighting}｜色彩: ${r.palette}｜构图: ${r.composition}｜权重: ${r.weight.toFixed(1)}）`)
      .join('；');
  }

  /**
   * Executes one bounded, strictly read-only Tier-2 visual aesthetic & trending meme sampling pass
   * across registered `tier2_isolated` sources (e.g. Bilibili public popular API).
   * Downloads cover frames to temporary files deleted immediately in `finally`, extracts `AestheticRecipe`
   * via Vision Sidecar, and quarantines all trending meme items for 24-48h before WeChat recall.
   */
  async runReadOnlySamplingPass(opts?: {
    fetchImpl?: typeof fetch;
    maxSamples?: number;
    signal?: AbortSignal;
  }): Promise<{
    ran: boolean;
    sourceId?: string;
    sampledCount: number;
    acceptedCount: number;
    recipesCreated: number;
    rejectedCount: number;
  }> {
    assertGrowthDomainAllowed('self-growth');
    assertReadOnlyExternalAction('read_tier2_sample');

    const fetchImpl = opts?.fetchImpl ?? fetch;
    const maxSamples = Math.max(1, Math.min(5, opts?.maxSamples ?? 3));
    this.graph.recoverPausedSources();
    const tier2Sources = this.graph.listSources({ tier: 'tier2_isolated', status: 'active' });
    if (tier2Sources.length === 0) {
      return { ran: false, sampledCount: 0, acceptedCount: 0, recipesCreated: 0, rejectedCount: 0 };
    }

    // Pick least-recently-fetched active Tier-2 source
    const source = [...tier2Sources].sort((a, b) => (a.last_fetched_at ?? 0) - (b.last_fetched_at ?? 0))[0]!;
    let sampledCount = 0;
    let acceptedCount = 0;
    let recipesCreated = 0;
    let rejectedCount = 0;

    try {
      const res = await fetchImpl(source.endpoint, {
        method: 'GET',
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          accept: 'application/json,text/plain,*/*',
        },
        signal: opts?.signal ?? AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        return { ran: true, sourceId: source.source_id, sampledCount: 0, acceptedCount: 0, recipesCreated: 0, rejectedCount: 0 };
      }
      this.graph.markSourceFetched(source.source_id);
      const rawJson = await res.json() as {
        code?: number;
        data?: {
          list?: Array<{
            bvid?: string;
            title?: string;
            desc?: string;
            tname?: string;
            pic?: string;
            short_link_v2?: string;
            rcmd_reason?: { content?: string };
          }>;
        };
      };
      const rawItems = Array.isArray(rawJson?.data?.list) ? rawJson.data.list : [];
      // Prefer visual/aesthetic/animation/lifestyle partitions before general popular items so cover sampling yields genuine visual recipes.
      const items = [...rawItems].sort((a, b) => {
        const aPref = PREFERRED_VISUAL_TNAME_RE.test(String(a.tname ?? '')) ? 1 : 0;
        const bPref = PREFERRED_VISUAL_TNAME_RE.test(String(b.tname ?? '')) ? 1 : 0;
        return bPref - aPref;
      });

      for (const item of items) {
        if (sampledCount >= maxSamples || opts?.signal?.aborted) break;
        const bvid = item.bvid?.trim();
        const url = bvid ? `https://www.bilibili.com/video/${bvid}` : (item.short_link_v2?.trim() ?? '');
        const title = item.title?.trim() ?? '';
        if (!url || !title || this.graph.hasSourceUrlHash(url)) continue;

        const cleanDesc = item.desc ? item.desc.replace(/\s+/g, ' ').trim().slice(0, 600) : '';
        const cleanTname = item.tname ? sanitizeAestheticKeyword(item.tname) : '';
        const subtitleParts = [
          title,
          cleanDesc,
          cleanTname && !cleanDesc.includes(cleanTname) ? `${cleanTname}视觉观察样本` : '',
        ].filter(Boolean);
        const subtitleText = subtitleParts.join('。') || `${title}（视觉与二次元灵感观察样本）`;

        let tempCoverPath: string | undefined;
        const picUrl = item.pic?.trim() ? item.pic.trim().replace(/^http:\/\//i, 'https://') : '';
        if (picUrl && this.aestheticExtractor) {
          try {
            const imgRes = await fetchImpl(picUrl, {
              method: 'GET',
              headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
              signal: opts?.signal ?? AbortSignal.timeout(10_000),
            });
            const ctype = (imgRes.headers.get('content-type') ?? '').toLowerCase();
            if (imgRes.ok && ctype.startsWith('image/')) {
              const buf = Buffer.from(await imgRes.arrayBuffer());
              if (buf.byteLength > 1024 && buf.byteLength <= 5 * 1024 * 1024) {
                const ext = ctype.includes('png') ? '.png' : ctype.includes('webp') ? '.webp' : '.jpg';
                tempCoverPath = join(tmpdir(), `coopanion-t2-${randomUUID().slice(0, 10)}${ext}`);
                writeFileSync(tempCoverPath, buf);
              }
            }
          } catch { /* fallback to L2 text aesthetic hint if cover fetch fails */ }
        }

        sampledCount += 1;
        try {
          const obs = await this.observeSample({
            sourceId: source.source_id,
            url,
            title,
            subtitleText,
            ...(tempCoverPath ? { frameImagePath: tempCoverPath } : {}),
            sourceTag: `tier2_${source.source_id}`,
            isMemeCandidate: true,
          });
          if (obs.accepted) {
            acceptedCount += 1;
            if (obs.recipe) recipesCreated += 1;
          } else {
            rejectedCount += 1;
          }
        } finally {
          if (tempCoverPath) {
            try { rmSync(tempCoverPath, { force: true }); } catch { /* ignore */ }
          }
        }
      }
    } catch {
      // Strictly fail-safe on network/parse error
    }

    return {
      ran: true,
      sourceId: source.source_id,
      sampledCount,
      acceptedCount,
      recipesCreated,
      rejectedCount,
    };
  }
}
