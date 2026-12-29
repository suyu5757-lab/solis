/**
 * LLM key checks, 429 cooldown failover, bounded tool receipts, and updater bubble hints
 * extracted from `core/companion.ts` (Step 3.3).
 */
import { join } from 'node:path';
import type { Core } from 'cortico/core/core.ts';
import { GenerationError } from 'cortico/core/generation.ts';
import { secretReader } from 'cortico/core/secrets.ts';
import type { CoreConfig } from 'cortico/core/types.ts';
import { providersRoot } from 'cortico/paths.ts';
import LLAMACPP_PROVIDER from 'cortico/providers/llamacpp/index.ts';
import RESPONSES_PROVIDER from 'cortico/providers/openai-responses-compat/index.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import COO, { CHATGPT_PROVIDER, signedIn, usageLimited } from 'cortico-provider-coo';
import type { DesktopPetWorld } from 'cortico-world-desktop-pet';
import { coreText } from '../i18n/index.ts';
import { appLanguage } from '../language.ts';
import { isRateLimit429Error, LlmRateLimitRouter } from '../llm-resilience.ts';
import { applyToolReceiptTruncation } from '../tool-receipt-truncator.ts';

const FAILURES_BEFORE_HINT = 5;
const REASON_MAX = 200;
const SYNTHETIC_REASONING_OFF = 'sendSyntheticReasoning is off';
const EVIDENCE_GATE_MARKER = 'Provider request was blocked by current evidence state';
const EVIDENCE_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000];

const TRUSTED_FALLBACK_PROVIDER_KINDS = new Set([
  LLAMACPP_PROVIDER.id,
  RESPONSES_PROVIDER.id,
  COO.id,
  CHATGPT_PROVIDER.id,
]);

export function hasKeyForProvider(config: CoreConfig, providerId: string): boolean {
  const entry = config.providers?.[providerId];
  if (!entry) return false;
  if (entry.kind === CHATGPT_PROVIDER.id) return signedIn(join(providersRoot(), providerId));
  if (!entry.secret) return true;
  return secretReader(join(providersRoot(), providerId, '.env'))(entry.secret) !== '';
}

export function hasKey(config: CoreConfig): boolean {
  return hasKeyForProvider(config, config.activeProvider);
}

