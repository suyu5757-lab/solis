/** `companion.growth`: whether Coo reviews herself on a schedule, and how often. */
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getByPath } from 'cortico/core/config-schema.ts';
import { asRecord, InvalidState, readState, writeState } from '../state-file.ts';

export const DEFAULT_COMMUNITY_DENYLIST_URL =
  'https://raw.githubusercontent.com/eallion/uBlacklist-subscription-compilation/main/uBlacklist.txt';

export interface IdleLearningSwitchConfig {
  enabled: boolean;
  /** Daytime idle exploration check interval in minutes (default 10). */
  intervalMinutes: number;
  /** Accelerate silent exploration during 02:00-08:00 (excluding 03:25-04:00 sleep-compute/retrain window). */
  nightBoostEnabled?: boolean;
  /** Check interval in minutes during night-boost hours (default 5). */
  nightBoostIntervalMinutes?: number;
  /** Minimum HID idle seconds before starting background learning (default 180 = 3 min). */
  minIdleSeconds?: number;
  /** Maximum autonomous exploration runs per local calendar day (default 24, max 48). */
  maxDailyRuns?: number;
  /** Enable Route B controlled autonomous web discovery & probationary RSS registration (default true). */
  autonomousDiscoveryEnabled?: boolean;
  /** Daily cap on newly auto-registered probationary sources (default 2). */
  maxNewSourcesPerDay?: number;
  /** Enable Phase G3 read-only Tier-2 visual aesthetic & L3-quarantined meme sampling (default true). */
  tier2SamplingEnabled?: boolean;
  /** Optional uBlacklist-format community content-farm denylist URL (weekly SHA-256 sync). */
  communityDenylistUrl?: string;
  /** Optional self-hosted SearXNG endpoint for query-driven discovery. */
  searxngUrl?: string;
}

export const IDLE_LEARNING_SWITCH_DEFAULTS: IdleLearningSwitchConfig = {
  enabled: false,
  intervalMinutes: 10,
  nightBoostEnabled: true,
  nightBoostIntervalMinutes: 5,
  minIdleSeconds: 180,
  maxDailyRuns: 24,
  autonomousDiscoveryEnabled: true,
  maxNewSourcesPerDay: 2,
  tier2SamplingEnabled: true,
  communityDenylistUrl: DEFAULT_COMMUNITY_DENYLIST_URL,
};

export interface GrowthConfig {
  enabled: boolean;
  autoApply?: boolean;
  /** Days between self-reviews. */
  everyDays: number;
  /** Optional continuous autonomous RSS/idle learning switch (defaults to false). */
  idleLearning?: IdleLearningSwitchConfig;
}

export const GROWTH_DEFAULTS: GrowthConfig = {
  enabled: false,
  everyDays: 7,
};

/** Minutes without an external event before a due review may run. */
export const GROWTH_QUIET_MINUTES = 15;
/** A failed review is retried after this long; the next regular review is not skipped. */
export const GROWTH_RETRY_MINUTES = 60;

