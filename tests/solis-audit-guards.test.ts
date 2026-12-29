import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatCreatorAndBrowserSummary,
  formatProposalLabel,
  formatVoiceStatusSummary,
  isSafeHttpUrl,
  resolveWorldMountState,
  summarizeGrowthDashboard,
  summarizeUsageTotals,
} from '../console/features/solis-hub/index.ts';
import {
  checkAdhocDowngradeGuard,
  collectNestedResourceBinaries,
  collectSyncEntries,
  DEFAULT_APP_ROOT,
  parseBundleSigningAuthority,
  resolveAppBundlePath,
} from '../scripts/sync-app.ts';

const require = createRequire(import.meta.url);
const { resolvePackagedDataDir } = require('../app/solis-data-dir.cjs') as {
  resolvePackagedDataDir: (opts: { appDataDir: string }) => {
    dataDir: string;
    solisDir: string;
    legacyDir: string;
    reusedLegacy: boolean;
  };
};
const { assertDevDataRoot } = require('../app/dev-data-guard.cjs') as {
  assertDevDataRoot: (opts: Record<string, unknown>) => {
    dataRoot: string;
    scratchRoot: string;
    productionRoot: string;
  };
};

const ROOT = join(import.meta.dirname, '..');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Batch 3 audit fixes (packaging, data-dir fallback, dev guard, Solis Hub)', () => {
  it('bundles solis-voice in scripts/pack.ts WORKSPACE, locks appId to app.solis.desktop, and aligns pnpm-lock.yaml', () => {
    const packSrc = readFileSync(join(ROOT, 'scripts/pack.ts'), 'utf8');
    expect(packSrc).toMatch(/const WORKSPACE\s*=\s*\[[^\]]*'solis-voice'/);
    expect(packSrc).toContain("appId: 'app.solis.desktop'");
    expect(packSrc).not.toContain("appId: 'ai.pal.coopanion'");

    const lockSrc = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
    expect(lockSrc).toContain('solis-voice:\n        specifier: workspace:*\n        version: link:packages/solis-voice');
    expect(lockSrc).toContain('  packages/solis-voice: {}');
  });

  it('aligns scripts/sync-app.ts default root to Solis.app and covers all 5 workspace packages', () => {
    expect(DEFAULT_APP_ROOT).toBe('/Applications/Solis.app/Contents/Resources/app');
    expect(resolveAppBundlePath(DEFAULT_APP_ROOT)).toBe('/Applications/Solis.app');
    expect(resolveAppBundlePath('/tmp/not-a-bundle')).toBeNull();
    const entries = collectSyncEntries(ROOT);
    const categories = new Set(entries.map((e) => e.category));
    expect(categories.has('desktop-pet')).toBe(true);
    expect(categories.has('solis-voice')).toBe(true);
    expect(categories.has('provider-coo')).toBe(true);
    expect(categories.has('world-opencode')).toBe(true);
    expect(categories.has('world-codex')).toBe(true);
    // Ensure test directories and node_modules are never synced
    expect(entries.some((e) => /(^|\/)(node_modules|tests?|__tests__)(\/|$)/.test(e.srcRel))).toBe(false);

    // Ensure nested macOS helper binaries under Resources/app are discovered for inside-out codesign
    const fakeAppRoot = mkdtempSync(join(tmpdir(), 'solis-nested-sign-'));
    tempDirs.push(fakeAppRoot);
    const bridgeDir = join(fakeAppRoot, 'node_modules', 'cortico-world-desktop-pet', 'host', 'bin');
    mkdirSync(bridgeDir, { recursive: true });
    const bridgeBin = join(bridgeDir, 'solis-macos-bridge');
    writeFileSync(bridgeBin, 'stub');
    expect(collectNestedResourceBinaries(fakeAppRoot)).toEqual([
      { path: bridgeBin, identifier: 'app.solis.desktop.macos-bridge' },
    ]);

    // Guardrail: never silently downgrade an existing fixed-certificate bundle to ad-hoc
    expect(
      parseBundleSigningAuthority('Executable=/Applications/Solis.app/Contents/MacOS/Solis\nAuthority=Coopanion Local\nSignature size=1631'),
    ).toBe('Coopanion Local');
    expect(
      parseBundleSigningAuthority('Signature size=1631\nAuthority=(unavailable)\nCDHash=5d143969'),
    ).toBe('(unavailable)');
    expect(parseBundleSigningAuthority('Signature=adhoc\nCDHash=abc123')).toBeNull();

    const blocked = checkAdhocDowngradeGuard({
      signArg: '-',
      existingAuthority: 'Coopanion Local',
      allowAdhoc: false,
      bundlePath: '/Applications/Solis.app',
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain('Coopanion Local');
    expect(blocked.reason).toContain('--allow-adhoc');

    const sandboxBlocked = checkAdhocDowngradeGuard({
      signArg: '-',
      existingAuthority: '(unavailable)',
      allowAdhoc: false,
      bundlePath: '/Applications/Solis.app',
    });
    expect(sandboxBlocked.blocked).toBe(true);
    expect(sandboxBlocked.reason).toContain('authority unreadable in sandbox');

    expect(
      checkAdhocDowngradeGuard({
        signArg: '-',
        existingAuthority: 'Coopanion Local',
        allowAdhoc: true,
        bundlePath: '/Applications/Solis.app',
      }).blocked,
    ).toBe(false);
    expect(
      checkAdhocDowngradeGuard({
        signArg: '2DB8BC9B00000000000000000000000000000000',
        existingAuthority: 'Coopanion Local',
        allowAdhoc: false,
        bundlePath: '/Applications/Solis.app',
      }).blocked,
    ).toBe(false);
    expect(
      checkAdhocDowngradeGuard({
        signArg: '-',
        existingAuthority: null,
        allowAdhoc: false,
        bundlePath: '/Applications/Solis.app',
      }).blocked,
    ).toBe(false);
  });

  it('reuses legacy Coopanion data dir until Solis/home exists, then prefers Solis', () => {
    const appDataDir = mkdtempSync(join(tmpdir(), 'solis-appdata-'));
    tempDirs.push(appDataDir);

    // 1. Fresh install: neither exists -> defaults to Solis
    const fresh = resolvePackagedDataDir({ appDataDir });
    expect(fresh.dataDir).toBe(join(appDataDir, 'Solis'));
    expect(fresh.reusedLegacy).toBe(false);

    // 2. Existing Coopanion user before migration -> reuses Coopanion safely
    mkdirSync(join(appDataDir, 'Coopanion', 'home'), { recursive: true });
    const unmigrated = resolvePackagedDataDir({ appDataDir });
    expect(unmigrated.dataDir).toBe(join(appDataDir, 'Coopanion'));
    expect(unmigrated.reusedLegacy).toBe(true);

    // 3. After solis:migrate creates Solis/home -> switches to Solis
    mkdirSync(join(appDataDir, 'Solis', 'home'), { recursive: true });
    const migrated = resolvePackagedDataDir({ appDataDir });
    expect(migrated.dataDir).toBe(join(appDataDir, 'Solis'));
    expect(migrated.reusedLegacy).toBe(false);
  });

  it('assertDevDataRoot guards both Solis and legacy Coopanion production roots', () => {
    const base = mkdtempSync(join(tmpdir(), 'solis-guard-'));
    tempDirs.push(base);
    const appScratch = join(base, 'scratch');
    const runScratch = join(appScratch, 'run-1');
    const solisProd = join(base, 'prod', 'Solis');
    const legacyProd = join(base, 'prod', 'Coopanion');
    mkdirSync(runScratch, { recursive: true });
    mkdirSync(solisProd, { recursive: true });
    mkdirSync(legacyProd, { recursive: true });

    expect(() => assertDevDataRoot({
      dataRoot: legacyProd,
      scratchRoot: runScratch,
      appScratch,
      productionRoot: solisProd,
      extraProductionRoots: [legacyProd],
    })).toThrow(/production data root/i);

    const ok = assertDevDataRoot({
      dataRoot: join(runScratch, 'data'),
      scratchRoot: runScratch,
      appScratch,
      productionRoot: solisProd,
      extraProductionRoots: [legacyProd],
    });
    expect(ok.dataRoot).toContain('run-1');
  });

  it('maps real dashboardSnapshot() and /api/usage fields cleanly in Solis Hub', () => {
    const summary = summarizeGrowthDashboard({
      diary: [
        { id: 'n1', topic: 'coffee', quarantined: false },
        { id: 'n2', topic: 'meme', quarantined: true },
        { id: 'n3', topic: 'design', quarantined: 1 },
      ],
      aestheticRecipes: [{ id: 'r1' }, { id: 'r2' }],
      pendingRuleProposals: [
        {
          id: 'p1',
          proposal_type: 'block_keyword',
          payload_json: JSON.stringify({ keyword: '标题党' }),
          rationale: '低质营销号高频词',
        },
      ],
    });
    expect(summary).toEqual({
      pendingProposals: 1,
      recentNodes: 3,
      aestheticRecipes: 2,
      quarantinedMemes: 2,
    });
    expect(formatProposalLabel({
      id: 'p1',
      proposal_type: 'block_keyword',
      payload_json: JSON.stringify({ keyword: '标题党' }),
      rationale: '低质营销号高频词',
    })).toBe('block_keyword: 标题党 — 低质营销号高频词');

    const usage = summarizeUsageTotals({
      currency: 'USD',
      totals: { calls: 12, promptTokens: 45000, completionTokens: 6200, cost: 0.12345 },
    });
    expect(usage).toEqual({
      calls: 12,
      promptTokens: 45000,
      completionTokens: 6200,
      costText: '0.1235',
      currency: 'USD',
    });
  });

  it('formats Solis Hub MLX 9882 voice status cleanly and removes legacy xi-gptsovits fallback (Step R4)', () => {
    const unmounted = formatVoiceStatusSummary(null, false);
    expect(unmounted.mounted).toBe(false);
    expect(unmounted.healthTone).toBe('off');
    expect(unmounted.summary).toContain('未挂载');

    const online = formatVoiceStatusSummary({
      enabled: true,
      voice: 'n1t2',
      voiceName: '曦 · E12 MLX',
      speaking: false,
      healthy: true,
      endpoint: ['http://127.0.0.1', '9882'].join(':'),
    }, false);
    expect(online.mounted).toBe(true);
    expect(online.healthTone).toBe('on');
    expect(online.healthLabel).toBe('MLX 9882 在线');
    expect(online.summary).toContain('曦 · E12 MLX');
    expect(online.summary).toContain('127.0.0.1:9882');
    expect(online.errorDetail).toBeNull();

    const offline = formatVoiceStatusSummary({
      enabled: true,
      speaking: false,
      healthy: false,
      healthError: 'connect ECONNREFUSED',
    }, false);
    expect(offline.mounted).toBe(true);
    expect(offline.healthTone).toBe('off');
    expect(offline.healthLabel).toBe('MLX 9882 离线');
    expect(offline.summary).toContain('n1t2');
    expect(offline.errorDetail).toBe('connect ECONNREFUSED');

    const hubSrc = readFileSync(join(ROOT, 'console/features/solis-hub/index.ts'), 'utf8');
    expect(hubSrc).not.toMatch(/xi-gptsovits|gpt-sovits/i);
    expect(hubSrc).toContain('worlds.creator.douyinAutonomousPublish');
    expect(hubSrc).toContain('worlds.creator.tracks.xhs.enabled');
    expect(hubSrc).toContain('worlds.wechat.requireSendApproval');
    expect(hubSrc).toContain('worlds.wechat.requireGroupMention');
  });

  it('verifies Step W4 real mount detection, live browser/creator/wechat summaries, and public API boundary', () => {
    const mounts = resolveWorldMountState(['world:browser', 'world:creator', 'world:streamvoice']);
    expect(mounts).toEqual({
      browser: true,
      creator: true,
      wechat: false,
      proactive: false,
      voice: true,
      notice: false,
    });

    const summary = formatCreatorAndBrowserSummary({
      mounts,
      browser: {
        open: true,
        url: 'https://creator.douyin.com/creator-micro/content/upload',
        busy: true,
        chatgptImageEnabled: false,
      },
      creator: {
        enabled: true,
        autonomyLevel: 'L2',
        douyinAutonomousPublish: true,
        douyinAccountName: '@肥鱼本鱼',
        xhsTrackEnabled: false,
        activeTaskCount: 4,
        activeTasks: [
          { taskId: 't1', track: 'douyin-companion', status: 'GENERATING', topic: '主题1' },
          { taskId: 't2', track: 'douyin-companion', status: 'QA', topic: '主题2' },
          { taskId: 't3', track: 'xhs-coffee', status: 'READY', topic: '主题3' },
          { taskId: 't4', track: 'douyin-companion', status: 'DRAFT', topic: '主题4' },
        ],
      },
      wechat: null,
      en: false,
    });

    expect(summary.browserLine).toContain('creator.douyin.com');
    expect(summary.browserLine).toContain('任务进行中');
    expect(summary.browserLine).toContain('Gemini');
    expect(summary.creatorLine).toContain('@肥鱼本鱼');
    expect(summary.creatorLine).toContain('进行中任务：4');
    expect(summary.activeTasks).toHaveLength(3);
    expect(summary.wechatLine).toContain('未挂载');

    expect(isSafeHttpUrl('https://example.com/post/1')).toBe(true);
    expect(isSafeHttpUrl('mailto:test@example.com')).toBe(false);
    expect(isSafeHttpUrl('')).toBe(false);

    const hubSrc = readFileSync(join(ROOT, 'console/features/solis-hub/index.ts'), 'utf8');
    expect(hubSrc).not.toContain('/api/worlds/');
    expect(hubSrc).not.toContain('Boolean(creatorGroup) ||');
    expect(hubSrc).not.toContain('Boolean(wechatGroup) ||');
    expect(hubSrc).toContain('permissions.browser.actions');
    expect(hubSrc).toContain('permissions.browser.imageGeneration');
    expect(hubSrc).toContain('permissions.browser.imageSaving');
    expect(hubSrc).toContain('permissions.browser.mediaUpload');
    expect(hubSrc).toContain('permissions.browser.mediaDownload');
    expect(hubSrc).toContain("'world:browser'");
    expect(hubSrc).toContain("'world:creator'");
    expect(hubSrc).toContain("'world:wechat'");
    expect(hubSrc).toContain("'world:proactive'");
    expect(hubSrc).toContain("'world:coopanion'");
  });

  it('verifies console UI cleanup: Xi home card, two-column hub proposals, pet habits pruning, and market removal', () => {
    const homeSrc = readFileSync(join(ROOT, 'console/features/home/index.ts'), 'utf8');
    expect(homeSrc).toContain('home-petcard');
    expect(homeSrc).not.toContain('home-petframe');
    expect(homeSrc).not.toContain("navigate(['dress'])");

    const hubSrc = readFileSync(join(ROOT, 'console/features/solis-hub/index.ts'), 'utf8');
    expect(hubSrc).toContain('solis-hub-item');
    expect(hubSrc).toContain('solis-hub-item-main');
    expect(hubSrc).toContain('solis-hub-item-actions');

    const petSrc = readFileSync(join(ROOT, 'console/features/pet/index.ts'), 'utf8');
    expect(petSrc).not.toContain('S.soundTitle');
    expect(petSrc).not.toContain('S.speechTitle');
    expect(petSrc).toContain('companion.growth.enabled');
    expect(petSrc).toContain('companion.growth.everyDays');
    expect(petSrc).toContain('window.exportOverlay');
    expect(petSrc).toContain('companion.contextRing');
  });

  it('exposes Phase 4 Google Flow & Douyin CLI switches and status summaries in Solis Hub', () => {
    const hubSrc = readFileSync(join(ROOT, 'console/features/solis-hub/index.ts'), 'utf8');
    expect(hubSrc).toContain('features.googleFlow');
    expect(hubSrc).toContain('features.douyinCli');

    const activeSummary = formatCreatorAndBrowserSummary({
      mounts: { browser: true, creator: true, wechat: false },
      browser: { open: false, googleFlowEnabled: true, chatgptImageEnabled: false },
      creator: {
        enabled: true,
        autonomyLevel: 'L2',
        douyinAutonomousPublish: true,
        douyinAccountName: '@肥鱼本鱼',
        douyinCliEnabled: true,
        douyinCliPolicy: { publish: 'cli_with_browser_fallback' },
        activeTaskCount: 0,
      },
      wechat: null,
      en: false,
    });
    expect(activeSummary.browserLine).toContain('Google Flow（首选）+ Gemini 兜底');
    expect(activeSummary.creatorLine).toContain('抖音 CLI：已启用（cli_with_browser_fallback）');
  });
});
