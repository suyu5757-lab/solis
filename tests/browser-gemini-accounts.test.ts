import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { readBrowserPermissions } from '../core/browser/config.ts';

const require = createRequire(import.meta.url);
const {
  DEFAULT_FLOW_COOLDOWN_MS,
  DEFAULT_PROFILE_PARTITIONS,
  DEFAULT_REFUSAL_COOLDOWN_MS,
  POOL_SCHEMA_VERSION,
  loadGeminiAccountPool,
  markFlowAccountCooldown,
  markGeminiAccountQuotaLimited,
  pickNextFlowAccount,
  pruneExcludedAccounts,
  rankEligibleFlowAccounts,
  rankEligibleGeminiAccounts,
  recordFlowAccountSeen,
  recordFlowAccountSuccess,
  recordGeminiAccountRefusal,
  recordGeminiAccountSeen,
  recordGeminiAccountSuccess,
  saveGeminiAccountPool,
  selectGeminiProfilePartition,
} = require('../app/browser-gemini-accounts.cjs');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Gemini Account Refusal Cooldown & Partition Rotation (High-1)', () => {
  it('triggers shouldRotate and 30m refusal cooldown on consecutive refusals, then skips cooled account', () => {
    const pool = { version: 2, accounts: {} };
    const t0 = 1_700_000_000_000;

    recordGeminiAccountSeen(pool, {
      email: 'acct-a@example.com',
      authUserIndex: 0,
      isPro: true,
      partition: DEFAULT_PROFILE_PARTITIONS[0],
    }, t0);
    recordGeminiAccountSeen(pool, {
      email: 'acct-b@example.com',
      authUserIndex: 1,
      isPro: true,
      partition: DEFAULT_PROFILE_PARTITIONS[1],
    }, t0);

    const r1 = recordGeminiAccountRefusal(pool, {
      email: 'acct-a@example.com',
      authUserIndex: 0,
      isPro: true,
      partition: DEFAULT_PROFILE_PARTITIONS[0],
    }, { reason: 'policy_refusal_1' }, t0 + 1_000);
    expect(r1.consecutiveRefusals).toBe(1);
    expect(r1.shouldRotate).toBe(false);

    const r2 = recordGeminiAccountRefusal(pool, {
      email: 'acct-a@example.com',
      authUserIndex: 0,
      isPro: true,
      partition: DEFAULT_PROFILE_PARTITIONS[0],
    }, { reason: 'policy_refusal_2' }, t0 + 2_000);
    expect(r2.consecutiveRefusals).toBe(2);
    expect(r2.shouldRotate).toBe(true);
    expect(r2.refusalCooldownUntil).toBe(t0 + 2_000 + DEFAULT_REFUSAL_COOLDOWN_MS);

    const eligible = rankEligibleGeminiAccounts(pool, {
      currentEmail: 'acct-a@example.com',
      excludeCurrent: true,
      nowMs: t0 + 3_000,
    });
    expect(eligible.map((a: { email: string }) => a.email)).toEqual(['acct-b@example.com']);

    const nextPartition = selectGeminiProfilePartition(pool, {
      nowMs: t0 + 3_000,
      currentPartition: DEFAULT_PROFILE_PARTITIONS[0],
      currentEmail: 'acct-a@example.com',
      excludeCurrent: true,
    });
    expect(nextPartition.partition).toBe(DEFAULT_PROFILE_PARTITIONS[1]);
    expect(nextPartition.email).toBe('acct-b@example.com');
    expect(nextPartition.authUserIndex).toBe(1);

    // Success clears refusal streak and cooldown
    recordGeminiAccountSuccess(pool, 'acct-a@example.com', t0 + 4_000);
    const afterSuccess = rankEligibleGeminiAccounts(pool, { nowMs: t0 + 5_000 });
    expect(afterSuccess.map((a: { email: string }) => a.email)).toEqual([
      'acct-a@example.com',
      'acct-b@example.com',
    ]);
  });

  it('app/browser.cjs checks rec?.shouldRotate and passes options object to selectGeminiProfilePartition', () => {
    const src = readFileSync(join(process.cwd(), 'app', 'browser.cjs'), 'utf8');
    expect(src).not.toContain('rec?.cooldownTriggered');
    expect(src).toContain('if (rec?.shouldRotate)');
    expect(src).toMatch(/selectGeminiProfilePartition\(pool,\s*\{[\s\S]*?nowMs[\s\S]*?currentPartition/);
    expect(src).toContain('recommendedAccount');
  });
});

