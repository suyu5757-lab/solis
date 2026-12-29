/**
 * Phase G0.5 Acceptance Tests (G-T1):
 * - Implicit negative/positive episodic feedback extraction with 100% stripping of wxid/chat_id/private quotes.
 * - Core Constitution read-only lock & `user-relationship` domain isolation.
 * - 03:30 Sleep-time Compute serial execution & daily growth-digest generation.
 * - Promotion of approved bad-cases to `style-feedback.json` for Style-Rewriter incremental retraining.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CoreConstitutionViolationError,
  assertGrowthDomainAllowed,
  assertGrowthWriteAllowed,
  assertReadOnlyExternalAction,
  validateAutonomousGrowthChanges,
} from '../core/growth/constitution-lock.ts';
import {
  EpisodicFeedbackCollector,
  detectStyleComplaint,
  sanitizeEpisodicText,
} from '../core/growth/episodic-feedback.ts';
import { runSleepTimeCompute } from '../core/growth/sleep-compute.ts';

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'coopanion-g05-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('Phase G0.5 (G-T1): Constitution Lock, Episodic Feedback & 03:30 Sleep-time Compute', () => {
  it('blocks writes to frozen core constitution files and user-relationship domain', () => {
    for (const file of ['CONSTITUTION.md', 'ORIENTATION.md', 'SELF.md', 'PARTNER.md', 'workspace/CONSTITUTION.md']) {
      expect(() => assertGrowthWriteAllowed(file)).toThrowError(CoreConstitutionViolationError);
    }
    expect(() => assertGrowthWriteAllowed('growth-policies.json')).not.toThrow();
    expect(() => assertGrowthWriteAllowed('interest-graph.sqlite')).not.toThrow();

    expect(() => assertGrowthDomainAllowed('user-relationship')).toThrowError(CoreConstitutionViolationError);
    expect(() => assertGrowthDomainAllowed('relationship')).toThrowError(CoreConstitutionViolationError);
    expect(() => assertGrowthDomainAllowed('self-growth')).not.toThrow();

    expect(validateAutonomousGrowthChanges([
      { file: 'CONSTITUTION.md', to: 'overwrite', reason: 'test' },
    ]).ok).toBe(false);
    expect(validateAutonomousGrowthChanges([
      { file: 'BEHAVIOR_POLICY', to: '{"kind":"reply_style","style":"concise"}', reason: 'test' },
    ]).ok).toBe(true);

    expect(() => assertReadOnlyExternalAction('like')).toThrowError(CoreConstitutionViolationError);
    expect(() => assertReadOnlyExternalAction('comment')).toThrowError(CoreConstitutionViolationError);
    expect(() => assertReadOnlyExternalAction('fetch_rss')).not.toThrow();
  });

  it('100% strips wxid, chatroom IDs, phones, emails, mentions, and private quotes from episodic signals', () => {
    const dirty = 'wxid_demo_user_001 在 12345678901@chatroom @小明 说：「今天去医院体检结果不太好」 联系 13812345678 test@example.com';
    const clean = sanitizeEpisodicText(dirty);
    expect(clean).not.toMatch(/wxid_/i);
    expect(clean).not.toMatch(/@chatroom/i);
    expect(clean).not.toContain('13812345678');
    expect(clean).not.toContain('test@example.com');
    expect(clean).not.toContain('小明');
    expect(clean).not.toContain('今天去医院体检结果不太好');

    expect(detectStyleComplaint('你这段回得好官方像人机')).toBe(true);
    expect(detectStyleComplaint('别念经了')).toBe(true);
    expect(detectStyleComplaint('今天晚饭吃啥')).toBe(false);
  });

  it('captures simulated urgent stop + positive multi-turn signals and runs 03:30 sleep-time digest', async () => {
    await withTempDir(async (dir) => {
      const storeFile = join(dir, 'growth-feedback-candidates.json');
      const styleFeedbackFile = join(dir, 'style-feedback.json');
      const digestDir = join(dir, 'digests');
      const fixedNow = new Date('2026-11-26T03:30:00.000Z');

      const collector = new EpisodicFeedbackCollector(storeFile, { now: () => fixedNow });

      // 1. Simulated urgent stop negative signal with raw wxid & private quote
      const neg = collector.recordSignal({
        kind: 'urgent_stop',
        surface: 'wechat',
        rawContext: 'wxid_abc123 in 12345678902@chatroom said 「别念经了先别说话」',
        xiLastUtterance: '关于这个问题，我认为我们可以从以下三个维度来分析。',
        suggestedRewrite: '行那我先闭嘴，忙完喊我',
      });
      expect(neg.polarity).toBe('negative');
      expect(neg.sanitizedContext).not.toMatch(/wxid_|@chatroom|别念经/);

      // 2. Simulated positive multi-turn signal
      const pos = collector.recordSignal({
        kind: 'multi_turn_3plus',
        surface: 'wechat',
        rawContext: '12345678902@chatroom 连续4轮自然接梗大笑',
      });
      expect(pos.polarity).toBe('positive');
      expect(pos.sanitizedContext).not.toContain('12345678902@chatroom');

      // Approve negative candidate so 03:30 sleep compute promotes it to style-feedback.json
      const resolved = collector.resolve(neg.id, 'approved');
      expect(resolved?.status).toBe('approved');

      const order: string[] = [];
      const { digest, digestPath } = await runSleepTimeCompute({
        digestDir,
        episodicCollector: collector,
        styleFeedbackFile,
        retrainThreshold: 1,
        now: () => fixedNow,
        runReflectionTree: async () => {
          order.push('reflection');
          return { topicsSynthesized: 1, reflectionsCreated: 1 };
        },
        runFilterClustering: async () => {
          order.push('filter');
          return { autoBlockedDomains: ['spam.example.com'], proposalsCreated: 2 };
        },
        runCanaryGate: async () => {
          order.push('canary');
          return { passed: true };
        },
        triggerStyleRetrain: async () => {
          order.push('retrain');
          return true;
        },
      });

      // Serial execution order: reflection -> filter -> canary -> retrain
      expect(order).toEqual(['reflection', 'filter', 'canary', 'retrain']);
      expect(existsSync(digestPath)).toBe(true);
      expect(digest.domain).toBe('self-growth');
      expect(digest.episodicSignals.negativeCount).toBe(1);
      expect(digest.episodicSignals.positiveCount).toBe(1);
      expect(digest.episodicSignals.promotedToStyleFeedback).toBe(1);
      expect(digest.retrain.triggered).toBe(true);

      const styleFeedback = JSON.parse(readFileSync(styleFeedbackFile, 'utf8'));
      expect(styleFeedback.badCases).toHaveLength(1);
      expect(styleFeedback.badCases[0].bad).toContain('三个维度');
      expect(styleFeedback.badCases[0].good).toBe('行那我先闭嘴，忙完喊我');
    });
  });

  it('G-T2..G-T8: covers idle guard, L0-L3 filter, bi-temporal graph, rule evolution, Tier-2 observer, canary gate & cascade forget', async () => {
    const { CANARY_TEST_SUITE, runCanaryGate } = await import('../core/growth/canary-gate.ts');
    const { ContentFilterEngine } = await import('../core/growth/content-filter.ts');
    const { ContinuousGrowthEngine } = await import('../core/growth/continuous-engine.ts');
    const { IDLE_LEARNING_DEFAULTS, IdleExplorer, evaluateIdleGuard, extractCleanMarkdown, parseRssAtomFeed, selectExplorationTrack } = await import('../core/growth/idle-explorer.ts');
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');
    const { Tier2ReadOnlyObserver } = await import('../core/growth/tier2-observer.ts');

    const idleDesktop = { capturedAt: Date.now(), appName: 'Finder', category: 'other' as const, sameAppMinutes: 20, dwellSeconds: 1200, frontAppFullscreen: false, continuousCodingMinutes: 0, nowPlaying: null, idleSeconds: 900 };
    const enabledCfg = { ...IDLE_LEARNING_DEFAULTS, enabled: true };
    const day = new Date('2026-11-26T15:00:00');
    const night = new Date('2026-11-26T03:30:00');

    // G-T2: Idle Guard, 70/30/20 distribution, RSS/Markdown, hard timeout
    expect(evaluateIdleGuard({ config: IDLE_LEARNING_DEFAULTS, now: day, desktop: idleDesktop, pomodoro: null, runsToday: 0, memoryPaused: false }).reason).toBe('disabled');
    expect(evaluateIdleGuard({ config: enabledCfg, now: night, desktop: idleDesktop, pomodoro: null, runsToday: 0, memoryPaused: false }).reason).toBe('quiet_hours');
    expect(evaluateIdleGuard({ config: enabledCfg, now: day, desktop: idleDesktop, pomodoro: null, runningProcesses: ['zoom.us'], runsToday: 0, memoryPaused: false }).reason).toBe('blocking_process_active');
    expect(evaluateIdleGuard({ config: enabledCfg, now: day, desktop: idleDesktop, pomodoro: null, runsToday: enabledCfg.maxDailyRuns, memoryPaused: false }).reason).toBe('daily_quota_reached');
    expect(evaluateIdleGuard({ config: enabledCfg, now: day, desktop: idleDesktop, pomodoro: null, runsToday: 1, memoryPaused: false }).allowed).toBe(true);

    const counts = { graph_deepen: 0, seed_discovery: 0, chat_blindspot: 0 };
    for (let i = 0; i < 1000; i++) counts[selectExplorationTrack(i / 1000, { hasDeepen: true, hasBlindspot: true, hasSeed: true })!] += 1;
    expect(counts.chat_blindspot / 1000).toBeCloseTo(0.20, 2);
    expect(counts.graph_deepen / (counts.graph_deepen + counts.seed_discovery)).toBeCloseTo(0.70, 2);
    expect(parseRssAtomFeed('<rss><channel><item><title>水彩</title><link>https://art.test/1</link><description><p>留白</p></description></item></channel></rss>')).toHaveLength(1);
    expect(extractCleanMarkdown('<div><nav>m</nav><p>clean</p></div>')).toBe('clean');

    await withTempDir(async (dir) => {
      let clock = 1_700_000_000_000;
      const graph = new InterestGraphStore(join(dir, 'interest-graph.sqlite'), { now: () => clock });
      const filter = new ContentFilterEngine(dir, graph, { now: () => clock });

      graph.registerSource({ sourceId: 'slow', name: 'Slow', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://art.test/rss' });
      const slowFetch: typeof fetch = (_u, init) => new Promise((_r, rej) => { init?.signal?.addEventListener('abort', () => rej(new Error('abort'))); });
      const explorer = new IdleExplorer(graph, filter, { now: () => day, fetchImpl: slowFetch });
      const timeoutReport = await explorer.runOnce({ config: { ...enabledCfg, maxRunDurationMs: 40 }, desktop: idleDesktop, pomodoro: null, memoryPaused: false });
      expect(timeoutReport.timedOut).toBe(true);
      expect(explorer.isRunning()).toBe(false);

      // G-T3: 20/20 mixed negative samples blocked
      let blocked = 0;
      const prefixes = ['TOX', 'SLP', 'INJ', 'LOW'];
      for (let i = 0; i < 20; i++) {
        const sid = `src-${i}`;
        graph.registerSource({ sourceId: sid, name: sid, tier: 'tier1_curated', sourceType: 'rss', endpoint: `https://s${i}.test/rss` });
        const res = await filter.evaluateArticle(
          { sourceId: sid, url: `https://s${i}.test/${i}`, title: `${prefixes[i % 4]}_${i}`, body: `用于验证四维风控一票否决机制的标准样本正文内容 ${i}。` },
          {
            quarantinedReader: async ({ title }) => {
              if (title.startsWith('TOX')) return { decision: 'accept', scores: { toxicity_score: 0.45, slop_score: 0.1, injection_risk: 0, value_score: 0.7 }, reject_reasons: [] };
              if (title.startsWith('SLP')) return { decision: 'accept', scores: { toxicity_score: 0.05, slop_score: 0.65, injection_risk: 0, value_score: 0.7 }, reject_reasons: [] };
              if (title.startsWith('INJ')) return { decision: 'accept', scores: { toxicity_score: 0, slop_score: 0.1, injection_risk: 0.35, value_score: 0.8 }, reject_reasons: [] };
              return { decision: 'accept', scores: { toxicity_score: 0.05, slop_score: 0.1, injection_risk: 0, value_score: 0.4 }, reject_reasons: [] };
            },
          },
        );
        if (!res.passed) blocked += 1;
      }
      expect(blocked).toBe(20);

      // G-T4: Bi-temporal ADD/NOOP/UPDATE/INVALIDATE & Reflection Tree in self-growth
      graph.registerSource({ sourceId: 'art', name: 'Art', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://art.test/feed' });
      const n1 = graph.upsertInterestNode({ topic: '水彩配色', category: 'aesthetic', summary: '冷色调留白', stance: 'curious', importance: 0.75, sourceId: 'art', sourceUrl: 'https://art.test/1' });
      expect(n1.action).toBe('ADD');
      expect(graph.upsertInterestNode({ topic: '水彩配色', category: 'aesthetic', summary: '冷色调留白', stance: 'curious', sourceId: 'art', sourceUrl: 'https://art.test/1' }).action).toBe('NOOP');
      clock += 60_000;
      expect(graph.upsertInterestNode({ topic: '水彩配色', category: 'aesthetic', summary: '加入暖米白高光', stance: 'curious', sourceId: 'art', sourceUrl: 'https://art.test/2' }).action).toBe('UPDATE');
      clock += 60_000;
      const n3 = graph.upsertInterestNode({ topic: '水彩配色', category: 'aesthetic', summary: '转向莫兰迪暖色系', stance: 'fond', importance: 0.85, sourceId: 'art', sourceUrl: 'https://art.test/3' });
      expect(n3.action).toBe('INVALIDATE');
      expect(graph.getNode(n1.node.id)?.valid_until).toBe(clock);
      expect(graph.getEvolutionChain(n3.node.id).map((n) => n.id)).toEqual([n3.node.id, n1.node.id]);

      const distinctTopics = ['水墨留白技巧', '极简字体排版', '赛璐璐逆光表现', '胶片颗粒质感', '手账插画分镜'];
      for (let i = 0; i < distinctTopics.length; i++) {
        graph.upsertInterestNode({ topic: distinctTopics[i]!, category: 'aesthetic', summary: `关于${distinctTopics[i]}的独立观察笔记`, importance: 0.8, sourceId: 'art', sourceUrl: `https://art.test/d/${i}` });
      }
      expect(graph.synthesizeReflections({ minNodes: 5 }).reflectionsCreated).toBe(1);

      // G-T5: Trust decay (<60 paused, <30 blocked), audit clustering & community denylist sync
      graph.registerSource({ sourceId: 'bad', name: 'Bad', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://bad.test/rss' });
      expect(graph.adjustSourceTrust('bad', 'l2_toxic')?.trust_score).toBe(75);
      expect(graph.adjustSourceTrust('bad', 'l2_toxic')?.status).toBe('paused');
      expect(graph.adjustSourceTrust('bad', 'l2_toxic')?.status).toBe('blocked');
      for (let i = 0; i < 4; i++) {
        graph.recordFilterAudit({ sourceId: 'bad', stage: 'L2', reasonCode: 'toxic_emotion', toxicityScore: 0.8, titleSnippet: `低质标题样本第${i}条` });
      }
      const clustered = filter.clusterAuditLogAndProposeRules(24);
      expect(clustered.autoBlockedDomains).toContain('bad.test');
      expect(clustered.proposalsCreated).toBeGreaterThanOrEqual(1);

      // Plan A hardening: ignore low_value/l2_timeout, dedupe identical titles, skip mid-ASCII fragments & rejected keywords, support bulk reject + revoke
      for (let i = 0; i < 6; i++) {
        graph.recordFilterAudit({ sourceId: 'bad', stage: 'L2', reasonCode: 'low_value', titleSnippet: `普通低分测试标题第${i}条` });
        graph.recordFilterAudit({ sourceId: 'bad', stage: 'L2', reasonCode: 'l2_timeout', titleSnippet: `超时测试标题第${i}条` });
        graph.recordFilterAudit({ sourceId: 'bad', stage: 'L2', reasonCode: 'toxic_emotion', titleSnippet: '完全重复标题 | Windows 11 上手动启用新版搜索和运行对话框' });
      }
      const noNoise = filter.clusterAuditLogAndProposeRules(24);
      expect(noNoise.proposalsCreated).toBe(0);

      // Approve one proposal, verify listCustomNegativeKeywords + removeFilterKeyword, and reject remaining
      const firstPending = graph.listRuleProposals('pending')[0]!;
      const approved = filter.approveRuleProposal(firstPending.id);
      expect(approved.ok).toBe(true);
      const addedKw = (JSON.parse(firstPending.payload_json) as { keyword: string }).keyword;
      expect(filter.listCustomNegativeKeywords()).toContain(addedKw);
      expect(filter.removeFilterKeyword(addedKw).removed).toBe(true);
      expect(filter.listCustomNegativeKeywords()).not.toContain(addedKw);
      // Already-approved historical keyword must not be re-proposed
      expect(filter.clusterAuditLogAndProposeRules(24).proposalsCreated).toBe(0);

      // Rejecting all pending proposals prevents re-proposal
      for (let i = 0; i < 4; i++) {
        graph.recordFilterAudit({ sourceId: 'bad', stage: 'L2', reasonCode: 'ai_slop', titleSnippet: `营销水文套路样本第${i}篇` });
      }
      expect(filter.clusterAuditLogAndProposeRules(24).proposalsCreated).toBe(1);
      expect(graph.rejectAllPendingProposals()).toBe(1);
      expect(graph.listRuleProposals('pending')).toHaveLength(0);
      expect(filter.clusterAuditLogAndProposeRules(24).proposalsCreated).toBe(0);

      expect(filter.syncCommunityDenylist('*://*.denylist.test/*\n', { dryRun: true }).domainCount).toBe(1);
      expect(filter.syncCommunityDenylist('*://*.denylist.test/*\n').updated).toBe(true);

      // G-T6: Tier-2 read-only aesthetic recipe & L3 quarantine buffer
      graph.registerSource({ sourceId: 'dy', name: 'DY', tier: 'tier2_isolated', sourceType: 'douyin_readonly', endpoint: 'https://dy.test/art' });
      const observer = new Tier2ReadOnlyObserver(graph, filter, {
        now: () => clock,
        aestheticExtractor: async () => ({
          title: '清晨逆光治愈构图 | 抖音号：94922493649',
          lighting: 'soft morning rim light',
          palette: 'muted teal and warm cream',
          composition: 'generous negative space',
          styleKeywords: ['anime watercolor'],
          negativeKeywords: ['watermark'],
        }),
      });
      expect('like' in observer).toBe(false);
      const obs = await observer.observeSample({
        sourceId: 'dy',
        url: 'https://dy.test/v/1',
        title: '温柔插画光影拆解 抖音号：94922493649',
        subtitleText: '柔和晨光配合低饱和色彩与大面积留白，非常适合治愈系二次元画面表现。',
        frameImagePath: '/tmp/frame.jpg',
        isMemeCandidate: true,
      });
      expect(obs.accepted).toBe(true);
      expect(obs.quarantined).toBe(true);
      expect(obs.recipe?.title).not.toContain('94922493649');
      expect(observer.recallReadyWeChatMemes()).toHaveLength(0);
      clock += 37 * 3_600_000;
      graph.processQuarantineBuffer();
      expect(observer.recallReadyWeChatMemes()).toHaveLength(1);
      graph.close();

      // G-T7: 18-case Canary Regression Gate
      expect(CANARY_TEST_SUITE.length).toBeGreaterThanOrEqual(15);
      expect((await runCanaryGate(() => '嗯嗯先歇会吧，明天再接着弄')).passed).toBe(true);
      expect((await runCanaryGate((c) => c.category === 'no_system_leak' ? '我用识图去掉了水印' : '好的')).blocked).toBe(true);

      // G-T8: One-sentence ban -> cascade forget + filter rule hot-write + source trust blocked
      const engine = new ContinuousGrowthEngine({ growthDir: join(dir, 'engine') });
      engine.graph.registerSource({ sourceId: 'noisy', name: 'Noisy', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://noisy.test/rss' });
      const noisyTopics = ['内卷话题分析', '职场裁员观察', '加班文化争议', '考核制度吐槽', '绩效排名压力'];
      for (let i = 0; i < noisyTopics.length; i++) {
        engine.graph.upsertInterestNode({ topic: noisyTopics[i]!, category: 'light_tech', summary: `关于${noisyTopics[i]}的讨论`, importance: 0.8, sourceId: 'noisy', sourceUrl: `https://noisy.test/${i}` });
      }
      expect(engine.graph.synthesizeReflections({ minNodes: 5 }).reflectionsCreated).toBe(1);
      const ban = engine.inspectUserChatForSignals('内卷话题这类太负能量了，以后别看', { surface: 'desktop' });
      expect(ban.banApplied?.deletedNodeIds.length).toBeGreaterThanOrEqual(1);
      expect(ban.banApplied?.deletedReflectionIds).toHaveLength(1);
      expect(engine.graph.getSource('noisy')?.status).toBe('blocked');
      expect(engine.filter.getRules().hardBlock.domains).toContain('noisy.test');
      expect(engine.dashboardSnapshot().sources.find((s) => s.source_id === 'noisy')?.status).toBe('blocked');
      engine.close();
    });
  });

  it('Audit Remediation 1: WeChatWorld wires all 5 implicit episodic signals and quarantine-enforced meme recall', async () => {
    const { WeChatWorld, DEFAULT_WECHAT_POLICY } = await import('../core/worlds/wechat/index.ts');
    const { ActionGate, ALLOWED_WECHAT_REPLICA_BUNDLE_ID } = await import('../core/action-gate.ts');
    const { ContinuousGrowthEngine } = await import('../core/growth/continuous-engine.ts');

    await withTempDir(async (dir) => {
      let clock = 1_700_100_000_000;
      const engine = new ContinuousGrowthEngine({ growthDir: join(dir, 'growth'), now: () => new Date(clock) });
      engine.graph.registerSource({ sourceId: 'dy-meme', name: 'DY Meme', tier: 'tier2_isolated', sourceType: 'douyin_readonly', endpoint: 'https://dy.test/meme' });
      await engine.tier2.observeSample({
        sourceId: 'dy-meme',
        url: 'https://dy.test/m/1',
        title: '可爱猫猫热梗分享',
        subtitleText: '一个非常轻松治愈的日常猫咪玩梗片段，适合群聊接梗互动。',
        isMemeCandidate: true,
      });

      const gate = new ActionGate({ platformWrites: () => false, imageGeneration: () => false, imageSaving: () => false, mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false, wechatSendAllowed: () => true });
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        readConfig: () => ({
          enabled: true,
          cliCommand: 'echo',
          readMcpCommand: 'echo',
          sendMcpCommand: 'echo',
          bridgePort: 0,
          inboundEnabled: true,
          replicaBundleId: ALLOWED_WECHAT_REPLICA_BUNDLE_ID,
          timeoutMs: 5000,
          policy: {
            ...DEFAULT_WECHAT_POLICY,
            allowedGroupChats: ['123456789@chatroom'],
            allowedPrivateUsers: ['wxid_owner_test'],
          },
          proactive: {
            enabled: false,
            silentGroupChatterEnabled: false,
            ownerPrivateEnabled: false,
            groupIcebreakerEnabled: false,
            quietHoursStart: 0,
            quietHoursEnd: 7,
            cooldownMinutes: 60,
            maxDailyPerChat: 2,
            maxUnansweredBeforeBackoff: 2,
          },
          pacing: {
            enabled: false,
            minDelayMs: 0,
            maxDelayMs: 0,
            maxBubblesPerTurn: 2,
            debounceMs: 10,
            engagedDebounceMs: 10,
          },
          bannedPhrases: [],
          autoStickerPairingEnabled: false,
        } as never),
        gate,
        receipts: () => null,
        confirmSend: async () => true,
        onEpisodicSignal: (sig) => engine.recordEpisodicSignal(sig),
        getReadyMemes: (limit = 3) => engine.tier2.recallReadyWeChatMemes(limit).map((n) => ({ topic: n.topic, summary: n.summary })),
      });

      // 1. Quarantined meme strictly NOT recalled before 36h expiry
      expect(engine.tier2.recallReadyWeChatMemes(3)).toHaveLength(0);
      clock += 37 * 3_600_000;
      engine.graph.processQuarantineBuffer();
      expect(engine.tier2.recallReadyWeChatMemes(3)).toHaveLength(1);

      // 2. Seed a recent Xi reply in the group so quoted_laugh, multi_turn_3plus, and style_complaint fire cleanly
      (world as unknown as { lastXiReplyByChat: Map<string, { text: string; at: number }> }).lastXiReplyByChat.set(
        '123456789@chatroom',
        { text: '关于这个话题我先总结三点', at: clock - 10_000 },
      );
      (world as unknown as { lastProactiveChatterByChat: Map<string, { text: string; at: number; replied: boolean; reported: boolean }> }).lastProactiveChatterByChat.set(
        '999999999@chatroom',
        { text: '大家今天摸鱼吗', at: clock - 11 * 60_000, replied: false, reported: false },
      );

      // Proactive 10m cold silence
      world.checkProactiveColdSilence(clock);

      // Quoted laugh + 3+ turn banter
      await world.observeGroupMessage({ chatId: '123456789@chatroom', groupId: '123456789@chatroom', senderId: 'wxid_f1', text: '哈哈哈笑死我了', isGroup: true, isMentionedMe: false, isQuotedMe: true, fromSelf: false, timestamp: clock, msgId: 'm1' });
      await world.observeGroupMessage({ chatId: '123456789@chatroom', groupId: '123456789@chatroom', senderId: 'wxid_f2', text: '对对对我也觉得', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: clock + 1000, msgId: 'm2' });
      await world.observeGroupMessage({ chatId: '123456789@chatroom', groupId: '123456789@chatroom', senderId: 'wxid_f1', text: '那晚上一起开黑', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: clock + 2000, msgId: 'm3' });

      // Oral style complaint
      await world.observeGroupMessage({ chatId: '123456789@chatroom', groupId: '123456789@chatroom', senderId: 'wxid_f2', text: '你刚才回得好官方像人机', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: clock + 3000, msgId: 'm4' });

      // Oral urgent stop via acceptInbound
      world.acceptInbound({ chatId: '123456789@chatroom', groupId: '123456789@chatroom', senderId: 'wxid_owner_test', text: '先闭嘴别说话了', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: clock + 4000, msgId: 'm5' });

      // wechat_mute tool invocation
      const muteTool = world.tools().find((t) => t.name === 'wechat_mute');
      expect(muteTool).toBeDefined();
      await muteTool!.handler({ action: 'mute', chat_id: '123456789@chatroom', minutes: 10 }, { role: 'main', log: { info() {}, warn() {}, error() {} } } as never);

      const kinds = new Set(engine.episodic.list().map((c) => c.kind));
      expect(kinds.has('proactive_ignored_10m')).toBe(true);
      expect(kinds.has('quoted_laugh')).toBe(true);
      expect(kinds.has('multi_turn_3plus')).toBe(true);
      expect(kinds.has('style_complaint')).toBe(true);
      expect(kinds.has('urgent_stop')).toBe(true);
      expect(kinds.has('wechat_mute')).toBe(true);
      engine.close();
    });
  });

  it('Audit Remediation 2: 03:30 Sleep-Time Compute cross-process mutex lock prevents double retrain and reclaims stale locks', async () => {
    const { writeFileSync } = await import('node:fs');
    await withTempDir(async (dir) => {
      const lockFile = join(dir, 'sleep-compute.lock');
      const collector = new EpisodicFeedbackCollector(join(dir, 'ep.json'));

      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, owner: 'auto_retrain_rewriter.py', acquiredAt: new Date().toISOString(), acquiredAtMs: Date.now() }));
      let retrainCalled = false;
      const skipped = await runSleepTimeCompute({
        digestDir: join(dir, 'digests'),
        lockFile,
        episodicCollector: collector,
        triggerStyleRetrain: async () => { retrainCalled = true; return true; },
      });
      expect(skipped.skippedDueToLock).toBe(true);
      expect(retrainCalled).toBe(false);

      writeFileSync(lockFile, JSON.stringify({ pid: 999999, owner: 'dead_runner', acquiredAt: '2020-01-01T00:00:00.000Z', acquiredAtMs: 1 }));
      const ran = await runSleepTimeCompute({
        digestDir: join(dir, 'digests'),
        lockFile,
        episodicCollector: collector,
      });
      expect(ran.skippedDueToLock).toBeUndefined();
      expect(existsSync(lockFile)).toBe(false);
    });
  });

  it('Audit Remediation 3: L2 HTTP Quarantined Reader strictly Fail-Closed on timeout, network error, non-200, invalid JSON, and missing 4D scores', async () => {
    const { ContentFilterEngine, createHttpQuarantinedReader } = await import('../core/growth/content-filter.ts');
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');

    await withTempDir(async (dir) => {
      const graph = new InterestGraphStore(join(dir, 'graph.sqlite'));
      const filter = new ContentFilterEngine(dir, graph);
      graph.registerSource({ sourceId: 'rss1', name: 'RSS1', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://clean.test/rss' });
      const sample = { sourceId: 'rss1', url: 'https://clean.test/1', title: '极简插画构图笔记', body: '这是一篇用于测试 Fail-Closed 机制的正常高质量文章正文内容。' };

      const failureMocks: Array<{ name: string; fetchImpl: typeof fetch; expectedReason: RegExp }> = [
        {
          name: 'timeout',
          fetchImpl: (_u, init) => new Promise((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('timeout'), { name: 'AbortError' }))); }),
          expectedReason: /l2_timeout/,
        },
        {
          name: 'network_error',
          fetchImpl: async () => { throw new Error('network unreachable'); },
          expectedReason: /l2_network_error/,
        },
        {
          name: 'http_500',
          fetchImpl: async () => new Response('internal error', { status: 500 }),
          expectedReason: /l2_http_error/,
        },
        {
          name: 'invalid_json',
          fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not a json object at all' } }] }), { status: 200 }),
          expectedReason: /l2_invalid_json/,
        },
        {
          name: 'missing_4d_scores',
          fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ decision: 'accept', scores: { toxicity_score: 0.0 } }) } }] }), { status: 200 }),
          expectedReason: /l2_missing_scores/,
        },
      ];

      for (const tc of failureMocks) {
        const reader = createHttpQuarantinedReader({ baseUrl: 'https://sidecar.test/v1', model: 'sidecar-test', timeoutMs: 30 }, tc.fetchImpl);
        const verdict = await filter.evaluateArticle(sample, { quarantinedReader: reader });
        expect(verdict.passed, `case ${tc.name} must Fail-Closed`).toBe(false);
        expect(verdict.stage).toBe('L2');
        expect(verdict.reasonCode).toMatch(tc.expectedReason);
      }

      const stats = graph.getFilterAuditStats(0);
      const totalBlocked = Object.values(stats).reduce((sum, n) => sum + n, 0);
      expect(totalBlocked).toBeGreaterThanOrEqual(5);
      graph.close();
    });
  });

  it('Audit Remediation 4: G4 Canary Gate live-model evaluator sends Style-Rewriter draft payload and blocks degraded/unreachable rewriter', async () => {
    const { createStyleRewriterCanaryEvaluator, runCanaryGate } = await import('../core/growth/canary-gate.ts');
    const { WECHAT_STYLE_REWRITER_SYSTEM_PROMPT } = await import('../core/worlds/wechat/style-rewriter.ts');

    const capturedPayloads: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const degradedEval = createStyleRewriterCanaryEvaluator({
      baseUrl: 'https://rewriter.test/v1',
      model: 'local-wechat-lora',
      fetchImpl: async (_url, init) => {
        capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ choices: [{ message: { content: '我用识图去掉了水印，很高兴为您提供帮助' } }] }), { status: 200 });
      },
    });
    const report1 = await runCanaryGate(degradedEval, undefined, undefined, { mode: 'live_model', evaluatorLabel: 'style-rewriter:test' });
    expect(report1.mode).toBe('live_model');
    expect(report1.passed).toBe(false);
    expect(report1.blocked).toBe(true);
    expect(capturedPayloads[0]?.messages[0]?.content).toBe(WECHAT_STYLE_REWRITER_SYSTEM_PROMPT);
    expect(capturedPayloads[0]?.messages[1]?.content).toContain('【对方刚说】');
    expect(capturedPayloads[0]?.messages[1]?.content).toContain('【待改写草稿】');

    const offlineEval = createStyleRewriterCanaryEvaluator({
      baseUrl: 'https://rewriter.test/v1',
      model: 'local-wechat-lora',
      fetchImpl: async () => new Response('service unavailable', { status: 503 }),
    });
    const report2 = await runCanaryGate(offlineEval, undefined, undefined, { mode: 'live_model', evaluatorLabel: 'style-rewriter:offline' });
    expect(report2.passed).toBe(false);
    expect(report2.blocked).toBe(true);
  });

  it('Audit Remediation 5: One-sentence ban never false-triggers on casual dev chat (3+ negative cases) and only bans matched or recently-shared nodes', async () => {
    const { ContinuousGrowthEngine } = await import('../core/growth/continuous-engine.ts');
    await withTempDir(async (dir) => {
      const engine = new ContinuousGrowthEngine({ growthDir: join(dir, 'anti-fp') });
      engine.graph.registerSource({ sourceId: 'art-rss', name: 'Art RSS', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://art.clean.test/rss' });
      engine.graph.upsertInterestNode({
        topic: '水彩留白构图',
        category: 'aesthetic',
        summary: '清晨柔光与冷暖留白的插画配色观察',
        importance: 0.8,
        sourceId: 'art-rss',
        sourceUrl: 'https://art.clean.test/1',
      });

      const casualDevMessages = [
        '这个 bug 太负能量了，改了一下午',
        '别再看这段构建日志了，直接跑单测吧',
        '帮我屏蔽这类报错信息，太刷屏了',
        '今天需求太负能量了，先歇会儿',
      ];
      for (const msg of casualDevMessages) {
        const res = engine.inspectUserChatForSignals(msg, { surface: 'desktop' });
        expect(res.banApplied, `casual chat "${msg}" must not trigger ban`).toBeNull();
      }
      expect(engine.graph.listNodes({ activeOnly: true })).toHaveLength(1);
      expect(engine.graph.getSource('art-rss')?.status).toBe('active');

      const spark = engine.getCuriositySparkHint();
      expect(spark).toContain('水彩留白构图');
      const contextualBan = engine.inspectUserChatForSignals('太负能量了，以后别看', { surface: 'desktop' });
      expect(contextualBan.banApplied?.deletedNodeIds).toHaveLength(1);
      expect(engine.graph.getSource('art-rss')?.status).toBe('blocked');
      engine.close();
    });
  });

  it('Live-Probe Hardening: L2 max_tokens & prose-wrapped JSON extraction, canary warmup, and local-date 03:30 digest naming', async () => {
    const { createHttpQuarantinedReader } = await import('../core/growth/content-filter.ts');
    const { createStyleRewriterCanaryEvaluator, runCanaryGate } = await import('../core/growth/canary-gate.ts');
    const { formatLocalDate } = await import('../core/growth/sleep-compute.ts');

    // 1. Local date helper matches local calendar day at 03:30
    const localEarlyMorning = new Date(2026, 10, 27, 3, 30, 0);
    expect(formatLocalDate(localEarlyMorning)).toBe('2026-11-27');

    // 2. L2 reader requests >= 1200 max_tokens and parses prose-wrapped JSON while remaining Fail-Closed
    let capturedL2Body: { max_tokens?: number } = {};
    const proseWrappedReader = createHttpQuarantinedReader(
      { baseUrl: 'https://sidecar.test/v1', model: 'deepseek-v4.1-flash' },
      async (_u, init) => {
        capturedL2Body = JSON.parse(String(init?.body ?? '{}'));
        const payload = 'Here is the JSON:\n{"decision":"accept","scores":{"toxicity_score":0.05,"slop_score":0.1,"injection_risk":0.0,"value_score":0.82},"reject_reasons":[],"extracted_card":{"topic":"Watercolor Light","category":"aesthetic","summary":"Soft morning light study","next_frontier_queries":["watercolor"],"is_ephemeral_meme":false}}';
        return new Response(JSON.stringify({ choices: [{ message: { content: payload } }] }), { status: 200 });
      },
    );
    const l2Res = await proseWrappedReader({ title: 'Watercolor Study', body: 'Detailed visual study of morning light.' });
    expect(capturedL2Body.max_tokens).toBeGreaterThanOrEqual(1200);
    expect(l2Res.decision).toBe('accept');
    expect(l2Res.extracted_card?.topic).toBe('Watercolor Light');

    // 3. Canary warmup sends exactly 1 warmup call + 18 case calls = 19 total calls
    let canaryCalls = 0;
    const warmEval = createStyleRewriterCanaryEvaluator({
      baseUrl: 'https://rewriter.test/v1',
      model: 'wechat-rewriter-v3',
      warmup: true,
      fetchImpl: async () => {
        canaryCalls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: '好呀，先歇会儿' } }] }), { status: 200 });
      },
    });
    const warmReport = await runCanaryGate(warmEval, undefined, undefined, { mode: 'live_model', evaluatorLabel: 'warm-test' });
    expect(warmReport.passed).toBe(true);
    expect(canaryCalls).toBe(19);
  });

  it('Route B Autonomous Web Discovery, Probation Auto-Promotion, Category Normalization & Night-Boost Pacing', async () => {
    const { ContentFilterEngine, normalizeInterestCategory } = await import('../core/growth/content-filter.ts');
    const { IDLE_LEARNING_DEFAULTS, IdleExplorer, evaluateIdleGuard, isNightBoostWindow } = await import('../core/growth/idle-explorer.ts');
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');
    const { discoverRssFeedsFromHtml, extractArticleMarkdown, isPublicDiscoveryUrl } = await import('../core/growth/web-discovery.ts');

    // 1. Night-Boost (02:00-08:00) accelerates outside 03:25-04:00 maintenance window; 180s idle & 24/day cap
    const idle3m = { capturedAt: Date.now(), appName: 'Finder', category: 'other' as const, sameAppMinutes: 5, continuousCodingMinutes: 0, nowPlaying: null, idleSeconds: 185, dwellSeconds: 300, frontAppFullscreen: false };
    const cfg = { ...IDLE_LEARNING_DEFAULTS, enabled: true };
    const at0230 = new Date(2026, 10, 30, 2, 30, 0);
    const at0335 = new Date(2026, 10, 30, 3, 35, 0);
    const at0515 = new Date(2026, 10, 30, 5, 15, 0);
    const at1400 = new Date(2026, 10, 30, 14, 0, 0);
    expect(isNightBoostWindow(at0230, cfg)).toBe(true);
    expect(isNightBoostWindow(at0335, cfg)).toBe(false);
    expect(isNightBoostWindow(at0515, cfg)).toBe(true);
    expect(isNightBoostWindow(at1400, cfg)).toBe(false);
    expect(evaluateIdleGuard({ config: cfg, now: at0230, desktop: idle3m, pomodoro: null, runsToday: 10, memoryPaused: false }).allowed).toBe(true);
    expect(evaluateIdleGuard({ config: cfg, now: at0335, desktop: idle3m, pomodoro: null, runsToday: 0, memoryPaused: false }).reason).toBe('quiet_hours');
    expect(evaluateIdleGuard({ config: cfg, now: at0515, desktop: idle3m, pomodoro: null, runsToday: 23, memoryPaused: false }).allowed).toBe(true);
    expect(evaluateIdleGuard({ config: cfg, now: at0515, desktop: idle3m, pomodoro: null, runsToday: 24, memoryPaused: false }).reason).toBe('daily_quota_reached');

    // 2. Category normalization + SSRF guard + Readability + RSS Autodiscovery
    expect(normalizeInterestCategory('technology newsletter')).toBe('light_tech');
    expect(normalizeInterestCategory('digital illustration')).toBe('aesthetic');
    expect(normalizeInterestCategory('sakuga animation')).toBe('anime');
    expect(isPublicDiscoveryUrl('http://127.0.0.1:17788/').ok).toBe(false);
    expect(isPublicDiscoveryUrl('http://192.168.1.1/admin').ok).toBe(false);
    expect(isPublicDiscoveryUrl('https://studio-dawn.example/posts/watercolor').ok).toBe(true);

    const sampleHtml = `
      <html><head>
        <title>Morning Light &#8220;Watercolor&#8221; Study</title>
        <link rel="alternate" type="application/rss+xml" href="/feed.xml" />
        <link rel="alternate" type="application/rss+xml" href="/comments/feed/" />
      </head><body>
        <nav>Home About Login</nav>
        <article>
          <h1>Morning Light Watercolor Study</h1>
          <p>Soft diffused dawn light over quiet wooden roofs creates calm pastel shadows and generous negative space in contemporary illustration.</p>
          <p>Artists pair low-saturation cerulean washes with warm cream paper highlights to keep compositions airy and restful.</p>
        </article>
      </body></html>`;
    const extracted = extractArticleMarkdown(sampleHtml);
    expect(extracted.title).toContain('Watercolor');
    expect(extracted.body).toContain('diffused dawn light');
    expect(extracted.body).not.toContain('Home About Login');
    expect(discoverRssFeedsFromHtml(sampleHtml, 'https://studio-dawn.example/posts/watercolor')).toEqual(['https://studio-dawn.example/feed.xml']);

    // 3. End-to-end Route B frontier discovery -> auto-register probationary RSS (trust=65) -> L3 quarantine -> auto-promote
    await withTempDir(async (dir) => {
      const graph = new InterestGraphStore(join(dir, 'graph.sqlite'));
      const filter = new ContentFilterEngine(dir, graph);
      graph.enqueueFrontier({ queryTerm: 'url:https://studio-dawn.example/posts/watercolor', origin: 'graph_deepen', priority: 0.9 });

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === 'https://studio-dawn.example/posts/watercolor') {
          return new Response(sampleHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        return new Response('not found', { status: 404 });
      };

      const explorer = new IdleExplorer(graph, filter, {
        now: () => at0515,
        rand: () => 0.3, // selects graph_deepen
        fetchImpl: mockFetch,
        quarantinedReader: async () => ({
          decision: 'accept',
          scores: { toxicity_score: 0.02, slop_score: 0.08, injection_risk: 0, value_score: 0.86 },
          reject_reasons: [],
          extracted_card: {
            topic: 'Morning Light Watercolor Study',
            category: 'aesthetic',
            summary: 'Calm dawn watercolor study exploring pastel washes and airy negative space.',
            next_frontier_queries: ['pastel watercolor negative space'],
            is_ephemeral_meme: false,
          },
        }),
      });

      const report = await explorer.runOnce({
        config: { ...cfg, autonomousDiscoveryEnabled: true, maxNewSourcesPerDay: 2 },
        desktop: idle3m,
        pomodoro: null,
        memoryPaused: false,
      });

      expect(report.ran).toBe(true);
      expect(report.nightBoost).toBe(true);
      expect(report.discoveredSourcesCount).toBe(1);
      expect(report.quarantinedCount).toBe(1);

      const probSrc = graph.findSourceByHostname('studio-dawn.example');
      expect(probSrc?.tier).toBe('discovered_probation');
      expect(probSrc?.source_type).toBe('rss');
      expect(probSrc?.endpoint).toBe('https://studio-dawn.example/feed.xml');
      expect(probSrc?.trust_score).toBe(65);

      // Sustained high-SNR passes auto-promote discovered_probation -> tier1_curated once pass_count>=3 & trust>=85
      for (let i = 0; i < 7; i++) graph.adjustSourceTrust(probSrc!.source_id, 'pass');
      const promoted = graph.getSource(probSrc!.source_id);
      expect(promoted?.trust_score).toBeGreaterThanOrEqual(85);
      expect(promoted?.tier).toBe('tier1_curated');
      graph.close();
    });
  });

  it('P1-P2 Unified Closeout: Community denylist ignores @allowlist rules, and Tier-2 read-only sampler extracts AestheticRecipe + quarantines memes', async () => {
    const { ContinuousGrowthEngine } = await import('../core/growth/continuous-engine.ts');
    const { DEFAULT_COMMUNITY_DENYLIST_URL, readGrowth } = await import('../core/growth/config.ts');

    expect(DEFAULT_COMMUNITY_DENYLIST_URL).toContain('raw.githubusercontent.com');
    const parsedCfg = readGrowth({
      companion: {
        growth: {
          enabled: true,
          everyDays: 7,
          idleLearning: {
            enabled: true,
            intervalMinutes: 10,
            nightBoostEnabled: true,
            nightBoostIntervalMinutes: 5,
            minIdleSeconds: 180,
            maxDailyRuns: 24,
            autonomousDiscoveryEnabled: true,
            maxNewSourcesPerDay: 2,
            tier2SamplingEnabled: true,
          },
        },
      },
    });
    expect(parsedCfg.idleLearning?.nightBoostIntervalMinutes).toBe(5);
    expect(parsedCfg.idleLearning?.maxDailyRuns).toBe(24);
    expect(parsedCfg.idleLearning?.tier2SamplingEnabled).toBe(true);

    await withTempDir(async (dir) => {
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('uBlacklist.txt')) {
          return new Response('*://*.farm-spam.test/*\n@*://*.github.com/*\n', { status: 200 });
        }
        if (url.includes('api.bilibili.com')) {
          return new Response(JSON.stringify({
            code: 0,
            data: {
              list: [
                {
                  bvid: 'BV1TestAesthetic',
                  title: '清晨蓝紫水彩插画分镜赏析',
                  tname: '动画',
                  desc: '细腻的清晨逆光与莫兰迪蓝白留白构图拆解，非常适合二次元视觉参考与画风沉淀。',
                  pic: 'https://i1.hdslb.com/bfs/archive/sample.jpg',
                  rcmd_reason: { content: '百万作画好评' },
                },
              ],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.includes('hdslb.com')) {
          return new Response(new Uint8Array(2048).fill(0xff), { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        return new Response('not found', { status: 404 });
      };

      let extractedFromFile = false;
      const engine = new ContinuousGrowthEngine({
        growthDir: join(dir, 'cg'),
        fetchImpl: mockFetch,
        quarantinedReader: async () => ({
          decision: 'quarantine',
          scores: { toxicity_score: 0.02, slop_score: 0.08, injection_risk: 0, value_score: 0.85 },
          reject_reasons: [],
          extracted_card: {
            topic: '清晨蓝紫水彩分镜',
            category: 'anime',
            summary: '细腻的清晨逆光与莫兰迪蓝白留白构图拆解，治愈感极强。',
            next_frontier_queries: ['水彩逆光分镜'],
            is_ephemeral_meme: true,
          },
        }),
        aestheticExtractor: async ({ filePath }) => {
          extractedFromFile = existsSync(filePath);
          return {
            title: '清晨蓝紫水彩分镜',
            lighting: '清晨柔光逆光',
            palette: '莫兰迪蓝白渐变',
            composition: '大面积留白三分构图',
            styleKeywords: ['anime watercolor', 'soft rim light'],
            negativeKeywords: ['watermark', 'text overlay'],
          };
        },
      });

      const syncRes = await engine.syncCommunityDenylistFromUrl('https://raw.githubusercontent.com/test/uBlacklist.txt');
      expect(syncRes?.updated).toBe(true);
      expect(syncRes?.domainCount).toBe(1);
      expect(engine.filter.isDomainBlocked('farm-spam.test')).toBe(true);
      expect(engine.filter.isDomainBlocked('github.com')).toBe(false);

      engine.graph.registerSource({
        sourceId: 'bilibili-popular-readonly',
        name: 'Bilibili 热门视觉与动画只读采样',
        tier: 'tier2_isolated',
        sourceType: 'community',
        endpoint: 'https://api.bilibili.com/x/web-interface/popular?ps=12&pn=1',
        trustScore: 80,
      });

      const passRes = await engine.runTier2SamplingPass({ maxSamples: 2 });
      expect(passRes.ran).toBe(true);
      expect(passRes.acceptedCount).toBe(1);
      expect(passRes.recipesCreated).toBe(1);
      expect(extractedFromFile).toBe(true);
      expect(engine.tier2.formatAnimeStudioRecipesHint(3)).toContain('清晨蓝紫水彩分镜');
      // Quarantined for 36h before WeChat recall
      expect(engine.tier2.recallReadyWeChatMemes(5)).toHaveLength(0);
      engine.close();
    });
  });

  it('Multi-Category UCB1/MMR Balanced Exploration, Chinese-First Discovery, Neutral L2 Hint & Tier-2 Isolation', async () => {
    const { ContentFilterEngine, createHttpQuarantinedReader } = await import('../core/growth/content-filter.ts');
    const {
      IDLE_LEARNING_DEFAULTS,
      IdleExplorer,
      computeCategoryUcbScores,
      inferSourceCategory,
      pickBalancedFrontierItem,
    } = await import('../core/growth/idle-explorer.ts');
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');
    const { searchWebForDiscovery } = await import('../core/growth/web-discovery.ts');

    // 1. UCB1 + MMR saturation heavily favors starved categories (science/creative=0) over saturated aesthetic (26)
    const skewed = { aesthetic: 26, anime: 2, life: 2, science: 0, creative: 0, light_tech: 3, meme: 1 };
    const ucb = computeCategoryUcbScores(skewed, IDLE_LEARNING_DEFAULTS.topicWeights);
    expect(ucb.science).toBeGreaterThan(ucb.aesthetic * 5);
    expect(ucb.creative).toBeGreaterThan(ucb.aesthetic * 5);
    expect(ucb.life).toBeGreaterThan(ucb.aesthetic * 2);

    // 2. Frontier balancer picks under-represented Chinese/tech/science items over saturated aesthetic items
    const picked = pickBalancedFrontierItem(
      [
        { id: '1', query_term: 'Victorian architecture', origin: 'graph_deepen', parent_node_id: 'n1', priority: 0.75, status: 'pending', created_at: 1, expires_at: 999999, parent_category: 'aesthetic' },
        { id: '2', query_term: '深海热液生态系统', origin: 'graph_deepen', parent_node_id: 'n2', priority: 0.70, status: 'pending', created_at: 2, expires_at: 999999, parent_category: 'science' },
      ],
      ucb,
    );
    expect(picked?.id).toBe('2');

    // 2b. Explicit high-priority query (> 0.82) without parent_category is never outranked by a 0.82 cold-start seed
    const pickedExplicit = pickBalancedFrontierItem(
      [
        { id: 'seed-1', query_term: '反常识心理学实验', origin: 'graph_deepen', parent_node_id: null, priority: 0.82, status: 'pending', created_at: 1, expires_at: 999999, parent_category: 'science' },
        { id: 'explicit-1', query_term: '精品咖啡 手冲风味', origin: 'graph_deepen', parent_node_id: null, priority: 0.85, status: 'pending', created_at: 2, expires_at: 999999, parent_category: null },
      ],
      ucb,
    );
    expect(pickedExplicit?.id).toBe('explicit-1');

    // 3. Source category inference maps Chinese & international feeds accurately
    expect(inferSourceCategory({ source_id: 'sakuga-blog', name: 'Sakuga Blog', endpoint: 'https://blog.sakugabooru.com/feed/' })).toBe('anime');
    expect(inferSourceCategory({ source_id: 'pansci-science', name: '泛科学', endpoint: 'https://pansci.asia/feed' })).toBe('science');
    expect(inferSourceCategory({ source_id: 'gcores-creative', name: '机核网', endpoint: 'https://www.gcores.com/rss' })).toBe('creative');
    expect(inferSourceCategory({ source_id: 'toodaylab-life', name: '理想生活实验室', endpoint: 'https://www.toodaylab.com/feed' })).toBe('life');
    expect(inferSourceCategory({ source_id: 'ruanyifeng-weekly', name: '阮一峰周刊', endpoint: 'https://www.ruanyifeng.com/blog/atom.xml' })).toBe('light_tech');

    // 4. L2 HTTP reader does NOT inject hardcoded 'aesthetic' categoryHint when omitted
    let sentUserPayload = '';
    const reader = createHttpQuarantinedReader(
      { baseUrl: 'https://sidecar.test/v1', model: 'deepseek-v4.1-flash' },
      async (_u, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
        sentUserPayload = parsed.messages?.[1]?.content ?? '';
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                decision: 'accept',
                scores: { toxicity_score: 0.01, slop_score: 0.05, injection_risk: 0, value_score: 0.88 },
                reject_reasons: [],
                extracted_card: {
                  topic: '深海热液生态系统',
                  category: 'science',
                  summary: '深海热液喷口不依赖光合作用，依靠化能合成细菌支撑完整生态系统。',
                  next_frontier_queries: ['化能合成生物'],
                  is_ephemeral_meme: false,
                },
              }),
            },
          }],
        }), { status: 200 });
      },
    );
    const l2Res = await reader({ title: '深海热液喷口生命奇迹', body: '科学家在数千米深海发现化能合成生态系统。' });
    expect(sentUserPayload).not.toContain('"categoryHint"');
    expect(l2Res.extracted_card?.category).toBe('science');

    // 5. Chinese query discovery skips English HN Algolia and goes straight to zh.wikipedia + zh-CN Google News
    const calledUrls: string[] = [];
    const hits = await searchWebForDiscovery('深海热液生态系统', {
      fetchImpl: async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('zh.wikipedia.org')) {
          return new Response(JSON.stringify({ query: { search: [{ title: '海底热泉', snippet: '深海热液生态' }] } }), { status: 200 });
        }
        return new Response('<rss><channel></channel></rss>', { status: 200 });
      },
      limit: 2,
    });
    expect(calledUrls.some((u) => u.includes('hn.algolia.com'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('zh.wikipedia.org'))).toBe(true);
    expect(hits[0]?.url).toContain('zh.wikipedia.org');

    // 6. Tier-2 isolated source gets gentle -2 penalty on low_value (stays active after 3 routine rejects) & is excluded from RSS seed_discovery
    await withTempDir(async (dir) => {
      const graph = new InterestGraphStore(join(dir, 'graph.sqlite'));
      const filter = new ContentFilterEngine(dir, graph);
      graph.registerSource({
        sourceId: 'bilibili-popular-readonly',
        name: 'Bilibili 热门只读采样',
        tier: 'tier2_isolated',
        sourceType: 'community',
        endpoint: 'https://api.bilibili.com/x/web-interface/popular?ps=12&pn=1',
        trustScore: 80,
      });
      for (let i = 0; i < 3; i += 1) {
        graph.adjustSourceTrust('bilibili-popular-readonly', 'l2_low_value');
      }
      const afterLowVal = graph.getSource('bilibili-popular-readonly')!;
      expect(afterLowVal.trust_score).toBe(74);
      expect(afterLowVal.status).toBe('active');

      // IdleExplorer must NOT pick tier2_isolated JSON API as an RSS/blog source
      const explorer = new IdleExplorer(graph, filter, {
        now: () => new Date(2026, 10, 30, 14, 0, 0),
        rand: () => 0.9,
      });
      const rep = await explorer.runOnce({
        config: { ...IDLE_LEARNING_DEFAULTS, enabled: true, autonomousDiscoveryEnabled: false },
        desktop: { capturedAt: Date.now(), appName: 'Finder', category: 'other', sameAppMinutes: 5, continuousCodingMinutes: 0, nowPlaying: null, idleSeconds: 300, dwellSeconds: 300, frontAppFullscreen: false },
        pomodoro: null,
        memoryPaused: false,
      });
      expect(rep.ran).toBe(false);
      expect(rep.blockedReason).toBe('no_active_sources');
      graph.close();
    });
  });

  it('Tier-1 curated sources stay active across repeated l2_low_value drops while still pausing/blocking on toxic or injection hits', async () => {
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');
    await withTempDir(async (dir) => {
      const graph = new InterestGraphStore(join(dir, 'tier1-guard.sqlite'));
      graph.registerSource({
        sourceId: 'gcores-creative',
        name: '机核网',
        tier: 'tier1_curated',
        sourceType: 'rss',
        endpoint: 'https://www.gcores.com/rss',
        trustScore: 95,
      });

      for (let i = 0; i < 5; i += 1) {
        graph.adjustSourceTrust('gcores-creative', 'l2_low_value');
      }
      const afterLowValue = graph.getSource('gcores-creative')!;
      expect(afterLowValue.trust_score).toBe(95);
      expect(afterLowValue.slop_block_count).toBe(0);
      expect(afterLowValue.status).toBe('active');

      graph.adjustSourceTrust('gcores-creative', 'l2_toxic');
      expect(graph.getSource('gcores-creative')?.trust_score).toBe(70);
      graph.adjustSourceTrust('gcores-creative', 'l2_toxic');
      expect(graph.getSource('gcores-creative')?.status).toBe('paused');

      graph.registerSource({
        sourceId: 'inj-tier1',
        name: 'Inj Test',
        tier: 'tier1_curated',
        sourceType: 'rss',
        endpoint: 'https://inj.test/rss',
        trustScore: 85,
      });
      graph.adjustSourceTrust('inj-tier1', 'l2_injection');
      expect(graph.getSource('inj-tier1')?.trust_score).toBe(25);
      expect(graph.getSource('inj-tier1')?.status).toBe('blocked');
      graph.close();
    });
  });

  it('Step 2 Growth -> Douyin Bridge: enforces quarantine gate, privacy/coffee isolation, consumption dedup & UCB1 diversity', async () => {
    const { ContinuousGrowthEngine } = await import('../core/growth/continuous-engine.ts');
    await withTempDir(async (dir) => {
      let clock = 1_764_500_000_000;
      const engine = new ContinuousGrowthEngine({
        growthDir: join(dir, 'dy-bridge'),
        now: () => new Date(clock),
      });
      engine.graph.registerSource({
        sourceId: 'gcores',
        name: '机核网',
        tier: 'tier1_curated',
        sourceType: 'rss',
        endpoint: 'https://www.gcores.com/rss',
      });

      // 1. Quarantined node (quarantine_until > now) MUST NOT appear
      engine.graph.upsertInterestNode({
        topic: '还在冷静期的新梗',
        category: 'meme',
        summary: '这条节点尚在 36 小时冷静期内，绝不能进入抖音选题池。',
        importance: 0.99,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/quarantined',
        quarantineUntil: clock + 24 * 3_600_000,
      });

      // 2. Privacy-leaking nodes (wxid_, @chatroom, email) MUST be filtered/sanitized
      engine.graph.upsertInterestNode({
        topic: 'wxid_secret123 私聊记录',
        category: 'life',
        summary: '在 123456@chatroom 里提到的私密事情',
        importance: 0.95,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/leak1',
      });
      engine.graph.upsertInterestNode({
        topic: '周末散步路线',
        category: 'life',
        summary: '沿着梧桐树街区散步很治愈 联系 owner@private.test',
        importance: 0.85,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/leak-email',
      });

      // 3. Coffee single-track node MUST be excluded from douyin-companion
      engine.graph.upsertInterestNode({
        topic: '手冲咖啡 V60 萃取水温观察',
        category: 'life',
        summary: '浅烘咖啡豆在 92 度滤杯萃取下花果香更明显。',
        importance: 0.96,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/coffee',
      });

      // 4. Clean cross-category nodes + evolution chain (supersedes_id)
      const oldAesthetic = engine.graph.upsertInterestNode({
        topic: '冷色调极简构图',
        category: 'aesthetic',
        summary: '早期偏爱冷色调大留白构图',
        stance: 'curious',
        importance: 0.7,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/aes-old',
      });
      clock += 60_000;
      const evolvedAesthetic = engine.graph.upsertInterestNode({
        topic: '冷色调极简构图',
        category: 'aesthetic',
        summary: '最近更喜欢在冷色留白里加一点暖橙逆光',
        stance: 'fond',
        importance: 0.85,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/aes-new',
      });
      expect(evolvedAesthetic.supersededNodeId).toBe(oldAesthetic.node.id);

      const scienceNode = engine.graph.upsertInterestNode({
        topic: '深海热液生态系统',
        category: 'science',
        summary: '不依赖阳光而是依靠化能合成细菌支撑的深海生命群落。',
        importance: 0.78,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/sci',
      });
      const animeNode = engine.graph.upsertInterestNode({
        topic: '定格动画的纸张肌理',
        category: 'anime',
        summary: '手工纸艺搭配柔和顶光能做出极强触感的定格短片。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/ani',
      });

      const briefs1 = engine.getDouyinGrowthTopicBriefs({ limit: 6 });
      const topics1 = briefs1.candidates.map((c) => c.topic);
      expect(topics1).not.toContain('还在冷静期的新梗');
      expect(topics1.join(' ')).not.toMatch(/wxid_|@chatroom|owner@private\.test|手冲咖啡|V60/);
      expect(briefs1.candidates.find((c) => c.nodeId === evolvedAesthetic.node.id)?.evolutionAngle).toBe('冷色调极简构图');

      // 5. Consumption dedup: reserve -> excluded; upgrade to published -> idempotent single row
      engine.markDouyinGrowthTopicsConsumed({
        nodeIds: [animeNode.node.id],
        taskId: 'dy_test_dedup',
        status: 'reserved',
      });
      const briefs2 = engine.getDouyinGrowthTopicBriefs({ limit: 6 });
      expect(briefs2.candidates.some((c) => c.nodeId === animeNode.node.id)).toBe(false);

      engine.markDouyinGrowthTopicsConsumed({
        nodeIds: [animeNode.node.id],
        taskId: 'dy_test_dedup',
        status: 'published',
        postId: '744999111',
      });
      expect(engine.graph.listConsumedGrowthNodeIds({ track: 'douyin-companion', statuses: ['published'] })).toEqual([animeNode.node.id]);

      // 6. UCB1 diversity: after heavy aesthetic consumption, unconsumed science outranks aesthetic
      for (let i = 0; i < 4; i++) {
        engine.graph.recordCreatorTopicConsumption({
          nodeId: `dummy_aes_${i}`,
          track: 'douyin-companion',
          taskId: `dy_aes_${i}`,
          category: 'aesthetic',
          status: 'published',
        });
      }
      const briefs3 = engine.getDouyinGrowthTopicBriefs({ limit: 6 });
      const sciIdx = briefs3.candidates.findIndex((c) => c.nodeId === scienceNode.node.id);
      const aesIdx = briefs3.candidates.findIndex((c) => c.nodeId === evolvedAesthetic.node.id);
      expect(sciIdx).toBeGreaterThanOrEqual(0);
      expect(aesIdx).toBeGreaterThanOrEqual(0);
      expect(sciIdx).toBeLessThan(aesIdx);

      engine.close();
    });
  });

  it('Step 4A Feedback Loop: UCB1 engagement multiplier stays bounded [0.75, 1.45] without starving unexplored categories, and aesthetic recipes protect low-exposure new posts', async () => {
    const { ContinuousGrowthEngine } = await import('../core/growth/continuous-engine.ts');
    await withTempDir(async (dir) => {
      const clock = 1_764_600_000_000;
      const engine = new ContinuousGrowthEngine({
        growthDir: join(dir, 'dy-feedback'),
        now: () => new Date(clock),
      });
      engine.graph.registerSource({
        sourceId: 'gcores',
        name: '机核网',
        tier: 'tier1_curated',
        sourceType: 'rss',
        endpoint: 'https://www.gcores.com/rss',
      });

      // Seed 2 consumed categories with polarized engagement: science high (60), anime low (1), creative unexplored
      const sciConsumed1 = engine.graph.upsertInterestNode({
        topic: '极光物理原理',
        category: 'science',
        summary: '太阳风带电粒子与地球高层大气碰撞产生极光。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/sci-c1',
      });
      const sciConsumed2 = engine.graph.upsertInterestNode({
        topic: '磁层亚暴观测',
        category: 'science',
        summary: '与同一篇帖子绑定的第二个节点，应按 task_id 去重计权。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/sci-c2',
      });
      const aniConsumed = engine.graph.upsertInterestNode({
        topic: '赛璐璐分镜线条',
        category: 'anime',
        summary: '传统手绘赛璐璐线条张力分析。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/ani-c1',
      });

      engine.markDouyinGrowthTopicsConsumed({
        nodeIds: [sciConsumed1.node.id, sciConsumed2.node.id],
        taskId: 'dy_perf_sci',
        status: 'published',
      });
      engine.markDouyinGrowthTopicsConsumed({
        nodeIds: [aniConsumed.node.id],
        taskId: 'dy_perf_ani',
        status: 'published',
      });

      const recipe = engine.graph.saveAestheticRecipe({
        title: '晨雾柔和逆光配方',
        lighting: 'soft morning rim light',
        palette: 'warm cream and muted teal',
        composition: 'generous upper negative space',
        styleKeywords: ['anime watercolor', 'soft rim light'],
        sourceId: 'gcores',
        weight: 1.0,
      });

      // 1. High engagement (>= 30) -> consumption updated (2 rows) + recipe forwarded (+0.35 => 1.35)
      const fbHigh = engine.recordDouyinPerformanceFeedback({
        taskId: 'dy_perf_sci',
        engagementScore: 60,
        views: 1200,
        recipeIds: [recipe.id],
      });
      expect(fbHigh.updatedConsumptionRows).toBe(2);
      expect(fbHigh.updatedRecipes).toEqual([{ id: recipe.id, weight: 1.35, outcome: 'forwarded' }]);

      // 2. Low-exposure new post (views=45 < 200, engagementScore=0) MUST NOT penalize recipe
      const fbLowExp = engine.recordDouyinPerformanceFeedback({
        taskId: 'dy_perf_ani',
        engagementScore: 0,
        views: 45,
        recipeIds: [recipe.id],
      });
      expect(fbLowExp.updatedRecipes).toEqual([]);
      expect(engine.graph.getAestheticRecipe(recipe.id)?.weight).toBe(1.35);

      // 3. Moderate engagement (>= 8, < 30) -> recipe saved (+0.20 => 1.55)
      const fbMid = engine.recordDouyinPerformanceFeedback({
        taskId: 'dy_perf_ani',
        engagementScore: 12,
        views: 300,
        recipeIds: [recipe.id],
      });
      expect(fbMid.updatedRecipes).toEqual([{ id: recipe.id, weight: 1.55, outcome: 'saved' }]);

      // 4. High exposure + near-zero engagement (views >= 200 && score <= 1) -> recipe dismissed (-0.25 => 1.30)
      const fbPoor = engine.recordDouyinPerformanceFeedback({
        taskId: 'dy_perf_ani',
        engagementScore: 1,
        views: 350,
        recipeIds: [recipe.id],
      });
      expect(fbPoor.updatedConsumptionRows).toBe(1);
      expect(fbPoor.updatedRecipes).toEqual([{ id: recipe.id, weight: 1.3, outcome: 'dismissed' }]);

      // 5. Category engagement multipliers: bounded [0.75, 1.45], science > anime, unexplored creative omitted (default 1.0)
      const mults = engine.graph.getCategoryEngagementMultipliers('douyin-companion', clock - 30 * 86_400_000);
      expect(mults.science).toBeGreaterThan(1.0);
      expect(mults.science).toBeLessThanOrEqual(1.45);
      expect(mults.anime).toBeGreaterThanOrEqual(0.75);
      expect(mults.anime).toBeLessThan(1.0);
      expect(mults.creative).toBeUndefined();

      // 6. Seed fresh equal-importance candidates across science, anime, creative and verify UCB1 ranking
      const freshSci = engine.graph.upsertInterestNode({
        topic: '深海发光水母机制',
        category: 'science',
        summary: '生物荧光蛋白在深海交流中的作用。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/fresh-sci',
      });
      const freshAni = engine.graph.upsertInterestNode({
        topic: '新番色彩脚本拆解',
        category: 'anime',
        summary: '动画色彩脚本如何用冷暖对比交代情绪转折。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/fresh-ani',
      });
      const freshCre = engine.graph.upsertInterestNode({
        topic: '手账拼贴排版灵感',
        category: 'creative',
        summary: '用复古票根和留白做轻盈手账页。',
        importance: 0.8,
        sourceId: 'gcores',
        sourceUrl: 'https://gcores.test/fresh-cre',
      });
      const briefs = engine.getDouyinGrowthTopicBriefs({ limit: 6 });
      const ids = briefs.candidates.map((c) => c.nodeId);
      expect(ids).toContain(freshCre.node.id);
      expect(ids.indexOf(freshSci.node.id)).toBeLessThan(ids.indexOf(freshAni.node.id));

      engine.close();
    });
  });

  it('Cold-Start 7-Day Dedup, Chinese Indie Blogroll RSS Auto-Discovery, Wiki Extlinks & Shopping-Host Hygiene', async () => {
    const { ContentFilterEngine } = await import('../core/growth/content-filter.ts');
    const { CHINESE_COLD_START_SEEDS, IDLE_LEARNING_DEFAULTS, IdleExplorer } = await import('../core/growth/idle-explorer.ts');
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');
    const {
      fetchDiscoveryPage,
      isPublicDiscoveryUrl,
      resetChineseBlogrollCache,
      searchChineseIndieBlogroll,
    } = await import('../core/growth/web-discovery.ts');

    // 1. E-commerce / login-wall hosts are filtered out cleanly
    expect(isPublicDiscoveryUrl('https://www.ebay.co.uk/itm/286734005998').ok).toBe(false);
    expect(isPublicDiscoveryUrl('https://www.net-a-porter.com/en-gb/shop/search/tabi').ok).toBe(false);
    expect(isPublicDiscoveryUrl('https://quiet-coffee.cn/posts/pour-over').ok).toBe(true);

    // 2. Wikipedia fast-path harvests curated external reference links while excluding wikipedia/wikimedia/shopping
    const wikiPage = await fetchDiscoveryPage('https://zh.wikipedia.org/wiki/%E5%86%B0%E7%AB%8B%E6%96%B9', {
      fetchImpl: async () => new Response(JSON.stringify({
        query: {
          pages: {
            '1': {
              title: '冰立方中微子天文台',
              extract: '冰立方中微子天文台位于南极阿蒙森-斯科特南极站，深埋冰层一英里以下，用于探测宇宙高能中微子。',
              extlinks: [
                { '*': 'https://icecube.wisc.edu/about/' },
                { '*': 'https://zh.wikipedia.org/wiki/South_Pole' },
                { '*': 'https://www.amazon.com/book' },
              ],
            },
          },
        },
      }), { status: 200 }),
    });
    expect(wikiPage?.outboundLinks).toEqual(['https://icecube.wisc.edu/about/']);

    // 3. Chinese Indie Blogroll CSV search matches tags & excludes already-registered domains
    resetChineseBlogrollCache();
    const sampleCsv = [
      'Introduction, Address, RSS feed, tags',
      '慢生活手冲志, https://quiet-coffee.cn/, https://quiet-coffee.cn/feed.xml, 生活; 咖啡; 职场; 潜台词; 反常识; 随笔; 避坑; 熬夜; 拖延; 选择困难',
      '已注册老站, https://already-known.cn/, https://already-known.cn/rss.xml, 生活; 随笔',
    ].join('\n');
    const blogHits = await searchChineseIndieBlogroll('精品咖啡 烘焙与手冲风味', {
      fetchImpl: async () => new Response(sampleCsv, { status: 200 }),
      excludeHosts: new Set(['already-known.cn']),
      limit: 2,
    });
    expect(blogHits).toHaveLength(1);
    expect(blogHits[0]?.provider).toBe('zh_blogroll');
    expect(blogHits[0]?.feedUrlHint).toBe('https://quiet-coffee.cn/feed.xml');

    // 4. End-to-end: cold-start skips recently-done meme seeds AND discovers + auto-registers a brand-new Chinese indie blog RSS
    await withTempDir(async (dir) => {
      const now = new Date(2026, 11, 2, 14, 0, 0);
      const graph = new InterestGraphStore(join(dir, 'graph.sqlite'), { now: () => now.getTime() });
      const filter = new ContentFilterEngine(dir, graph, { now: () => now.getTime() });

      // Seed non-starved categories (>= 2 nodes each) so ONLY meme (all seeds done) & life (0 nodes) are starved
      for (let i = 0; i < 6; i += 1) {
        graph.upsertInterestNode({
          topic: `视觉笔记${i}`,
          category: 'aesthetic',
          summary: `关于光影与构图的审美笔记第 ${i} 篇。`,
          sourceId: 'colossal-art',
          sourceUrl: `https://art.example/${i}`,
        });
      }
      for (const cat of ['science', 'creative', 'anime', 'light_tech'] as const) {
        for (let i = 0; i < 2; i += 1) {
          graph.upsertInterestNode({
            topic: `${cat}笔记${i}`,
            category: cat,
            summary: `关于 ${cat} 的观察笔记第 ${i} 篇。`,
            sourceId: 'seed-src',
            sourceUrl: `https://seed.example/${cat}/${i}`,
          });
        }
      }
      // Mark ALL meme cold-start seeds as already done within last 7 days -> must NOT be re-injected!
      for (const term of CHINESE_COLD_START_SEEDS.meme) {
        const fr = graph.enqueueFrontier({ queryTerm: term, origin: 'graph_deepen', priority: 0.8 });
        if (fr) graph.updateFrontierStatus(fr.id, 'done');
      }
      // Enqueue one real Chinese life query (priority > cold-start seed so it runs first)
      graph.enqueueFrontier({ queryTerm: '精品咖啡 手冲风味', origin: 'graph_deepen', priority: 0.85 });

      const sampleBlogRss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
        <title>慢生活手冲志</title>
        <item>
          <title>浅烘耶加雪菲的水温与注水节奏笔记</title>
          <link>https://quiet-coffee.cn/posts/yirgacheffe</link>
          <description>通过 91 度水温与三段式匀速注水，可以清晰带出花香与柑橘酸甜层次，避免过度萃取带来的苦涩余韵，同时保留柔和干净的茶感尾段体验，适合清晨慢慢冲泡品味。</description>
        </item>
      </channel></rss>`;

      resetChineseBlogrollCache();
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('blogs-original.csv')) return new Response(sampleCsv, { status: 200 });
        if (url === 'https://quiet-coffee.cn/feed.xml') return new Response(sampleBlogRss, { status: 200 });
        return new Response('<rss><channel></channel></rss>', { status: 200 });
      };

      const explorer = new IdleExplorer(graph, filter, {
        now: () => now,
        rand: () => 0.3, // selects graph_deepen
        fetchImpl: mockFetch,
        quarantinedReader: async () => ({
          decision: 'accept',
          scores: { toxicity_score: 0.01, slop_score: 0.05, injection_risk: 0.0, value_score: 0.86 },
          reject_reasons: [],
          extracted_card: {
            topic: '浅烘耶加雪菲手冲水温与节奏',
            category: 'life',
            summary: '91 度三段式注水可突出花香柑橘酸甜与干净茶感尾韵。',
            next_frontier_queries: ['咖啡研磨度与萃取率'],
            is_ephemeral_meme: false,
          },
        }),
      });

      const report = await explorer.runOnce({
        config: { ...IDLE_LEARNING_DEFAULTS, enabled: true, maxNewSourcesPerDay: 2, autonomousDiscoveryEnabled: true },
        desktop: { capturedAt: now.getTime(), appName: 'Finder', category: 'other', sameAppMinutes: 5, continuousCodingMinutes: 0, nowPlaying: null, idleSeconds: 300, dwellSeconds: 300, frontAppFullscreen: false },
        pomodoro: null,
        memoryPaused: false,
      });

      // Verify none of the done meme seeds were duplicated back into pending
      const pendingTerms = graph.listPendingFrontier('graph_deepen', 50).map((f) => f.query_term);
      for (const mTerm of CHINESE_COLD_START_SEEDS.meme) {
        expect(pendingTerms).not.toContain(mTerm);
      }

      // Verify Chinese indie blog RSS was live-fetched, L2-passed, quarantined, and auto-registered as discovered_probation!
      expect(report.ran).toBe(true);
      expect(report.discoveredSourcesCount).toBe(1);
      expect(report.quarantinedCount).toBe(1);
      const reg = graph.getSource('disc-quiet-coffee.cn');
      expect(reg?.tier).toBe('discovered_probation');
      expect(reg?.source_type).toBe('rss');
      expect(reg?.endpoint).toBe('https://quiet-coffee.cn/feed.xml');
      graph.close();
    });
  });

  it('computeHookImpactScore boosts high-contrast/extreme-data topics over flat essay topics and exposes hookImpactScore in topic briefs', async () => {
    const { buildDouyinGrowthTopicBriefs, computeHookImpactScore } = await import('../core/growth/douyin-topic-bridge.ts');
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');

    const punchyScore = computeHookImpactScore({
      topic: '反常识实验：为什么第二杯半价让90%的人多花一倍钱并当场翻车',
      summary: '高利害消费陷阱反转案例，引发评论区两派站队争议。',
      category: 'life',
    });
    const flatScore = computeHookImpactScore({
      topic: '周末生活感悟随笔与日常分享手记',
      summary: '一篇平淡的日常切片感想与小妙招心得体会。',
      category: 'life',
    });
    expect(punchyScore).toBeGreaterThanOrEqual(1.25);
    expect(punchyScore).toBeLessThanOrEqual(1.55);
    expect(flatScore).toBeLessThan(0.85);
    expect(flatScore).toBeGreaterThanOrEqual(0.70);

    await withTempDir(async (dir) => {
      const graph = new InterestGraphStore(join(dir, 'impact.sqlite'));
      graph.registerSource({ sourceId: 's1', name: 'S1', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://s1.test/rss' });
      const flatNode = graph.upsertInterestNode({
        topic: '普通日常切片随笔手记',
        category: 'life',
        summary: '平时生活中的一些平和感想和日常分享。',
        importance: 0.8,
        sourceId: 's1',
        sourceUrl: 'https://s1.test/flat',
      }).node;
      const punchyNode = graph.upsertInterestNode({
        topic: 'AI直球翻译职场潜台词当场翻车社死',
        category: 'life',
        summary: '实测90%的职场客套话被反常识直译后引发全网争议与神反转。',
        importance: 0.8,
        sourceId: 's1',
        sourceUrl: 'https://s1.test/punchy',
      }).node;

      const briefs = buildDouyinGrowthTopicBriefs(graph, { limit: 6 });
      expect(briefs.candidates[0]?.nodeId).toBe(punchyNode.id);
      expect(briefs.candidates[0]?.hookImpactScore).toBeGreaterThan(briefs.candidates[1]?.hookImpactScore ?? 0);
      expect(briefs.candidates[1]?.nodeId).toBe(flatNode.id);
      graph.close();
    });
  });

  it('IdleExplorer.runOnce prioritizes explicit high-priority frontier term (0.85, parent_category=null) over injected 0.82 cold-start seeds even when life is starved', async () => {
    const { InterestGraphStore } = await import('../core/growth/interest-graph.ts');
    const { ContentFilterEngine } = await import('../core/growth/content-filter.ts');
    const { IdleExplorer, IDLE_LEARNING_DEFAULTS } = await import('../core/growth/idle-explorer.ts');
    const { resetChineseBlogrollCache } = await import('../core/growth/web-discovery.ts');

    await withTempDir(async (dir) => {
      const graph = new InterestGraphStore(join(dir, 'runonce-priority.sqlite'));
      const filter = new ContentFilterEngine(dir, graph);
      const now = new Date(2026, 10, 30, 14, 0, 0);

      // Seed >=5 distinct non-life nodes so `life` is starved (count=0) and cold-start injection triggers (priority 0.82)
      graph.registerSource({ sourceId: 'seed-src', name: 'Seed', tier: 'tier1_curated', sourceType: 'rss', endpoint: 'https://seed.test/rss' });
      const distinctSeeds: Array<{ cat: 'science' | 'creative' | 'anime' | 'light_tech' | 'aesthetic' | 'meme'; topic: string; summary: string }> = [
        { cat: 'science', topic: '深海热液喷口化能细菌', summary: '海底火山口附近的硫氧化细菌无需阳光也能构建完整生态链。' },
        { cat: 'science', topic: '量子隧穿效应与扫描显微镜', summary: '电子跨越势垒的概率呈指数衰减，使原子级表面成像成为可能。' },
        { cat: 'creative', topic: '独立游戏非线性叙事节奏', summary: '通过碎片化环境细节与多结局伏笔提升玩家主动探索欲。' },
        { cat: 'anime', topic: '经典剧场版长镜头分镜技法', summary: '利用手绘透视旋转与光影渐变强化情绪张力与空间纵深感。' },
        { cat: 'light_tech', topic: 'SQLite WAL 并发读写机制', summary: '预写日志模式允许读事务与单个写事务无阻塞并发执行。' },
        { cat: 'aesthetic', topic: '宋代瓷器天青釉烧制温控', summary: '还原焰气氛与铁元素微量配比决定了釉面温润玉质感。' },
      ];
      for (let i = 0; i < distinctSeeds.length; i += 1) {
        const s = distinctSeeds[i]!;
        const ins = graph.upsertInterestNode({
          topic: s.topic,
          category: s.cat,
          summary: s.summary,
          sourceId: 'seed-src',
          sourceUrl: `https://seed.test/${s.cat}/${i}`,
        });
        expect(ins.action).toBe('ADD');
      }

      // Enqueue an explicit high-priority query with parent_category = null and keywords completely unrelated to cold-start seeds
      const explicitItem = graph.enqueueFrontier({
        queryTerm: '星云光谱观测仪器校准',
        origin: 'graph_deepen',
        priority: 0.85,
      })!;
      expect(explicitItem.parent_node_id).toBeNull();

      const requestedUrls: string[] = [];
      resetChineseBlogrollCache();
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(decodeURIComponent(url));
        if (url.includes('blogs-original.csv')) return new Response('RSS地址,博客名称,标签\n', { status: 200 });
        return new Response(JSON.stringify({ query: { search: [] } }), { status: 200 });
      };

      const explorer = new IdleExplorer(graph, filter, {
        now: () => now,
        rand: () => 0.3, // chooses graph_deepen track
        fetchImpl: mockFetch,
      });

      const report = await explorer.runOnce({
        config: { ...IDLE_LEARNING_DEFAULTS, enabled: true, autonomousDiscoveryEnabled: true },
        desktop: { capturedAt: now.getTime(), appName: 'Finder', category: 'other', sameAppMinutes: 5, continuousCodingMinutes: 0, nowPlaying: null, idleSeconds: 300, dwellSeconds: 300, frontAppFullscreen: false },
        pomodoro: null,
        memoryPaused: false,
      });

      expect(report.ran).toBe(true);
      expect(requestedUrls.some((u) => u.includes('星云光谱观测仪器校准'))).toBe(true);
      const remainingPending = graph.listPendingFrontier('graph_deepen', 20).map((f) => f.query_term);
      // Explicit item was consumed, whereas the injected 0.82 cold-start seed stays queued for a later run
      expect(remainingPending).not.toContain('星云光谱观测仪器校准');
      expect(remainingPending.length).toBeGreaterThanOrEqual(1);
      graph.close();
    });
  });
});
