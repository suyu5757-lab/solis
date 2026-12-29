import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { itemText } from '../../src/protocol/open-responses/context.ts';
import { Core } from './fixture-core.ts';
import type { CoreApi, InvalidateGenerationInput, InvalidateGenerationResult, ToolCallContext, ToolDef, World, WorldHost } from '../../src/core/types.ts';
import { GENERATION_INVALIDATED } from '../../src/core/markers.ts';
import { GENERATION_DRAIN_TIMEOUT_MS } from '../../src/core/generation-scope.ts';
import { messages } from './fixture-protocol.ts';
import {
  assertPairing,
  FakeLLM,
  type FakePersonaOptions,
  makeCfg,
  makeFakePersona,
  makeLoaded,
  makeTmpDir,
  sleep,
  toolReply,
} from './helpers.ts';

const active = new Set<{ core: Core; cleanup: () => void }>();

function invalidate(api: CoreApi, input: InvalidateGenerationInput): Promise<InvalidateGenerationResult> {
  return api.invalidateGeneration?.(input)
    ?? Promise.resolve({ status: 'unsupported', reason: 'CoreApi does not expose generation invalidation' });
}

function build(
  opts: { tool: ToolDef; eager?: boolean; extraSessions?: FakePersonaOptions['extraSessions'] },
  existingRoot?: string,
) {
  const tmp = existingRoot ? { dir: existingRoot, cleanup: () => {} } : makeTmpDir();
  const config = makeCfg();
  config.worlds.qq.enabled = false;
  let host: WorldHost | null = null;
  const world: World = {
    id: 'probe',
    envPromptVars: () => ({}),
    tools: () => [opts.tool],
    start: async value => { host = value; },
    stop: async () => {},
  };
  const persona = makeFakePersona([], {
    cfg: config,
    worlds: [world],
    silent: true,
    ...(opts.extraSessions ? { extraSessions: opts.extraSessions } : {}),
    ...(opts.eager ? { mainPatch: { outputTap: { onDelta: () => {} } } } : {}),
  });
  let api: CoreApi | null = null;
  const attach = persona.attach.bind(persona);
  persona.attach = value => { api = value; attach(value); };
  const loaded = makeLoaded({
    config,
    rootDir: tmp.dir,
    memoryDir: join(tmp.dir, 'persona'),
    dataDir: join(tmp.dir, 'data'),
  });
  const llm = new FakeLLM();
  const core = new Core(loaded, { persona, worlds: [world], llm });
  const entry = { core, cleanup: tmp.cleanup };
  active.add(entry);
  return {
    core,
    llm,
    rootDir: tmp.dir,
    api: () => {
      if (!api) throw new Error('CoreApi was not attached');
      return api;
    },
    host: () => {
      if (!host) throw new Error('World has not started');
      return host;
    },
    cleanup: entry.cleanup,
  };
}

async function push(host: WorldHost): Promise<void> {
  await host.pushEvent({
    type: 'probe.message',
    ts: new Date().toISOString(),
    source: 'probe',
    text: 'run tool',
  });
}

