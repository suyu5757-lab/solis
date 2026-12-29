import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { ToolCallContext } from 'cortico/core/types.ts';
import {
  AUTONOMOUS_EXPLORE_PLATFORMS,
  AUTONOMOUS_EXPLORE_PLATFORM_META,
  DEFAULT_AUTONOMOUS_EXPLORE,
  MAX_AUTONOMOUS_WRITES_PER_SESSION,
  MAX_OPEN_WEB_SESSIONS_PER_DAY,
  isWithinTimeWindow,
  normalizeExplorePlatforms,
  normalizeTimeWindows,
  readAutonomousExploreConfig,
} from '../core/proactive/exploration-config.ts';
import {
  AutonomousExplorationScheduler,
  formatLocalDateKey,
} from '../core/proactive/exploration-scheduler.ts';
import { buildAutonomousExplorePrompt } from '../core/proactive/prompt.ts';
import {
  isAutonomousExploreTriggerTurn,
  resolveRuntimeForcedDomains,
} from '../core/tools/registry.ts';
import {
  detectSiteRiskControlNotice,
  siteAutonomousInteractAllowed,
} from '../core/browser/handlers/douyin.ts';
import { isLoginOrAuthPage, matchAutonomousExploreSite, type BrowserWorldRuntime } from '../core/browser/handlers/shared.ts';
import { normalizeAutonomousInteractSites, readBrowserPermissions, SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { companionGroup } from '../core/bootstrap/config-groups.ts';
import { coerceGroupValues, setByPath } from 'cortico/core/config-schema.ts';
import { BROWSER_FOREGROUND_INTERACTION_GRACE_MS, BrowserWorld } from '../core/browser/world.ts';
import type { PageState } from '../core/browser/model-text.ts';
import { ContinuousGrowthEngine } from '../core/growth/continuous-engine.ts';
import {
  CREATOR_ACTIVE_EXECUTION_TTL_MS,
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
} from '../core/worlds/creator/world.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function userRecord(text: string): ContextRecord {
  return {
    item: { type: 'message', role: 'user', content: text },
    context: {},
  } as unknown as ContextRecord;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Autonomous Web Exploration — Config & Allowlist', () => {
  it('enforces dormancy default and user-specified idle/interval/quota/duration defaults', () => {
    expect(DEFAULT_AUTONOMOUS_EXPLORE.enabled).toBe(false);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.scheduledWindows).toEqual([]);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.idleActivateMinutes).toBe(15);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.cooldownMinutes).toBe(15);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.maxSessionsPerDay).toBe(10);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.maxMinutesPerSession).toBe(30);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.muteAudio).toBe(true);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.openWebEnabled).toBe(true);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.openWebMaxSessionsPerDay).toBe(2);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.openWebScheduledWindows).toEqual([]);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.platforms).toEqual([
      'douyin',
      'bilibili',
      'xiaohongshu',
      'discord',
      'bluesky',
    ]);
  });

  it('clamps numeric bounds and strictly rejects non-allowlisted platforms', () => {
    const cfg = readAutonomousExploreConfig({
      enabled: true,
      scheduledWindows: ['09:00-12:00', 'invalid', '25:00-26:00', '09:00-12:00'],
      idleActivateMinutes: -5,
      cooldownMinutes: 9999,
      maxSessionsPerDay: 250,
      maxMinutesPerSession: 120,
      maxWritesPerSession: -3,
      platforms: ['douyin', 'other_chat', 'forum_a', 'bilibili', 'unknown_site', 'DOUYIN'],
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.scheduledWindows).toEqual(['09:00-12:00']);
    expect(cfg.idleActivateMinutes).toBe(0);
    expect(cfg.cooldownMinutes).toBe(720);
    expect(cfg.maxSessionsPerDay).toBe(200);
    expect(readAutonomousExploreConfig({ maxSessionsPerDay: 50 }).maxSessionsPerDay).toBe(50);
    expect(readAutonomousExploreConfig({ cooldownMinutes: 5 }).cooldownMinutes).toBe(5);
    expect(readAutonomousExploreConfig({ cooldownMinutes: 2 }).cooldownMinutes).toBe(5);
    expect(cfg.maxMinutesPerSession).toBe(60);
    expect(cfg.maxWritesPerSession).toBe(0);
    expect(cfg.platforms).toEqual(['douyin', 'bilibili']);

    expect(readAutonomousExploreConfig({ maxWritesPerSession: 100 }).maxWritesPerSession).toBe(100);
    expect(
      readAutonomousExploreConfig({ maxWritesPerSession: MAX_AUTONOMOUS_WRITES_PER_SESSION }).maxWritesPerSession,
    ).toBe(MAX_AUTONOMOUS_WRITES_PER_SESSION);
    expect(
      readAutonomousExploreConfig({ maxWritesPerSession: MAX_AUTONOMOUS_WRITES_PER_SESSION + 100 }).maxWritesPerSession,
    ).toBe(MAX_AUTONOMOUS_WRITES_PER_SESSION);

    const group = companionGroup('zh');
    const coercedOk = coerceGroupValues(group, { 'companion.autonomousExplore.maxWritesPerSession': 100 });
    expect('values' in coercedOk).toBe(true);
    if ('values' in coercedOk) {
      expect(coercedOk.values['companion.autonomousExplore.maxWritesPerSession']).toBe(100);
    }
    const coercedMax = coerceGroupValues(group, {
      'companion.autonomousExplore.maxWritesPerSession': MAX_AUTONOMOUS_WRITES_PER_SESSION,
    });
    expect('values' in coercedMax).toBe(true);
    const coercedOver = coerceGroupValues(group, {
      'companion.autonomousExplore.maxWritesPerSession': MAX_AUTONOMOUS_WRITES_PER_SESSION + 1,
    });
    expect('error' in coercedOver).toBe(true);

    expect(
      readAutonomousExploreConfig({ openWebMaxSessionsPerDay: MAX_OPEN_WEB_SESSIONS_PER_DAY + 5 }).openWebMaxSessionsPerDay,
    ).toBe(MAX_OPEN_WEB_SESSIONS_PER_DAY);
    expect(readAutonomousExploreConfig({ openWebMaxSessionsPerDay: -2 }).openWebMaxSessionsPerDay).toBe(0);
    expect(
      readAutonomousExploreConfig({ openWebScheduledWindows: '20:00-22:00, bad' }).openWebScheduledWindows,
    ).toEqual(['20:00-22:00']);
  });

  it('normalizes platforms and time windows safely', () => {
    expect(normalizeExplorePlatforms('bilibili, bluesky, unsupported')).toEqual(['bilibili', 'bluesky']);
    expect(normalizeTimeWindows('08:30-11:30; 22:00-01:00; bad')).toEqual(['08:30-11:30', '22:00-01:00']);
    expect(isWithinTimeWindow(new Date(2026, 11, 7, 10, 0), '08:30-11:30')).toBe(true);
    expect(isWithinTimeWindow(new Date(2026, 11, 7, 12, 0), '08:30-11:30')).toBe(false);
    expect(isWithinTimeWindow(new Date(2026, 11, 7, 0, 30), '22:00-01:00')).toBe(true);
  });
});

