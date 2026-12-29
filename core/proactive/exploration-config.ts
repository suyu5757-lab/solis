/**
 * Configuration for Heartbeat-driven Autonomous Web Exploration.
 *
 * Defaults:
 * - Dormancy invariant: `enabled` defaults to `false`.
 * - Fixed platform allowlist (`douyin`, `bilibili`, `xiaohongshu`, `discord`, `bluesky`).
 * - Idle-driven all day (`scheduledWindows: []`, `idleActivateMinutes: 15`),
 *   15-minute cooldown, up to 10 sessions/day, ~30 minutes per session.
 */

export type AutonomousExplorePlatformId =
  | 'douyin'
  | 'bilibili'
  | 'xiaohongshu'
  | 'discord'
  | 'bluesky';

export const AUTONOMOUS_EXPLORE_PLATFORMS: readonly AutonomousExplorePlatformId[] = [
  'douyin',
  'bilibili',
  'xiaohongshu',
  'discord',
  'bluesky',
] as const;

export interface AutonomousExplorePlatformMeta {
  readonly id: AutonomousExplorePlatformId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly entryUrl: string;
  readonly siteDomain: string;
}

const makeHttps = (parts: readonly string[], path: string): string => `https://${parts.join('.')}${path}`;

export const AUTONOMOUS_EXPLORE_PLATFORM_META: Readonly<Record<AutonomousExplorePlatformId, AutonomousExplorePlatformMeta>> = {
  douyin: {
    id: 'douyin',
    labelZh: '抖音',
    labelEn: 'Douyin',
    entryUrl: makeHttps(['www', 'douyin', 'com'], '/'),
    siteDomain: ['douyin', 'com'].join('.'),
  },
  bilibili: {
    id: 'bilibili',
    labelZh: 'B站',
    labelEn: 'Bilibili',
    entryUrl: makeHttps(['www', 'bilibili', 'com'], '/'),
    siteDomain: ['bilibili', 'com'].join('.'),
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    labelZh: '小红书',
    labelEn: 'Xiaohongshu',
    entryUrl: makeHttps(['www', 'xiaohongshu', 'com'], '/explore'),
    siteDomain: ['xiaohongshu', 'com'].join('.'),
  },
  discord: {
    id: 'discord',
    labelZh: 'Discord',
    labelEn: 'Discord',
    entryUrl: makeHttps(['discord', 'com'], '/channels/@me'),
    siteDomain: ['discord', 'com'].join('.'),
  },
  bluesky: {
    id: 'bluesky',
    labelZh: 'Bluesky',
    labelEn: 'Bluesky',
    entryUrl: makeHttps(['bsky', 'app'], '/'),
    siteDomain: ['bsky', 'app'].join('.'),
  },
};

const PLATFORM_SET = new Set<string>(AUTONOMOUS_EXPLORE_PLATFORMS);

export interface AutonomousExploreConfig {
  /** Master switch. Defaults to `false`. */
  enabled: boolean;
  /** Optional daily scheduled windows (`HH:MM-HH:MM`). Empty array means idle-driven all day. */
  scheduledWindows: string[];
  /** Idle duration (minutes) before activation (0 = no chat-silence wait; trigger whenever not busy). Range: 0-180. */
  idleActivateMinutes: number;
  /** Minimum cooldown (minutes) between two autonomous exploration sessions. Range: 5-720. */
  cooldownMinutes: number;
  /** Maximum autonomous exploration sessions per local calendar day. Range: 1-200. */
  maxSessionsPerDay: number;
  /** Soft duration budget (minutes) per exploration session. Range: 3-60. */
  maxMinutesPerSession: number;
  /** Maximum public social write actions per session. Range: 0-500. */
  maxWritesPerSession: number;
  /** Strictly allowlisted platforms. */
  platforms: AutonomousExplorePlatformId[];
  /** Force browser window muted during autonomous exploration. Defaults to `true`. */
  muteAudio: boolean;
  /** Whether lightweight public social interactions are permitted when site gate allows. */
  allowSocialInteract: boolean;
  /** Whether daily open-web free exploration (unrestricted public websites) is enabled under the master switch. */
  openWebEnabled: boolean;
  /** Daily quota for open-web free exploration sessions. Range: 0-60. Defaults to 2. */
  openWebMaxSessionsPerDay: number;
  /** Optional daily scheduled windows (`HH:MM-HH:MM`) for open-web free exploration. Empty means idle-driven all day. */
  openWebScheduledWindows: string[];
  /** Avoid triggering exploration during nightly sleep-compute / reflection window (02:00-06:00). Defaults to `true`. */
  avoidSleepWindow: boolean;
  /** Distribute daily quota across morning (06-12), afternoon (12-18), and evening (18-02) slots. Defaults to `false`. */
  slotPacingEnabled: boolean;
}

export const MIN_AUTONOMOUS_COOLDOWN_MINUTES = 5;
export const MAX_AUTONOMOUS_SESSIONS_PER_DAY = 200;
export const MAX_AUTONOMOUS_WRITES_PER_SESSION = 500;
export const MAX_OPEN_WEB_SESSIONS_PER_DAY = 60;