export function failureOf(err: unknown): { status: number; reason: string } {
  let root = err;
  while (root instanceof Error && root.cause instanceof Error) root = root.cause;
  let said = err instanceof GenerationError ? err.body.trim() : '';
  try {
    const body = JSON.parse(said) as { error?: { message?: unknown }; message?: unknown };
    const message = body.error?.message ?? body.message;
    if (typeof message === 'string') said = message;
  } catch { /* not JSON: the body as it came */ }
  const reason = said || (root instanceof Error ? root.message : String(root));
  return { status: err instanceof GenerationError ? err.status : 0, reason: reason.slice(0, REASON_MAX).replace(/[\s.,!?;:。．，！？；：、]+$/, '') };
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function withBoundedWorldToolReceipts(def: WorldDefinition<WorldSection>): WorldDefinition<WorldSection> {
  return {
    ...def,
    create: (ctx: Parameters<typeof def.create>[0]) => {
      const world = def.create(ctx);
      const origTools = world.tools?.bind(world);
      if (!origTools) return world;
      world.tools = () => origTools().map((tool) => ({
        ...tool,
        handler: async (args: Record<string, unknown>, toolCtx: Parameters<typeof tool.handler>[1]) => {
          const outcome = await tool.handler(args, toolCtx);
          return applyToolReceiptTruncation(tool.name, outcome) as typeof outcome;
        },
      }));
      return world;
    },
  } as WorldDefinition<WorldSection>;
}

export function eligibleFallbackProviders(config: CoreConfig, primaryId: string): string[] {
  return Object.entries(config.providers ?? {})
    .filter(([id, entry]) =>
      id !== primaryId
      && Boolean(entry?.spec?.model?.trim())
      && TRUSTED_FALLBACK_PROVIDER_KINDS.has(entry.kind)
      && hasKeyForProvider(config, id),
    )
    .map(([id]) => id);
}

export function hintFailures(core: Core<CoreConfig>, config: CoreConfig, pet: () => DesktopPetWorld | null): void {
  const { llm } = core;
  const respond = llm.respond.bind(llm);
  const rateLimitRouter = new LlmRateLimitRouter();
  let failures = 0;
  let evidenceBlocks = 0;
  let evidenceBlockedUntil = 0;
  let shown = false;
  llm.respond = async (request, options) => {
    const primaryId = config.activeProvider || 'default';
    if (evidenceBlockedUntil > Date.now()) {
      await sleepAbortable(evidenceBlockedUntil - Date.now(), options?.signal);
    }
    const fallbacks = eligibleFallbackProviders(config, primaryId);
    let activeDispatchId = primaryId;
    let dispatchRequest = request;
    let dispatchFn = respond;
    if (rateLimitRouter.isInCooldown(primaryId)) {
      const route = rateLimitRouter.pickProvider(primaryId, fallbacks);
      const fallbackEntry = route.switched ? config.providers?.[route.providerId] : undefined;
      if (route.switched && fallbackEntry?.spec?.model && typeof core.providers?.bind === 'function') {
        activeDispatchId = route.providerId;
        dispatchRequest = { ...request, model: fallbackEntry.spec.model };
        dispatchFn = (req, opts) => core.providers.bind(route.providerId).respond(req, opts);
        console.warn('[companion] LLM 429 冷却期已切换备选 Provider', {
          primary: primaryId,
          fallback: route.providerId,
          model: fallbackEntry.spec.model,
          routeReason: route.reason,
        });
      } else {
        const snap = rateLimitRouter.snapshot()[primaryId];
        if (snap && snap.remainingMs > 0) {
          await sleepAbortable(Math.min(snap.remainingMs, 15_000), options?.signal);
        }
      }
    }
    try {
      const answered = await dispatchFn(dispatchRequest, options);
      rateLimitRouter.recordSuccess(activeDispatchId);
      failures = 0;
      evidenceBlocks = 0;
      evidenceBlockedUntil = 0;
      shown = false;
      return answered;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!options?.signal?.aborted && isRateLimit429Error(err)) {
        const cd = rateLimitRouter.record429(activeDispatchId);
        const remainingFallbacks = eligibleFallbackProviders(config, primaryId);
        const route = rateLimitRouter.pickProvider(primaryId, remainingFallbacks);
        if (cd.consecutive429s === 1 || cd.consecutive429s % 3 === 0) {
          console.warn('[companion] LLM 429 冷却状态更新', {
            provider: activeDispatchId,
            consecutive429s: cd.consecutive429s,
            cooledDown: cd.cooledDown,
            fallbackAvailable: route.switched,
            ...(route.switched ? { nextFallbackProvider: route.providerId } : {}),
            routeReason: route.reason,
          });
        }
      }
      if (!options?.signal?.aborted && msg.includes(EVIDENCE_GATE_MARKER)) {
        const delayMs = EVIDENCE_BACKOFF_MS[Math.min(evidenceBlocks, EVIDENCE_BACKOFF_MS.length - 1)];
        evidenceBlocks += 1;
        evidenceBlockedUntil = Date.now() + delayMs;
        if (evidenceBlocks === 1 || evidenceBlocks === 4) {
          console.warn('[companion] 证据闸门阻断退避保护已触发', { consecutive: evidenceBlocks, backoffMs: delayMs });
        }
      }
      if (!options?.signal?.aborted && !usageLimited(err) && ++failures >= FAILURES_BEFORE_HINT && !shown) {
        const p = pet();
        if (p?.petState().connected) {
          const S = coreText(appLanguage(config.language)).failure;
          const { status, reason } = failureOf(err);
          const replay = err instanceof Error && err.message.includes(SYNTHETIC_REASONING_OFF);
          shown = true;
          void p.dialog({
            text: replay ? S.reasoningReplay(failures) : S.text(failures, status, reason), actions: ['sad'], closable: true,
            input: { kind: 'buttons', options: replay ? [{ label: S.ok, primary: true }] : [{ label: S.open, primary: true }, { label: S.ok }] },
          }).answer.then((a) => {
            if (!replay && 'index' in a && a.index === 0) process.send?.({ type: 'companion:open', path: '#/home' });
            if ('unavailable' in a) shown = false;
          });
        }
      }
      throw err;
    }
  };
}

export interface UpdateStep { phase: 'downloading' | 'ready' | 'failed'; version: string; reason?: string }

export function sayUpdates(config: CoreConfig, pet: () => DesktopPetWorld | null, guiding: () => boolean): (step: UpdateStep) => void {
  let pending: UpdateStep | null = null;
  const said = new Set<string>();
  const S = () => coreText(appLanguage(config.language)).update;
  setInterval(() => {
    const p = pet();
    if (!pending || guiding() || !p?.petState().connected) return;
    const step = pending;
    pending = null;
    const s = S();
    const [text, options] = step.phase === 'downloading' ? [s.downloading(step.version), [{ label: s.ok, primary: true }, { label: s.trouble, hover: s.githubByHand }]]
      : step.phase === 'ready' ? [s.ready(step.version), [{ label: s.install, primary: true }, { label: s.later }]]
        : [s.failed(step.version, step.reason ?? '?'), [{ label: s.github, primary: true }, { label: s.gotIt }]];
    void p.dialog({ text, actions: [step.phase === 'failed' ? 'sad' : 'happy'], closable: true, input: { kind: 'buttons', options } }).answer.then((a) => {
      if ('unavailable' in a) { pending ??= step; return; }
      if (!('index' in a)) return;
      const github = (step.phase === 'downloading' && a.index === 1) || (step.phase === 'failed' && a.index === 0);
      if (github) process.send?.({ type: 'companion:releases' });
      if (step.phase === 'ready' && a.index === 0) process.send?.({ type: 'companion:update-install' });
    });
  }, 2000).unref();
  return (step) => {
    const key = `${step.phase}:${step.version}`;
    if (said.has(key)) return;
    said.add(key);
    pending = step;
  };
}