describe('Autonomous Web Exploration — Scheduler Guardrails & Persistence', () => {
  const baseConfig = readAutonomousExploreConfig({
    enabled: true,
    scheduledWindows: [],
    idleActivateMinutes: 15,
    cooldownMinutes: 15,
    maxSessionsPerDay: 10,
    maxMinutesPerSession: 30,
    openWebEnabled: false,
  });

  const baseInput = (now: Date) => ({
    now,
    config: baseConfig,
    quietSeconds: 15 * 60,
    quietHoursActive: false,
    pomodoroActive: false,
    resourcePaused: false,
    browserBusy: false,
    activeCreatorTask: false,
  });

  it('blocks when disabled, during Pomodoro, quiet hours, resource pause, browser busy, or creator task', () => {
    const now = new Date(2026, 11, 7, 14, 0);
    const scheduler = new AutonomousExplorationScheduler({ now });

    expect(scheduler.evaluate({ ...baseInput(now), config: { ...baseConfig, enabled: false } }))
      .toEqual({ trigger: false, reason: 'disabled' });
    expect(scheduler.evaluate({ ...baseInput(now), pomodoroActive: true }))
      .toEqual({ trigger: false, reason: 'pomodoro_active' });
    expect(scheduler.evaluate({ ...baseInput(now), quietHoursActive: true }))
      .toEqual({ trigger: false, reason: 'quiet_hours' });
    expect(scheduler.evaluate({ ...baseInput(now), resourcePaused: true }))
      .toEqual({ trigger: false, reason: 'resource_paused' });
    expect(scheduler.evaluate({ ...baseInput(now), browserBusy: true }))
      .toEqual({ trigger: false, reason: 'browser_busy' });
    expect(scheduler.evaluate({ ...baseInput(now), activeCreatorTask: true }))
      .toEqual({ trigger: false, reason: 'creator_task_active' });
    expect(scheduler.evaluate({ ...baseInput(now), idleExplorerRunning: true }))
      .toEqual({ trigger: false, reason: 'idle_explorer_running' });
  });

  it('enforces 15-minute cooldown, 10/day cap, persistence across restarts, and next-day reset', () => {
    const dir = makeTempDir('solis-explore-sched-');
    const stateFile = join(dir, 'autonomous-explore-state.json');
    const t0 = new Date(2026, 11, 7, 9, 0, 0);
    const scheduler = new AutonomousExplorationScheduler({ stateFile, now: t0 });

    expect(scheduler.evaluate({ ...baseInput(t0), quietSeconds: 10 * 60 }))
      .toEqual({ trigger: false, reason: 'not_in_window_or_not_idle' });

    const d1 = scheduler.evaluate(baseInput(t0));
    expect(d1).toMatchObject({
      trigger: true,
      mode: 'platforms',
      triggerKind: 'idle',
      sessionNumberToday: 1,
      maxSessionsForMode: 10,
    });
    scheduler.recordStart(t0, 'idle', 'platforms');

    const tCooldown = new Date(2026, 11, 7, 9, 10, 0);
    expect(scheduler.evaluate(baseInput(tCooldown)))
      .toEqual({ trigger: false, reason: 'cooldown_active' });

    const reloaded = new AutonomousExplorationScheduler({ stateFile, now: new Date(2026, 11, 7, 9, 15, 0) });
    for (let i = 2; i <= 10; i++) {
      const ti = new Date(t0.getTime() + (i - 1) * 15 * 60_000);
      const dec = reloaded.evaluate(baseInput(ti));
      expect(dec).toMatchObject({
        trigger: true,
        mode: 'platforms',
        triggerKind: 'idle',
        sessionNumberToday: i,
        maxSessionsForMode: 10,
      });
      reloaded.recordStart(ti, 'idle', 'platforms');
    }

    const t11 = new Date(t0.getTime() + 10 * 15 * 60_000);
    expect(reloaded.evaluate(baseInput(t11)))
      .toEqual({ trigger: false, reason: 'daily_quota_reached' });

    const tomorrow = new Date(2026, 11, 8, 9, 0, 0);
    expect(formatLocalDateKey(tomorrow)).toBe('2026-12-08');
    const decTomorrow = reloaded.evaluate(baseInput(tomorrow));
    expect(decTomorrow).toMatchObject({
      trigger: true,
      mode: 'platforms',
      triggerKind: 'idle',
      sessionNumberToday: 1,
      maxSessionsForMode: 10,
    });
  });

  it('blocks 02:00-06:00 sleep window and paces quota across morning/afternoon/evening slots when slotPacingEnabled is true', () => {
    const cfg = readAutonomousExploreConfig({
      enabled: true,
      maxSessionsPerDay: 10,
      openWebEnabled: false,
      cooldownMinutes: 5,
      idleActivateMinutes: 0,
      avoidSleepWindow: true,
      slotPacingEnabled: true,
    });
    const sleepTime = new Date(2026, 11, 7, 3, 15, 0);
    const scheduler = new AutonomousExplorationScheduler({ now: sleepTime });
    expect(scheduler.evaluate({ ...baseInput(sleepTime), config: cfg, quietSeconds: 0 }))
      .toEqual({ trigger: false, reason: 'sleep_window' });

    const m0 = new Date(2026, 11, 7, 9, 0, 0);
    for (let i = 0; i < 3; i++) {
      const ti = new Date(m0.getTime() + i * 10 * 60_000);
      const dec = scheduler.evaluate({ ...baseInput(ti), config: cfg, quietSeconds: 0 });
      expect(dec.trigger).toBe(true);
      if (dec.trigger) scheduler.recordStart(ti, dec.triggerKind, dec.mode);
    }
    const m4 = new Date(m0.getTime() + 30 * 60_000);
    expect(scheduler.evaluate({ ...baseInput(m4), config: cfg, quietSeconds: 0 }))
      .toEqual({ trigger: false, reason: 'slot_quota_reached' });

    const a0 = new Date(2026, 11, 7, 13, 0, 0);
    expect(scheduler.evaluate({ ...baseInput(a0), config: cfg, quietSeconds: 0 }))
      .toMatchObject({ trigger: true, slot: 'afternoon', sessionNumberToday: 4 });
    scheduler.recordStart(a0, 'idle', 'platforms');

    const e0 = new Date(2026, 11, 7, 20, 0, 0);
    expect(scheduler.evaluate({ ...baseInput(e0), config: cfg, quietSeconds: 0 }))
      .toMatchObject({ trigger: true, slot: 'evening', sessionNumberToday: 5 });
  });

  it('triggers via scheduled window even when quietSeconds is below idle threshold', () => {
    const now = new Date(2026, 11, 7, 15, 30, 0);
    const scheduler = new AutonomousExplorationScheduler({ now });
    const cfg = readAutonomousExploreConfig({
      enabled: true,
      scheduledWindows: ['15:00-16:00'],
      idleActivateMinutes: 30,
      openWebEnabled: false,
    });
    const dec = scheduler.evaluate({
      ...baseInput(now),
      config: cfg,
      quietSeconds: 60,
    });
    expect(dec).toMatchObject({
      trigger: true,
      mode: 'platforms',
      triggerKind: 'scheduled',
      sessionNumberToday: 1,
      maxSessionsForMode: 10,
    });
  });

  it('allows immediate triggering without chat-silence wait when idleActivateMinutes is 0 while still enforcing cooldown, cap, and busy guards', () => {
    const t0 = new Date(2026, 11, 7, 10, 0, 0);
    const scheduler = new AutonomousExplorationScheduler({ now: t0 });
    const cfg = readAutonomousExploreConfig({
      enabled: true,
      scheduledWindows: [],
      idleActivateMinutes: 0,
      cooldownMinutes: 15,
      maxSessionsPerDay: 15,
      openWebEnabled: false,
    });
    expect(cfg.idleActivateMinutes).toBe(0);
    expect(cfg.cooldownMinutes).toBe(15);
    expect(cfg.maxSessionsPerDay).toBe(15);

    const group = companionGroup('zh');
    const coercedZero = coerceGroupValues(group, {
      'companion.autonomousExplore.idleActivateMinutes': 0,
      'companion.autonomousExplore.cooldownMinutes': 15,
      'companion.autonomousExplore.maxSessionsPerDay': 15,
    });
    expect('values' in coercedZero).toBe(true);
    if ('values' in coercedZero) {
      expect(coercedZero.values['companion.autonomousExplore.idleActivateMinutes']).toBe(0);
      expect(coercedZero.values['companion.autonomousExplore.maxSessionsPerDay']).toBe(15);
    }

    // Busy guards still block even when idleActivateMinutes is 0
    expect(scheduler.evaluate({ ...baseInput(t0), config: cfg, quietSeconds: 0, activeCreatorTask: true }))
      .toEqual({ trigger: false, reason: 'creator_task_active' });
    expect(scheduler.evaluate({ ...baseInput(t0), config: cfg, quietSeconds: 0, browserBusy: true }))
      .toEqual({ trigger: false, reason: 'browser_busy' });

    // Active chatting (quietSeconds: 0) does NOT block when not busy
    const d1 = scheduler.evaluate({ ...baseInput(t0), config: cfg, quietSeconds: 0 });
    expect(d1).toMatchObject({
      trigger: true,
      mode: 'platforms',
      triggerKind: 'idle',
      sessionNumberToday: 1,
      maxSessionsForMode: 15,
    });
    scheduler.recordStart(t0, 'idle', 'platforms');

    // Still enforces 15-minute cooldown between sessions
    const t10 = new Date(t0.getTime() + 10 * 60_000);
    expect(scheduler.evaluate({ ...baseInput(t10), config: cfg, quietSeconds: 0 }))
      .toEqual({ trigger: false, reason: 'cooldown_active' });

    const t15 = new Date(t0.getTime() + 15 * 60_000);
    expect(scheduler.evaluate({ ...baseInput(t15), config: cfg, quietSeconds: 0 }))
      .toMatchObject({
        trigger: true,
        mode: 'platforms',
        triggerKind: 'idle',
        sessionNumberToday: 2,
        maxSessionsForMode: 15,
      });
  });

  it('interleaves daily open-web free exploration (default 2/day) with platforms, persists counts, and prioritizes open-web windows', () => {
    const dir = makeTempDir('solis-openweb-sched-');
    const stateFile = join(dir, 'autonomous-explore-state.json');
    const cfg = readAutonomousExploreConfig({
      enabled: true,
      maxSessionsPerDay: 3,
      openWebEnabled: true,
      openWebMaxSessionsPerDay: 2,
      cooldownMinutes: 15,
      idleActivateMinutes: 15,
    });
    const t0 = new Date(2026, 11, 7, 10, 0, 0);
    const scheduler = new AutonomousExplorationScheduler({ stateFile, now: t0 });
    const modes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const ti = new Date(t0.getTime() + i * 15 * 60_000);
      const dec = scheduler.evaluate({ ...baseInput(ti), config: cfg });
      expect(dec.trigger).toBe(true);
      if (dec.trigger) {
        modes.push(`${dec.mode}:${dec.sessionNumberToday}/${dec.maxSessionsForMode}`);
        scheduler.recordStart(ti, dec.triggerKind, dec.mode);
      }
    }
    expect(modes).toEqual([
      'platforms:1/3',
      'open_web:1/2',
      'platforms:2/3',
      'open_web:2/2',
      'platforms:3/3',
    ]);
    const t6 = new Date(t0.getTime() + 5 * 15 * 60_000);
    expect(scheduler.evaluate({ ...baseInput(t6), config: cfg })).toEqual({
      trigger: false,
      reason: 'daily_quota_reached',
    });

    const reloaded = new AutonomousExplorationScheduler({ stateFile, now: t6 });
    const snap = reloaded.snapshot(cfg, t6);
    expect(snap.sessionsToday).toBe(3);
    expect(snap.openWebSessionsToday).toBe(2);
    expect(snap.openWebMaxSessionsPerDay).toBe(2);
    expect(snap.lastMode).toBe('platforms');

    const tomorrowWin = new Date(2026, 11, 8, 20, 30, 0);
    const winCfg = readAutonomousExploreConfig({
      enabled: true,
      openWebEnabled: true,
      openWebMaxSessionsPerDay: 2,
      openWebScheduledWindows: ['20:00-22:00'],
      idleActivateMinutes: 30,
    });
    expect(reloaded.evaluate({ ...baseInput(tomorrowWin), config: winCfg, quietSeconds: 30 })).toMatchObject({
      trigger: true,
      mode: 'open_web',
      triggerKind: 'scheduled',
      sessionNumberToday: 1,
      maxSessionsForMode: 2,
    });
  });
});