export const DEFAULT_AUTONOMOUS_EXPLORE: Readonly<AutonomousExploreConfig> = {
  enabled: false,
  scheduledWindows: [],
  idleActivateMinutes: 15,
  cooldownMinutes: 15,
  maxSessionsPerDay: 10,
  maxMinutesPerSession: 30,
  maxWritesPerSession: 4,
  platforms: [...AUTONOMOUS_EXPLORE_PLATFORMS],
  muteAudio: true,
  allowSocialInteract: true,
  openWebEnabled: true,
  openWebMaxSessionsPerDay: 2,
  openWebScheduledWindows: [],
  avoidSleepWindow: true,
  slotPacingEnabled: false,
};

const TIME_WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parseBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

export function normalizeTimeWindows(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw.map((v) => String(v ?? '').trim())
    : typeof raw === 'string'
      ? raw.split(/[\n,;，；]+/).map((v) => v.trim())
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || !TIME_WINDOW_RE.test(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function normalizeExplorePlatforms(
  raw: unknown,
  fallback: readonly AutonomousExplorePlatformId[] = AUTONOMOUS_EXPLORE_PLATFORMS,
): AutonomousExplorePlatformId[] {
  if (raw === undefined || raw === null) return [...fallback];
  const items = Array.isArray(raw)
    ? raw.map((v) => String(v ?? '').trim().toLowerCase())
    : typeof raw === 'string'
      ? raw.split(/[\n,;，；\s]+/).map((v) => v.trim().toLowerCase())
      : null;
  if (!items) return [...fallback];
  const out: AutonomousExplorePlatformId[] = [];
  const seen = new Set<AutonomousExplorePlatformId>();
  for (const item of items) {
    if (!item || !PLATFORM_SET.has(item)) continue;
    const id = item as AutonomousExplorePlatformId;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function readAutonomousExploreConfig(raw: unknown): AutonomousExploreConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const scheduledWindows = obj.scheduledWindows !== undefined
    ? normalizeTimeWindows(obj.scheduledWindows)
    : [...DEFAULT_AUTONOMOUS_EXPLORE.scheduledWindows];
  const openWebScheduledWindows = obj.openWebScheduledWindows !== undefined
    ? normalizeTimeWindows(obj.openWebScheduledWindows)
    : [...DEFAULT_AUTONOMOUS_EXPLORE.openWebScheduledWindows];
  const platforms = obj.platforms !== undefined
    ? normalizeExplorePlatforms(obj.platforms, [])
    : [...DEFAULT_AUTONOMOUS_EXPLORE.platforms];

  return {
    enabled: parseBool(obj.enabled, DEFAULT_AUTONOMOUS_EXPLORE.enabled),
    scheduledWindows,
    idleActivateMinutes: clampInt(obj.idleActivateMinutes, DEFAULT_AUTONOMOUS_EXPLORE.idleActivateMinutes, 0, 180),
    cooldownMinutes: clampInt(obj.cooldownMinutes, DEFAULT_AUTONOMOUS_EXPLORE.cooldownMinutes, MIN_AUTONOMOUS_COOLDOWN_MINUTES, 720),
    maxSessionsPerDay: clampInt(obj.maxSessionsPerDay, DEFAULT_AUTONOMOUS_EXPLORE.maxSessionsPerDay, 1, MAX_AUTONOMOUS_SESSIONS_PER_DAY),
    maxMinutesPerSession: clampInt(obj.maxMinutesPerSession, DEFAULT_AUTONOMOUS_EXPLORE.maxMinutesPerSession, 3, 60),
    maxWritesPerSession: clampInt(obj.maxWritesPerSession, DEFAULT_AUTONOMOUS_EXPLORE.maxWritesPerSession, 0, MAX_AUTONOMOUS_WRITES_PER_SESSION),
    platforms,
    muteAudio: parseBool(obj.muteAudio, DEFAULT_AUTONOMOUS_EXPLORE.muteAudio),
    allowSocialInteract: parseBool(obj.allowSocialInteract, DEFAULT_AUTONOMOUS_EXPLORE.allowSocialInteract),
    openWebEnabled: parseBool(obj.openWebEnabled, DEFAULT_AUTONOMOUS_EXPLORE.openWebEnabled),
    openWebMaxSessionsPerDay: clampInt(
      obj.openWebMaxSessionsPerDay,
      DEFAULT_AUTONOMOUS_EXPLORE.openWebMaxSessionsPerDay,
      0,
      MAX_OPEN_WEB_SESSIONS_PER_DAY,
    ),
    openWebScheduledWindows,
    avoidSleepWindow: parseBool(obj.avoidSleepWindow, DEFAULT_AUTONOMOUS_EXPLORE.avoidSleepWindow),
    slotPacingEnabled: parseBool(obj.slotPacingEnabled, DEFAULT_AUTONOMOUS_EXPLORE.slotPacingEnabled),
  };
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Checks whether local time of `now` falls inside a `HH:MM-HH:MM` window (supports overnight spans). */
export function isWithinTimeWindow(now: Date, window: string): boolean {
  const match = TIME_WINDOW_RE.exec(window.trim());
  if (!match) return false;
  const start = parseMinutes(`${match[1]}:${match[2]}`);
  const end = parseMinutes(`${match[3]}:${match[4]}`);
  if (start === end) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}
