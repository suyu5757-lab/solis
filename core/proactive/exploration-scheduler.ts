/**
 * Autonomous Web Exploration Scheduler.
 *
 * Evaluates whether a heartbeat tick should wake the companion for a bounded,
 * autonomous browser exploration session while respecting:
 * - Dormancy (`enabled === false`)
 * - Pomodoro focus mode (never interrupts focus)
 * - Quiet hours, resource pressure, browser busy, active creator tasks
 * - Daily session quota & minimum cooldown (persisted across restarts)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  isWithinTimeWindow,
  type AutonomousExploreConfig,
} from './exploration-config.ts';

export type AutonomousExploreTriggerKind = 'scheduled' | 'idle';
export type AutonomousExploreMode = 'platforms' | 'open_web' | 'unified';
export type AutonomousExploreTimeSlot = 'morning' | 'afternoon' | 'evening';

export type AutonomousExploreSkipReason =
  | 'disabled'
  | 'no_platforms'
  | 'pomodoro_active'
  | 'quiet_hours'
  | 'sleep_window'
  | 'resource_paused'
  | 'browser_busy'
  | 'creator_task_active'
  | 'idle_explorer_running'
  | 'daily_quota_reached'
  | 'slot_quota_reached'
  | 'cooldown_active'
  | 'not_in_window_or_not_idle';

export type AutonomousExploreDecision =
  | {
      trigger: true;
      mode: AutonomousExploreMode;
      triggerKind: AutonomousExploreTriggerKind;
      sessionNumberToday: number;
      maxSessionsForMode: number;
      slot?: AutonomousExploreTimeSlot;
    }
  | {
      trigger: false;
      reason: AutonomousExploreSkipReason;
    };

export interface AutonomousExploreEvaluateInput {
  now: Date;
  config: AutonomousExploreConfig;
  quietSeconds: number;
  quietHoursActive: boolean;
  pomodoroActive: boolean;
  resourcePaused: boolean;
  browserBusy: boolean;
  activeCreatorTask: boolean;
  idleExplorerRunning?: boolean;
}

export interface AutonomousExploreSlotCounts {
  morning: number;
  afternoon: number;
  evening: number;
}

export interface AutonomousExploreState {
  date: string;
  sessionsToday: number;
  openWebSessionsToday: number;
  slotSessionsToday: AutonomousExploreSlotCounts;
  openWebSlotSessionsToday: AutonomousExploreSlotCounts;
  lastStartedAt: number | null;
  lastTriggerKind: AutonomousExploreTriggerKind | null;
  lastMode: AutonomousExploreMode | null;
}

export interface AutonomousExploreSnapshot {
  enabled: boolean;
  date: string;
  sessionsToday: number;
  maxSessionsPerDay: number;
  openWebEnabled: boolean;
  openWebSessionsToday: number;
  openWebMaxSessionsPerDay: number;
  openWebScheduledWindows: string[];
  avoidSleepWindow: boolean;
  slotPacingEnabled: boolean;
  slotSessionsToday: AutonomousExploreSlotCounts;
  openWebSlotSessionsToday: AutonomousExploreSlotCounts;
  cooldownMinutes: number;
  maxMinutesPerSession: number;
  maxWritesPerSession: number;
  idleActivateMinutes: number;
  scheduledWindows: string[];
  platforms: string[];
  muteAudio: boolean;
  allowSocialInteract: boolean;
  lastStartedAt: string | null;
  lastTriggerKind: AutonomousExploreTriggerKind | null;
  lastMode: AutonomousExploreMode | null;
}

function emptySlotCounts(): AutonomousExploreSlotCounts {
  return { morning: 0, afternoon: 0, evening: 0 };
}

function sanitizeSlotCounts(raw: unknown): AutonomousExploreSlotCounts {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const toCount = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
  return {
    morning: toCount(obj.morning),
    afternoon: toCount(obj.afternoon),
    evening: toCount(obj.evening),
  };
}

/** Returns true during the nightly sleep-compute / reflection window (02:00-06:00 local time). */
export function isSleepWindowHour(now: Date): boolean {
  const h = now.getHours();
  return h >= 2 && h < 6;
}