describe('Autonomous Web Exploration — Minimal-Priors Prompts', () => {
  const platforms = AUTONOMOUS_EXPLORE_PLATFORMS.map((id) => ({
    id,
    label: AUTONOMOUS_EXPLORE_PLATFORM_META[id].labelZh,
    entryUrl: AUTONOMOUS_EXPLORE_PLATFORM_META[id].entryUrl,
    interactAllowed: id === 'douyin',
  }));

  it('builds ZH prompt with verifiable facts, end_turn option, and no hardcoded search queries', () => {
    const text = buildAutonomousExplorePrompt({
      lang: 'zh',
      now: new Date(2026, 11, 7, 14, 30),
      triggerKind: 'idle',
      sessionNumberToday: 2,
      maxSessionsPerDay: 10,
      maxMinutesPerSession: 30,
      maxWritesPerSession: 4,
      muteAudio: true,
      allowSocialInteract: true,
      platforms,
      interestSummary: '独立游戏像素美术、手冲咖啡风味笔记',
    });
    expect(text).toContain('[autonomous-web-explore]');
    expect(text).toContain('今日第 2/10 次');
    expect(text).toContain('约 30 分钟');
    expect(text).toContain('end_turn');
    expect(text).toContain('独立游戏像素美术');
    expect(isAutonomousExploreTriggerTurn([userRecord(text)])).toBe(true);
  });

  it('builds EN read-only prompt cleanly when social interact is disabled', () => {
    const text = buildAutonomousExplorePrompt({
      lang: 'en',
      now: new Date(2026, 11, 7, 16, 0),
      triggerKind: 'scheduled',
      sessionNumberToday: 1,
      maxSessionsPerDay: 10,
      maxMinutesPerSession: 30,
      maxWritesPerSession: 0,
      muteAudio: true,
      allowSocialInteract: false,
      platforms: platforms.map((p) => ({ ...p, label: AUTONOMOUS_EXPLORE_PLATFORM_META[p.id].labelEn })),
    });
    expect(text).toContain('[autonomous-web-explore]');
    expect(text).toContain('Read-only browsing mode');
    expect(text).toContain('end_turn');
    expect(isAutonomousExploreTriggerTurn([userRecord(text)])).toBe(true);
  });

  it('builds open-web free exploration prompts in ZH and EN with unrestricted browsing and interaction guardrails', () => {
    const zh = buildAutonomousExplorePrompt({
      lang: 'zh',
      now: new Date(2026, 11, 7, 20, 15),
      mode: 'open_web',
      triggerKind: 'idle',
      sessionNumberToday: 1,
      maxSessionsPerDay: 2,
      maxMinutesPerSession: 30,
      maxWritesPerSession: 50,
      muteAudio: true,
      allowSocialInteract: true,
      platforms,
      interestSummary: '独立摄影画册、合成器音色设计',
    });
    expect(zh).toContain('[autonomous-web-explore]');
    expect(zh).toContain('[open-web]');
    expect(zh).toContain('今日开放探索第 1/2 次');
    expect(zh).toContain('browser_search(site="web")');
    expect(zh).toContain('点赞、收藏、关注或发表真诚的公开评论');
    expect(zh).toContain('不要立刻 end_turn');
    expect(zh).toContain('end_turn');
    expect(isAutonomousExploreTriggerTurn([userRecord(zh)])).toBe(true);

    const en = buildAutonomousExplorePrompt({
      lang: 'en',
      now: new Date(2026, 11, 7, 21, 0),
      mode: 'open_web',
      triggerKind: 'scheduled',
      sessionNumberToday: 2,
      maxSessionsPerDay: 2,
      maxMinutesPerSession: 30,
      maxWritesPerSession: 20,
      muteAudio: true,
      allowSocialInteract: true,
      platforms,
    });
    expect(en).toContain('[open-web]');
    expect(en).toContain('open-web session 2/2 today');
    expect(en).toContain('Unrestricted to the fixed platforms');
    expect(en).toContain('end_turn');
  });
});

