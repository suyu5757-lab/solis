import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { worldDefaults, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { CONSOLE } from 'cortico/worlds/console/definition.ts';
import { ActionGate } from '../core/action-gate.ts';
import { BROWSER_ID } from '../core/browser/definition.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { ANIME_STUDIO_ID } from '../core/anime-studio/definition.ts';
import { PROACTIVE_ID } from '../core/proactive/definition.ts';
import { MAC_CONTROL_ID } from '../core/mac-control/definition.ts';
import { MAC_CONTROL_DEFAULTS } from '../core/mac-control/config.ts';
import { MacControlWorld } from '../core/mac-control/world.ts';
import { DEFAULT_PROACTIVE_HEARTBEAT } from '../core/proactive/config.ts';
import { DesktopContextMonitor, PomodoroManager } from '../core/proactive/desktop-context.ts';
import { ProactiveWorld } from '../core/proactive/world.ts';
import { WECHAT_ID, WeChatWorld, readWeChatConfig } from '../core/worlds/wechat/index.ts';
import { CREATOR_ID, CreatorWorld, readCreatorConfig } from '../core/worlds/creator/index.ts';
import { STREAMVOICE_ID } from 'solis-voice';

const ROOT = join(import.meta.dirname, '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function stubDef(id: string): WorldDefinition<WorldSection> {
  return {
    id,
    label: id,
    defaults: () => ({ enabled: false }),
    create: () => { throw new Error('stub'); },
  };
}

describe('Solis core World declares & defaults (Step W1 / Audit W-A1)', () => {
  it('declares BROWSER_ID, CREATOR_ID, STREAMVOICE_ID, WECHAT_ID, PROACTIVE_ID and excludes ANIME_STUDIO_ID', () => {
    const src = readFileSync(join(ROOT, 'core/companion.ts'), 'utf8');
    const match = src.match(/declares:\s*\[([^\]]+)\]/);
    expect(match).not.toBeNull();
    const tokens = match![1]!.split(',').map((s) => s.trim()).filter(Boolean);

    expect(tokens).toContain('CONSOLE.id');
    expect(tokens).toContain('DESKTOP_PET.id');
    expect(tokens).toContain('NOTICE.id');
    expect(tokens).toContain('BROWSER_ID');
    expect(tokens).toContain('PROACTIVE_ID');
    expect(tokens).toContain('MAC_CONTROL_ID');
    expect(tokens).toContain('WECHAT_ID');
    expect(tokens).toContain('CREATOR_ID');
    expect(tokens).toContain('STREAMVOICE_ID');
    expect(tokens).not.toContain('ANIME_STUDIO_ID');
  });

  it('enables core Worlds by default via worldDefaults while keeping dormant Worlds disabled', () => {
    const declares = [
      CONSOLE.id,
      'desktop-pet',
      'coopanion',
      BROWSER_ID,
      PROACTIVE_ID,
      MAC_CONTROL_ID,
      WECHAT_ID,
      CREATOR_ID,
      STREAMVOICE_ID,
    ];
    const definitions = [
      stubDef(CONSOLE.id),
      stubDef('desktop-pet'),
      stubDef('coopanion'),
      stubDef(BROWSER_ID),
      stubDef(PROACTIVE_ID),
      stubDef(MAC_CONTROL_ID),
      stubDef(WECHAT_ID),
      stubDef(CREATOR_ID),
      stubDef(STREAMVOICE_ID),
      stubDef(ANIME_STUDIO_ID),
      stubDef('opencode'),
      stubDef('codex'),
    ];

    const defaults = worldDefaults(definitions, declares);
    expect(defaults[BROWSER_ID]?.enabled).toBe(true);
    expect(defaults[CREATOR_ID]?.enabled).toBe(true);
    expect(defaults[STREAMVOICE_ID]?.enabled).toBe(true);
    expect(defaults[WECHAT_ID]?.enabled).toBe(true);
    expect(defaults[PROACTIVE_ID]?.enabled).toBe(true);
    expect(defaults[MAC_CONTROL_ID]?.enabled).toBe(true);

    expect(defaults[ANIME_STUDIO_ID]?.enabled).toBe(false);
    expect(defaults.opencode?.enabled).toBe(false);
    expect(defaults.codex?.enabled).toBe(false);
  });
});

