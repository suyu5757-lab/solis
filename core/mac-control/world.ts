/**
 * Native Coopanion World for macOS Personal Assistant Control (L1 + L2 + L3).
 *
 * Upholds the three-zero dormancy invariant when disabled (`capabilities.macControl === false`):
 *   - `envPromptVars()` returns `null` (0 bytes injected);
 *   - `tools()` returns `[]` (0 tool schemas exposed);
 *   - 0 background processes or timers started.
 *
 * Also enforces defense-in-depth isolation: rejects any call whose `ctx.role === 'wechat-social'`.
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldEnvPromptVars,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { ModelLanguage } from '../language.ts';
import { MacControlActions, type MacControlExecutorDeps } from './actions.ts';
import { macControlConfigGroup, type MacControlConfig } from './config.ts';
import { MAC_CONTROL_TOOL_DECLS } from './tools.ts';

export const MAC_CONTROL_WORLD_ID = 'mac-control';

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};

export interface MacControlWorldOptions extends MacControlExecutorDeps {
  modelLanguage: () => ModelLanguage;
  enabled: () => boolean;
  config: () => MacControlConfig;
  getSkillPlaybooksHint?: () => string | null;
}

export class MacControlWorld implements World {
  readonly id = MAC_CONTROL_WORLD_ID;
  private readonly actions: MacControlActions;
  private todayDateKey = '';
  private todayActionCount = 0;

  constructor(private readonly opts: MacControlWorldOptions) {
    this.actions = new MacControlActions({
      execFile: opts.execFile,
      confirm: opts.confirm,
      policyEnv: opts.policyEnv,
      workspaceRoot: opts.workspaceRoot,
      extraAuthorizedRoots: opts.extraAuthorizedRoots,
      authorizeDir: opts.authorizeDir,
    });
  }

  private bumpActionCount(): void {
    const key = new Date().toISOString().slice(0, 10);
    if (key !== this.todayDateKey) {
      this.todayDateKey = key;
      this.todayActionCount = 0;
    }
    this.todayActionCount += 1;
  }

  private getTodayActionCount(): number {
    const key = new Date().toISOString().slice(0, 10);
    return key === this.todayDateKey ? this.todayActionCount : 0;
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const on = this.opts.enabled();
    const cfg = this.opts.config();
    return {
      label: en ? 'Mac Local Control' : 'Mac 本机控制',
      lamps: [{
        label: en ? 'Mac control' : '本机控制',
        state: on ? 'online' : 'offline',
        hint: on
          ? (en ? `${cfg.authorizedDirs.length} authorized folders` : `已授权 ${cfg.authorizedDirs.length} 个目录`)
          : (en ? 'Disabled' : '已关闭'),
      }],
      config: [macControlConfigGroup(language)],
      invoke: async (panel, method) => {
        if (panel !== 'status' || method !== 'state') {
          throw new Error(`no method ${panel}.${method}`);
        }
        const liveOn = this.opts.enabled();
        const liveCfg = this.opts.config();
        // Strictly desensitized status payload: only switch flags, configured folder labels, and daily counter.
        return {
          enabled: liveOn,
          authorizedDirs: [...liveCfg.authorizedDirs],
          autoAllowL2Organize: liveCfg.autoAllowL2Organize,
          confirmTrash: liveCfg.confirmTrash,
          allowL3Commands: liveCfg.allowL3Commands,
          confirmL3Commands: liveCfg.confirmL3Commands,
          todayActionCount: this.getTodayActionCount(),
        };
      },
      promptDocs: [{
        key: 'worlds.mac-control.envPrompt',
        title: en ? 'Mac local control environment' : 'Mac 本机控制环境',
        description: en
          ? 'Describes authorized folders and L1/L2/L3 macOS personal assistant capabilities.'
          : '描述已授权本地目录与 L1/L2/L3 macOS 本机控制边界。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
        vars: [
          { name: 'authorizedDirs', description: en ? 'Configured authorized directories.' : '已授权目录列表。' },
        ],
      }],
    };
  }

  envPromptVars(): WorldEnvPromptVars | null {
    if (!this.opts.enabled()) return null;
    const cfg = this.opts.config();
    const dirs = cfg.authorizedDirs.length > 0
      ? cfg.authorizedDirs.join(', ')
      : (this.opts.modelLanguage() === 'en' ? 'workspace only' : '仅工作区');
    const playbooks = this.opts.getSkillPlaybooksHint?.()?.trim() ?? '';
    return {
      authorizedDirs: dirs,
      ...(playbooks ? { skillPlaybooks: playbooks } : {}),
    };
  }

  async start(): Promise<void> {
    // Stateless on-demand executor; zero background processes or timers.
  }

  async stop(): Promise<void> {
    // Nothing to tear down.
  }

  tools(): ToolDef[] {
    if (!this.opts.enabled()) return [];
    return MAC_CONTROL_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args, ctx) => this.run(decl.name, args, ctx),
    }));
  }

  private async run(tool: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    if (ctx.signal?.aborted) {
      return { text: '[mac-control] aborted', failed: true };
    }
    if (!this.opts.enabled()) {
      return { text: '[mac-control] disabled by capabilities.macControl', failed: true };
    }
    // Defense-in-depth: never allow external social isolated sessions to touch local Mac controls.
    if (ctx.role === 'wechat-social') {
      return { text: '[mac-control] forbidden in external social session', failed: true };
    }

    const cfg = this.opts.config();
    let result;
    try {
      switch (tool) {
        case 'mac_open':
          result = await this.actions.openTarget({
            kind: args.kind as 'folder' | 'file' | 'reveal' | 'app' | 'url',
            target: String(args.target ?? ''),
          }, cfg);
          break;
        case 'mac_fs_list':
          result = await this.actions.listDirectory({
            path: String(args.path ?? ''),
            includeHidden: args.includeHidden === true,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          }, cfg);
          break;
        case 'mac_fs_find':
          result = await this.actions.findFiles({
            path: String(args.path ?? ''),
            query: typeof args.query === 'string' ? args.query : undefined,
            extension: typeof args.extension === 'string' ? args.extension : undefined,
            maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          }, cfg);
          break;
        case 'mac_fs_read':
          result = await this.actions.readTextFile({
            path: String(args.path ?? ''),
            maxBytes: typeof args.maxBytes === 'number' ? args.maxBytes : undefined,
          }, cfg);
          break;
        case 'mac_fs_organize':
          result = await this.actions.organizeFile({
            action: args.action as 'mkdir' | 'move' | 'rename' | 'copy' | 'trash',
            source: String(args.source ?? ''),
            destination: typeof args.destination === 'string' ? args.destination : undefined,
          }, cfg);
          break;
        case 'mac_system':
          result = await this.actions.systemControl({
            action: args.action as 'running_apps' | 'clipboard_read' | 'clipboard_write' | 'volume_get' | 'volume_set' | 'dark_mode_get' | 'dark_mode_set' | 'run_shortcut',
            value: args.value as string | number | boolean | undefined,
          });
          break;
        case 'mac_run_command':
          result = await this.actions.runControlledCommand({
            kind: args.kind === 'applescript' ? 'applescript' : 'shell',
            command: String(args.command ?? ''),
          }, cfg);
          break;
        default:
          return { text: `[mac-control] unknown tool: ${tool}`, failed: true };
      }
    } catch (err) {
      return {
        text: JSON.stringify({ ok: false, code: 'UNEXPECTED_ERROR', error: err instanceof Error ? err.message : String(err) }),
        failed: true,
      };
    }

    if (result.ok) {
      this.bumpActionCount();
      return { text: JSON.stringify(result, null, 2) };
    }
    return { text: JSON.stringify(result, null, 2), failed: true };
  }
}