/** Maps local hour into morning (06-12), afternoon (12-18), or evening (18-02). */
export function getExploreTimeSlot(now: Date): AutonomousExploreTimeSlot {
  const h = now.getHours();
  if (h >= 6 && h < 12) return 'morning';
  if (h >= 12 && h < 18) return 'afternoon';
  return 'evening';
}

/** Splits a daily quota across morning (30%), afternoon (35%), and evening (35%). */
export function computeSlotQuotas(dailyMax: number): AutonomousExploreSlotCounts {
  if (dailyMax <= 0) return emptySlotCounts();
  if (dailyMax <= 2) {
    return { morning: 1, afternoon: 1, evening: 1 };
  }
  const morning = Math.max(1, Math.round(dailyMax * 0.30));
  const afternoon = Math.max(1, Math.round(dailyMax * 0.35));
  const evening = Math.max(1, dailyMax - morning - afternoon);
  return { morning, afternoon, evening };
}

export function formatLocalDateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export class AutonomousExplorationScheduler {
  private readonly stateFile: string | null;
  private state: AutonomousExploreState;

  constructor(opts?: { stateFile?: string; now?: Date }) {
    this.stateFile = opts?.stateFile ?? null;
    this.state = this.loadState(opts?.now ?? new Date());
  }

  private loadState(now: Date): AutonomousExploreState {
    const today = formatLocalDateKey(now);
    const fallback: AutonomousExploreState = {
      date: today,
      sessionsToday: 0,
      openWebSessionsToday: 0,
      slotSessionsToday: emptySlotCounts(),
      openWebSlotSessionsToday: emptySlotCounts(),
      lastStartedAt: null,
      lastTriggerKind: null,
      lastMode: null,
    };
    if (!this.stateFile || !existsSync(this.stateFile)) return fallback;
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<AutonomousExploreState>;
      const savedDate = typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)
        ? parsed.date
        : today;
      const isToday = savedDate === today;
      const sessionsToday = isToday && typeof parsed.sessionsToday === 'number' && Number.isFinite(parsed.sessionsToday)
        ? Math.max(0, Math.floor(parsed.sessionsToday))
        : 0;
      const openWebSessionsToday = isToday && typeof parsed.openWebSessionsToday === 'number' && Number.isFinite(parsed.openWebSessionsToday)
        ? Math.max(0, Math.floor(parsed.openWebSessionsToday))
        : 0;
      const slotSessionsToday = isToday ? sanitizeSlotCounts(parsed.slotSessionsToday) : emptySlotCounts();
      const openWebSlotSessionsToday = isToday ? sanitizeSlotCounts(parsed.openWebSlotSessionsToday) : emptySlotCounts();
      const lastStartedAt = typeof parsed.lastStartedAt === 'number' && Number.isFinite(parsed.lastStartedAt)
        ? parsed.lastStartedAt
        : null;
      const lastTriggerKind = parsed.lastTriggerKind === 'scheduled' || parsed.lastTriggerKind === 'idle'
        ? parsed.lastTriggerKind
        : null;
      const lastMode = parsed.lastMode === 'platforms' || parsed.lastMode === 'open_web' || parsed.lastMode === 'unified'
        ? parsed.lastMode
        : null;
      return {
        date: today,
        sessionsToday,
        openWebSessionsToday,
        slotSessionsToday,
        openWebSlotSessionsToday,
        lastStartedAt,
        lastTriggerKind,
        lastMode,
      };
    } catch {
      return fallback;
    }
  }

  private saveState(): void {
    if (!this.stateFile) return;
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.stateFile);
    } catch {
      // Persistence failure never breaks heartbeat loop.
    }
  }

  private rolloverIfNeeded(now: Date): void {
    const today = formatLocalDateKey(now);
    if (this.state.date !== today) {
      this.state = {
        date: today,
        sessionsToday: 0,
        openWebSessionsToday: 0,
        slotSessionsToday: emptySlotCounts(),
        openWebSlotSessionsToday: emptySlotCounts(),
        lastStartedAt: this.state.lastStartedAt,
        lastTriggerKind: this.state.lastTriggerKind,
        lastMode: this.state.lastMode,
      };
      this.saveState();
    }
  }

  evaluate(input: AutonomousExploreEvaluateInput): AutonomousExploreDecision {
    const { now, config } = input;
    if (!config.enabled) return { trigger: false, reason: 'disabled' };
    const platformsConfigured = config.platforms.length > 0;
    const openWebConfigured = config.openWebEnabled && config.openWebMaxSessionsPerDay > 0;
    if (!platformsConfigured && !openWebConfigured) return { trigger: false, reason: 'no_platforms' };
    if (input.pomodoroActive) return { trigger: false, reason: 'pomodoro_active' };
    if (input.quietHoursActive) return { trigger: false, reason: 'quiet_hours' };
    if (config.avoidSleepWindow && isSleepWindowHour(now)) return { trigger: false, reason: 'sleep_window' };
    if (input.resourcePaused) return { trigger: false, reason: 'resource_paused' };
    if (input.browserBusy) return { trigger: false, reason: 'browser_busy' };
    if (input.activeCreatorTask) return { trigger: false, reason: 'creator_task_active' };
    if (input.idleExplorerRunning) return { trigger: false, reason: 'idle_explorer_running' };

    this.rolloverIfNeeded(now);

    const dailyCanPlatforms = platformsConfigured && this.state.sessionsToday < config.maxSessionsPerDay;
    const dailyCanOpenWeb = openWebConfigured && this.state.openWebSessionsToday < config.openWebMaxSessionsPerDay;
    if (!dailyCanPlatforms && !dailyCanOpenWeb) {
      return { trigger: false, reason: 'daily_quota_reached' };
    }

    const slot = getExploreTimeSlot(now);
    let canPlatforms = dailyCanPlatforms;
    let canOpenWeb = dailyCanOpenWeb;
    if (config.slotPacingEnabled) {
      const platformSlotCap = computeSlotQuotas(config.maxSessionsPerDay)[slot];
      const openWebSlotCap = computeSlotQuotas(config.openWebMaxSessionsPerDay)[slot];
      canPlatforms = dailyCanPlatforms && this.state.slotSessionsToday[slot] < platformSlotCap;
      canOpenWeb = dailyCanOpenWeb && this.state.openWebSlotSessionsToday[slot] < openWebSlotCap;
      if (!canPlatforms && !canOpenWeb) {
        return { trigger: false, reason: 'slot_quota_reached' };
      }
    }

    const cooldownMs = config.cooldownMinutes * 60_000;
    if (this.state.lastStartedAt !== null && (now.getTime() - this.state.lastStartedAt) < cooldownMs) {
      return { trigger: false, reason: 'cooldown_active' };
    }

    if (canOpenWeb && config.openWebScheduledWindows.some((w) => isWithinTimeWindow(now, w))) {
      return {
        trigger: true,
        mode: 'open_web',
        triggerKind: 'scheduled',
        sessionNumberToday: this.state.openWebSessionsToday + 1,
        maxSessionsForMode: config.openWebMaxSessionsPerDay,
        slot,
      };
    }

    if (canPlatforms && config.scheduledWindows.some((w) => isWithinTimeWindow(now, w))) {
      return {
        trigger: true,
        mode: 'platforms',
        triggerKind: 'scheduled',
        sessionNumberToday: this.state.sessionsToday + 1,
        maxSessionsForMode: config.maxSessionsPerDay,
        slot,
      };
    }

    const idleThresholdSec = config.idleActivateMinutes * 60;
    if (idleThresholdSec === 0 || input.quietSeconds >= idleThresholdSec) {
      const pickOpenWeb = canOpenWeb && (
        !canPlatforms
        || (this.state.lastMode !== 'open_web' && this.state.sessionsToday >= this.state.openWebSessionsToday + 1)
      );
      if (pickOpenWeb) {
        return {
          trigger: true,
          mode: 'open_web',
          triggerKind: 'idle',
          sessionNumberToday: this.state.openWebSessionsToday + 1,
          maxSessionsForMode: config.openWebMaxSessionsPerDay,
          slot,
        };
      }
      if (canPlatforms) {
        return {
          trigger: true,
          mode: 'platforms',
          triggerKind: 'idle',
          sessionNumberToday: this.state.sessionsToday + 1,
          maxSessionsForMode: config.maxSessionsPerDay,
          slot,
        };
      }
    }

    return { trigger: false, reason: 'not_in_window_or_not_idle' };
  }

  recordStart(
    now: Date,
    triggerKind: AutonomousExploreTriggerKind,
    mode: AutonomousExploreMode = 'platforms',
  ): AutonomousExploreState {
    this.rolloverIfNeeded(now);
    const slot = getExploreTimeSlot(now);
    const nextSlotSessions = { ...this.state.slotSessionsToday };
    const nextOpenWebSlotSessions = { ...this.state.openWebSlotSessionsToday };
    if (mode === 'platforms' || mode === 'unified') {
      nextSlotSessions[slot] += 1;
    } else if (mode === 'open_web') {
      nextOpenWebSlotSessions[slot] += 1;
    }
    this.state = {
      date: formatLocalDateKey(now),
      sessionsToday: mode === 'platforms' || mode === 'unified' ? this.state.sessionsToday + 1 : this.state.sessionsToday,
      openWebSessionsToday: mode === 'open_web' ? this.state.openWebSessionsToday + 1 : this.state.openWebSessionsToday,
      slotSessionsToday: nextSlotSessions,
      openWebSlotSessionsToday: nextOpenWebSlotSessions,
      lastStartedAt: now.getTime(),
      lastTriggerKind: triggerKind,
      lastMode: mode,
    };
    this.saveState();
    return this.getState(now);
  }

  getState(now: Date = new Date()): AutonomousExploreState {
    this.rolloverIfNeeded(now);
    return {
      ...this.state,
      slotSessionsToday: { ...this.state.slotSessionsToday },
      openWebSlotSessionsToday: { ...this.state.openWebSlotSessionsToday },
    };
  }

  snapshot(config: AutonomousExploreConfig, now: Date = new Date()): AutonomousExploreSnapshot {
    this.rolloverIfNeeded(now);
    return {
      enabled: config.enabled,
      date: this.state.date,
      sessionsToday: this.state.sessionsToday,
      maxSessionsPerDay: config.maxSessionsPerDay,
      openWebEnabled: config.openWebEnabled,
      openWebSessionsToday: this.state.openWebSessionsToday,
      openWebMaxSessionsPerDay: config.openWebMaxSessionsPerDay,
      openWebScheduledWindows: [...config.openWebScheduledWindows],
      avoidSleepWindow: config.avoidSleepWindow,
      slotPacingEnabled: config.slotPacingEnabled,
      slotSessionsToday: { ...this.state.slotSessionsToday },
      openWebSlotSessionsToday: { ...this.state.openWebSlotSessionsToday },
      cooldownMinutes: config.cooldownMinutes,
      maxMinutesPerSession: config.maxMinutesPerSession,
      maxWritesPerSession: config.maxWritesPerSession,
      idleActivateMinutes: config.idleActivateMinutes,
      scheduledWindows: [...config.scheduledWindows],
      platforms: [...config.platforms],
      muteAudio: config.muteAudio,
      allowSocialInteract: config.allowSocialInteract,
      lastStartedAt: this.state.lastStartedAt !== null ? new Date(this.state.lastStartedAt).toISOString() : null,
      lastTriggerKind: this.state.lastTriggerKind,
      lastMode: this.state.lastMode,
    };
  }
}
