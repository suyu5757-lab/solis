/**
 * Native Coopanion World bridging to the local ComfyUI Anime Studio v5.1 MCP server over stdio.
 * Exposes the 4 non-blocking tools (`anime_studio_assets`, `anime_studio_submit`,
 * `anime_studio_job`, `anime_studio_jobs`) while routing execution to `mcp_server.py`,
 * and feeds completed generation metadata & outputs back into `operation-experiences.jsonl` (P2-3).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptVars, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { ModelLanguage } from '../language.ts';
import { OperationExperienceLog } from '../growth/operation-experience.ts';
import { McpStdioClient } from './stdio-client.ts';
import { ANIME_STUDIO_TOOL_DECLS } from './tools.ts';

export const ANIME_STUDIO_WORLD_ID = 'anime-studio';

export const DEFAULT_ANIME_STUDIO_COMMAND = join(homedir(), 'AI_Art', 'ComfyUI', '.venv', 'bin', 'python');
export const DEFAULT_ANIME_STUDIO_SCRIPT = join(homedir(), 'AI_Art', 'anime_studio', 'mcp_server.py');
export const DEFAULT_COMFYUI_URL = 'http://127.0.0.1:8188';
export const DEFAULT_ANIME_STUDIO_TIMEOUT_MS = 60_000;

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};

export interface AnimeStudioWorldOptions {
  modelLanguage: () => ModelLanguage;
  command: () => string;
  scriptPath: () => string;
  comfyuiUrl: () => string;
  timeoutMs?: () => number;
  enabled?: () => boolean;
  experienceLogFile?: string;
  aestheticRecipesHint?: () => string;
}

interface TrackedStudioJob {
  action: string;
  params: Record<string, unknown>;
  submittedAt: number;
  recorded: boolean;
}

function tryParseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractStringList(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim());
  }
  return [];
}

export class AnimeStudioWorld implements World {
  readonly id = ANIME_STUDIO_WORLD_ID;
  private readonly client: McpStdioClient;
  private readonly experienceLog: OperationExperienceLog | null;
  private readonly trackedJobs = new Map<string, TrackedStudioJob>();

  constructor(private readonly opts: AnimeStudioWorldOptions) {
    this.experienceLog = opts.experienceLogFile ? new OperationExperienceLog(opts.experienceLogFile) : null;
    this.client = new McpStdioClient(() => {
      const command = this.opts.command().trim() || DEFAULT_ANIME_STUDIO_COMMAND;
      const scriptPath = this.opts.scriptPath().trim() || DEFAULT_ANIME_STUDIO_SCRIPT;
      const comfyuiUrl = this.opts.comfyuiUrl().trim() || DEFAULT_COMFYUI_URL;
      const timeoutMs = this.opts.timeoutMs?.() || DEFAULT_ANIME_STUDIO_TIMEOUT_MS;
      return {
        command,
        args: [scriptPath],
        env: { COMFYUI_URL: comfyuiUrl },
        timeoutMs,
      };
    });
  }

  webUi(): WorldWebUiDecl {
    const en = this.opts.modelLanguage() === 'en';
    return {
      label: en ? 'Anime Studio' : '本地 ComfyUI 生图',
      promptDocs: [{
        key: 'worlds.anime-studio.envPrompt',
        title: en ? 'Anime Studio (ComfyUI) environment' : '本地 ComfyUI 生图环境',
        description: en
          ? 'Describes the local ComfyUI Anime Studio v5.1 MCP bridge and async workflow.'
          : '描述本机 ComfyUI Anime Studio v5.1 MCP 生图工具与异步防超时流程。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
        vars: [
          { name: 'comfyuiUrl', description: en ? 'Local ComfyUI HTTP endpoint.' : '本机 ComfyUI HTTP 地址。' },
        ],
      }],
    };
  }

  private isEnabled(): boolean {
    return this.opts.enabled ? this.opts.enabled() : true;
  }

  envPromptVars(): WorldEnvPromptVars | null {
    if (!this.isEnabled()) return null;
    return {
      comfyuiUrl: this.opts.comfyuiUrl().trim() || DEFAULT_COMFYUI_URL,
    };
  }

  async start(): Promise<void> {
    // Lazy stdio spawn on first tool call so Coopanion startup stays instantaneous.
  }

  async stop(): Promise<void> {
    await this.client.close();
  }

  tools(): ToolDef[] {
    if (!this.isEnabled()) return [];
    return ANIME_STUDIO_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args, ctx) => this.run(decl.name, args, ctx),
    }));
  }

  private recordCompletedJobExperience(jobId: string, parsed: Record<string, unknown>): void {
    if (!this.experienceLog) return;
    const tracked = this.trackedJobs.get(jobId);
    if (tracked?.recorded) return;

    const status = String(parsed.status ?? '').toLowerCase();
    const isCompleted = ['completed', 'succeeded', 'success', 'done'].includes(status);
    const isFailed = ['failed', 'error'].includes(status);
    if (!isCompleted && !isFailed) return;

    const resultObj = parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? (parsed.result as Record<string, unknown>)
      : {};
    const artifacts = [
      ...extractStringList(parsed.output_path),
      ...extractStringList(parsed.output_paths),
      ...extractStringList(parsed.outputs),
      ...extractStringList(resultObj.poster_path),
      ...extractStringList(resultObj.final_path),
      ...extractStringList(resultObj.collage_path),
      ...extractStringList(resultObj.output_4k_path),
      ...extractStringList(resultObj.grid_path),
      ...extractStringList(resultObj.mask_path),
      ...extractStringList(resultObj.pass1_path),
      ...extractStringList(resultObj.output_path),
      ...extractStringList(resultObj.output_paths),
      ...extractStringList(resultObj.images),
      ...extractStringList(resultObj.files),
    ];
    const uniqueArtifacts = [...new Set(artifacts)].slice(0, 10);
    const params = tracked?.params ?? {};
    const action = tracked?.action || String(parsed.action ?? 'render');
    const style = typeof params.style === 'string' ? params.style : typeof resultObj.style === 'string' ? resultObj.style : '';
    const resolution = typeof params.resolution === 'string'
      ? params.resolution
      : typeof params.aspect_ratio === 'string' ? params.aspect_ratio : '';
    const character = typeof params.character === 'string' ? params.character : '';
    const rawElapsed = parsed.elapsed_s ?? parsed.elapsed_sec;
    const elapsedSec = Number.isFinite(Number(rawElapsed)) && Number(rawElapsed) > 0
      ? Math.round(Number(rawElapsed))
      : tracked ? Math.round((Date.now() - tracked.submittedAt) / 1000) : 0;

    const metadata: Record<string, string | number | boolean | string[]> = {
      jobId,
      action,
      ...(style ? { style } : {}),
      ...(resolution ? { resolution } : {}),
      ...(character ? { character } : {}),
      ...(elapsedSec > 0 ? { elapsedSec } : {}),
      ...(uniqueArtifacts.length ? { outputCount: uniqueArtifacts.length } : {}),
    };
    const tags = [action, style, character, resolution].filter(Boolean);

    this.experienceLog.record({
      category: action.includes('refine') || action.includes('upscale') ? 'image_edit' : 'image_generation',
      provider: 'anime-studio',
      domain: 'skill-methods',
      taskSlug: jobId,
      ...(tags.length ? { tags } : {}),
      summary: isCompleted
        ? `ComfyUI ${action} 生图完成（${style || '默认画风'}${resolution ? ` / ${resolution}` : ''}，产物 ${uniqueArtifacts.length} 张）`
        : `ComfyUI ${action} 生图失败（${String(parsed.error ?? 'unknown').slice(0, 80)}）`,
      lesson: isCompleted
        ? `本地 ComfyUI action=${action}${style ? `, style=${style}` : ''}${resolution ? `, resolution=${resolution}` : ''}${character ? `, character=${character}` : ''} 稳定出图（耗时约 ${elapsedSec}s），产物：${uniqueArtifacts.join(', ') || '已落盘'}。`
        : `本地 ComfyUI action=${action} 失败（${String(parsed.error ?? 'unknown').slice(0, 120)}），下次调用需先检查资产与参数。`,
      outcome: isCompleted ? 'verified' : 'failed',
      ...(uniqueArtifacts.length ? { artifacts: uniqueArtifacts } : {}),
      metadata,
    });

    if (tracked) tracked.recorded = true;
    else this.trackedJobs.set(jobId, { action, params: {}, submittedAt: Date.now(), recorded: true });
    if (this.trackedJobs.size > 64) {
      const oldest = this.trackedJobs.keys().next().value;
      if (oldest) this.trackedJobs.delete(oldest);
    }
  }

  private async run(tool: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    if (ctx.signal?.aborted) {
      return { text: '[anime-studio] aborted', failed: true };
    }
    try {
      if (tool === 'anime_studio_assets') {
        const res = await this.client.callTool('list_studio_assets', {});
        if (res.isError) return { text: res.text, failed: true };
        const recentLessons = this.experienceLog?.recentLessonsText(4, {
          provider: ['anime-studio'],
          domain: 'skill-methods',
        }) ?? '';
        const recipes = this.opts.aestheticRecipesHint?.().trim() ?? '';
        const extras = [
          recentLessons ? `[近期本地生图经验] ${recentLessons}` : '',
          recipes ? `[近期沉淀审美配方] ${recipes}` : '',
        ].filter(Boolean).join('\n');
        const text = extras ? `${res.text}\n\n${extras}` : res.text;
        return { text };
      }
      if (tool === 'anime_studio_submit') {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const params = args.params && typeof args.params === 'object' && !Array.isArray(args.params)
          ? (args.params as Record<string, unknown>)
          : {};
        if (!action) {
          return { text: '[anime-studio] missing required parameter: action', failed: true };
        }
        const res = await this.client.callTool('submit_studio_job', { action, params });
        if (!res.isError) {
          const parsed = tryParseJson(res.text);
          const jobId = typeof parsed?.job_id === 'string' ? parsed.job_id.trim() : '';
          if (jobId) {
            this.trackedJobs.set(jobId, { action, params, submittedAt: Date.now(), recorded: false });
          }
        }
        return res.isError ? { text: res.text, failed: true } : { text: res.text };
      }
      if (tool === 'anime_studio_job') {
        const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
        if (!jobId) {
          return { text: '[anime-studio] missing required parameter: job_id', failed: true };
        }
        const res = await this.client.callTool('get_studio_job', { job_id: jobId });
        if (!res.isError) {
          const parsed = tryParseJson(res.text);
          if (parsed) this.recordCompletedJobExperience(jobId, parsed);
        }
        return res.isError ? { text: res.text, failed: true } : { text: res.text };
      }
      if (tool === 'anime_studio_jobs') {
        const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 10;
        const limit = Math.max(1, Math.min(30, limitRaw));
        const res = await this.client.callTool('list_studio_jobs', { limit });
        return res.isError ? { text: res.text, failed: true } : { text: res.text };
      }
      if (tool === 'anime_studio_cancel') {
        const jobId = typeof args.job_id === 'string' && args.job_id.trim() ? args.job_id.trim() : undefined;
        const clearQueue = typeof args.clear_queue === 'boolean' ? args.clear_queue : true;
        const payload: Record<string, unknown> = { clear_queue: clearQueue };
        if (jobId) payload.job_id = jobId;
        const res = await this.client.callTool('cancel_studio_job', payload);
        return res.isError ? { text: res.text, failed: true } : { text: res.text };
      }
      return { text: `[anime-studio] unknown tool: ${tool}`, failed: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { text: `[anime-studio] MCP call failed: ${msg}`, failed: true };
    }
  }
}
