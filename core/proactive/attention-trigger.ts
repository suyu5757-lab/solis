/**
 * DesktopAttentionTrigger: Event-gated on-demand screen inspection & pointing controller.
 *
 * Strictly enforces privacy & non-intrusion guardrails before waking the main companion loop:
 * 1. `autoScreenInteract` config must be enabled.
 * 2. Foreground app must NOT be private (`category !== 'private'`, `appName != null`) or unknown.
 * 3. Must NOT be fullscreen or locked.
 * 4. User must have dwelled in the current app for >= minDwellSec (default 45s) AND entered a
 *    brief thinking pause (idleSeconds in [6, 25]).
 * 5. Cooldown since last trigger >= cooldownSec (default 180s).
 * 6. Companion must currently be idle (no active conversation or running tool turn).
 */
import type { DesktopSnapshot } from './desktop-context.ts';

export interface AttentionTriggerOptions {
  enabled: () => boolean;
  cooldownSec: () => number;
  isBusy: () => boolean;
  minDwellSec?: number;
  minPauseSec?: number;
  maxPauseSec?: number;
  onTrigger: (snapshot: DesktopSnapshot, prompt: string) => void | Promise<void>;
}

export class DesktopAttentionTrigger {
  private lastTriggeredAt = 0;

  constructor(private readonly opts: AttentionTriggerOptions) {}

  /** Evaluates a fresh DesktopSnapshot; returns true if an on-demand screen inspection wake was triggered. */
  evaluate(snapshot: DesktopSnapshot, now = Date.now()): boolean {
    if (!this.opts.enabled()) return false;
    if (this.opts.isBusy()) return false;
    if (!snapshot || !snapshot.appName) return false;
    if (snapshot.category === 'private' || snapshot.category === 'unknown') return false;
    if (snapshot.frontAppFullscreen) return false;

    const minDwell = this.opts.minDwellSec ?? 45;
    if (snapshot.dwellSeconds < minDwell) return false;

    const idle = snapshot.idleSeconds;
    const minPause = this.opts.minPauseSec ?? 6;
    const maxPause = this.opts.maxPauseSec ?? 25;
    if (typeof idle !== 'number' || !Number.isFinite(idle) || idle < minPause || idle > maxPause) {
      return false;
    }

    const cooldownMs = Math.max(60, this.opts.cooldownSec() || 180) * 1000;
    if (this.lastTriggeredAt > 0 && now - this.lastTriggeredAt < cooldownMs) {
      return false;
    }

    this.lastTriggeredAt = now;
    const prompt = [
      `[desktop-attention] 用户在「${snapshot.appName}」（${snapshot.category}）停留了约 ${snapshot.dwellSeconds} 秒，当前刚进入短暂思考停顿（空闲 ${Math.round(idle)} 秒，非全屏、非隐私应用）。`,
      '如果你想自然地关心或吐槽当前画面：可按需调用一次 pet_cua_screenshot 查看当前窗口；如果确实发现了值得提醒、帮忙或轻轻吐槽的具体内容，估算焦点在屏幕中的百分比位置 (x, y)，调用 pet_move_to(to="point-at", params={x, y}) 走到该位置旁安全边距指着它，并用 pet_say 说一句简短自然的关心或建议（说完会自动退回边缘）；如果画面没什么需要打扰的，保持安静即可。',
    ].join('\n');

    void Promise.resolve(this.opts.onTrigger(snapshot, prompt)).catch(() => { /* ignore trigger errors */ });
    return true;
  }

  /** Resets cooldown (primarily for testing). */
  reset(): void {
    this.lastTriggeredAt = 0;
  }
}