describe('Autonomous Web Exploration — Tool Routing', () => {
  it('forces browser domain on autonomous exploration trigger turns and multi-platform URLs', () => {
    expect(isAutonomousExploreTriggerTurn([userRecord('[system] [autonomous-web-explore] 自由探索时间')])).toBe(true);
    expect(isAutonomousExploreTriggerTurn([userRecord('今天天气怎么样')])).toBe(false);

    const onTrigger = resolveRuntimeForcedDomains({
      records: [userRecord('[system] [autonomous-web-explore] 自由探索时间')],
    });
    expect(onTrigger.has('browser')).toBe(true);
    expect(onTrigger.has('douyin')).toBe(true);

    const onBilibili = resolveRuntimeForcedDomains({
      records: [userRecord('看看这个视频')],
      liveBrowserUrl: AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.entryUrl,
    });
    expect(onBilibili.has('browser')).toBe(true);
    expect(onBilibili.has('douyin')).toBe(true);

    const onBluesky = resolveRuntimeForcedDomains({
      records: [userRecord('刷一下动态')],
      liveBrowserUrl: AUTONOMOUS_EXPLORE_PLATFORM_META.bluesky.entryUrl,
    });
    expect(onBluesky.has('browser')).toBe(true);
    expect(onBluesky.has('douyin')).toBe(true);

    const onOpenWebSite = resolveRuntimeForcedDomains({
      records: [userRecord('继续看下一篇')],
      liveBrowserUrl: 'https://example.org/essays/light',
      autonomousExploreActive: true,
    });
    expect(onOpenWebSite.has('browser')).toBe(true);
    expect(onOpenWebSite.has('douyin')).toBe(true);
  });
});

