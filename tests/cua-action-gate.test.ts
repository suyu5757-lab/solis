import { describe, expect, it } from 'vitest';
import type { CoreConfig } from 'cortico/core/types.ts';
import { createCompanionActionGate } from '../core/bootstrap/gate.ts';
import { readWeChatConfig } from '../core/worlds/wechat/index.ts';

function makeGate(cuaConfig: Record<string, unknown>) {
  const cfg = {
    worlds: {
      'desktop-pet': {
        cua: cuaConfig,
      },
    },
  } as unknown as CoreConfig;

  return createCompanionActionGate({
    getConfig: () => cfg,
    deployDir: '/tmp/solis-cua-gate-test',
    videoWorkspaceRoot: '/tmp/solis-cua-gate-test/video',
    getPersonaWorkspaceRoot: () => '/tmp/solis-cua-gate-test/workspace',
    canonicalRoot: (root) => root,
    opencodeSettings: () => ({ enabled: false, workRoots: '' } as never),
    allowedOpencodeRoots: () => [],
    getWorkspacePolicyGeneration: () => 'gen-1',
    wechatSettings: () => readWeChatConfig({}),
  });
}

function makeTarget(overrides: {
  bundleId: string;
  executablePath: string;
  windowId?: number;
  snapshotId?: string;
}) {
  return {
    surface: 'desktop' as const,
    source: 'cua-driver' as const,
    route: 'background-ax' as const,
    bundleId: overrides.bundleId,
    executablePath: overrides.executablePath,
    pid: 1234,
    ownerPid: 1234,
    processStart: '1700000000',
    windowId: overrides.windowId ?? 42,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    display: '1',
    space: '1',
    snapshotId: overrides.snapshotId ?? 'snap-1',
    captureId: 'cap-1',
    instanceId: 'inst-1',
  };
}

describe('createCompanionActionGate desktop CUA authorizedBundles (Phase A2)', () => {
  it('admits a user-authorized native macOS app when cua.control is true', async () => {
    const gate = makeGate({
      control: true,
      authorizedBundles: ['com.lemon.lvpro'],
    });
    const target = makeTarget({
      bundleId: 'com.lemon.lvpro',
      executablePath: '/Applications/VideoFusion-macOS.app/Contents/MacOS/VideoFusion-macOS',
    });
    const auth = await gate.requestDesktopStep({
      taskId: 'cua-test-1',
      taskText: 'click export',
      expectedChange: 'export dialog opens',
      risk: 'REVERSIBLE_LOCAL',
      target,
      expiresInMs: 10_000,
      maxSteps: 1,
    }, async () => true);
    expect(auth).not.toBeNull();
    expect(auth!.consume(target, 'export dialog opens')).toBe(true);
  });

  it('supports comma-separated authorizedBundles strings and still blocks browsers even when listed', async () => {
    const gate = makeGate({
      control: true,
      authorizedBundles: 'com.lemon.lvpro, com.google.Chrome',
    });
    const chromeTarget = makeTarget({
      bundleId: 'com.google.Chrome',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      windowId: 99,
      snapshotId: 'snap-chrome',
    });
    const chromeAuth = await gate.requestDesktopStep({
      taskId: 'cua-test-chrome',
      taskText: 'click chrome',
      expectedChange: 'chrome reacts',
      risk: 'REVERSIBLE_LOCAL',
      target: chromeTarget,
      expiresInMs: 10_000,
      maxSteps: 1,
    }, async () => true);
    expect(chromeAuth).toBeNull();

    const allowedTarget = makeTarget({
      bundleId: 'com.lemon.lvpro',
      executablePath: '/Applications/VideoFusion-macOS.app/Contents/MacOS/VideoFusion-macOS',
      windowId: 43,
      snapshotId: 'snap-lvpro',
    });
    const allowedAuth = await gate.requestDesktopStep({
      taskId: 'cua-test-lvpro',
      taskText: 'click timeline',
      expectedChange: 'timeline selected',
      risk: 'REVERSIBLE_LOCAL',
      target: allowedTarget,
      expiresInMs: 10_000,
      maxSteps: 1,
    }, async () => true);
    expect(allowedAuth).not.toBeNull();
  });

  it('rejects authorizedBundles when cua.control is false', async () => {
    const gate = makeGate({
      control: false,
      authorizedBundles: ['com.lemon.lvpro'],
    });
    const target = makeTarget({
      bundleId: 'com.lemon.lvpro',
      executablePath: '/Applications/VideoFusion-macOS.app/Contents/MacOS/VideoFusion-macOS',
      windowId: 44,
      snapshotId: 'snap-2',
    });
    const auth = await gate.requestDesktopStep({
      taskId: 'cua-test-disabled',
      taskText: 'click export',
      expectedChange: 'export dialog opens',
      risk: 'REVERSIBLE_LOCAL',
      target,
      expiresInMs: 10_000,
      maxSteps: 1,
    }, async () => true);
    expect(auth).toBeNull();
  });
});
