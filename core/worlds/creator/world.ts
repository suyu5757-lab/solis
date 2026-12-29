/**
 * Bundled Creator Ops World (`creator`) — Thin Track Dispatcher (Step 2.3):
 * Delegates cleanly to:
 * - `shared/world-base.ts`: config, store, ready-gate validation, shared task/prompt/status handlers
 * - `tracks/douyin/{scheduler,handlers}.ts`: Douyin autonomous scheduler, storyboard, narrated video, JianYing draft
 * - `tracks/xhs/handlers.ts`: Xiaohongshu 7-dim QA, owner WeChat passkey review, publish
 */
import type { ToolDef, World, WorldHost } from "cortico/core/types.ts";
import { CREATOR_TOOL_DECLS } from "./tools.ts";
import {
  CREATOR_ACTIVE_EXECUTION_STATUSES,
  CREATOR_ACTIVE_EXECUTION_TTL_MS,
  CREATOR_WORLD_ID,
  CreatorWorldBase,
  DEFAULT_CREATOR_CONFIG,
  DEFAULT_DOUYIN_OBSERVATION_PILLARS,
  DOUYIN_OBSERVATION_PILLARS,
  normalizeDouyinObservationPillars,
  normalizeDouyinTopicFocus,
  readCreatorConfig,
  validateTaskReadyGates,
  type CreatorWorldConfig,
  type CreatorWorldOptions,
  type DouyinObservationPillar,
} from "./shared/world-base.ts";
import {
  getAutonomousDouyinOpportunity as douyinOpportunity,
  getAutonomousDouyinStoryTrigger as douyinStoryTrigger,
  resolveDouyinTargetPublishWindow,
  type DouyinAutonomousStoryTrigger,
  type DouyinPublishScheduleWindow,
} from "./tracks/douyin/scheduler.ts";
import { createDouyinTrackHandlers } from "./tracks/douyin/handlers.ts";
import {
  createXhsTrackHandlers,
  handleWeChatOwnerMessage as xhsHandleWeChatOwnerMessage,
} from "./tracks/xhs/handlers.ts";

export {
  CREATOR_ACTIVE_EXECUTION_STATUSES,
  CREATOR_ACTIVE_EXECUTION_TTL_MS,
  CREATOR_WORLD_ID,
  resolveDouyinTargetPublishWindow,
  type DouyinAutonomousStoryTrigger,
  type DouyinPublishScheduleWindow,
  DEFAULT_CREATOR_CONFIG,
  DEFAULT_DOUYIN_OBSERVATION_PILLARS,
  DOUYIN_OBSERVATION_PILLARS,
  normalizeDouyinObservationPillars,
  normalizeDouyinTopicFocus,
  readCreatorConfig,
  validateTaskReadyGates,
  type CreatorWorldConfig,
  type CreatorWorldOptions,
  type DouyinObservationPillar,
};

export class CreatorWorld extends CreatorWorldBase implements World {
  async start(host: WorldHost): Promise<void> {
    this.host = host;
    const cfg = this.opts.readConfig();
    if (cfg.enabled && !this.opts.disableBackgroundTimers) {
      const intervalMs = Math.max(10, cfg.cookieCheckMinutes) * 60_000;
      this.cookieTimer = setInterval(() => {
        void this.runCookieHealthSweep();
      }, intervalMs);
      this.cookieTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.cookieTimer) {
      clearInterval(this.cookieTimer);
      this.cookieTimer = null;
    }
    this.host = null;
  }

  getAutonomousDouyinOpportunity(now = new Date()): string | null {
    return douyinOpportunity(this, now);
  }

  getAutonomousDouyinStoryTrigger(
    now = new Date(),
    signal?: { idleSeconds?: number; pomodoroActive?: boolean },
  ): DouyinAutonomousStoryTrigger | null {
    return douyinStoryTrigger(this, now, signal);
  }

  handleWeChatOwnerMessage(msg: { chatId: string; senderId: string; text: string }): string | null {
    return xhsHandleWeChatOwnerMessage(this, msg);
  }

  tools(): ToolDef[] {
    const handlers = {
      ...this.createSharedHandlers(),
      ...createDouyinTrackHandlers(this),
      ...createXhsTrackHandlers(this),
    };

    return CREATOR_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: async (args, ctx) => {
        const cfg = this.opts.readConfig();
        if (cfg.tracks?.xhs?.enabled === false) {
          const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
          const resolvedTrack = args.track === "xhs-coffee"
            ? "xhs-coffee"
            : (taskId ? this.store.getTask(taskId)?.track : undefined);
          if (resolvedTrack === "xhs-coffee") {
            return this.fail("xhs-coffee track is disabled (worlds.creator.tracks.xhs.enabled=false)");
          }
        }
        const trackExecution = decl.name !== 'creator_status';
        if (trackExecution) this.activePipelineCalls += 1;
        try {
          return await handlers[decl.name]!(args, ctx);
        } finally {
          if (trackExecution) this.activePipelineCalls = Math.max(0, this.activePipelineCalls - 1);
        }
      },
    }));
  }
}
