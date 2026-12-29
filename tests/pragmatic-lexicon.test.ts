/** Phase 5 unit tests: tri-valence pragmatic lexicon, idle-explorer dual track, sleep consolidation, style prompts, and tone-softening guard. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_GROWTH_DOMAINS,
  FROZEN_CONSTITUTION_FILES,
  MUTABLE_GROWTH_SLOTS,
} from '../core/growth/constitution-lock.ts';
import {
  DEFAULT_PRAGMATIC_LEXICON_SEEDS,
  PragmaticLexiconStore,
  type PragmaticLexiconCandidate,
} from '../core/growth/pragmatic-lexicon.ts';
import {
  ALL_INTEREST_CATEGORIES,
  IdleExplorer,
  IDLE_LEARNING_DEFAULTS,
  extractPragmaticExpressions,
} from '../core/growth/idle-explorer.ts';
import { InterestGraphStore } from '../core/growth/interest-graph.ts';
import { ContentFilterEngine } from '../core/growth/content-filter.ts';
import { ContinuousGrowthEngine } from '../core/growth/continuous-engine.ts';
import {
  buildDesktopPetStyleHint,
  buildWeChatOwnerStyleHint,
  buildWeChatSocialSystemPrompt,
} from '../core/worlds/wechat/style.ts';
import {
  hasToneSofteningDrift,
  validateWeChatStyleRewrite,
  WECHAT_STYLE_REWRITER_SYSTEM_PROMPT,
} from '../core/style/rewriter.ts';

function tempDir(prefix = 'coo-lexicon-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeCandidate(overrides: Partial<PragmaticLexiconCandidate> & { phrase: string }): PragmaticLexiconCandidate {
  return {
    valence: 'neutral',
    register: 'dry',
    whenToUse: '日常平淡接话时',
    avoidWhen: '对方认真求助时',
    example: { context: '周末干嘛去', reply: overrides.phrase },
    source: 'idle_learning',
    score: 0.72,
    ...overrides,
  };
}

describe('Phase 5: constitution-lock boundaries', () => {
  it('adds pragmatic-lexicon.json to MUTABLE_GROWTH_SLOTS without weakening frozen locks', () => {
    expect(MUTABLE_GROWTH_SLOTS).toContain('pragmatic-lexicon.json');
    expect(FROZEN_CONSTITUTION_FILES).toEqual(['CONSTITUTION.md', 'ORIENTATION.md', 'SELF.md', 'PARTNER.md']);
    expect(FORBIDDEN_GROWTH_DOMAINS).toEqual(['user-relationship']);
  });
});

describe('Phase 5: PragmaticLexiconStore', () => {
  it('ships balanced tri-valence cold-start seeds with complete usage metadata', () => {
    const pos = DEFAULT_PRAGMATIC_LEXICON_SEEDS.filter((e) => e.valence === 'positive');
    const neu = DEFAULT_PRAGMATIC_LEXICON_SEEDS.filter((e) => e.valence === 'neutral');
    const neg = DEFAULT_PRAGMATIC_LEXICON_SEEDS.filter((e) => e.valence === 'negative');
    expect(pos.length).toBeGreaterThanOrEqual(10);
    expect(neu.length).toBeGreaterThanOrEqual(10);
    expect(neg.length).toBeGreaterThanOrEqual(10);
    for (const entry of DEFAULT_PRAGMATIC_LEXICON_SEEDS) {
      expect(entry.whenToUse.trim().length).toBeGreaterThan(2);
      expect(entry.avoidWhen.trim().length).toBeGreaterThan(2);
      expect(entry.example.context.trim().length).toBeGreaterThan(1);
      expect(entry.example.reply.trim().length).toBeGreaterThan(1);
    }
  });

  it('gates toxic, spam, banned, and incomplete candidates while placing valid ones in probation', () => {
    const dir = tempDir();
    const feedbackFile = join(dir, 'style-feedback.json');
    writeFileSync(feedbackFile, JSON.stringify({ bannedPhrases: ['强行玩梗'] }), 'utf8');
    const store = new PragmaticLexiconStore(join(dir, 'pragmatic-lexicon.json'));

    const res = store.ingestCandidates([
      makeCandidate({ phrase: '太卷了吧', valence: 'negative', register: 'blunt' }),
      makeCandidate({ phrase: '免费领兼职日结' }), // L1 spam
      makeCandidate({ phrase: '直接拿捏' }), // DEFAULT_WECHAT_BANNED_PHRASES
      makeCandidate({ phrase: '强行玩梗' }), // style-feedback.json banned
      makeCandidate({ phrase: '啊' }), // too short
      makeCandidate({ phrase: '没毛病哦', whenToUse: '' }), // incomplete metadata
    ], { styleFeedbackFile: feedbackFile });

    expect(res.accepted).toBe(1);
    expect(res.rejected).toBe(5);
    const probation = store.list({ status: 'probation' });
    expect(probation.map((e) => e.phrase)).toEqual(['太卷了吧']);
  });

  it('promotes under-represented valences first during consolidation and retires banned or stale entries', () => {
    const dir = tempDir();
    const feedbackFile = join(dir, 'style-feedback.json');
    writeFileSync(feedbackFile, JSON.stringify({ bannedPhrases: [] }), 'utf8');
    let now = new Date('2026-12-01T03:30:00.000Z');
    const store = new PragmaticLexiconStore(join(dir, 'pragmatic-lexicon.json'), { now: () => now });

    // Ingest 2 neutral, 2 negative, 2 positive probation entries
    store.ingestCandidates([
      makeCandidate({ phrase: '随便啦', valence: 'neutral', score: 0.8 }),
      makeCandidate({ phrase: '不至于吧', valence: 'negative', register: 'blunt', score: 0.82 }),
      makeCandidate({ phrase: '真香啊', valence: 'positive', register: 'casual', score: 0.95 }),
    ]);

    // First consolidate with tight total cap = 31 (seeds already occupy 30 -> only 1 slot available)
    // All valences start at 10 active; neutral/negative are checked before positive on tie
    const c1 = store.consolidate({ maxActiveTotal: 31, perValenceQuota: 12, styleFeedbackFile: feedbackFile });
    expect(c1.probationReviewed).toBe(3);
    expect(c1.promoted).toBe(1);
    expect(c1.activeCounts.neutral + c1.activeCounts.negative + c1.activeCounts.positive).toBe(31);
    // Neutral was promoted despite positive having higher score (0.95), proving valence-balanced ordering
    expect(c1.activeCounts.neutral).toBe(11);

    // Now simulate user banning '随便啦' via style-feedback.json + advancing clock 60 days
    writeFileSync(feedbackFile, JSON.stringify({ bannedPhrases: ['随便啦'] }), 'utf8');
    now = new Date('2027-02-01T03:30:00.000Z');
    const c2 = store.consolidate({ maxActiveTotal: 90, perValenceQuota: 30, styleFeedbackFile: feedbackFile });
    expect(c2.retired).toBeGreaterThanOrEqual(1);
    expect(store.list({ status: 'active' }).some((e) => e.phrase === '随便啦')).toBe(false);
    expect(store.list({ status: 'retired' }).some((e) => e.phrase === '随便啦' && e.retiredReason === 'banned_phrase')).toBe(true);
  });

  it('supports instant user-ban retirement and lightly rotating selectForPrompt', () => {
    const dir = tempDir();
    const store = new PragmaticLexiconStore(join(dir, 'pragmatic-lexicon.json'));
    const b1 = store.selectForPrompt({ perValence: 3 });
    const b2 = store.selectForPrompt({ perValence: 3 });
    expect(b1.positive).toHaveLength(3);
    expect(b1.neutral).toHaveLength(3);
    expect(b1.negative).toHaveLength(3);
    expect(b1.neutral[0].phrase).not.toBe(b2.neutral[0].phrase);

    const retired = store.retireMatching('滚一边去', 'user_ban');
    expect(retired).toBe(1);
    expect(store.list({ status: 'active' }).some((e) => e.phrase === '滚一边去')).toBe(false);
  });
});

describe('Phase 5: idle-explorer dual track & sleep-compute integration (zero network)', () => {
  it('keeps ALL_INTEREST_CATEGORIES unchanged, blocks quoted proper nouns, and accepts only L2-structured pragmatic expressions', () => {
    expect(ALL_INTEREST_CATEGORIES).toEqual(['aesthetic', 'anime', 'life', 'science', 'creative', 'light_tech', 'meme']);
    // Blind regex scraping of quoted text must yield 0 candidates (even for proper nouns like 品牌/火紅舞衣/補充劑)
    const fromRawQuotes = extractPragmaticExpressions({
      title: '职场吐槽日常',
      summary: '文中提到「品牌」「深喉嚨」「火紅舞衣」「補充劑」',
      body: '大家遇到反复改稿时常直接回一句「少来这套」，实在没兴趣就回「随便吧」。',
      category: 'meme',
    });
    expect(fromRawQuotes).toEqual([]);

    // Explicit L2-structured pragmatic expressions with full metadata pass colloquial validation, while proper nouns are still rejected
    const fromL2 = extractPragmaticExpressions({
      title: '职场吐槽日常',
      summary: '同事反复改需求让人很无语',
      body: '正文内容',
      category: 'meme',
      pragmaticExpressions: [
        {
          phrase: '少来这套',
          valence: 'negative',
          register: 'blunt',
          whenToUse: '一眼看穿对方敷衍或画大饼时直球拆穿',
          avoidWhen: '对方认真沟通时',
          example: { context: '下次一定早睡', reply: '少来这套' },
        },
        {
          phrase: '火紅舞衣',
          valence: 'neutral',
          register: 'dry',
          whenToUse: '日常平淡接话或随口回应时',
        },
      ],
    });
    expect(fromL2).toHaveLength(1);
    expect(fromL2[0]?.phrase).toBe('少来这套');
    expect(fromL2[0]?.valence).toBe('negative');
  });

  it('tracks markUsed(), recordOutcome(), and retires unused non-seed entries after 14 days', () => {
    const dir = tempDir('coo-lex-life-');
    let now = new Date('2026-12-01T03:05:00.000Z');
    const store = new PragmaticLexiconStore(join(dir, 'pragmatic-lexicon.json'), { now: () => now });
    const ingested = store.ingestCandidates([
      makeCandidate({ phrase: '别搞这套啦', valence: 'negative', register: 'blunt', whenToUse: '对方胡闹敷衍时直接叫停', score: 0.85 }),
      makeCandidate({ phrase: '太卷了吧', valence: 'negative', register: 'blunt', whenToUse: '吐槽大家过度内卷时', score: 0.82 }),
      makeCandidate({ phrase: '品牌', valence: 'neutral', register: 'dry', whenToUse: '日常平淡接话或随口回应时', score: 0.9 }),
    ]);
    expect(ingested.accepted).toBe(2);
    expect(ingested.rejected).toBe(1);

    store.consolidate({ maxActiveTotal: 90, perValenceQuota: 30 });
    expect(store.markUsedFromReplyText('行了 别搞这套啦')).toContain('别搞这套啦');
    expect(store.list({ status: 'active' }).find((e) => e.phrase === '别搞这套啦')?.usedCount).toBe(1);

    // Advance 15 days: unused '太卷了吧' retires while used '别搞这套啦' survives
    now = new Date('2026-12-16T03:05:00.000Z');
    const c = store.consolidate({ maxActiveTotal: 90, perValenceQuota: 30 });
    expect(c.retired).toBeGreaterThanOrEqual(1);
    expect(store.list({ status: 'active' }).some((e) => e.phrase === '别搞这套啦')).toBe(true);
    expect(store.list({ status: 'retired' }).some((e) => e.phrase === '太卷了吧' && e.retiredReason === 'stale_unused')).toBe(true);
  });

  it('runs knowledge ingestion + pragmatic lexicon hook without failing when hook throws', async () => {
    const dir = tempDir('coo-idle-');
    const graph = new InterestGraphStore(join(dir, 'interest-graph.sqlite'));
    const filter = new ContentFilterEngine(dir, graph);
    const rssXml = `<?xml version="1.0"?><rss><channel><item>
      <title>人类日常吐槽观察</title>
      <link>https://example.com/post-1</link>
      <description>大家被反复改需求时常说「这也太离谱了」，懒得争论就会说「行吧算了」。</description>
    </item></channel></rss>`;
    graph.registerSource({
      sourceId: 'mock-rss',
      name: 'Mock Chinese RSS',
      tier: 'tier1_curated',
      sourceType: 'rss',
      endpoint: 'https://example.com/rss.xml',
      trustScore: 90,
    });

    let hookCalls = 0;
    const explorer = new IdleExplorer(graph, filter, {
      now: () => new Date(2026, 11, 5, 14, 0, 0),
      fetchImpl: (async () => new Response(rssXml, { status: 200 })) as unknown as typeof fetch,
      quarantinedReader: async () => ({
        decision: 'accept',
        scores: {
          value_score: 0.88,
          injection_risk: 0,
          toxicity_score: 0,
          slop_score: 0,
        },
        reject_reasons: [],
        extracted_card: {
          topic: '人类日常吐槽观察',
          category: 'meme',
          summary: '关于人类吐槽潜台词的观察笔记',
          is_ephemeral_meme: false,
          next_frontier_queries: [],
        },
      }),
      onLearnPragmaticLexicon: async () => {
        hookCalls += 1;
        throw new Error('simulated pragmatic extraction failure');
      },
    });

    const report = await explorer.runOnce({
      config: { ...IDLE_LEARNING_DEFAULTS, enabled: true, autonomousDiscoveryEnabled: false },
      desktop: { idleSeconds: 999, frontmostApp: 'Finder', frontmostWindowTitle: '' } as never,
      pomodoro: null,
    });
    expect(report.ran).toBe(true);
    expect(report.acceptedCount).toBe(1);
    expect(hookCalls).toBe(1);
    graph.close();
  });

  it('wires ContinuousGrowthEngine nightly sleep-compute lexicon consolidation before retrain and instant user ban', async () => {
    const dir = tempDir('coo-engine-');
    const engine = new ContinuousGrowthEngine({
      growthDir: dir,
      now: () => new Date('2026-12-05T03:30:00.000Z'),
    });

    engine.lexicon.ingestCandidates([
      makeCandidate({ phrase: '太敷衍了吧', valence: 'negative', register: 'blunt', score: 0.85 }),
    ]);

    const order: string[] = [];
    const origConsolidate = engine.lexicon.consolidate.bind(engine.lexicon);
    engine.lexicon.consolidate = (opts) => {
      order.push('lexicon');
      return origConsolidate(opts);
    };

    const sleepRes = await engine.runSleepCompute({
      triggerStyleRetrain: async () => {
        order.push('retrain');
        return true;
      },
    });
    expect(sleepRes.digest.lexicon).toBeDefined();
    expect(sleepRes.digest.lexicon!.promoted).toBeGreaterThanOrEqual(1);
    expect(order[0]).toBe('lexicon');

    // Instant retirement on USER_BAN_INTENT_RE
    const banOut = engine.inspectUserChatForSignals('别学这种太敷衍了吧', { surface: 'desktop' });
    expect(banOut.lexiconRetiredCount).toBeGreaterThanOrEqual(1);
    expect(engine.lexicon.list({ status: 'active' }).some((e) => e.phrase === '太敷衍了吧')).toBe(false);
    engine.close();
  });
});

describe('Phase 5: style hints & Stage-2 tone-softening drift guard', () => {
  it('injects anti-flattery & tri-valence living word cards into desktop and WeChat style hints', () => {
    const desktopHint = buildDesktopPetStyleHint();
    expect(desktopHint).toContain('反讨好');
    expect(desktopHint).toContain('正向自然词');
    expect(desktopHint).toContain('中性平淡词');
    expect(desktopHint).toContain('负向锋利词');

    const ownerHint = buildWeChatOwnerStyleHint();
    expect(ownerHint).toContain('中性平淡词');
    expect(ownerHint).toContain('负向锋利词');

    const socialPrompt = buildWeChatSocialSystemPrompt();
    expect(socialPrompt).toContain('反讨好');
    expect(socialPrompt).toContain('负向锋利词');
  });

  it('guards against tone_softening_drift without falsely rejecting faithful rewrites', () => {
    expect(WECHAT_STYLE_REWRITER_SYSTEM_PROMPT).toContain('严禁把负向或平淡原稿磨平改软');

    // Sharp negative softened into polite/sweet fluff -> rejected
    expect(hasToneSofteningDrift('烦不烦，少来这套，手拿开', '没关系啦，别生气嘛')).toBe(true);
    const badNeg = validateWeChatStyleRewrite('烦不烦，少来这套，手拿开', '没关系啦，别生气嘛');
    expect(badNeg.accepted).toBe(false);
    expect(badNeg.reason).toBe('tone_softening_drift');

    // Flat neutral softened into enthusiastic positive -> rejected
    expect(hasToneSofteningDrift('一般，没啥意思，拉倒吧', '太好了！真不错呀')).toBe(true);
    const badNeu = validateWeChatStyleRewrite('一般，没啥意思，拉倒吧', '太好了！真不错呀');
    expect(badNeu.accepted).toBe(false);
    expect(badNeu.reason).toBe('tone_softening_drift');

    // Faithful sharp rewrite -> accepted
    const goodNeg = validateWeChatStyleRewrite('烦不烦啊，少来这套，赶紧把手拿开。', '烦不烦\n少来这套 手拿开');
    expect(goodNeg.accepted).toBe(true);

    // Normal positive rewrite -> accepted
    const goodPos = validateWeChatStyleRewrite('这个新配色看起来挺舒服的，不错哦。', '这配色看着挺舒服');
    expect(goodPos.accepted).toBe(true);
  });
});