describe('Google 4xPro Account Pool v2 (Gemini + Flow decoupled & excluded pruning)', () => {
  it('migrates v1 pool file to v2 without losing Gemini state and prunes excluded accounts on save', () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-acct-pool-'));
    tempDirs.push(dir);
    const t0 = 1_750_000_000_000;
    const v1Payload = {
      version: 1,
      accounts: {
        'pro0@example.com': {
          email: 'pro0@example.com',
          authUserIndex: 0,
          isPro: true,
          cooldownUntil: t0 + 60_000,
        },
        'blocked@example.com': {
          email: 'blocked@example.com',
          authUserIndex: 1,
          isPro: false,
        },
      },
    };
    writeFileSync(join(dir, 'gemini-account-pool.json'), JSON.stringify(v1Payload), 'utf8');

    const loaded = loadGeminiAccountPool(dir);
    expect(loaded.version).toBe(POOL_SCHEMA_VERSION);
    expect(loaded.accounts['pro0@example.com']?.cooldownUntil).toBe(t0 + 60_000);

    const removed = pruneExcludedAccounts(loaded, ['blocked@example.com']);
    expect(removed).toEqual(['blocked@example.com']);
    expect(loaded.accounts['blocked@example.com']).toBeUndefined();

    saveGeminiAccountPool(dir, loaded, ['blocked@example.com']);
    const persisted = JSON.parse(readFileSync(join(dir, 'gemini-account-pool.json'), 'utf8'));
    expect(persisted.version).toBe(2);
    expect(persisted.accounts['blocked@example.com']).toBeUndefined();
    expect(persisted.accounts['pro0@example.com']?.isPro).toBe(true);
  });

  it('decouples Gemini cooldown from Flow selection and Flow cooldown from Gemini selection', () => {
    const pool: { version: number; accounts: Record<string, Record<string, unknown>> } = { version: 2, accounts: {} };
    const t0 = 1_750_000_000_000;
    const excluded = ['blocked-nonpro@example.com'];

    // 4 Pro accounts including u/4 slot, plus 1 excluded non-Pro account
    recordGeminiAccountSeen(pool, { email: 'pro0@example.com', authUserIndex: 0, isPro: true }, t0);
    recordGeminiAccountSeen(pool, { email: 'blocked-nonpro@example.com', authUserIndex: 1, isPro: false }, t0);
    recordGeminiAccountSeen(pool, { email: 'pro2@example.com', authUserIndex: 2, isPro: true }, t0);
    recordGeminiAccountSeen(pool, { email: 'pro3@example.com', authUserIndex: 3, isPro: true }, t0);
    recordGeminiAccountSeen(pool, { email: 'pro4@example.com', authUserIndex: 4, isPro: true }, t0);

    // Put pro0 into Gemini quota cooldown — Flow must still be able to pick pro0
    markGeminiAccountQuotaLimited(pool, 'pro0@example.com', { reason: 'gemini_quota' }, t0);
    const geminiRanked = rankEligibleGeminiAccounts(pool, { excludedAccounts: excluded, nowMs: t0 + 1_000 });
    expect(geminiRanked.map((a: { email: string }) => a.email)).toEqual([
      'pro2@example.com',
      'pro3@example.com',
      'pro4@example.com',
    ]);

    const flowPick1 = pickNextFlowAccount(pool, excluded, t0 + 1_000);
    expect(flowPick1?.email).toBe('pro0@example.com');

    // Put pro0 into Flow cooldown (rate_limit_253) and record credits on u/4 — Gemini must still ignore Flow cooldown
    recordFlowAccountSeen(pool, { email: 'pro4@example.com', authUserIndex: 4, isPro: true, flowCreditsRemaining: 1000 }, t0 + 2_000);
    recordFlowAccountSeen(pool, { email: 'pro2@example.com', authUserIndex: 2, isPro: true, flowCreditsRemaining: 400 }, t0 + 2_000);
    const cooledFlow = markFlowAccountCooldown(pool, 'pro0@example.com', { reason: 'rate_limit_253' }, t0 + 2_000);
    expect(cooledFlow.flowCooldownUntil).toBe(t0 + 2_000 + DEFAULT_FLOW_COOLDOWN_MS);
    expect(cooledFlow.flowConsecutiveErrors).toBe(1);
    // Gemini cooldown on pro0 remained intact while Flow fields were updated
    expect(pool.accounts['pro0@example.com'].cooldownUntil).toBeGreaterThan(t0);

    // Flow ranking prefers highest credits among eligible Pro accounts (pro4 with 1000 > pro2 with 400 > pro3 unknown)
    const flowRanked = rankEligibleFlowAccounts(pool, { excludedAccounts: excluded, nowMs: t0 + 3_000 });
    expect(flowRanked.map((a: { email: string }) => a.email)).toEqual([
      'pro4@example.com',
      'pro2@example.com',
      'pro3@example.com',
    ]);

    // Put pro2 into Flow cooldown only; Gemini selection must still include pro2
    markFlowAccountCooldown(pool, 'pro2@example.com', { reason: 'quota_exhausted' }, t0 + 3_000);
    const geminiStillHasPro2 = rankEligibleGeminiAccounts(pool, { excludedAccounts: excluded, nowMs: t0 + 4_000 });
    expect(geminiStillHasPro2.map((a: { email: string }) => a.email)).toContain('pro2@example.com');

    // Flow success resets flowConsecutiveErrors & flowCooldownUntil
    recordFlowAccountSuccess(pool, 'pro0@example.com', { flowCreditsRemaining: 990 }, t0 + 5_000);
    expect(pool.accounts['pro0@example.com'].flowCooldownUntil).toBeUndefined();
    expect(pool.accounts['pro0@example.com'].flowConsecutiveErrors).toBeUndefined();
    expect(pool.accounts['pro0@example.com'].flowCreditsRemaining).toBe(990);
  });

  it('exposes scanAllSlots, maxSlots=8, gemini-scan-pool, and flowPartitionMode config', () => {
    const browserSrc = readFileSync(join(process.cwd(), 'app', 'browser.cjs'), 'utf8');
    expect(browserSrc).toContain('scanAllSlots');
    expect(browserSrc).toContain("op === 'gemini-scan-pool'");
    expect(browserSrc).toContain('pruneExcludedAccounts(pool, excludedAccounts)');

    const defaultPerms = readBrowserPermissions({});
    expect(defaultPerms.flowPartitionMode).toBe('shared');
    expect(defaultPerms.googleExcludedAccounts).toEqual([]);

    const customPerms = readBrowserPermissions({
      permissions: {
        browser: {
          geminiExcludedAccounts: ['Blocked@Example.com'],
          flowPartitionMode: 'isolated',
        },
      },
    });
    expect(customPerms.flowPartitionMode).toBe('isolated');
    expect(customPerms.googleExcludedAccounts).toEqual(['blocked@example.com']);
  });
});
