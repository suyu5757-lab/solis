import { describe, expect, it } from 'vitest';
import {
  AffectEngine,
  AFFECT_DEFAULTS,
  RESTING_BASELINE,
  EMOTION_KINDS,
  describeBaseline,
} from '../core/affect/index.ts';

describe('AffectEngine (core/affect/engine.ts)', () => {
  it('decays 3-axis baseline exponentially toward resting point (0.15 / 0.65 / 0.70)', () => {
    const t0 = Date.parse('2026-12-07T10:00:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);
    engine.recordFeel({
      kind: 'angry',
      intensity: 0.9,
      reason: '连续被放鸽子',
      target: 'him',
      expression: 'express',
    }, t0);

    const immediate = engine.decayBaseline(t0);
    expect(immediate.valence).toBeLessThan(RESTING_BASELINE.valence);

    // After 1 half-life (240 min), distance to resting point is roughly halved.
    const tHalf = t0 + 240 * 60_000;
    const half = engine.decayBaseline(tHalf);
    const dist0 = Math.abs(immediate.valence - RESTING_BASELINE.valence);
    const distHalf = Math.abs(half.valence - RESTING_BASELINE.valence);
    expect(distHalf).toBeCloseTo(dist0 * 0.5, 2);

    // After many half-lives, converges to resting point.
    const tFar = t0 + 240 * 12 * 60_000;
    const far = engine.decayBaseline(tFar);
    expect(far.valence).toBeCloseTo(RESTING_BASELINE.valence, 2);
    expect(far.energy).toBeCloseTo(RESTING_BASELINE.energy, 2);
    expect(far.security).toBeCloseTo(RESTING_BASELINE.security, 2);
  });

  it('supports all 16 emotions and never leaks raw numeric scores in prompt summary', () => {
    const t0 = Date.parse('2026-12-07T12:00:00Z');
    expect(EMOTION_KINDS).toHaveLength(16);
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);

    for (const kind of EMOTION_KINDS) {
      const res = engine.recordFeel({
        kind,
        intensity: 0.65,
        reason: `test-${kind}`,
        target: 'him',
        expression: 'hint',
      }, t0);
      expect(res.emotion.kind).toBe(kind);
    }

    const zhSummary = engine.toPromptSummary('zh', t0);
    const enSummary = engine.toPromptSummary('en', t0);
    expect(zhSummary).not.toMatch(/valence|0\.\d{2}|-0\.\d{2}/i);
    expect(enSummary).not.toMatch(/valence|0\.\d{2}|-0\.\d{2}/i);
    expect(describeBaseline({ ...RESTING_BASELINE, updatedAt: t0 }, 'zh').length).toBeGreaterThan(0);
  });

  it('handles multi-day unresolved knots and non-forced repair (rejected / partial / full)', () => {
    const t0 = Date.parse('2026-12-07T10:00:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);
    const { issue } = engine.recordFeel({
      kind: 'hurt',
      intensity: 0.85,
      reason: '答应的事又忘了',
      target: 'him',
      need: 'security',
      expression: 'hint',
      unresolved: true,
    }, t0);
    expect(issue).toBeTruthy();
    const issueId = issue!.id;

    // 1. Rejected repair keeps knot open.
    const r1 = engine.recordRepair({
      issueId,
      whatHappened: '随口敷衍了一句',
      accepted: 'rejected',
    }, t0 + 3600_000);
    expect(r1.resolved).toBe(false);
    expect(engine.activeUnresolved(t0 + 3600_000)).toHaveLength(1);

    // 2. Partial repair reduces intensity but keeps knot lingering.
    const r2 = engine.recordRepair({
      issueId,
      whatHappened: '认真道了歉但还没补上',
      accepted: 'partial',
      relief: 0.25,
    }, t0 + 2 * 3600_000);
    expect(r2.resolved).toBe(false);
    expect(engine.activeUnresolved(t0 + 2 * 3600_000)).toHaveLength(1);

    // 3. Full repair settles the knot.
    const r3 = engine.recordRepair({
      issueId,
      whatHappened: '真正兑现了承诺并认真哄好了',
      accepted: 'full',
    }, t0 + 3 * 3600_000);
    expect(r3.resolved).toBe(true);
    expect(engine.activeUnresolved(t0 + 3 * 3600_000)).toHaveLength(0);
    expect(engine.resolvedUnresolved(5)).toHaveLength(1);
  });

  it('isolates private emotions from voice baseline, ambient mood, and autonomous explore cues', () => {
    const t0 = Date.parse('2026-12-07T14:00:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);
    engine.recordFeel({
      kind: 'jealous',
      intensity: 0.85,
      reason: '私下有点吃醋但不想说',
      target: 'him',
      expression: 'private',
    }, t0);

    // Private-only emotion must NOT leak into voice baseline or ambient avatar mood
    expect(engine.toVoiceBaseline(t0)).toBeNull();
    expect(engine.toAmbientMoodHint(t0).expression).toBe('neutral');

    // Explore mood cue must never carry private venting or jealous text
    const proactive = engine.toProactiveSummary(t0);
    if (proactive?.exploreMoodCue) {
      expect(proactive.exploreMoodCue).not.toMatch(/吃醋|嘴硬|毒舌|生气|委屈/);
    }
  });

  it('activates sharpTongueWhenUpset on strong negative feelings, defaults real-time touch stream on, and supports explore/wechat/creator signals', () => {
    const t0 = Date.parse('2026-12-07T15:00:00Z');
    expect(AFFECT_DEFAULTS.linkTouchInput).toBe(true);
    const disabledEngine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS, linkTouchInput: false }), undefined, t0);
    expect(disabledEngine.ingestTouchDetailed({ kind: 'pet', zone: 'head', durationMs: 2500 }, t0)).toEqual({
      change: null,
      wakeNow: false,
    });

    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);

    // Continuous poke/shake triggers angry feeling and immediate boundary wake
    const rough = engine.ingestTouchDetailed({ kind: 'poke', count: 5, shaken: true }, t0);
    expect(rough.change?.kind).toBe('angry');
    expect(rough.wakeNow).toBe(true);
    expect(engine.activeEmotions(t0).length).toBeGreaterThan(0);

    // Creator published brings pride/happiness
    const creatorEvt = engine.ingestCreatorOutcome({
      track: 'douyin-companion',
      outcome: 'published',
      taskId: 'dy_001',
      summary: '星月小剧场',
    }, t0 + 60_000);
    expect(creatorEvt).not.toBeNull();

    // Explore learning & WeChat warm chat lift mood
    const exploreEvt = engine.ingestExploreOutcome({
      kind: 'learned',
      count: 2,
      summary: '发现一个有趣画风',
    }, t0 + 120_000);
    expect(exploreEvt).not.toBeNull();

    const wechatEvt = engine.ingestWeChatPulse({
      kind: 'warm_chat',
      summary: '群里聊得很开心',
    }, t0 + 180_000);
    expect(wechatEvt).not.toBeNull();

    // Strong negative emotion triggers sharpTongueActive and negative lexicon bias
    engine.recordFeel({
      kind: 'angry',
      intensity: 0.85,
      reason: '嘴硬不爽',
      target: 'him',
      expression: 'express',
    }, t0 + 240_000);
    expect(engine.isSharpTongueActive(t0 + 240_000)).toBe(true);
    const bias = engine.toLexiconBias(t0 + 240_000);
    expect(bias).not.toBeNull();
    expect(bias!.negative).toBeGreaterThanOrEqual(bias!.positive);
  });

  it('escalates single-click high-sensitivity pokes over a 60s rolling window, wakes on 3rd hit with cooldown, and prevents petting from erasing anger', () => {
    const t0 = Date.parse('2026-12-08T14:00:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);

    // Gentle head petting stays modestly capped (<= 0.48) even across repeated pats
    const p1 = engine.ingestTouchDetailed({ kind: 'pet', zone: 'head', durationMs: 3000, count: 1 }, t0);
    expect(p1.change?.kind).toBe('happy');
    expect(p1.wakeNow).toBe(false);
    const p2 = engine.ingestTouchDetailed({ kind: 'pet', zone: 'head', durationMs: 3000, count: 1 }, t0 + 15_000);
    expect(p2.change?.kind).toBe('happy');
    expect(engine.activeEmotions(t0 + 15_000)[0]!.currentIntensity).toBeLessThanOrEqual(0.48);

    // 1st high-sensitivity poke (count: 1) -> flustered/awkward, no LLM wake yet
    const s1 = engine.ingestTouchDetailed({ kind: 'poke', zone: 'thigh', sensitivity: 'high', sensitive: true, count: 1 }, t0 + 20_000);
    expect(s1.change?.kind).toBe('awkward');
    expect(s1.wakeNow).toBe(false);
    expect(engine.toAmbientMoodHint(t0 + 20_000).expression).toBe('flustered');

    // 2nd high-sensitivity poke within 60s -> angry, ambient face turns angry immediately
    const s2 = engine.ingestTouchDetailed({ kind: 'poke', zone: 'chest', sensitivity: 'high', sensitive: true, count: 1 }, t0 + 24_000);
    expect(s2.change?.kind).toBe('angry');
    expect(s2.wakeNow).toBe(false);
    expect(engine.toAmbientMoodHint(t0 + 24_000).expression).toBe('angry');

    // 3rd high-sensitivity poke within 60s -> strong angry + immediate boundary wake
    const s3 = engine.ingestTouchDetailed({ kind: 'poke', zone: 'abdomen', sensitivity: 'high', sensitive: true, count: 1 }, t0 + 28_000);
    expect(s3.change?.kind).toBe('angry');
    expect(s3.wakeNow).toBe(true);
    expect(engine.isSharpTongueActive(t0 + 28_000)).toBe(true);

    // 4th poke within 25s wake cooldown updates mood without double-waking
    const s4 = engine.ingestTouchDetailed({ kind: 'poke', zone: 'thigh', sensitivity: 'high', sensitive: true, count: 1 }, t0 + 32_000);
    expect(s4.change?.kind).toBe('angry');
    expect(s4.wakeNow).toBe(false);

    // Casual head petting while angry must NOT overwrite anger with happy
    const soothe = engine.ingestTouchDetailed({ kind: 'pet', zone: 'head', durationMs: 3000, count: 1 }, t0 + 35_000);
    expect(soothe.change).toBeNull();
    expect(engine.activeEmotions(t0 + 35_000)[0]!.emotion.kind).toBe('angry');

    // After 25s wake cooldown, another boundary hit can wake again
    const s5 = engine.ingestTouchDetailed({ kind: 'poke', zone: 'thigh', sensitivity: 'high', sensitive: true, count: 1 }, t0 + 55_000);
    expect(s5.wakeNow).toBe(true);
  });

  it('suppresses stale opposite-polarity positive emotions when a fresh strong negative emotion is recorded', () => {
    const t0 = Date.parse('2026-12-08T13:45:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);
    engine.recordFeel({
      kind: 'happy',
      intensity: 0.78,
      reason: '刚刚聊得很开心',
      target: 'him',
      expression: 'hint',
      source: 'touch',
    }, t0);
    // 17 seconds later, Xi feels angry via model affect_update
    const t1 = t0 + 17_000;
    engine.recordFeel({
      kind: 'angry',
      intensity: 0.65,
      reason: '话没说两句就开始敷衍怼人',
      target: 'him',
      expression: 'express',
      source: 'model',
    }, t1);

    const active = engine.activeEmotions(t1);
    expect(active[0]!.emotion.kind).toBe('angry');
    expect(engine.toAmbientMoodHint(t1).expression).toBe('angry');
    expect(engine.toVoiceBaseline(t1)?.kind).toBe('angry');
    expect(engine.toLexiconBias(t1)).toEqual({ positive: 1, neutral: 2, negative: 6 });
  });

  it('relaxes angry ambient mood back to neutral/happy on full repair (with or without knot) and on genuine positive feeling', () => {
    const t0 = Date.parse('2026-12-08T14:50:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);

    // Case 1: Touch-triggered anger (no unresolved knot) -> full repair clears anger immediately
    engine.ingestTouchDetailed({ kind: 'throw', shaken: true }, t0);
    expect(engine.toAmbientMoodHint(t0).expression).toBe('angry');
    const repaired = engine.recordRepair({ accepted: 'full', whatHappened: '认真道歉哄好了' }, t0 + 5_000);
    expect(repaired.resolved).toBe(true);
    expect(repaired.change).not.toBeNull();
    expect(engine.toAmbientMoodHint(t0 + 5_000).expression).toBe('neutral');

    // Case 2: Unresolved angry knot -> full repair clears both knot and angry ambient expression
    const t1 = t0 + 60_000;
    const { issue } = engine.recordFeel({
      kind: 'angry',
      intensity: 0.88,
      reason: '说话太敷衍',
      target: 'him',
      expression: 'express',
      unresolved: true,
    }, t1);
    expect(issue).toBeTruthy();
    expect(engine.toAmbientMoodHint(t1).expression).toBe('angry');
    const knotRepaired = engine.recordRepair({ issueId: issue!.id, accepted: 'full', whatHappened: '认真认错并补救' }, t1 + 10_000);
    expect(knotRepaired.resolved).toBe(true);
    expect(engine.toAmbientMoodHint(t1 + 10_000).expression).toBe('neutral');

    // Case 3: Model records genuine positive feeling after anger -> immediately switches ambient face to happy
    const t2 = t1 + 120_000;
    engine.recordFeel({ kind: 'angry', intensity: 0.86, reason: '气头上', target: 'him', expression: 'express' }, t2);
    expect(engine.toAmbientMoodHint(t2).expression).toBe('angry');
    engine.recordFeel({ kind: 'happy', intensity: 0.55, reason: '被哄开心了', target: 'him', expression: 'express', source: 'model' }, t2 + 10_000);
    expect(engine.activeEmotions(t2 + 10_000)[0]!.emotion.kind).toBe('happy');
    expect(engine.toAmbientMoodHint(t2 + 10_000).expression).toBe('happy');
  });

  it('filters background creator/explore emotions and weak (< 0.45) residue out of toVoiceBaseline', () => {
    const t0 = Date.parse('2026-12-09T02:20:00Z');
    const engine = new AffectEngine(() => ({ ...AFFECT_DEFAULTS }), undefined, t0);
    // Background creator excited emotion must NOT color neutral desktop speech
    engine.recordFeel({ kind: 'excited', intensity: 0.95, reason: 'slot_15 质检通过', target: 'me', expression: 'express', source: 'creator' }, t0);
    expect(engine.toVoiceBaseline(t0)).toBeNull();

    // Weak dialogue emotion (< 0.45) must NOT take over neutral voice baseline
    engine.recordFeel({ kind: 'happy', intensity: 0.4, reason: '微微开心', target: 'him', expression: 'express', source: 'model' }, t0 + 1000);
    expect(engine.toVoiceBaseline(t0 + 1000)).toBeNull();

    // Clear dialogue emotion (>= 0.45) passes through with source preserved
    engine.recordFeel({ kind: 'happy', intensity: 0.7, reason: '被夸开心了', target: 'him', expression: 'express', source: 'model' }, t0 + 2000);
    expect(engine.toVoiceBaseline(t0 + 2000)).toMatchObject({ kind: 'happy', source: 'model' });
  });
});
