/**
 * Voice-sync chunk rewriter bridge & periodic local style-rewriter warmup
 * extracted from `core/companion.ts` (Step 3.3).
 */
import { readResourcePressure } from '../resource-pressure.ts';
import type { WeChatStyleFeedbackStore, WeChatWorldConfig } from '../worlds/wechat/index.ts';
import {
  rewriteWeChatStyleWithLocalRouter,
  sanitizeBannedWeChatPhrases,
  warmupWeChatStyleRewriter,
} from '../style/index.ts';

export function installVoiceSyncChunkRewriter(opts: {
  wechatSettings: () => WeChatWorldConfig;
  desktopStyleFeedback: WeChatStyleFeedbackStore;
}): NodeJS.Timeout {
  const voiceSyncKey = Symbol.for('coopanion.voiceSync.v1');
  const voiceSyncGlobal = globalThis as Record<symbol, Record<string, unknown>>;
  if (!voiceSyncGlobal[voiceSyncKey] || typeof voiceSyncGlobal[voiceSyncKey] !== 'object') {
    voiceSyncGlobal[voiceSyncKey] = { activeGenerationId: null, recentJobs: [] };
  }
  let consecutiveTimeouts = 0;
  let breakerOpenUntil = 0;
  const BREAKER_THRESHOLD = 3;
  const BREAKER_COOLDOWN_MS = 30_000;
  const TRANSIENT_ERROR_RE = /timeout|abort|fetch|network|econn|socket|enotfound|http_5/i;

  voiceSyncGlobal[voiceSyncKey].isChunkRewriterEnabled = (): boolean => {
    const cfg = opts.wechatSettings();
    if (cfg.styleRewriteMode === 'off') return false;
    const url = cfg.localStyleModelUrl;
    return typeof url === 'string' && url.trim().length > 0;
  };

  voiceSyncGlobal[voiceSyncKey].chunkRewriter = async (req: {
    rawChunk: string;
    generationId: string;
    outputIndex: number;
    chunkIndex: number;
    timeoutMs: number;
    signal: AbortSignal;
  }) => {
    const cfg = opts.wechatSettings();
    const feedback = opts.desktopStyleFeedback.snapshot();
    const extraBanned = [...(cfg.bannedPhrases ?? []), ...(feedback?.bannedPhrases ?? [])];
    if (cfg.styleRewriteMode === 'off') {
      const cleaned = sanitizeBannedWeChatPhrases(req.rawChunk, extraBanned);
      return {
        text: cleaned,
        rewritten: cleaned !== req.rawChunk,
        route: 'bypass' as const,
        reason: 'mode_off',
      };
    }
    if (!cfg.localStyleModelUrl?.trim()) {
      const cleaned = sanitizeBannedWeChatPhrases(req.rawChunk, extraBanned);
      return {
        text: cleaned,
        rewritten: cleaned !== req.rawChunk,
        route: 'fallback' as const,
        reason: 'no_local_style_model_url',
      };
    }
    const now = Date.now();
    if (now < breakerOpenUntil) {
      const cleaned = sanitizeBannedWeChatPhrases(req.rawChunk, extraBanned);
      return {
        text: cleaned,
        rewritten: cleaned !== req.rawChunk,
        route: 'fallback' as const,
        reason: 'circuit_breaker_open',
      };
    }
    try {
      const outcome = await rewriteWeChatStyleWithLocalRouter({
        draftText: req.rawChunk,
        baseUrl: cfg.localStyleModelUrl,
        model: cfg.localStyleModelName || 'local-wechat-rewriter',
        mode: cfg.styleRewriteMode,
        preservePunctuation: true,
        timeoutMs: req.timeoutMs,
        maxTokens: 64,
        signal: req.signal,
        extraBanned,
        audit: {
          enabled: cfg.styleRewriteAuditLog === true,
          channel: 'desktop_voice',
          turnId: req.generationId,
          chunkIdx: req.chunkIndex,
        },
      });
      if (!req.signal?.aborted) {
        if (outcome.route === 'fallback' && TRANSIENT_ERROR_RE.test(outcome.reason ?? '')) {
          consecutiveTimeouts += 1;
          if (consecutiveTimeouts >= BREAKER_THRESHOLD) {
            breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
            consecutiveTimeouts = 0;
          }
        } else {
          consecutiveTimeouts = 0;
          breakerOpenUntil = 0;
        }
      }
      return outcome;
    } catch (err) {
      if (!req.signal?.aborted) {
        consecutiveTimeouts += 1;
        if (consecutiveTimeouts >= BREAKER_THRESHOLD) {
          breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
          consecutiveTimeouts = 0;
        }
      }
      const cleaned = sanitizeBannedWeChatPhrases(req.rawChunk, extraBanned);
      return {
        text: cleaned,
        rewritten: cleaned !== req.rawChunk,
        route: 'fallback' as const,
        reason: err instanceof Error ? err.message : 'rewrite_error',
      };
    }
  };

  const wcStartup = opts.wechatSettings();
  if (wcStartup.styleRewriteMode !== 'off' && wcStartup.localStyleModelUrl) {
    void warmupWeChatStyleRewriter({
      baseUrl: wcStartup.localStyleModelUrl,
      model: wcStartup.localStyleModelName || 'local-wechat-rewriter',
    }).catch(() => undefined);
  }
  const styleWarmupTimer = setInterval(() => {
    const wc = opts.wechatSettings();
    if (wc.styleRewriteMode === 'off' || !wc.localStyleModelUrl || readResourcePressure().paused) return;
    void warmupWeChatStyleRewriter({
      baseUrl: wc.localStyleModelUrl,
      model: wc.localStyleModelName || 'local-wechat-rewriter',
      minIntervalMs: 3 * 60_000,
    }).catch(() => undefined);
  }, 4 * 60_000);
  styleWarmupTimer.unref?.();
  return styleWarmupTimer;
}
