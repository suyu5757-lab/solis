import { describe, expect, it, vi } from 'vitest';
import { DesktopAttentionTrigger } from '../core/proactive/attention-trigger.ts';
import { DesktopContextMonitor, type DesktopSnapshot } from '../core/proactive/desktop-context.ts';

function makeSnap(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    capturedAt: Date.now(),
    appName: 'Visual Studio Code',
    category: 'coding',
    sameAppMinutes: 1,
    dwellSeconds: 60,
    frontAppFullscreen: false,
    continuousCodingMinutes: 1,
    nowPlaying: null,
    idleSeconds: 12,
    ...overrides,
  };
}

describe('DesktopAttentionTrigger', () => {
  it('triggers when non-private, non-fullscreen, dwelled >= 45s, and in 6-25s pause window', () => {
    const onTrigger = vi.fn();
    const trigger = new DesktopAttentionTrigger({
      enabled: () => true,
      cooldownSec: () => 180,
      isBusy: () => false,
      onTrigger,
    });
    const fired = trigger.evaluate(makeSnap(), 1_000_000);
    expect(fired).toBe(true);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger.mock.calls[0]![1]).toContain('pet_cua_screenshot');
    expect(onTrigger.mock.calls[0]![1]).toContain('point-at');
  });

  it('strictly blocks private apps, fullscreen, short dwell, active typing, busy state, and cooldown', () => {
    const onTrigger = vi.fn();
    let busy = false;
    const trigger = new DesktopAttentionTrigger({
      enabled: () => true,
      cooldownSec: () => 180,
      isBusy: () => busy,
      onTrigger,
    });

    // Private app blocked
    expect(trigger.evaluate(makeSnap({ appName: null, category: 'private' }), 1_000_000)).toBe(false);
    // Fullscreen blocked
    expect(trigger.evaluate(makeSnap({ frontAppFullscreen: true }), 1_000_000)).toBe(false);
    // Dwell too short
    expect(trigger.evaluate(makeSnap({ dwellSeconds: 20 }), 1_000_000)).toBe(false);
    // Actively typing (idle < 6s) or away (idle > 25s)
    expect(trigger.evaluate(makeSnap({ idleSeconds: 2 }), 1_000_000)).toBe(false);
    expect(trigger.evaluate(makeSnap({ idleSeconds: 40 }), 1_000_000)).toBe(false);
    // Busy blocked
    busy = true;
    expect(trigger.evaluate(makeSnap(), 1_000_000)).toBe(false);
    busy = false;

    // Fires once, then respects 180s cooldown
    expect(trigger.evaluate(makeSnap(), 1_000_000)).toBe(true);
    expect(trigger.evaluate(makeSnap(), 1_100_000)).toBe(false);
    expect(trigger.evaluate(makeSnap(), 1_181_000)).toBe(true);
    expect(onTrigger).toHaveBeenCalledTimes(2);
  });

  it('DesktopContextMonitor.applyFrontAppEvent masks private apps immediately and tracks dwellSeconds', () => {
    const monitor = new DesktopContextMonitor({
      desktopAwareness: () => true,
      musicAwareness: () => false,
      bridgeBinaryPath: null,
    });
    const s1 = monitor.applyFrontAppEvent({ name: 'WeChat', private: true, fullscreen: false }, 10_000);
    expect(s1.category).toBe('private');
    expect(s1.appName).toBeNull();

    const s2 = monitor.applyFrontAppEvent({ name: 'Cursor', private: false, fullscreen: false }, 20_000);
    expect(s2.category).toBe('coding');
    expect(s2.appName).toBe('Cursor');
    expect(s2.frontAppFullscreen).toBe(false);

    const s3 = monitor.applyFrontAppEvent({ name: 'Cursor', private: false, fullscreen: true }, 70_000);
    expect(s3.frontAppFullscreen).toBe(true);
    expect(s3.dwellSeconds).toBeGreaterThanOrEqual(50);
  });

  it('fires DesktopAttentionTrigger via DesktopContextMonitor.onSample during same-app dwell + pause without app switch', () => {
    const monitor = new DesktopContextMonitor({
      desktopAwareness: () => true,
      musicAwareness: () => false,
      bridgeBinaryPath: null,
    });
    const onTrigger = vi.fn();
    let now = 100_000;
    const trigger = new DesktopAttentionTrigger({
      enabled: () => true,
      cooldownSec: () => 180,
      isBusy: () => false,
      onTrigger,
    });
    const changeCalls = vi.fn();
    monitor.onSnapshotChange(changeCalls);
    monitor.onSample((snap) => { trigger.evaluate(snap, now); });

    // Switch into Cursor: dwellSeconds=0, should NOT trigger yet
    monitor.applyFrontAppEvent({ name: 'Cursor', private: false, fullscreen: false }, now);
    expect(changeCalls).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledTimes(0);

    // Stay in Cursor for 50s while actively typing (idle=2s): should NOT trigger
    now += 50_000;
    monitor.applyIdleSample(2, now);
    expect(changeCalls).toHaveBeenCalledTimes(1); // deduplicated for UI signal
    expect(onTrigger).toHaveBeenCalledTimes(0);

    // Stay in Cursor another 10s and pause for 10s (dwell=60s, idle=10s): MUST trigger via onSample
    now += 10_000;
    monitor.applyIdleSample(10, now);
    expect(changeCalls).toHaveBeenCalledTimes(1); // still deduplicated for UI signal
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger.mock.calls[0]![0].dwellSeconds).toBe(60);
    expect(onTrigger.mock.calls[0]![1]).toContain('Cursor');
  });
});
