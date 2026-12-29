/**
 * Audit A4 — True Dormancy Three-Zero Invariant verification for the 7 optional capabilities:
 *   F06 petSyllableSound, F10 opencodeGuestAvatar, F51 chatgptImage,
 *   F52 animeStudio, F55 desktopCua, F56 opencodeAgent, F57 codexAgent.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import { CAPABILITIES_DEFAULTS, capabilitiesConfigGroup, readCapabilities } from '../core/capabilities.ts';
import { AnimeStudioWorld } from '../core/anime-studio/world.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';
import { DESKTOP_PET_DEFAULTS, DesktopPetWorld } from 'cortico-world-desktop-pet';
import { OPENCODE_DEFAULTS, OpencodeWorld } from 'cortico-world-opencode';
import CODEX from 'cortico-world-codex';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const noopBridge: BrowserTransport = {
  call: async () => null,
  onEvent: () => () => {},
};

describe('capabilities dormancy (Audit A4)', () => {
  it('defaults all optional capabilities and exposes config group including xhsCli', () => {
    expect(CAPABILITIES_DEFAULTS).toEqual({
      petSyllableSound: false,
      opencodeGuestAvatar: false,
      chatgptImage: false,
      animeStudio: false,
      desktopCua: false,
      opencodeAgent: false,
      codexAgent: false,
      googleFlow: false,
      douyinCli: false,
      xhsCli: false,
      macControl: true,
    });
    expect(readCapabilities(undefined)).toEqual(CAPABILITIES_DEFAULTS);
    expect(readCapabilities({ features: { animeStudio: true, chatgptImage: true, googleFlow: true, douyinCli: true, xhsCli: true } })).toMatchObject({
      animeStudio: true,
      chatgptImage: true,
      googleFlow: true,
      douyinCli: true,
      xhsCli: true,
      codexAgent: false,
      opencodeAgent: false,
      desktopCua: false,
      petSyllableSound: false,
      opencodeGuestAvatar: false,
    });
    // Legacy world enabled flags still respected when features.* is omitted
    expect(readCapabilities({ worlds: { opencode: { enabled: true }, codex: { enabled: true } } })).toMatchObject({
      opencodeAgent: true,
      codexAgent: true,
    });
    const group = capabilitiesConfigGroup('zh');
    expect(Object.keys(group.schema.properties ?? {})).toHaveLength(11);
    expect(group.schema.properties).toHaveProperty('features.googleFlow');
    expect(group.schema.properties).toHaveProperty('features.douyinCli');
    expect(group.schema.properties).toHaveProperty('features.xhsCli');
  });

  it('F52 AnimeStudioWorld: 0-byte envPrompt and 0 tools when dormant, restored when enabled', async () => {
    let enabled = false;
    const world = new AnimeStudioWorld({
      modelLanguage: () => 'zh',
      enabled: () => enabled,
      command: () => '/usr/bin/false',
      scriptPath: () => '/nonexistent.py',
      comfyuiUrl: () => 'http://127.0.0.1:8188',
    });

    expect(world.envPromptVars()).toBeNull();
    expect((await renderWorldEnvPrompt(world)).text).toBe('');
    expect(world.tools()).toEqual([]);

    enabled = true;
    expect(world.envPromptVars()).not.toBeNull();
    expect((await renderWorldEnvPrompt(world)).text).toContain('http://127.0.0.1:8188');
    expect(world.tools().length).toBe(5);
  });

  it('F51 BrowserWorld ChatGPT image tools: hidden when dormant, restored when enabled', () => {
    let chatgptOn = false;
    const world = new BrowserWorld({
      bridge: noopBridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true, imageSaving: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      chatgptImageEnabled: () => chatgptOn,
    });

    const offTools = world.tools().map((t) => t.name);
    expect(offTools).not.toContain('browser_chatgpt_generate_image');
    expect(offTools).not.toContain('browser_chatgpt_image_status');
    expect(offTools).not.toContain('browser_save_chatgpt_image');
    expect(offTools).toContain('browser_gemini_generate_image');

    chatgptOn = true;
    const onTools = world.tools().map((t) => t.name);
    expect(onTools).toContain('browser_chatgpt_generate_image');
    expect(onTools).toContain('browser_chatgpt_image_status');
    expect(onTools).toContain('browser_save_chatgpt_image');
  });

  it('Google Flow tools and prompt lines obey strict three-zero dormancy', () => {
    let flowOn = false;
    const world = new BrowserWorld({
      bridge: noopBridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true, imageSaving: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      googleFlowEnabled: () => flowOn,
    });
    const baselinePrompt = world.envPromptVars()['browser.actions'];
    const baselineText = typeof baselinePrompt === 'string' ? baselinePrompt : baselinePrompt?.text ?? '';
    expect(world.tools().map((t) => t.name).filter((n) => n.startsWith('browser_flow_'))).toEqual([]);
    expect(baselineText).not.toContain('Google Flow');

    flowOn = true;
    expect(world.tools().map((t) => t.name).filter((n) => n.startsWith('browser_flow_'))).toHaveLength(4);
    const enabledPrompt = world.envPromptVars()['browser.actions'];
    const enabledText = typeof enabledPrompt === 'string' ? enabledPrompt : enabledPrompt?.text ?? '';
    expect(enabledText).toContain('Google Flow');
  });

  it('F56 OpencodeWorld: 0-byte envPrompt and 0 tools when dormant, restored when enabled', async () => {
    let enabled = false;
    const world = new OpencodeWorld({
      cfg: { ...OPENCODE_DEFAULTS },
      enabled: () => enabled,
      timezone: 'Asia/Shanghai',
      modelLanguage: () => 'zh',
    });

    expect(await world.envPromptVars()).toBeNull();
    expect((await renderWorldEnvPrompt(world)).text).toBe('');
    expect(world.tools()).toEqual([]);

    enabled = true;
    expect(await world.envPromptVars()).not.toBeNull();
    expect((await renderWorldEnvPrompt(world)).text.length).toBeGreaterThan(0);
    expect(world.tools().length).toBeGreaterThanOrEqual(4);
  });

  it('F57 CodexWorld: 0-byte envPrompt and 0 tools when dormant, restored when enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-codex-dormant-'));
    tempDirs.push(dir);
    let enabled = false;
    const world = (CODEX as unknown as { create: (ctx: unknown) => import('cortico/core/types.ts').World }).create({
      cfg: { ...CODEX.defaults() },
      enabled: () => enabled,
      dataDir: dir,
    });

    expect(world.envPromptVars()).toBeNull();
    expect((await renderWorldEnvPrompt(world)).text).toBe('');
    expect(world.tools()).toEqual([]);

    enabled = true;
    expect(world.envPromptVars()).not.toBeNull();
    expect((await renderWorldEnvPrompt(world)).text.length).toBeGreaterThan(0);
    expect(world.tools().length).toBe(4);
  });

  it('F55/F06/F10 DesktopPetWorld: CUA, syllable sound, and guest avatar obey dormancy gates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-pet-dormant-'));
    tempDirs.push(dir);
    let cuaOn = false;
    let syllableOn = false;
    let guestOn = false;
    const cfg = structuredClone(DESKTOP_PET_DEFAULTS);
    cfg.sound = true;
    cfg.speech.enabled = true;
    cfg.sounds.snore = true;

    const world = new DesktopPetWorld({
      cfg,
      timezone: 'Asia/Shanghai',
      persist: () => {},
      runtimesRoot: () => dir,
      modelsDir: () => dir,
      controls: { openCuaSettings: () => {} },
      cuaEnabled: () => cuaOn,
      syllableSoundEnabled: () => syllableOn,
      guestAvatarEnabled: () => guestOn,
    });

    // F55 dormant: 0 pet_cua_* tools (including pet_cua_open_settings) and empty pet.cua prompt var
    const offTools = world.tools().map((t) => t.name);
    expect(offTools.filter((n) => n.startsWith('pet_cua_'))).toEqual([]);
    const varsOff = await world.envPromptVars();
    const cuaVarOff = varsOff['pet.cua'];
    expect(typeof cuaVarOff === 'string' ? cuaVarOff : cuaVarOff?.text).toBe('');

    // F06 dormant: snapshot forces sound=false, speech.enabled=false, sounds.snore=false
    const snapOff = (world as unknown as { snapshot(): Record<string, unknown> }).snapshot();
    expect(snapOff.sound).toBe(false);
    expect((snapOff.speech as { enabled: boolean }).enabled).toBe(false);
    expect((snapOff.sounds as { snore: boolean }).snore).toBe(false);

    // F10 dormant: guest() returns false without dispatching
    expect(world.guest({ show: true, state: 'work', taskId: 't1' })).toBe(false);

    // Enable F55 & F06
    cuaOn = true;
    syllableOn = true;
    guestOn = true;
    const onTools = world.tools().map((t) => t.name);
    expect(onTools.filter((n) => n.startsWith('pet_cua_')).length).toBeGreaterThanOrEqual(13);
    const snapOn = (world as unknown as { snapshot(): Record<string, unknown> }).snapshot();
    expect(snapOn.sound).toBe(true);
    expect((snapOn.speech as { enabled: boolean }).enabled).toBe(true);
    expect((snapOn.sounds as { snore: boolean }).snore).toBe(true);
  });

  it('CreatorWorld blocks xhs-coffee by taskId lookup even when args.track is omitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-xhs-gate-'));
    tempDirs.push(dir);
    let xhsEnabled = true;
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        tracks: { xhs: { enabled: xhsEnabled } },
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });
    const tools = new Map(world.tools().map((t) => [t.name, t]));
    const ctx = { role: 'main', log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as unknown as import('cortico/core/types.ts').ToolCallContext;

    const created = await tools.get('creator_task')!.handler(
      { action: 'init', track: 'xhs-coffee', taskId: 'xhs_existing_1', topic: '手冲' },
      ctx,
    );
    expect(typeof created === 'object' && created.failed).toBeFalsy();

    xhsEnabled = false;
    const blockedByTaskId = await tools.get('creator_task')!.handler(
      { action: 'get', taskId: 'xhs_existing_1' },
      ctx,
    );
    expect(typeof blockedByTaskId === 'object' && blockedByTaskId.failed).toBe(true);
    expect(typeof blockedByTaskId === 'string' ? blockedByTaskId : blockedByTaskId.text).toContain('xhs-coffee track is disabled');

    const dyInit = await tools.get('creator_task')!.handler(
      { action: 'init', track: 'douyin-companion', taskId: 'dy_ok_1', topic: '日常' },
      ctx,
    );
    expect(typeof dyInit === 'object' && dyInit.failed).toBeFalsy();
  });

  it('features.xhsCli obeys strict three-zero dormancy in CreatorWorld', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-xhs-cli-dormant-'));
    tempDirs.push(dir);
    let xhsCliOn = false;
    let probeCalls = 0;
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      xhsCliEnabled: () => xhsCliOn,
      queryXhsHashtagVolumesImpl: async () => {
        probeCalls += 1;
        return { ok: true, results: [] };
      },
      disableBackgroundTimers: true,
    });

    // Dormant: 0-byte xhsChannel, null adapter, 0 subprocess probes
    expect(world.isXhsCliEnabled()).toBe(false);
    expect(world.getXhsCliAdapter()).toBeNull();
    const varsOff = world.envPromptVars();
    const chOff = varsOff['creator.xhsChannel'];
    expect(typeof chOff === 'string' ? chOff : chOff?.text).toBe('');
    await world.resolveXhsHashtagRecommendations({ title: '耶加雪菲手冲笔记', body: 'V60三段式注水' });
    expect(probeCalls).toBe(0);

    // Enabled: non-empty xhsChannel & active adapter
    xhsCliOn = true;
    expect(world.isXhsCliEnabled()).toBe(true);
    expect(world.getXhsCliAdapter()).not.toBeNull();
    const varsOn = world.envPromptVars();
    const chOn = varsOn['creator.xhsChannel'];
    const chOnText = typeof chOn === 'string' ? chOn : chOn?.text ?? '';
    expect(chOnText).toContain('creator_publish');
    expect(chOnText).toContain('creator_engage');
  });

  it('app/main.cjs gates startPrivateCuaDriver behind features.desktopCua === true', () => {
    const mainCjs = readFileSync(join(import.meta.dirname, '..', 'app', 'main.cjs'), 'utf8');
    expect(mainCjs).toContain('function isDesktopCuaEnabled()');
    expect(mainCjs).toContain('cfg?.features?.desktopCua === true');
    expect(mainCjs).toMatch(/function startPrivateCuaDriver\(\)\s*\{\s*if\s*\(!isDesktopCuaEnabled\(\)/);
  });
});