describe('Autonomous Web Exploration — Browser Multi-Platform Safety & World State', () => {
  it('normalizes autonomous interact sites from arrays or Cortico config strings and respects explicit empty clearing', () => {
    const sites = normalizeAutonomousInteractSites([
      AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.siteDomain,
      AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.siteDomain,
      'unsupported.local',
    ]);
    expect(sites).toEqual([
      AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.siteDomain,
      AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.siteDomain,
    ]);
    expect(matchAutonomousExploreSite(AUTONOMOUS_EXPLORE_PLATFORM_META.xiaohongshu.entryUrl))
      .toBe(AUTONOMOUS_EXPLORE_PLATFORM_META.xiaohongshu.siteDomain);
    expect(matchAutonomousExploreSite('https://localhost/page')).toBeNull();

    // Real Cortico /api/config round-trip: type='string' coerces Solis Hub saves into comma-separated strings
    const group = companionGroup('zh');
    const coercedMulti = coerceGroupValues(group, {
      'permissions.browser.autonomousInteractSites': 'douyin.com, bilibili.com, xiaohongshu.com, unsupported.example',
      'companion.autonomousExplore.platforms': 'bilibili, bluesky, unknown',
      'companion.autonomousExplore.scheduledWindows': '12:30-14:00, 20:30-22:30',
    }, 'zh');
    expect('error' in coercedMulti).toBe(false);
    const cfgObj: Record<string, unknown> = {};
    if (!('error' in coercedMulti)) {
      for (const [k, v] of Object.entries(coercedMulti.values)) setByPath(cfgObj, k, v);
    }
    expect(readBrowserPermissions(cfgObj).autonomousInteractSites).toEqual([
      'douyin.com',
      'bilibili.com',
      'xiaohongshu.com',
    ]);
    const parsedExplore = readAutonomousExploreConfig((cfgObj.companion as Record<string, unknown>).autonomousExplore);
    expect(parsedExplore.platforms).toEqual(['bilibili', 'bluesky']);
    expect(parsedExplore.scheduledWindows).toEqual(['12:30-14:00', '20:30-22:30']);

    // Explicitly clearing autonomousInteractSites to "" disables popup-free interaction on ALL sites including Douyin
    const coercedEmpty = coerceGroupValues(group, {
      'permissions.browser.autonomousInteractSites': '',
    }, 'zh');
    expect('error' in coercedEmpty).toBe(false);
    const clearedCfg: Record<string, unknown> = { permissions: { browser: { actions: true, douyinAutonomousInteract: true } } };
    if (!('error' in coercedEmpty)) {
      for (const [k, v] of Object.entries(coercedEmpty.values)) setByPath(clearedCfg, k, v);
    }
    expect(readBrowserPermissions(clearedCfg).autonomousInteractSites).toEqual([]);
  });

  it('enforces popup-free write gate and backwards compatibility with douyinAutonomousInteract', () => {
    const makeRuntime = (overrides?: Partial<BrowserWorldRuntime['self']>): BrowserWorldRuntime => ({
      self: {
        actions: true,
        imageGeneration: true,
        imageSaving: true,
        mediaUpload: true,
        mediaDownload: true,
        douyinDirectPublish: false,
        douyinAutonomousInteract: true,
        autonomousInteractSites: [
          AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.siteDomain,
          AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.siteDomain,
        ],
        douyinDirectPublishAccountRef: '',
        geminiExcludedAccounts: [],
        googleExcludedAccounts: [],
        flowPartitionMode: 'shared',
        enabled: false,
        afterMinutes: 20,
        sessionMinutes: 90,
        sessionUnlimited: false,
        sound: false,
        topics: '',
        ...overrides,
      },
      isAutonomousExploreWriteAllowed: () => true,
    } as unknown as BrowserWorldRuntime);

    const pageOf = (url: string): PageState => ({ url } as PageState);

    expect(siteAutonomousInteractAllowed(makeRuntime(), pageOf(AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.entryUrl))).toBe(true);
    expect(siteAutonomousInteractAllowed(makeRuntime(), pageOf(AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.entryUrl))).toBe(true);
    expect(siteAutonomousInteractAllowed(makeRuntime(), pageOf(AUTONOMOUS_EXPLORE_PLATFORM_META.bluesky.entryUrl))).toBe(false);

    expect(siteAutonomousInteractAllowed(
      makeRuntime({ actions: false }),
      pageOf(AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.entryUrl),
    )).toBe(false);

    expect(siteAutonomousInteractAllowed(
      makeRuntime({ douyinAutonomousInteract: false }),
      pageOf(AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.entryUrl),
    )).toBe(false);

    // Explicit empty site allowlist disables popup-free interaction even on Douyin
    expect(siteAutonomousInteractAllowed(
      makeRuntime({ douyinAutonomousInteract: true, autonomousInteractSites: [] }),
      pageOf(AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.entryUrl),
    )).toBe(false);
  });

  it('detects risk-control notices across platforms and manages mute/quota/breaker in BrowserWorld', () => {
    expect(detectSiteRiskControlNotice(['请完成滑块验证后再试'])).toBeTruthy();
    expect(detectSiteRiskControlNotice(['操作过于频繁，请稍后再试'])).toBeTruthy();
    expect(detectSiteRiskControlNotice(['正常视频播放页面'])).toBeNull();

    const world = new BrowserWorld({} as unknown as ConstructorParameters<typeof BrowserWorld>[0]);
    expect(world.isAutonomousExploreMuted()).toBe(false);
    expect(world.remainingAutonomousWrites()).toBeNull();

    world.beginAutonomousExploreSession({
      muteAudio: true,
      maxWritesPerSession: 2,
      allowSocialInteract: true,
    });
    expect(world.isAutonomousExploreMuted()).toBe(true);
    expect(world.isAutonomousExploreWriteAllowed()).toBe(true);
    expect(world.remainingAutonomousWrites()).toBe(2);

    world.consumeAutonomousWriteQuota();
    expect(world.remainingAutonomousWrites()).toBe(1);
    world.consumeAutonomousWriteQuota();
    expect(world.remainingAutonomousWrites()).toBe(0);
    expect(world.isAutonomousExploreWriteAllowed()).toBe(false);

    const biliSite = AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.siteDomain;
    world.tripSiteWriteBreaker(biliSite, '检测到安全验证');
    expect(world.getSiteWriteBreaker(biliSite)?.reason).toBe('检测到安全验证');
    expect(world.getSiteWriteBreaker(AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.siteDomain)).toBeNull();

    world.endAutonomousExploreSession();
    expect(world.isAutonomousExploreMuted()).toBe(false);
    expect(world.remainingAutonomousWrites()).toBeNull();

    // High user-configured write budget (up to MAX_AUTONOMOUS_WRITES_PER_SESSION) is preserved, over-limit clamped
    world.beginAutonomousExploreSession({
      mode: 'open_web',
      muteAudio: true,
      maxWritesPerSession: 100,
      allowSocialInteract: true,
    });
    expect(world.isAutonomousExploreActive()).toBe(true);
    expect(world.isOpenWebExploreActive()).toBe(true);
    expect(world.remainingAutonomousWrites()).toBe(100);
    const openWebPage = {
      url: 'https://example.org/blog/post-42',
      title: 'Open Web Article',
      header: '',
      content: '',
      footer: '',
      video: null,
      account: null,
    } as PageState;
    const openWebRuntime = {
      self: {
        actions: true,
        douyinAutonomousInteract: true,
        douyinDirectPublishAccountRef: '',
        autonomousInteractSites: ['douyin.com'],
      },
      isAutonomousExploreWriteAllowed: () => world.isAutonomousExploreWriteAllowed(),
      isOpenWebExploreActive: () => world.isOpenWebExploreActive(),
    } as unknown as BrowserWorldRuntime;
    expect(siteAutonomousInteractAllowed(openWebRuntime, openWebPage)).toBe(true);
    expect(siteAutonomousInteractAllowed(openWebRuntime, { ...openWebPage, url: 'http://localhost:3000/admin' })).toBe(false);
    expect(siteAutonomousInteractAllowed(openWebRuntime, { ...openWebPage, url: 'http://127.0.0.1:8080/' })).toBe(false);

    world.beginAutonomousExploreSession({
      mode: 'platforms',
      muteAudio: true,
      maxWritesPerSession: MAX_AUTONOMOUS_WRITES_PER_SESSION + 200,
      allowSocialInteract: true,
    });
    expect(world.isOpenWebExploreActive()).toBe(false);
    expect(world.remainingAutonomousWrites()).toBe(MAX_AUTONOMOUS_WRITES_PER_SESSION);
    expect(siteAutonomousInteractAllowed(openWebRuntime, openWebPage)).toBe(false);
    world.endAutonomousExploreSession();

    // Session TTL auto-expires stale sessions if the model called end_turn without opening the browser
    world.beginAutonomousExploreSession({
      muteAudio: true,
      maxWritesPerSession: 1,
      allowSocialInteract: true,
      ttlMs: 1,
    });
    if (world.autonomousExploreSession) {
      world.autonomousExploreSession.expiresAt = Date.now() - 10;
    }
    expect(world.isAutonomousExploreMuted()).toBe(false);
    expect(world.remainingAutonomousWrites()).toBeNull();
    expect(world.isAutonomousExploreWriteAllowed()).toBe(true);
  });
});