/** Stop an old scheduled review setting from opening the unaccepted G2 path on upgrade. */
export function migrateLegacyGrowthConfig(
  rootDir: string,
  config: unknown,
  log?: { warn(message: string, data?: unknown): void },
): boolean {
  const markerFile = join(rootDir, 'memory-config-migrations.json');
  const applied = readState(markerFile, (value) => {
    const record = asRecord(value);
    if (record.v !== 1 || record.growthDisabledBeforeG2 !== true) throw new InvalidState('unknown memory config migration');
    return true;
  });
  if (applied) return false;

  const configFile = join(rootDir, 'config.json');
  const saved = existsSync(configFile) ? asRecord(JSON.parse(readFileSync(configFile, 'utf8'))) : {};
  const companion = saved.companion && typeof saved.companion === 'object' && !Array.isArray(saved.companion)
    ? saved.companion as Record<string, unknown>
    : {};
  const growth = companion.growth && typeof companion.growth === 'object' && !Array.isArray(companion.growth)
    ? companion.growth as Record<string, unknown>
    : {};
  const disabled = growth.enabled === true;
  if (disabled) {
    const liveGrowth = getByPath(config as Record<string, unknown>, 'companion.growth') as Record<string, unknown> | undefined;
    if (liveGrowth) liveGrowth.enabled = false;
    try {
      const backupFile = join(rootDir, 'config.json.pre-v23-growth');
      if (existsSync(configFile) && !existsSync(backupFile)) copyFileSync(configFile, backupFile);
      saved.companion = { ...companion, growth: { ...growth, enabled: false } };
      writeState(configFile, `${JSON.stringify(saved, null, 2)}\n`);
    } catch (error) {
      log?.warn('[growth] could not persist the disabled legacy setting; reviews stay off for this run', {
        message: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }

  try {
    writeState(markerFile, `${JSON.stringify({ v: 1, growthDisabledBeforeG2: true })}\n`);
  } catch (error) {
    log?.warn('[growth] could not save the config migration marker', { message: error instanceof Error ? error.message : String(error) });
  }
  return disabled;
}

export function readGrowth(config: unknown): GrowthConfig {
  const raw = getByPath(config as Record<string, unknown>, 'companion.growth') as Partial<GrowthConfig> & {
    idleLearning?: Partial<IdleLearningSwitchConfig>;
  } | undefined;
  const everyDays = typeof raw?.everyDays === 'number' && Number.isFinite(raw.everyDays)
    ? Math.min(60, Math.max(1, Math.round(raw.everyDays)))
    : GROWTH_DEFAULTS.everyDays;
  const rawIdle = raw?.idleLearning;
  const idleLearning: IdleLearningSwitchConfig | undefined = rawIdle && typeof rawIdle === 'object'
    ? {
        enabled: rawIdle.enabled === true,
        intervalMinutes: typeof rawIdle.intervalMinutes === 'number' && Number.isFinite(rawIdle.intervalMinutes)
          ? Math.min(240, Math.max(2, Math.round(rawIdle.intervalMinutes)))
          : IDLE_LEARNING_SWITCH_DEFAULTS.intervalMinutes,
        ...(typeof rawIdle.nightBoostEnabled === 'boolean' ? { nightBoostEnabled: rawIdle.nightBoostEnabled } : {}),
        ...(typeof rawIdle.nightBoostIntervalMinutes === 'number' && Number.isFinite(rawIdle.nightBoostIntervalMinutes)
          ? { nightBoostIntervalMinutes: Math.min(60, Math.max(2, Math.round(rawIdle.nightBoostIntervalMinutes))) }
          : {}),
        ...(typeof rawIdle.minIdleSeconds === 'number' && Number.isFinite(rawIdle.minIdleSeconds)
          ? { minIdleSeconds: Math.min(3600, Math.max(30, Math.round(rawIdle.minIdleSeconds))) }
          : {}),
        ...(typeof rawIdle.maxDailyRuns === 'number' && Number.isFinite(rawIdle.maxDailyRuns)
          ? { maxDailyRuns: Math.min(48, Math.max(1, Math.round(rawIdle.maxDailyRuns))) }
          : {}),
        ...(typeof rawIdle.autonomousDiscoveryEnabled === 'boolean'
          ? { autonomousDiscoveryEnabled: rawIdle.autonomousDiscoveryEnabled }
          : {}),
        ...(typeof rawIdle.maxNewSourcesPerDay === 'number' && Number.isFinite(rawIdle.maxNewSourcesPerDay)
          ? { maxNewSourcesPerDay: Math.min(10, Math.max(0, Math.round(rawIdle.maxNewSourcesPerDay))) }
          : {}),
        ...(typeof rawIdle.tier2SamplingEnabled === 'boolean'
          ? { tier2SamplingEnabled: rawIdle.tier2SamplingEnabled }
          : {}),
        ...(typeof rawIdle.communityDenylistUrl === 'string' && rawIdle.communityDenylistUrl.trim()
          ? { communityDenylistUrl: rawIdle.communityDenylistUrl.trim() }
          : {}),
        ...(typeof rawIdle.searxngUrl === 'string' && rawIdle.searxngUrl.trim()
          ? { searxngUrl: rawIdle.searxngUrl.trim() }
          : {}),
      }
    : undefined;
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : GROWTH_DEFAULTS.enabled,
    everyDays,
    ...(idleLearning ? { idleLearning } : {}),
    ...(raw?.autoApply === true ? { autoApply: true } : {}),
  };
}