function toolLog(core: Core): string {
  const path = join(core.run.dir, 'toolcalls.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

describe('Core session generation invalidation', () => {
  afterEach(async () => {
    for (const entry of active) {
      await entry.core.stop();
      entry.cleanup();
    }
    active.clear();
  });

  it('issues a fresh token after restart and makes invalidation idempotent', async () => {
    const tool: ToolDef = { name: 'noop', description: '', tags: ['act'], parameters: {}, handler: async () => 'ok' };
    const first = build({ tool });
    const old = first.api().sessionInfo('main').generation!.token;
    const input = { sessionId: 'main', expectedGeneration: old, reason: 'forget' as const, idempotencyKey: 'forget-1' };
    const result = await invalidate(first.api(), input);
    expect(result.status).toBe('acknowledged');
    if (result.status !== 'acknowledged') throw new Error('expected acknowledgement');
    expect(result.invalidatedGeneration).toBe(old);
    expect(result.newGeneration).not.toBe(old);
    expect(result.receiptRef).toMatch(/^generation-receipt:/);
    expect(await invalidate(first.api(), input)).toEqual(result);

    const current = first.api().sessionInfo('main');
    expect(current.generation).toEqual({ token: result.newGeneration, status: 'current' });
    expect(current.previousGeneration).toEqual({ token: old, status: 'invalidated' });
    expect(await invalidate(first.api(), { ...input, expectedGeneration: result.newGeneration }))
      .toMatchObject({ status: 'failed', reason: expect.stringContaining('reused') });
    expect(await invalidate(first.api(), { ...input, idempotencyKey: 'forget-2' }))
      .toMatchObject({ status: 'failed', currentGeneration: result.newGeneration });
    expect(await invalidate(first.api(), { ...input, sessionId: 'missing', idempotencyKey: 'forget-3' }))
      .toMatchObject({ status: 'unsupported' });

    await first.core.stop();
    const second = build({ tool }, first.rootDir);
    const restarted = second.api().sessionInfo('main').generation!.token;
    expect(restarted).not.toBe(old);
    expect(await invalidate(second.api(), { ...input, idempotencyKey: 'restart-stale' }))
      .toMatchObject({ status: 'failed', currentGeneration: restarted });
  });

  it('distinguishes an empty completed fork from a cancelled fork result', async () => {
    const tool: ToolDef = { name: 'noop', description: '', tags: ['read'], parameters: {}, handler: async () => 'ok' };
    const rig = build({
      tool,
      extraSessions: [{ id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
        rounds: () => ({ soft: 1, hard: 2 }), tools: () => [tool] }],
    });

    const outcome = await rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [] });

    expect(outcome).toEqual({ status: 'completed', text: '' });
  });

  it.each([false, true])('cancels %s dispatch work without recording a late tool result', async eager => {
    let startedResolve!: (ctx: ToolCallContext) => void;
    const started = new Promise<ToolCallContext>(resolve => { startedResolve = resolve; });
    let startedCount = 0;
    let abortedSignal: AbortSignal | undefined;
    const tool: ToolDef = {
      name: 'slow', description: '', tags: ['act'], parameters: {}, interruptible: true,
      handler: async (_args, ctx) => {
        startedCount++;
        abortedSignal = ctx.generationSignal;
        if (startedCount === 1) startedResolve(ctx);
        await new Promise<void>(resolve => {
          if (ctx.generationSignal?.aborted) resolve();
          else ctx.generationSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        ctx.queueExternalEvents?.([{
          cursor: 42, type: 'probe.message', ts: new Date().toISOString(), source: 'probe', origin: 'external',
          text: 'stale tool callback event',
        }]);
        return 'late tool result';
      },
    };
    const rig = build({ tool, eager });
    rig.llm.script(toolReply([{ name: 'slow' }, { name: 'slow' }]));
    if (eager) {
      const original = rig.llm.chat.bind(rig.llm);
      rig.llm.chat = async (spec, messages, schemas, options) => {
        const response = await original(spec, messages, schemas, options);
        await started;
        await new Promise<never>((_resolve, reject) => {
          const signal = options?.signal;
          if (!signal) throw new Error('eager provider fixture requires an abort signal');
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return response;
      };
    }

    await rig.core.start();
    await push(rig.host());
    const ctx = await started;
    const old = rig.api().sessionInfo('main').generation!.token;
    expect(ctx.sessionId).toBe('main');
    expect(ctx.generationToken).toBe(old);

    const request = { sessionId: 'main', expectedGeneration: old, reason: 'forget' as const, idempotencyKey: `cancel-${eager}` };
    const invalidating = invalidate(rig.api(), request);
    expect(rig.api().sessionInfo('main').generation).toEqual({ token: old, status: 'invalidating' });
    const result = await invalidating;
    expect(result.status).toBe('acknowledged');
    expect(abortedSignal?.aborted).toBe(true);
    expect(startedCount).toBe(1);
    if (result.status !== 'acknowledged') throw new Error('expected acknowledgement');
    expect(rig.api().sessionInfo('main').generation?.token).toBe(result.newGeneration);
    expect(JSON.stringify(rig.core.session.records)).not.toContain('late tool result');
    expect(JSON.stringify(rig.core.session.records)).not.toContain('stale tool callback event');
    expect(toolLog(rig.core)).not.toContain('late tool result');
    if (!eager) {
      const records = rig.core.session.records;
      const canceled = records.filter((record) => record.item.type === 'function_call_output'
        && itemText(record.item) === GENERATION_INVALIDATED);
      expect(canceled).toHaveLength(2);
      assertPairing(messages(records));
    }
  });

  it('returns unknown when an uninterruptible tool does not settle before the drain deadline', async () => {
    let startedResolve!: (ctx: ToolCallContext) => void;
    const started = new Promise<ToolCallContext>(resolve => { startedResolve = resolve; });
    let externalSideEffects = 0;
    let doneResolve!: () => void;
    const done = new Promise<void>(resolve => { doneResolve = resolve; });
    let release!: (value: string) => void;
    const gate = new Promise<string>(resolve => { release = resolve; });
    const tool: ToolDef = {
      name: 'external_write', description: '', tags: ['act'], parameters: {},
      handler: async (_args, ctx) => { externalSideEffects++; startedResolve(ctx); const result = await gate; doneResolve(); return result; },
    };
    const rig = build({ tool });
    rig.llm.script(toolReply([{ name: 'external_write' }]));
    await rig.core.start();
    await push(rig.host());
    const ctx = await started;
    const input = {
      sessionId: ctx.sessionId!, expectedGeneration: ctx.generationToken!,
      reason: 'forget' as const, idempotencyKey: 'uninterruptible-1',
    };

    const invalidating = invalidate(rig.api(), input);
    await sleep(0);
    const resultPromise = invalidating;
    const resultBeforeTimeout = await Promise.race([
      resultPromise,
      sleep(GENERATION_DRAIN_TIMEOUT_MS + 100).then(() => null),
    ]);
    expect(resultBeforeTimeout).not.toBeNull();
    expect(resultBeforeTimeout).toMatchObject({ status: 'unknown', currentGeneration: expect.any(String), receiptRef: expect.stringMatching(/^generation-receipt:/) });
    if (resultBeforeTimeout?.status !== 'unknown') throw new Error('expected unknown outcome');
    expect(resultBeforeTimeout.currentGeneration).not.toBe(ctx.generationToken);
    expect(externalSideEffects).toBe(1);
    expect(ctx.generationSignal?.aborted).toBe(true);
    expect(ctx.shutdownSignal?.aborted).toBe(false);
    release('late external result');
    await done;
    expect(JSON.stringify(rig.core.session.records)).not.toContain('late external result');
    expect(toolLog(rig.core)).not.toContain('late external result');
    expect(externalSideEffects).toBe(1);
  });

  it('returns unknown for a fork whose tool remains in flight and never retries it', async () => {
    let startedResolve!: (ctx: ToolCallContext) => void;
    const started = new Promise<ToolCallContext>(resolve => { startedResolve = resolve; });
    let release!: (value: string) => void;
    const gate = new Promise<string>(resolve => { release = resolve; });
    let executions = 0;
    const tool: ToolDef = {
      name: 'external_write', description: '', tags: ['act'], parameters: {},
      handler: async (_args, ctx) => { executions++; startedResolve(ctx); return gate; },
    };
    const rig = build({
      tool,
      extraSessions: [{ id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
        rounds: () => ({ soft: 1, hard: 2 }), tools: () => [tool] }],
    });
    rig.llm.script(toolReply([{ name: 'external_write', args: { actionId: 'synthetic-1', target: 'fixture:item' } }]));
    const fork = rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [] });
    const ctx = await started;
    const callsAtStart = rig.llm.calls.length;

    const result = await invalidate(rig.api(), {
      sessionId: ctx.sessionId!, expectedGeneration: ctx.generationToken!,
      reason: 'forget', idempotencyKey: 'growth-unknown-1',
    });

    expect(result.status).toBe('unknown');
    expect(result).toHaveProperty('receiptRef');
    expect(ctx.generationSignal?.aborted).toBe(true);
    expect(ctx.shutdownSignal?.aborted).toBe(false);
    expect(executions).toBe(1);
    release('late external result');
    expect(await fork).toEqual({ status: 'cancelled', invalidationStatus: 'unknown' });
    expect(rig.llm.calls).toHaveLength(callsAtStart);
    expect(executions).toBe(1);
  });

  it('isolates a Growth fork generation from the main session and shutdown signal', async () => {
    let startedResolve!: (ctx: ToolCallContext) => void;
    const started = new Promise<ToolCallContext>(resolve => { startedResolve = resolve; });
    const tool: ToolDef = {
      name: 'growth_probe', description: '', tags: ['act'], parameters: {}, interruptible: true,
      handler: async (_args, ctx) => {
        startedResolve(ctx);
        await new Promise<void>(resolve => {
          if (ctx.generationSignal?.aborted) resolve();
          else ctx.generationSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'fork late result';
      },
    };
    const rig = build({
      tool,
      extraSessions: [{
        id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
        rounds: () => ({ soft: 1, hard: 2 }), tools: () => [tool],
      }],
    });
    rig.llm.script(toolReply([{ name: 'growth_probe' }]));
    await rig.core.start();
    const mainToken = rig.api().sessionInfo('main').generation!.token;
    const forkRun = rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [] });
    const ctx = await started;
    const forkInfo = rig.api().sessionInfo(ctx.sessionId!);
    expect(forkInfo.running).toBe(1);
    expect(forkInfo.generation?.token).toBe(ctx.generationToken);
    expect(ctx.generationToken).not.toBe(mainToken);

    const request = {
      sessionId: ctx.sessionId!, expectedGeneration: ctx.generationToken!,
      reason: 'forget' as const, idempotencyKey: 'growth-forget-1',
    };
    const invalidating = invalidate(rig.api(), request);
    const concurrent = await invalidate(rig.api(), { ...request, idempotencyKey: 'growth-forget-2' });
    expect(concurrent.status).toBe('failed');
    const result = await invalidating;
    expect(result.status).toBe('acknowledged');
    expect(ctx.generationSignal?.aborted).toBe(true);
    expect(ctx.shutdownSignal?.aborted).toBe(false);
    expect(rig.api().sessionInfo('main').generation?.token).toBe(mainToken);
    expect(await forkRun).toEqual({ status: 'cancelled', invalidationStatus: 'acknowledged' });
    expect(toolLog(rig.core)).not.toContain('fork late result');
    await rig.core.stop();
    expect(ctx.shutdownSignal?.aborted).toBe(true);
  });

  it('keeps a concurrent fork live when the main generation is cancelled', async () => {
    let forkStartedResolve!: (ctx: ToolCallContext) => void;
    let mainStartedResolve!: (ctx: ToolCallContext) => void;
    const forkStarted = new Promise<ToolCallContext>(resolve => { forkStartedResolve = resolve; });
    const mainStarted = new Promise<ToolCallContext>(resolve => { mainStartedResolve = resolve; });
    let releaseFork!: () => void;
    const forkGate = new Promise<void>(resolve => { releaseFork = resolve; });
    const tool: ToolDef = {
      name: 'isolated_probe', description: '', tags: ['act'], parameters: {}, interruptible: true,
      handler: async (args, ctx) => {
        if (args.scope === 'fork') {
          forkStartedResolve(ctx);
          await forkGate;
          return 'fork tool result';
        }
        mainStartedResolve(ctx);
        await new Promise<void>(resolve => {
          if (ctx.generationSignal?.aborted) resolve();
          else ctx.generationSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'late main result';
      },
    };
    const rig = build({
      tool,
      extraSessions: [{ id: 'growth', label: 'Growth', persistent: false, receivesEvents: false,
        rounds: () => ({ soft: 1, hard: 2 }), tools: () => [tool] }],
    });
    rig.llm.script(toolReply([{ name: 'isolated_probe', args: { scope: 'fork' } }]));
    await rig.core.start();
    const fork = rig.api().spawnForkWithOutcome!({ id: 'growth', messages: [] });
    const forkCtx = await forkStarted;
    rig.llm.script(toolReply([{ name: 'isolated_probe', args: { scope: 'main' } }]));
    await push(rig.host());
    const mainCtx = await mainStarted;
    const mainToken = rig.api().sessionInfo('main').generation!.token;
    expect(forkCtx.generationToken).not.toBe(mainToken);

    const result = await invalidate(rig.api(), {
      sessionId: 'main', expectedGeneration: mainToken, reason: 'forget', idempotencyKey: 'main-forget-with-fork',
    });

    expect(result.status).toBe('acknowledged');
    expect(mainCtx.generationSignal?.aborted).toBe(true);
    expect(forkCtx.generationSignal?.aborted).toBe(false);
    expect(rig.api().sessionInfo(forkCtx.sessionId!).generation).toEqual({ token: forkCtx.generationToken, status: 'current' });
    releaseFork();
    rig.llm.script({ role: 'assistant', content: 'fork remained active' });
    expect(await fork).toEqual({ status: 'completed', text: 'fork remained active' });
  });
});
