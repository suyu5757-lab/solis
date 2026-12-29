/**
 * Configuration and true-random (1-40 min default) interval scheduler for
 * Coopanion's Proactive Random Heartbeat + Focus/Music/Desktop awareness.
 */
import { randomInt } from 'node:crypto';

export interface ProactiveHeartbeatConfig {
  enabled: boolean;
  minMinutes: number;
  maxMinutes: number;
  /** Local wall-clock HH:MM when proactive nudges pause (e.g. "02:00"). Empty string disables quiet hours. */
  quietHoursStart: string;
  /** Local wall-clock HH:MM when proactive nudges resume (e.g. "08:00"). */
  quietHoursEnd: string;
  /** Whether to read the frontmost macOS app name (privacy-filtered, WeChat excluded) for light banter. */
  desktopAwareness: boolean;
  /** Whether to read currently playing track from Apple Music / Spotify when already running. */
  musicAwareness: boolean;
  /** Continuous coding/focus minutes threshold before Xi gently suggests a short break. */
  focusAlertMinutes: number;
}

export const DEFAULT_PROACTIVE_HEARTBEAT: Readonly<ProactiveHeartbeatConfig> = {
  enabled: true,
  minMinutes: 2,
  maxMinutes: 18,
  quietHoursStart: '02:00',
  quietHoursEnd: '08:00',
  desktopAwareness: true,
  musicAwareness: true,
  focusAlertMinutes: 60,
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function cleanClock(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed) ? trimmed : fallback;
}

export function readProactiveHeartbeat(config: unknown): ProactiveHeartbeatConfig {
  const root = config && typeof config === 'object' ? (config as Record<string, unknown>) : null;
  const companion = root?.companion && typeof root.companion === 'object'
    ? (root.companion as Record<string, unknown>)
    : null;
  const raw = companion?.proactiveHeartbeat && typeof companion.proactiveHeartbeat === 'object'
    ? (companion.proactiveHeartbeat as Record<string, unknown>)
    : null;

  const minMinutes = clampInt(raw?.minMinutes, DEFAULT_PROACTIVE_HEARTBEAT.minMinutes, 1, 180);
  const maxRaw = clampInt(raw?.maxMinutes, DEFAULT_PROACTIVE_HEARTBEAT.maxMinutes, 1, 240);
  const maxMinutes = Math.max(minMinutes, maxRaw);

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_PROACTIVE_HEARTBEAT.enabled,
    minMinutes,
    maxMinutes,
    quietHoursStart: cleanClock(raw?.quietHoursStart, DEFAULT_PROACTIVE_HEARTBEAT.quietHoursStart),
    quietHoursEnd: cleanClock(raw?.quietHoursEnd, DEFAULT_PROACTIVE_HEARTBEAT.quietHoursEnd),
    desktopAwareness: typeof raw?.desktopAwareness === 'boolean' ? raw.desktopAwareness : DEFAULT_PROACTIVE_HEARTBEAT.desktopAwareness,
    musicAwareness: typeof raw?.musicAwareness === 'boolean' ? raw.musicAwareness : DEFAULT_PROACTIVE_HEARTBEAT.musicAwareness,
    focusAlertMinutes: clampInt(raw?.focusAlertMinutes, DEFAULT_PROACTIVE_HEARTBEAT.focusAlertMinutes, 15, 300),
  };
}

function parseClockMinutes(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Returns true if `now` (in local time) falls inside `[start, end)`.
 * Handles overnight spans like `02:00` -> `08:00` and `23:30` -> `07:30`.
 */
export function isWithinQuietHours(now: Date, start: string, end: string): boolean {
  const s = parseClockMinutes(start);
  const e = parseClockMinutes(end);
  if (s === null || e === null || s === e) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return s < e ? (cur >= s && cur < e) : (cur >= s || cur < e);
}

/**
 * Draws a uniformly random integer minute in `[cfg.minMinutes, cfg.maxMinutes]` using `crypto.randomInt`.
 */
export function pickRandomHeartbeatMinutes(cfg: ProactiveHeartbeatConfig): number {
  const min = Math.max(1, Math.round(cfg.minMinutes));
  const max = Math.max(min, Math.round(cfg.maxMinutes));
  if (min === max) return min;
  return randomInt(min, max + 1);
}
