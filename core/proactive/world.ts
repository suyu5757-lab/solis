/**
 * Native Coopanion World for Proactive Heartbeat inspection, Focus/Music awareness, and Pomodoro timer.
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptVars, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { ModelLanguage } from '../language.ts';
import type { ProactiveHeartbeatConfig } from './config.ts';
import type { DesktopContextMonitor, PomodoroManager } from './desktop-context.ts';
import { PROACTIVE_TOOL_DECLS } from './tools.ts';

export const PROACTIVE_WORLD_ID = 'proactive';

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};

export interface ProactiveWorldOptions {
  modelLanguage: () => ModelLanguage;
  heartbeatConfig: () => ProactiveHeartbeatConfig;
  monitor: DesktopContextMonitor;
  pomodoro: PomodoroManager;
  nextWakeAt?: () => number | null;
  autonomousExploreStatus?: () => Record<string, unknown> | null;
}

export class ProactiveWorld implements World {
  readonly id = PROACTIVE_WORLD_ID;

  constructor(private readonly opts: ProactiveWorldOptions) {}

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const cfg = this.opts.heartbeatConfig();
    const pomodoro = this.opts.pomodoro.status();
    return {
      label: en ? 'Proactive & Focus' : '主动陪伴与专注',
      lamps: [{
        label: en ? 'Proactive heartbeat' : '主动心跳',
        state: cfg.enabled ? 'online' : 'offline',
        hint: cfg.enabled
          ? (pomodoro?.active
            ? (en ? `Pomodoro active (${pomodoro.remainingMinutes}m left)` : `番茄钟进行中（剩 ${pomodoro.remainingMinutes} 分钟）`)
            : (en ? `Interval ${cfg.minMinutes}-${cfg.maxMinutes}m` : `心跳间隔 ${cfg.minMinutes}-${cfg.maxMinutes} 分钟`))
          : (en ? 'Disabled' : '未启用'),
      }],
      panels: [{
        id: 'status',
        title: en ? 'Proactive & focus status' : '主动陪伴与专注状态',
        getMethods: ['state'],
      }],
      invoke: async (panel, method) => {
        if (panel !== 'status' || method !== 'state') throw new Error(`no method ${panel}.${method}`);
        const liveCfg = this.opts.heartbeatConfig();
        const nextWakeAt = this.opts.nextWakeAt?.() ?? null;
        const autonomousExplore = this.opts.autonomousExploreStatus?.() ?? null;
        return {
          enabled: liveCfg.enabled,
          heartbeatRange: `${liveCfg.minMinutes}-${liveCfg.maxMinutes}`,
          quietHours: liveCfg.quietHoursStart && liveCfg.quietHoursEnd
            ? `${liveCfg.quietHoursStart}-${liveCfg.quietHoursEnd}`
            : null,
          nextWakeAt: nextWakeAt ? new Date(nextWakeAt).toISOString() : null,
          pomodoro: this.opts.pomodoro.status(),
          ...(autonomousExplore ? { autonomousExplore } : {}),
        };
      },
      promptDocs: [{
        key: 'worlds.proactive.envPrompt',
        title: en ? 'Proactive heartbeat & focus environment' : '主动心跳与专注陪伴环境',
        description: en
          ? 'Describes random proactive check-ins, Pomodoro timer, and privacy-safe desktop/music awareness.'
          : '描述 1–40 分钟随机主动心跳、番茄钟与隐私安全桌面/音乐感知能力。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
        vars: [
          { name: 'heartbeatRange', description: en ? 'Random heartbeat interval range in minutes.' : '随机心跳间隔范围（分钟）。' },
          { name: 'quietHours', description: en ? 'Configured quiet hours.' : '免打扰时段。' },
        ],
      }],
    };
  }

  envPromptVars(): WorldEnvPromptVars {
    const cfg = this.opts.heartbeatConfig();
    const quietHours = cfg.quietHoursStart && cfg.quietHoursEnd
      ? `${cfg.quietHoursStart}-${cfg.quietHoursEnd}`
      : (this.opts.modelLanguage() === 'en' ? 'none' : '无');
    return {
      heartbeatRange: `${cfg.minMinutes}-${cfg.maxMinutes}`,
      quietHours,
    };
  }

  async start(): Promise<void> {
    this.opts.monitor.start();
  }

  async stop(): Promise<void> {
    this.opts.monitor.stop();
    this.opts.pomodoro.stop();
  }

  tools(): ToolDef[] {
    return PROACTIVE_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args, ctx) => this.run(decl.name, args, ctx),
    }));
  }

  private async run(tool: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    if (ctx.signal?.aborted) {
      return { text: '[proactive] aborted', failed: true };
    }
    if (tool === 'proactive_status') {
      const snap = await this.opts.monitor.sampleOnce();
      const cfg = this.opts.heartbeatConfig();
      const nextWakeAt = this.opts.nextWakeAt?.() ?? null;
      const autonomousExplore = this.opts.autonomousExploreStatus?.() ?? null;
      const payload = {
        heartbeat: {
          enabled: cfg.enabled,
          minMinutes: cfg.minMinutes,
          maxMinutes: cfg.maxMinutes,
          quietHours: cfg.quietHoursStart && cfg.quietHoursEnd ? `${cfg.quietHoursStart}-${cfg.quietHoursEnd}` : null,
          nextWakeAt: nextWakeAt ? new Date(nextWakeAt).toISOString() : null,
          nextWakeInMinutes: nextWakeAt ? Math.max(0, Math.round((nextWakeAt - Date.now()) / 60_000)) : null,
        },
        desktop: {
          appName: snap.appName,
          category: snap.category,
          sameAppMinutes: snap.sameAppMinutes,
          continuousCodingMinutes: snap.continuousCodingMinutes,
          focusAlertMinutes: cfg.focusAlertMinutes,
        },
        music: snap.nowPlaying,
        pomodoro: this.opts.pomodoro.status(),
        ...(autonomousExplore ? { autonomousExplore } : {}),
      };
      return { text: JSON.stringify(payload, null, 2) };
    }
    if (tool === 'focus_pomodoro') {
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      if (action === 'start') {
        const mins = typeof args.minutes === 'number' && Number.isFinite(args.minutes) ? args.minutes : 25;
        const label = typeof args.label === 'string' ? args.label : '专注时间';
        const session = this.opts.pomodoro.start(mins, label);
        return { text: JSON.stringify({ ok: true, event: 'started', session }, null, 2) };
      }
      if (action === 'stop') {
        const stopped = this.opts.pomodoro.stop();
        return { text: JSON.stringify({ ok: true, event: stopped ? 'stopped' : 'not_running' }, null, 2) };
      }
      if (action === 'status') {
        return { text: JSON.stringify({ ok: true, session: this.opts.pomodoro.status() }, null, 2) };
      }
      return { text: '[proactive] invalid action; expected start | status | stop', failed: true };
    }
    return { text: `[proactive] unknown tool: ${tool}`, failed: true };
  }
}
