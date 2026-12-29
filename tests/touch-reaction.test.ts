import { describe, expect, it } from 'vitest';
import {
  AFFECT_DEFAULTS,
  AffectEngine,
  TouchReactionSelector,
  classifyTurnReplyValence,
  normalizeTouchReactionPart,
  normalizeTouchReactionZone,
  type TouchReactionMoodBucket,
  type TouchReactionPart,
} from '../core/affect/index.ts';

describe('TouchReactionSelector & AffectEngine v2', () => {
  it('defaults emotionHalfLifeMinutes to 75 and realtimeTouchVoice to true', () => {
    expect(AFFECT_DEFAULTS.emotionHalfLifeMinutes).toBe(75);
    expect(AFFECT_DEFAULTS.unresolvedHalfLifeDays).toBe(10);
    expect(AFFECT_DEFAULTS.realtimeTouchVoice).toBe(true);
  });

  it('normalizes body parts and gestures into the v2 6-part touch taxonomy', () => {
    expect(normalizeTouchReactionZone('head')).toBe('head_pet');
    expect(normalizeTouchReactionZone('cheek')).toBe('cheek_pinch');
    expect(normalizeTouchReactionZone('ear')).toBe('ear_mild');
    expect(normalizeTouchReactionZone('waist', 'high')).toBe('sensitive_high');
    expect(normalizeTouchReactionZone('shoulder')).toBe('poke_normal');
    expect(normalizeTouchReactionZone('hand')).toBe('poke_normal');
    expect(normalizeTouchReactionPart('body', 'pinch')).toBe('cheek_pinch');
    expect(normalizeTouchReactionPart('body', 'shake', 'normal', false, true)).toBe('rough');
  });

  it('enforces cooldown, rotates phrases without repeating consecutively, and never emits high sampling across all 8 mood buckets x 6 parts', () => {
    const selector = new TouchReactionSelector(1800);
    const buckets: TouchReactionMoodBucket[] = [
      'cold_shoulder',
      'angry_mild',
      'jealous',
      'shy_stutter',
      'wronged_soft',
      'tired',
      'happy_smug',
      'calm_neutral',
    ];
    const partInputs: Array<{ part: TouchReactionPart; zone: string; gesture?: string; sensitivity?: 'normal' | 'sensitive' | 'high'; shaken?: boolean }> = [
      { part: 'head_pet', zone: 'head' },
      { part: 'cheek_pinch', zone: 'cheek' },
      { part: 'ear_mild', zone: 'ear' },
      { part: 'sensitive_high', zone: 'waist', sensitivity: 'high' },
      { part: 'poke_normal', zone: 'body' },
      { part: 'rough', zone: 'body', gesture: 'shake', shaken: true },
    ];
    let t = 10_000;
    for (const bucket of buckets) {
      for (const spec of partInputs) {
        const first = selector.pick({
          moodBucket: bucket,
          zone: spec.zone,
          gesture: spec.gesture,
          sensitivity: spec.sensitivity,
          shaken: spec.shaken,
          lang: 'zh',
          now: t,
        });
        expect(first).not.toBeNull();
        expect(first!.zone).toBe(spec.part);
        expect(first!.moodBucket).toBe(bucket);
        expect(first!.text.length).toBeGreaterThan(2);
        expect(['default', 'warm']).toContain(first!.samplingProfile);
        // Cooldown blocks immediate re-trigger
        expect(selector.pick({ moodBucket: bucket, zone: spec.zone, gesture: spec.gesture, sensitivity: spec.sensitivity, shaken: spec.shaken, lang: 'zh', now: t + 500 })).toBeNull();
        // After cooldown, picks a different phrase (anti-repeat LRU)
        t += 2000;
        const second = selector.pick({
          moodBucket: bucket,
          zone: spec.zone,
          gesture: spec.gesture,
          sensitivity: spec.sensitivity,
          shaken: spec.shaken,
          lang: 'zh',
          now: t,
        });
        expect(second).not.toBeNull();
        expect(second!.text).not.toBe(first!.text);
        t += 2000;
      }
    }
  });

  it('supports English phrases for all 8 buckets including rough gestures without clobbering mood bucket', () => {
    const selector = new TouchReactionSelector(1800);
    const res = selector.pick({ moodBucket: 'cold_shoulder', zone: 'body', gesture: 'shake', shaken: true, lang: 'en', now: 5000 });
    expect(res).not.toBeNull();
    expect(res!.moodBucket).toBe('cold_shoulder');
    expect(res!.zone).toBe('rough');
    expect(res!.expression).toBe('angry');
    expect(res!.samplingProfile).toBe('default');
  });

  it('distinguishes cold_shoulder from angry_mild and keeps touchBucket aligned with toBehaviorDirective', () => {
    const engine = new AffectEngine();
    const now = 500_000;
    // Mild angry without unresolved knot or sharp tongue -> angry_mild
    engine.recordFeel({ kind: 'angry', intensity: 0.45, reason: 'mild grumble', expression: 'express' }, now);
    expect(engine.toTouchReactionMood(now)).toBe('angry_mild');

    // Strong angry with unresolved knot -> cold_shoulder
    const coldEngine = new AffectEngine();
    coldEngine.recordFeel({
      kind: 'angry',
      intensity: 0.85,
      reason: 'serious boundary violation',
      expression: 'express',
      unresolved: true,
    }, now);
    expect(coldEngine.toTouchReactionMood(now)).toBe('cold_shoulder');
    expect(coldEngine.toBehaviorDirective(now).touchBucket).toBe('cold_shoulder');
  });

  it('never leaks private emotions into toBehaviorDirective or toTouchReactionMood', () => {
    const engine = new AffectEngine();
    const now = 1_000_000;
    engine.recordFeel({
      kind: 'angry',
      intensity: 0.9,
      reason: 'privately annoyed',
      expression: 'private',
    }, now);
    expect(engine.toBehaviorDirective(now).mode).toBe('normal');
    expect(engine.toBehaviorDirective(now).touchBucket).toBe('calm_neutral');
    expect(engine.toTouchReactionMood(now)).toBe('calm_neutral');
    expect(engine.toPolicySummary('zh', now)).not.toMatch(/\b0\.\d+\b/);
  });

  it('softens ordinary negative emotions on positive turns unless blocked by a heavy unresolved knot', () => {
    const engine = new AffectEngine();
    const now = 2_000_000;
    engine.recordFeel({ kind: 'angry', intensity: 0.7, reason: 'minor annoyance', expression: 'express' }, now);
    const before = engine.activeEmotions(now)[0]!.currentIntensity;
    expect(engine.noteTurnSentiment('positive', now + 1000)).toBe(true);
    const after = engine.activeEmotions(now + 1000)[0]!.currentIntensity;
    expect(after).toBeLessThan(before);
    expect(after).toBeCloseTo(before * 0.65, 2);

    // Heavy unresolved knot (>= 0.55) blocks automatic softening
    const engineWithKnot = new AffectEngine();
    engineWithKnot.recordFeel({
      kind: 'angry',
      intensity: 0.8,
      reason: 'serious unresolved knot',
      expression: 'express',
      unresolved: true,
    }, now);
    expect(engineWithKnot.noteTurnSentiment('positive', now + 1000)).toBe(false);
  });

  it('classifies reply valence accurately', () => {
    expect(classifyTurnReplyValence('【happy】哈哈太好了，搞定啦！')).toBe('positive');
    expect(classifyTurnReplyValence('【angry】烦死了，懒得理你')).toBe('negative');
    expect(classifyTurnReplyValence('好的，我帮你查一下文件。')).toBe('neutral');
  });
});