describe('Autonomous Web Exploration — Desensitized Growth Interest Summary', () => {
  it('returns only non-quarantined topics without leaking URLs', () => {
    const dir = makeTempDir('solis-growth-summary-');
    const nowMs = Date.UTC(2026, 11, 7, 10, 0, 0);
    const engine = new ContinuousGrowthEngine({
      growthDir: dir,
      now: () => new Date(nowMs),
    });
    engine.graph.upsertInterestNode({
      topic: '复古胶片调色质感',
      category: 'aesthetic',
      summary: '光影层次研究',
      importance: 0.9,
      sourceId: 'src_bili',
      sourceUrl: AUTONOMOUS_EXPLORE_PLATFORM_META.bilibili.entryUrl,
      quarantineUntil: null,
    });
    engine.graph.upsertInterestNode({
      topic: '敏感争议热梗',
      category: 'meme',
      summary: '冷静池内容',
      importance: 0.95,
      sourceId: 'src_dy',
      sourceUrl: AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.entryUrl,
      quarantineUntil: nowMs + 86_400_000,
    });

    const summary = engine.getExplorationPreferenceSummary(5);
    expect(summary).toBeTruthy();
    expect(summary).toContain('复古胶片调色质感');
    expect(summary).not.toContain('敏感争议热梗');
    expect(summary).not.toContain('https://');
    engine.close();
  });
});

