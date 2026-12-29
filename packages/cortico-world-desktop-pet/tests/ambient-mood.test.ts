import { describe, expect, it } from 'vitest';
// @ts-expect-error Browser-native module has no declaration file.
import { UniversalAvatarRenderer } from '../web/universal-avatar.js';

describe('UniversalAvatarRenderer P3 ambient mood baseline', () => {
  it('applies P3 ambient mood when idle without overriding active P0/P1/P2 expressions, and falls back to ambient on expiry', () => {
    const avatar = new UniversalAvatarRenderer({ width: 200, height: 200 });

    // Idle: P3 ambient mood applies immediately
    const appliedIdle = avatar.setAmbientMood({ expression: 'pout', intensity: 0.6, tag: 'wronged' });
    expect(appliedIdle).toBe(true);
    expect(avatar.expression).toBe('pout');
    expect(avatar.exprPriority).toBe(3);

    // P1 explicit dialog expression overrides P3 ambient
    const appliedDialog = avatar._applyExpression('happy', {
      priority: 1,
      source: 'explicit',
      duration: 2.0,
    });
    expect(appliedDialog).toBe(true);
    expect(avatar.expression).toBe('happy');
    expect(avatar.exprPriority).toBe(1);

    // Updating ambient while P1 is active MUST NOT override P1
    const blocked = avatar.setAmbientMood({ expression: 'sad', intensity: 0.7, tag: 'sad' });
    expect(blocked).toBe(false);
    expect(avatar.expression).toBe('happy');
    expect(avatar.ambientExpression).toBe('sad');

    // When P1 temporary window expires, step() falls back to the new P3 ambient expression ('sad')
    avatar.clock = avatar.exprUntil + 0.1;
    avatar.step(0.016);
    expect(avatar.expression).toBe('sad');
    expect(avatar.exprPriority).toBe(3);

    // Clearing ambient returns to neutral
    avatar.setAmbientMood(null);
    expect(avatar.expression).toBe('neutral');
  });

  it('releases dialog-held angry expression back to calmed neutral ambient and never locks exprUntil at 0', () => {
    const avatar = new UniversalAvatarRenderer({ width: 200, height: 200 });
    avatar.setAmbientMood({ expression: 'angry', intensity: 0.85, tag: 'angry' });
    expect(avatar.expression).toBe('angry');

    // Dialog starts holding angry expression
    avatar.setDialogActive(true);
    avatar._applyExpression('angry', {
      priority: 1,
      source: 'dialog',
      holdUntilDialogEnd: true,
    });
    expect(avatar.exprUntil).toBeGreaterThan(avatar.clock);

    // Emotion calms down while dialog bubble is still open -> queued in ambientExpression
    avatar.setAmbientMood({ expression: 'neutral', intensity: 0, tag: 'neutral' });
    expect(avatar.ambientExpression).toBe('neutral');
    expect(avatar.expression).toBe('angry');

    // Dialog closes -> 1.2s tail expires -> snaps smoothly back to calmed 'neutral'
    avatar.setDialogActive(false);
    avatar.clock = avatar.exprUntil + 0.1;
    avatar.step(0.016);
    expect(avatar.expression).toBe('neutral');
    expect(avatar.exprPriority).toBe(3);
  });
});
