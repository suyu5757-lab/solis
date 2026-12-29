import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import { AFFECT_DEFAULTS, affectConfigGroup, AffectWorld } from '../core/affect/index.ts';
import { AFFECT_TRUSTED_TEMPLATE_DIGESTS, coopanionWorldPromptTrust, withTrustedWorldVariables } from '../core/world-prompt-trust.ts';

const ROOT = join(import.meta.dirname, '..');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coopanion-affect-world-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AffectWorld (core/affect/world.ts)', () => {
  it('keeps ENV_PROMPT templates <= 700 bytes and matches AFFECT_TRUSTED_TEMPLATE_DIGESTS', () => {
    const zh = readFileSync(join(ROOT, 'core/affect/ENV_PROMPT.md'), 'utf8');
    const en = readFileSync(join(ROOT, 'core/affect/ENV_PROMPT.en.md'), 'utf8');
    expect(Buffer.byteLength(zh, 'utf8')).toBeLessThanOrEqual(700);
    expect(Buffer.byteLength(en, 'utf8')).toBeLessThanOrEqual(700);

    const zhHash = createHash('sha256').update(zh, 'utf8').digest('hex');
    const enHash = createHash('sha256').update(en, 'utf8').digest('hex');
    expect(AFFECT_TRUSTED_TEMPLATE_DIGESTS).toContain(zhHash);
    expect(AFFECT_TRUSTED_TEMPLATE_DIGESTS).toContain(enHash);

    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir: makeTempDir(),
    });
    const trust = coopanionWorldPromptTrust(world);
    expect(trust?.templateDigests).toEqual(AFFECT_TRUSTED_TEMPLATE_DIGESTS);
    expect(trust?.independentVariables).toBe(true);
  });

  it('executes affect_state & affect_update tools and persists across restarts', async () => {
    const dataDir = makeTempDir();
    let changedCount = 0;
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir,
      onStateChange: () => { changedCount += 1; },
    });

    const tools = world.tools();
    expect(tools.map((t) => t.name)).toEqual(['affect_state', 'affect_update']);
    const affectState = tools.find((t) => t.name === 'affect_state')!;
    const affectUpdate = tools.find((t) => t.name === 'affect_update')!;

    const feelRes = await affectUpdate.handler(
      {
        action: 'feel',
        kind: 'wronged',
        intensity: 0.8,
        reason: '哥哥刚才没听我把话说完',
        target: 'him',
        need: 'attention',
        expression: 'hint',
        unresolved: true,
      },
      { role: 'main', signal: new AbortController().signal, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as import('cortico/core/types.ts').ToolCallContext,
    );
    expect(typeof feelRes === 'string' ? feelRes : feelRes.text).toContain('委屈');
    expect(changedCount).toBeGreaterThan(0);

    const stateRes = await affectState.handler(
      { includeResolved: true },
      { role: 'main', signal: new AbortController().signal, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as import('cortico/core/types.ts').ToolCallContext,
    );
    const stateText = typeof stateRes === 'string' ? stateRes : stateRes.text;
    expect(stateText).toContain('委屈');
    expect(stateText).not.toMatch(/valence|0\.\d{2}/i);

    // Reload from disk in a fresh AffectWorld instance
    const reloaded = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir,
    });
    const envVars = reloaded.envPromptVars();
    expect(envVars).not.toBeNull();
    expect(String(envVars?.['affect.feelings'] ?? '')).toContain('委屈');
    expect(String(envVars?.['affect.policy'] ?? '')).toBeTruthy();
  });

  it('substitutes {{affect.feelings}} and {{affect.policy}} via real Cortico renderWorldEnvPrompt with zero leftover placeholders', async () => {
    const dataDir = makeTempDir();
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir,
    });
    const affectUpdate = world.tools().find((t) => t.name === 'affect_update')!;
    await affectUpdate.handler(
      { action: 'feel', kind: 'jealous', intensity: 0.75, reason: '他又在夸别人了', target: 'him' },
      { role: 'main', signal: new AbortController().signal, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as import('cortico/core/types.ts').ToolCallContext,
    );
    const trusted = withTrustedWorldVariables(world);
    const rendered = await renderWorldEnvPrompt(trusted, undefined, (w) => coopanionWorldPromptTrust(w));
    expect(rendered).not.toBeNull();
    expect(rendered.text).toContain('吃醋');
    expect(rendered.text).not.toContain('{{affect.feelings}}');
    expect(rendered.text).not.toContain('{{affect.policy}}');
    expect(rendered.text).not.toMatch(/\{\{[^}]+\}\}/);
  });

  it('pushes affect.changed with { deliver: false } to prevent self-wake loops and evidence pollution', async () => {
    const dataDir = makeTempDir();
    const pushed: Array<{ event: Record<string, unknown>; opts: unknown }> = [];
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir,
    });
    await world.start({
      pushEvent: (event: Record<string, unknown>, opts?: unknown) => {
        pushed.push({ event, opts });
      },
    } as unknown as import('cortico/core/types.ts').WorldHost);

    const affectUpdate = world.tools().find((t) => t.name === 'affect_update')!;
    await affectUpdate.handler(
      { action: 'feel', kind: 'angry', intensity: 0.7, reason: '测试不唤醒', target: 'him' },
      { role: 'main', signal: new AbortController().signal, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as import('cortico/core/types.ts').ToolCallContext,
    );
    expect(pushed.length).toBe(1);
    expect(pushed[0]!.event.type).toBe('affect.changed');
    expect(pushed[0]!.opts).toEqual({ deliver: false });

    // Verify config group id & full-path keys match Solis Hub POST contract
    const group = affectConfigGroup('zh');
    expect(group.id).toBe('world:affect');
    expect(group.schema.properties?.['worlds.affect.sharpTongueWhenUpset']).toBeDefined();
    expect(group.schema.properties?.['worlds.affect.sensitivity']).toBeDefined();
  });

  it('supports webUi panel state, setPreset, clearUnresolved, and reset with array and object args', async () => {
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir: makeTempDir(),
    });
    const ui = world.webUi('zh');
    expect(ui.panels?.[0]?.id).toBe('status');

    // Array-style invokePanel call
    const presetRes = await ui.invoke!('status', 'setPreset', ['jealous']) as { emotions?: Array<{ kind: string }> };
    expect(presetRes.emotions?.some((e) => e.kind === 'jealous')).toBe(true);

    // Object-style call (cast for direct invoke compatibility)
    const angryRes = await ui.invoke!('status', 'setPreset', { preset: 'angry' } as unknown as unknown[]) as { emotions?: Array<{ kind: string }> };
    expect(angryRes.emotions?.some((e) => e.kind === 'angry')).toBe(true);

    const resetRes = await ui.invoke!('status', 'reset', []) as { emotions?: unknown[]; unresolved?: unknown[] };
    expect(resetRes.emotions).toHaveLength(0);
    expect(resetRes.unresolved).toHaveLength(0);
  });

  it('creates missing nested dataDir automatically on first save without ENOENT', async () => {
    const nestedDir = join(makeTempDir(), 'nested', 'affect');
    expect(existsSync(nestedDir)).toBe(false);
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir: nestedDir,
    });
    const ui = world.webUi('zh');
    await ui.invoke!('status', 'setPreset', ['jealous']);
    expect(existsSync(join(nestedDir, 'affect-state.json'))).toBe(true);
  });

  it('repairs lingering non-knot anger via affect_update and pushes neutral ambient on natural decay sync', async () => {
    let clock = Date.parse('2026-12-08T15:00:00Z');
    const seenAmbient: string[] = [];
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS }),
      dataDir: makeTempDir(),
      now: () => clock,
      onStateChange: (w) => {
        seenAmbient.push(w.toAmbientMoodHint()?.expression ?? 'neutral');
      },
    });
    const ctx = { role: 'main', signal: new AbortController().signal, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as import('cortico/core/types.ts').ToolCallContext;
    const affectUpdate = world.tools().find((t) => t.name === 'affect_update')!;

    // 1. Touch-triggered anger (no unresolved knot) -> repair(full) clears anger & pushes neutral
    world.ingestTouchWithWake({ kind: 'throw', shaken: true }, clock);
    expect(world.toAmbientMoodHint()?.expression).toBe('angry');
    const rep = await affectUpdate.handler({ action: 'repair', accepted: 'full', whatHappened: '认真道歉了' }, ctx);
    expect(typeof rep === 'string' ? rep : rep.text).toContain('平复');
    expect(world.toAmbientMoodHint()?.expression).toBe('neutral');
    expect(seenAmbient[seenAmbient.length - 1]).toBe('neutral');

    // 2. Natural exponential decay -> syncAmbientIfChanged pushes neutral automatically once intensity fades below 0.25
    clock += 60_000;
    await affectUpdate.handler({ action: 'feel', kind: 'angry', intensity: 0.7, reason: '有点小脾气', expression: 'express' }, ctx);
    expect(world.toAmbientMoodHint()?.expression).toBe('angry');
    clock += 12 * 60 * 60_000; // 12 hours later -> decayed well below 0.25
    expect(world.syncAmbientIfChanged()).toBe(true);
    expect(world.toAmbientMoodHint()?.expression).toBe('neutral');
    expect(seenAmbient[seenAmbient.length - 1]).toBe('neutral');
  });

  it('exposes channel-agnostic sanitized toSocialAmbientMood() with energy independent of linkDesktopAmbient and without leaking UnresolvedIssue', async () => {
    const world = new AffectWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...AFFECT_DEFAULTS, linkDesktopAmbient: false }),
      dataDir: makeTempDir(),
    });
    const ctx = { role: 'main', signal: new AbortController().signal, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as import('cortico/core/types.ts').ToolCallContext;
    const affectUpdate = world.tools().find((t) => t.name === 'affect_update')!;

    // Private emotion + unresolved knot must NEVER leak into toSocialAmbientMood()
    await affectUpdate.handler({
      action: 'feel',
      kind: 'hurt',
      intensity: 0.9,
      reason: '私密心结绝不能外泄到群聊',
      target: 'him',
      expression: 'private',
      unresolved: true,
    }, ctx);

    // Desktop ambient is null when linkDesktopAmbient is off, while social ambient stays available with energy
    expect(world.toAmbientMoodHint()).toBeNull();
    const socialPrivate = world.toSocialAmbientMood();
    expect(socialPrivate).not.toBeNull();
    expect(socialPrivate!.mood).not.toBe('hurt');
    expect(Object.keys(socialPrivate!).sort()).toEqual(['energy', 'expression', 'intensity', 'mood']);
    expect(typeof socialPrivate!.energy).toBe('number');
    expect(socialPrivate!.energy).toBeGreaterThanOrEqual(0);
    expect(socialPrivate!.energy).toBeLessThanOrEqual(1);
    const serialized = JSON.stringify(socialPrivate);
    expect(serialized).not.toContain('私密心结');
    expect(serialized).not.toContain('unresolved');

    // Non-private surface emotion projects mood + expression + intensity + energy cleanly
    await affectUpdate.handler({
      action: 'feel',
      kind: 'happy',
      intensity: 0.72,
      reason: '今天画图很顺利',
      target: 'situation',
      expression: 'express',
    }, ctx);
    const socialHappy = world.toSocialAmbientMood();
    expect(socialHappy?.mood).toBe('happy');
    expect(socialHappy?.expression).toBe('happy');
    expect(socialHappy?.intensity).toBeGreaterThanOrEqual(0.6);
    expect(typeof socialHappy?.energy).toBe('number');
  });
});