describe('Autonomous Web Exploration — Live Guardrails Regression (activeCreatorTask & browserBusy)', () => {
  const dummyCtx: ToolCallContext = {
    role: 'main',
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as unknown as ToolCallContext;

  const exploreCfg = readAutonomousExploreConfig({
    enabled: true,
    idleActivateMinutes: 15,
    cooldownMinutes: 15,
    openWebEnabled: false,
  });

  function rewriteTaskUpdatedAt(taskFile: string, iso: string | undefined): void {
    const parsed = JSON.parse(readFileSync(taskFile, 'utf8')) as Record<string, unknown>;
    if (iso === undefined) delete parsed.updatedAt;
    else parsed.updatedAt = iso;
    writeFileSync(taskFile, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }

  it('ignores idle drafts, pending-approval READY, paused, and stale creator tasks, blocking only active creator execution', async () => {
    const root = makeTempDir('solis-creator-busy-');
    const workspaceDir = join(root, 'workspace');
    const runtimeDir = join(root, 'runtime');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    const creator = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir,
      runtimeDir,
      disableBackgroundTimers: true,
      disableOnlineBgm: true,
    });

    const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
    const now = new Date(nowMs);
    const scheduler = new AutonomousExplorationScheduler({ now });

    // Parked / historical unfinished tasks: hasActiveUnfinishedTasks() stays true for handoff routing,
    // but hasRunningCreatorPipeline() must return false so autonomous exploration is NOT blocked.
    creator.store.initTask({ taskId: 'dy_idle_draft', track: 'douyin-companion', topic: '旧草稿' }, null);
    creator.store.updateTask('douyin-companion', 'dy_ready_wait', { status: 'READY', title: '待发缓冲' });
    creator.store.updateTask('xhs-coffee', 'xhs_quota_wait', { status: 'WAITING_QUOTA', title: '等额度' });
    creator.store.updateTask('xhs-coffee', 'xhs_manual', { status: 'MANUAL_INTERVENTION', title: '待人工' });

    // Stale GENERATING / QA / PUBLISHING tasks older than CREATOR_ACTIVE_EXECUTION_TTL_MS must also NOT block.
    creator.store.updateTask('douyin-companion', 'dy_stale_gen', { status: 'GENERATING', title: '陈旧生图' });
    rewriteTaskUpdatedAt(
      creator.store.taskFile('douyin-companion', 'dy_stale_gen'),
      new Date(nowMs - CREATOR_ACTIVE_EXECUTION_TTL_MS - 60_000).toISOString(),
    );
    creator.store.updateTask('douyin-companion', 'dy_missing_ts', { status: 'PUBLISHING', title: '缺时间戳' });
    rewriteTaskUpdatedAt(creator.store.taskFile('douyin-companion', 'dy_missing_ts'), undefined);

    expect(creator.hasActiveUnfinishedTasks()).toBe(true);
    expect(creator.hasRunningCreatorPipeline({ nowMs })).toBe(false);

    const allowedDecision = scheduler.evaluate({
      now,
      config: exploreCfg,
      quietSeconds: 20 * 60,
      quietHoursActive: false,
      pomodoroActive: false,
      resourcePaused: false,
      browserBusy: false,
      activeCreatorTask: creator.hasRunningCreatorPipeline({ nowMs }),
    });
    expect(allowedDecision.trigger).toBe(true);

    // Fresh actively advancing task within TTL blocks autonomous exploration.
    creator.store.updateTask('douyin-companion', 'dy_live_qa', { status: 'QA', title: '正在质检' });
    rewriteTaskUpdatedAt(
      creator.store.taskFile('douyin-companion', 'dy_live_qa'),
      new Date(nowMs - 2 * 60_000).toISOString(),
    );
    expect(creator.hasRunningCreatorPipeline({ nowMs })).toBe(true);

    const blockedByFreshTask = scheduler.evaluate({
      now,
      config: exploreCfg,
      quietSeconds: 20 * 60,
      quietHoursActive: false,
      pomodoroActive: false,
      resourcePaused: false,
      browserBusy: false,
      activeCreatorTask: creator.hasRunningCreatorPipeline({ nowMs }),
    });
    expect(blockedByFreshTask).toEqual({ trigger: false, reason: 'creator_task_active' });

    // Once that task ages out past TTL, only runtime locks keep it busy.
    rewriteTaskUpdatedAt(
      creator.store.taskFile('douyin-companion', 'dy_live_qa'),
      new Date(nowMs - CREATOR_ACTIVE_EXECUTION_TTL_MS - 1_000).toISOString(),
    );
    expect(creator.hasRunningCreatorPipeline({ nowMs })).toBe(false);

    let releaseLock: () => void = () => {};
    creator.rerenderLocks.set('dy_live_qa', new Promise<void>((resolve) => { releaseLock = resolve; }));
    expect(creator.hasRunningCreatorPipeline({ nowMs })).toBe(true);
    creator.rerenderLocks.delete('dy_live_qa');
    releaseLock();
    expect(creator.hasRunningCreatorPipeline({ nowMs })).toBe(false);

    // In-flight non-readonly creator tool call sets activePipelineCalls > 0 and clears on completion.
    const origUpdate = creator.store.updateTask.bind(creator.store);
    let busyDuringToolCall = false;
    creator.store.updateTask = (...args) => {
      busyDuringToolCall = creator.hasRunningCreatorPipeline({ nowMs });
      return origUpdate(...args);
    };
    const taskTool = creator.tools().find((t) => t.name === 'creator_task')!;
    await taskTool.handler({ action: 'update', track: 'douyin-companion', taskId: 'dy_idle_draft', title: '改标题' }, dummyCtx);
    expect(busyDuringToolCall).toBe(true);
    expect(creator.activePipelineCalls).toBe(0);
    expect(creator.hasRunningCreatorPipeline({ nowMs })).toBe(false);
  });

  it('does not treat an open idle browser page as browserBusy, blocking only active tasks, locks, login pages, or recent foreground use', async () => {
    const idlePage = (url: string): PageState => ({
      url,
      title: 'Idle Page',
      header: '',
      content: 'hello',
      footer: '',
      video: null,
      account: null,
    } as PageState);

    let releaseInFlightOpen: () => void = () => {};
    const world = new BrowserWorld({
      bridge: {
        call: async (op, args) => {
          if (op === 'open') {
            if (args?.url === 'https://example.org/slow') {
              await new Promise<void>((resolve) => { releaseInFlightOpen = resolve; });
            }
            return {
              url: String(args?.url ?? 'https://www.bilibili.com/'),
              title: 'Bilibili',
              header: '',
              content: 'feed',
              footer: '',
            };
          }
          return null;
        },
        onEvent: () => () => {},
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
    });

    const nowMs = Date.UTC(2026, 11, 9, 14, 0, 0);
    const now = new Date(nowMs);
    const scheduler = new AutonomousExplorationScheduler({ now });

    // Closed browser is not busy.
    expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(false);

    // Open window resting on normal idle pages must NOT be treated as browserBusy.
    world.started = nowMs - 20 * 60_000;
    world.ended = false;
    for (const url of [
      'https://www.bilibili.com/video/BV1xx411c7mD',
      'https://www.douyin.com/',
      'https://example.org/blog/oauth-guide',
    ]) {
      world.lastState = idlePage(url);
      expect(world.currentPageUrl()).toBe(url);
      expect(isLoginOrAuthPage(url)).toBe(false);
      expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(false);
    }

    const idleEval = scheduler.evaluate({
      now,
      config: exploreCfg,
      quietSeconds: 20 * 60,
      quietHoursActive: false,
      pomodoroActive: false,
      resourcePaused: false,
      browserBusy: world.isBusyForAutonomousExplore({ nowMs }),
      activeCreatorTask: false,
    });
    expect(idleEval.trigger).toBe(true);

    // Explicit login / OAuth / SSO pages block autonomous exploration.
    for (const loginUrl of [
      'https://accounts.google.com/v3/signin/identifier',
      'https://passport.bilibili.com/login',
      'https://discord.com/login',
      'https://sso.douyin.com/',
    ]) {
      world.lastState = idlePage(loginUrl);
      expect(isLoginOrAuthPage(loginUrl)).toBe(true);
      expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(true);
    }
    world.lastState = idlePage('https://www.bilibili.com/');
    expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(false);

    // Runtime locks (delegated task, image submit, publishing, image polling) block autonomous exploration.
    world.delegatedTaskBusy = true;
    expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(true);
    expect(scheduler.evaluate({
      now,
      config: exploreCfg,
      quietSeconds: 20 * 60,
      quietHoursActive: false,
      pomodoroActive: false,
      resourcePaused: false,
      browserBusy: world.isBusyForAutonomousExplore({ nowMs }),
      activeCreatorTask: false,
    })).toEqual({ trigger: false, reason: 'browser_busy' });
    world.delegatedTaskBusy = false;

    world.imagePollingActive = true;
    expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(true);
    world.imagePollingActive = false;

    world.publishing = true;
    expect(world.isBusyForAutonomousExplore({ nowMs })).toBe(true);
    world.publishing = false;

    // In-flight browser tool call blocks while running; explicit foreground open holds grace window then expires.
    const openTool = world.tools().find((t) => t.name === 'browser_open')!;
    const pendingOpen = openTool.handler({ url: 'https://example.org/slow' }, dummyCtx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(world.activeToolCalls).toBe(1);
    expect(world.isBusyForAutonomousExplore()).toBe(true);
    releaseInFlightOpen();
    await pendingOpen;
    expect(world.activeToolCalls).toBe(0);

    // Immediately after explicit foreground open, grace window protects user foreground interaction.
    const afterOpenMs = world.lastForegroundInteractionAt;
    expect(afterOpenMs).toBeGreaterThan(0);
    expect(world.isBusyForAutonomousExplore({ nowMs: afterOpenMs + 60_000 })).toBe(true);
    // Once idle beyond BROWSER_FOREGROUND_INTERACTION_GRACE_MS, the resting page no longer blocks.
    expect(
      world.isBusyForAutonomousExplore({ nowMs: afterOpenMs + BROWSER_FOREGROUND_INTERACTION_GRACE_MS + 1_000 }),
    ).toBe(false);

    // Closing the window clears foreground interaction timestamp cleanly.
    world.finish(false);
    expect(world.lastForegroundInteractionAt).toBe(0);
    expect(world.isBusyForAutonomousExplore()).toBe(false);
  });
});
