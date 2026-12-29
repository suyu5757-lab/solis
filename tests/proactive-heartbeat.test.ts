import { describe, expect, it } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import {
  isWithinQuietHours,
  pickRandomHeartbeatMinutes,
  readProactiveHeartbeat,
} from '../core/proactive/config.ts';
import { classifyAppName, DesktopContextMonitor, PomodoroManager, parseHidIdleSeconds, selectOwnerProactiveChannel } from '../core/proactive/desktop-context.ts';
import { buildPomodoroCompletePrompt, buildProactiveTickPrompt } from '../core/proactive/prompt.ts';
import { ProactiveWorld } from '../core/proactive/world.ts';

describe('Proactive Random Heartbeat & Desktop Awareness', () => {
  it('picks uniformly random minutes within [1, 40] and respects quiet hours', () => {
    const cfg = readProactiveHeartbeat({
      companion: {
        proactiveHeartbeat: {
          enabled: true,
          minMinutes: 1,
          maxMinutes: 40,
          quietHoursStart: '02:00',
          quietHoursEnd: '08:00',
        },
      },
    });
    expect(cfg.enabled).toBe(true);
    const seen = new Set<number>();
    for (let i = 0; i < 200; i += 1) {
      const m = pickRandomHeartbeatMinutes(cfg);
      expect(m).toBeGreaterThanOrEqual(1);
      expect(m).toBeLessThanOrEqual(40);
      seen.add(m);
    }
    expect(seen.size).toBeGreaterThan(15);

    expect(isWithinQuietHours(new Date('2026-11-23T03:30:00'), '02:00', '08:00')).toBe(true);
    expect(isWithinQuietHours(new Date('2026-11-23T08:00:00'), '02:00', '08:00')).toBe(false);
    expect(isWithinQuietHours(new Date('2026-11-23T23:59:00'), '02:00', '08:00')).toBe(false);
  });

  it('masks private apps (WeChat/1Password) and classifies coding/entertainment apps', () => {
    expect(classifyAppName('WeChat')).toEqual({ appName: null, category: 'private' });
    expect(classifyAppName('微信')).toEqual({ appName: null, category: 'private' });
    expect(classifyAppName('1Password')).toEqual({ appName: null, category: 'private' });
    expect(classifyAppName('Cursor')).toEqual({ appName: 'Cursor', category: 'coding' });
    expect(classifyAppName('Bilibili')).toEqual({ appName: 'Bilibili', category: 'entertainment' });
  });

  it('builds rich proactive prompt with desktop focus + music + topic rotation', () => {
    const first = buildProactiveTickPrompt({
      lang: 'zh',
      now: new Date('2026-11-23T21:15:00'),
      quietSeconds: 12 * 60,
      desktop: {
        capturedAt: Date.now(),
        appName: 'Cursor',
        category: 'coding',
        sameAppMinutes: 95,
        dwellSeconds: 5700,
        frontAppFullscreen: false,
        continuousCodingMinutes: 95,
        nowPlaying: { player: 'Music', track: '夜曲', artist: '周杰伦' },
      },
      pomodoro: null,
      focusAlertMinutes: 90,
      lastTopic: null,
    });
    expect(first.text).toContain('Cursor');
    expect(first.text).toContain('夜曲');
    expect(first.text).toContain('95 分钟');

    const second = buildProactiveTickPrompt({
      lang: 'zh',
      now: new Date('2026-11-23T21:30:00'),
      quietSeconds: 15 * 60,
      desktop: {
        capturedAt: Date.now(),
        appName: 'Cursor',
        category: 'coding',
        sameAppMinutes: 110,
        dwellSeconds: 6600,
        frontAppFullscreen: false,
        continuousCodingMinutes: 110,
        nowPlaying: null,
      },
      pomodoro: null,
      focusAlertMinutes: 90,
      lastTopic: first.topic,
    });
    expect(second.topic).not.toBe(first.topic);
    expect(buildPomodoroCompletePrompt('zh', '写代码', 25)).toContain('25 分钟');
  });

  it('runs proactive_status and focus_pomodoro tools cleanly', async () => {
    const completed: Array<{ label: string; durationMinutes: number }> = [];
    const monitor = new DesktopContextMonitor({ desktopAwareness: () => true, musicAwareness: () => true });
    const pomodoro = new PomodoroManager((done) => completed.push(done));
    const world = new ProactiveWorld({
      modelLanguage: () => 'zh',
      heartbeatConfig: () => readProactiveHeartbeat({}),
      monitor,
      pomodoro,
      nextWakeAt: () => Date.now() + 18 * 60_000,
    });
    const byName = new Map(world.tools().map((t) => [t.name, t]));
    const ctx = { role: 'main', log: { info() {}, warn() {}, error() {}, debug() {}, trace() {}, emit() {}, child() { return this; } } } as unknown as ToolCallContext;

    const startOut = await byName.get('focus_pomodoro')!.handler({ action: 'start', minutes: 25, label: '写心跳引擎' }, ctx) as { text: string };
    expect(JSON.parse(startOut.text).event).toBe('started');

    const statusOut = await byName.get('proactive_status')!.handler({}, ctx) as { text: string };
    const statusJson = JSON.parse(statusOut.text);
    expect(statusJson.heartbeat.minMinutes).toBe(2);
    expect(statusJson.heartbeat.maxMinutes).toBe(18);
    expect(statusJson.pomodoro.label).toBe('写心跳引擎');

    const stopOut = await byName.get('focus_pomodoro')!.handler({ action: 'stop' }, ctx) as { text: string };
    expect(JSON.parse(stopOut.text).event).toBe('stopped');
    expect(completed.length).toBe(0);
    await world.stop();
  });

  it('includes desensitized WeChat social pulse, growth digest, and expanded interaction topics', () => {
    const seenTopics = new Set<string>();
    for (let i = 0; i < 80; i += 1) {
      const built = buildProactiveTickPrompt({
        lang: 'zh',
        now: new Date('2026-11-25T15:30:00'),
        quietSeconds: 8 * 60,
        desktop: {
          capturedAt: Date.now(),
          appName: null,
          category: 'unknown',
          sameAppMinutes: 0,
          dwellSeconds: 0,
          frontAppFullscreen: false,
          continuousCodingMinutes: 0,
          nowPlaying: null,
        },
        pomodoro: null,
        focusAlertMinutes: 60,
        lastTopic: null,
        socialPulse: { mood: 'excited', highlight: '刚刚在微信群里现学了一张好玩的新表情包「我不信」' },
        socialDigest: '近 24 小时在微信互动了 2 位对象；新学会 1 张梗图。',
      });
      expect(built.text).toContain('刚刚在微信群里现学了一张好玩的新表情包');
      expect(built.text).toContain('近期微信社交小成长（已脱敏）');
      seenTopics.add(built.topic);
    }
    expect(seenTopics.has('wechat_social_share')).toBe(true);
    expect(seenTopics.has('micro_game')).toBe(true);
    expect(seenTopics.has('curiosity_spark')).toBe(true);
    expect(seenTopics.has('mood_checkin')).toBe(true);
  });
});


describe('W12 HID idle routing', () => {
  it('parses only numeric HID idle time and routes away at 25 minutes with fresh evidence', () => {
    expect(parseHidIdleSeconds('"HIDIdleTime" = 1500000000000')).toBe(1500);
    expect(parseHidIdleSeconds('"HIDIdleTime" = invalid')).toBeNull();
    const now = Date.now();
    const base = { capturedAt: now, appName: null, category: 'unknown' as const,
      sameAppMinutes: 0, dwellSeconds: 0, frontAppFullscreen: false, continuousCodingMinutes: 0, nowPlaying: null };
    expect(selectOwnerProactiveChannel({ ...base, idleSeconds: 599 }, now)).toBe('desktop');
    expect(selectOwnerProactiveChannel({ ...base, idleSeconds: 1499 }, now)).toBe('desktop');
    expect(selectOwnerProactiveChannel({ ...base, idleSeconds: 1500 }, now)).toBe('wechat');
    expect(selectOwnerProactiveChannel({ ...base, idleSeconds: null }, now)).toBe('desktop');
    expect(selectOwnerProactiveChannel({ ...base, capturedAt: now - 180001, idleSeconds: 9999 }, now)).toBe('desktop');
  });
});