describe('Solis World read-only WebUI status panels (Step W3 / Audit W-A4)', () => {
  it('BrowserWorld exposes read-only status.state panel with permissions and live URL', async () => {
    const world = new BrowserWorld({
      bridge: {
        call: async () => ({}),
        onEvent: () => () => undefined,
      } as never,
      timezone: 'Asia/Shanghai',
      modelLanguage: () => 'zh',
      selfTime: () => ({
        ...SELF_TIME_DEFAULTS,
        actions: true,
        imageGeneration: true,
        imageSaving: false,
        mediaUpload: true,
        mediaDownload: false,
        douyinDirectPublish: true,
        geminiExcludedAccounts: ['excluded@example.com'],
      }),
      chatgptImageEnabled: () => false,
      hasActiveCreatorTask: () => true,
    });

    const decl = world.webUi('zh');
    expect(decl.panels?.some((p) => p.id === 'status' && p.getMethods?.includes('state'))).toBe(true);
    expect(decl.invoke).toBeTypeOf('function');

    const closedState = await decl.invoke!('status', 'state', []) as Record<string, unknown>;
    expect(closedState).toEqual({
      open: false,
      url: '',
      busy: false,
      chatgptImageEnabled: false,
      googleFlowEnabled: false,
      flowPartitionMode: 'shared',
      permissions: {
        actions: true,
        imageGeneration: true,
        imageSaving: false,
        mediaUpload: true,
        mediaDownload: false,
        douyinDirectPublish: true,
        douyinAutonomousInteract: true,
      },
      geminiExcludedCount: 1,
    });

    await expect(decl.invoke!('status', 'mutate', [])).rejects.toThrow();
  });

  it('CreatorWorld exposes read-only status.state panel with active tasks and track settings', async () => {
    const dir = makeTempDir('solis-creator-webui-');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => readCreatorConfig({
        enabled: true,
        autonomyLevel: 'L2',
        douyinAutonomousPublish: true,
        douyinMaxPostsPerDay: 2,
        douyinAccountName: '@肥鱼本鱼',
        tracks: { xhs: { enabled: false } },
      }),
      workspaceDir: join(dir, 'workspace'),
      runtimeDir: join(dir, 'runtime'),
      disableBackgroundTimers: true,
    });

    world.store.initTask({
      taskId: '2026-12-04-01',
      track: 'douyin-companion',
      topic: '深夜拉花小剧场',
      title: '深夜拉花小剧场',
    }, null);

    const decl = world.webUi('zh');
    expect(decl.label).toBeTruthy();
    expect(decl.lamps?.[0]?.state).toBe('online');
    expect(decl.panels?.some((p) => p.id === 'status' && p.getMethods?.includes('state'))).toBe(true);

    const state = await decl.invoke!('status', 'state', []) as Record<string, unknown>;
    expect(state.enabled).toBe(true);
    expect(state.autonomyLevel).toBe('L2');
    expect(state.douyinAutonomousPublish).toBe(true);
    expect(state.douyinCliEnabled).toBe(false);
    expect(state.xhsCliEnabled).toBe(false);
    expect(state.douyinMaxPostsPerDay).toBe(2);
    expect(state.douyinAccountName).toBe('@肥鱼本鱼');
    expect(state.xhsTrackEnabled).toBe(false);
    expect(state.activeTaskCount).toBe(1);
    expect(Array.isArray(state.activeTasks)).toBe(true);
    expect((state.activeTasks as Array<{ taskId: string }>)[0]?.taskId).toBe('2026-12-04-01');
  });

  it('WeChatWorld exposes strictly desensitized status.state panel without raw wxid or chatroom IDs', async () => {
    const gate = new ActionGate({
      platformWrites: () => true,
      imageGeneration: () => true,
      imageSaving: () => true,
      mediaUpload: () => true,
      mediaDownload: () => true,
      computerInput: () => false,
      desktopTargetAllowed: () => false,
    });
    const world = new WeChatWorld({
      modelLanguage: () => 'zh',
      readConfig: () => readWeChatConfig({
        enabled: true,
        ownerIds: 'wxid_secret_owner_123',
        allowedPrivateUsers: 'wxid_secret_owner_123,wxid_secret_friend_456',
        allowedGroupChats: '9988776655@chatroom',
        requireSendApproval: false,
        requireGroupMention: true,
      }),
      gate,
      receipts: () => null,
      confirmSend: async () => false,
    });

    const decl = world.webUi('zh');
    expect(decl.lamps?.[0]?.state).toBe('online');
    expect(decl.panels?.some((p) => p.id === 'status' && p.getMethods?.includes('state'))).toBe(true);

    const state = await decl.invoke!('status', 'state', []) as Record<string, unknown>;
    expect(state).toEqual({
      enabled: true,
      replicaBundleId: 'com.tencent.xinWeChat419WechatUse',
      allowedPrivateCount: 2,
      allowedGroupCount: 1,
      requireSendApproval: false,
      requireGroupMention: true,
      muted: false,
      mutedCount: 0,
    });

    const serialized = JSON.stringify({ decl: { label: decl.label, lamps: decl.lamps }, state });
    expect(serialized).not.toContain('wxid_');
    expect(serialized).not.toContain('@chatroom');
  });

  it('ProactiveWorld exposes privacy-safe status.state panel without desktop window titles', async () => {
    const monitor = new DesktopContextMonitor({
      desktopAwareness: () => false,
      musicAwareness: () => false,
    });
    const pomodoro = new PomodoroManager(() => undefined);
    const nextWakeMs = Date.UTC(2026, 11, 4, 10, 30, 0);
    const world = new ProactiveWorld({
      modelLanguage: () => 'zh',
      heartbeatConfig: () => ({
        ...DEFAULT_PROACTIVE_HEARTBEAT,
        enabled: true,
        minMinutes: 10,
        maxMinutes: 30,
        quietHoursStart: '23:00',
        quietHoursEnd: '08:00',
      }),
      monitor,
      pomodoro,
      nextWakeAt: () => nextWakeMs,
    });

    const decl = world.webUi('zh');
    expect(decl.lamps?.[0]?.state).toBe('online');
    expect(decl.panels?.some((p) => p.id === 'status' && p.getMethods?.includes('state'))).toBe(true);

    const state = await decl.invoke!('status', 'state', []) as Record<string, unknown>;
    expect(state).toEqual({
      enabled: true,
      heartbeatRange: '10-30',
      quietHours: '23:00-08:00',
      nextWakeAt: new Date(nextWakeMs).toISOString(),
      pomodoro: null,
    });
    expect('desktop' in state).toBe(false);
    expect('appName' in state).toBe(false);
    expect('windowTitle' in state).toBe(false);
  });

  it('MacControlWorld exposes desensitized status.state panel without raw absolute home paths', async () => {
    const world = new MacControlWorld({
      modelLanguage: () => 'zh',
      enabled: () => true,
      config: () => ({
        ...MAC_CONTROL_DEFAULTS,
        enabled: true,
        authorizedDirs: ['~/Desktop', '~/Documents', '~/Downloads'],
      }),
      workspaceRoot: () => '/Users/secret_tester/workspace',
    });

    const decl = world.webUi('zh');
    expect(decl.lamps?.[0]?.state).toBe('online');
    expect(decl.panels).toBeUndefined();
    expect(decl.config?.some((g) => g.id === 'world:mac-control')).toBe(true);

    const state = await decl.invoke!('status', 'state', []) as Record<string, unknown>;
    expect(state).toEqual({
      enabled: true,
      authorizedDirs: ['~/Desktop', '~/Documents', '~/Downloads'],
      autoAllowL2Organize: true,
      confirmTrash: true,
      allowL3Commands: true,
      confirmL3Commands: true,
      todayActionCount: 0,
    });
    expect(JSON.stringify(state)).not.toContain('secret_tester');
    await expect(decl.invoke!('status', 'mutate', [])).rejects.toThrow();
  });

  it('locks Solis Hub browser permission defaults (actions=false, douyinAutonomousInteract present) and dormant autonomous exploration', async () => {
    const { DEFAULT_AUTONOMOUS_EXPLORE } = await import('../core/proactive/exploration-config.ts');
    expect(DEFAULT_AUTONOMOUS_EXPLORE.enabled).toBe(false);
    expect(DEFAULT_AUTONOMOUS_EXPLORE.muteAudio).toBe(true);
    const hubSrc = readFileSync(join(ROOT, 'console/features/solis-hub/index.ts'), 'utf8');
    expect(hubSrc).toMatch(/key:\s*'permissions\.browser\.actions'[^}]*defaultValue:\s*false/);
    expect(hubSrc).toMatch(/key:\s*'permissions\.browser\.douyinAutonomousInteract'[^}]*defaultValue:\s*true/);
    expect(hubSrc).toContain("'companion.autonomousExplore.enabled'");
    expect(hubSrc).toContain("'permissions.browser.autonomousInteractSites': next.join(', ')");
    expect(hubSrc).toContain("'companion.autonomousExplore.platforms': next.join(', ')");
  });
});
