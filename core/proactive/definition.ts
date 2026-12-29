/**
 * Definition for Coopanion's bundled Proactive Heartbeat, Focus Pomodoro & Desktop Awareness World.
 */
import type { Language } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import type { ModelLanguage } from '../language.ts';
import type { ProactiveHeartbeatConfig } from './config.ts';
import type { DesktopContextMonitor, PomodoroManager } from './desktop-context.ts';
import { PROACTIVE_TOOL_DECLS } from './tools.ts';
import { PROACTIVE_WORLD_ID, ProactiveWorld } from './world.ts';

export const PROACTIVE_ID = PROACTIVE_WORLD_ID;

export interface ProactiveAssembly {
  modelLanguage: () => ModelLanguage;
  language?: () => Language;
  heartbeatConfig: () => ProactiveHeartbeatConfig;
  monitor: DesktopContextMonitor;
  pomodoro: PomodoroManager;
  nextWakeAt?: () => number | null;
  autonomousExploreStatus?: () => Record<string, unknown> | null;
}

const SUMMARIES = {
  proactive_status: {
    zh: '查询当前随机主动心跳设置、前台软件专注时长、正在播放的音乐（Apple Music/Spotify）与番茄钟进度。',
    en: 'Reads proactive heartbeat settings, frontmost app focus duration, Apple Music/Spotify track, and Pomodoro status.',
  },
  focus_pomodoro: {
    zh: '开启、查询或停止专注番茄钟；到点后系统自动唤醒并提醒休息。',
    en: 'Starts, checks, or stops a local Pomodoro timer with automatic wake-up on completion.',
  },
} as const;

export function proactiveDefinition(assembly: ProactiveAssembly): WorldDefinition<WorldSection> {
  return {
    id: PROACTIVE_ID,
    get label() {
      const language = assembly.language?.();
      return language === 'zh' || language === 'zh-Hant' ? '主动陪伴与专注' : 'Proactive & Focus';
    },
    defaults: () => ({ enabled: true }),
    create: () => new ProactiveWorld({
      modelLanguage: assembly.modelLanguage,
      heartbeatConfig: assembly.heartbeatConfig,
      monitor: assembly.monitor,
      pomodoro: assembly.pomodoro,
      nextWakeAt: assembly.nextWakeAt,
      autonomousExploreStatus: assembly.autonomousExploreStatus,
    }),
    describe: {
      tools: describeTools(PROACTIVE_TOOL_DECLS, SUMMARIES),
      events: [],
    },
  };
}
