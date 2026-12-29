const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

const POOL_SCHEMA_VERSION = 2;
const DEFAULT_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const DEFAULT_FLOW_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_REFUSAL_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_CONSECUTIVE_REFUSALS = 2;
const DEFAULT_PROFILE_PARTITIONS = ['persist:coo-browser', 'persist:coo-browser-p2', 'persist:coo-browser-p3'];
const DEFAULT_FLOW_ISOLATED_PARTITIONS = [
  'persist:google-flow-0',
  'persist:google-flow-1',
  'persist:google-flow-2',
  'persist:google-flow-3',
];
const POOL_FILENAME = 'gemini-account-pool.json';

/** Extracts and normalizes an email address (lowercase) from a raw string or Google aria-label. */
function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const match = value.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (match) return match[0].toLowerCase();
  const bare = value.trim().toLowerCase();
  if (/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(bare)) return bare;
  return '';
}

/**
 * Checks whether `email` matches any entry in the user's excluded-account denylist.
 * Supports full emails (e.g. `user@example.com`) and shorthand domain prefixes without TLD
 * (e.g. `user@gmail` matches `user@gmail.com`).
 */
function isExcludedGeminiAccount(email, excludedAccounts) {
  const norm = normalizeEmail(email);
  if (!norm || !Array.isArray(excludedAccounts) || excludedAccounts.length === 0) return false;
  for (const rawRule of excludedAccounts) {
    if (typeof rawRule !== 'string') continue;
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (norm === rule) return true;
    // Allow shorthand like `foo@gmail` to match `foo@gmail.com` or `foo@gmail.*`
    if (rule.includes('@') && !rule.split('@')[1]?.includes('.')) {
      if (norm === `${rule}.com` || norm.startsWith(`${rule}.`)) return true;
    }
  }
  return false;
}

/** Reads the Google multi-login slot index (`/u/{N}/...`) from a Gemini URL; defaults to 0. */
function geminiAuthUserIndex(url) {
  if (typeof url !== 'string') return 0;
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    if (match) return Math.max(0, Number.parseInt(match[1], 10) || 0);
  } catch { /* ignore */ }
  return 0;
}

/** Builds the canonical Gemini entry URL for a Google multi-login slot index. */
function buildGeminiSlotUrl(authUserIndex) {
  const idx = Number.isInteger(authUserIndex) && authUserIndex >= 0 ? authUserIndex : 0;
  return `https://gemini.google.com/u/${idx}/app`;
}

/**
 * Parses a Gemini/Flow quota reset hint (e.g. "19:44", "7:44 PM", "30 分钟", "2 hours")
 * into an epoch-ms cooldown deadline. Falls back to `defaultCooldownMs`.
 */
function parseQuotaResetUntilMs(resetHint, nowMs = Date.now(), defaultCooldownMs = DEFAULT_COOLDOWN_MS) {
  if (typeof resetHint !== 'string' || !resetHint.trim()) {
    return nowMs + defaultCooldownMs;
  }
  const raw = resetHint.trim();
  const relMatch = raw.match(/(\d+)\s*(分钟|小时|minutes?|mins?|hours?|hrs?)/i);
  if (relMatch) {
    const amount = Number.parseInt(relMatch[1], 10);
    const unit = relMatch[2].toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      const mult = unit.startsWith('小') || unit.startsWith('h') ? 3600_000 : 60_000;
      return nowMs + Math.min(24 * 3600_000, amount * mult);
    }
  }
  const clockMatch = raw.match(/(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i);
  if (clockMatch) {
    let hour = Number.parseInt(clockMatch[1], 10);
    const minute = Number.parseInt(clockMatch[2], 10);
    const meridiem = clockMatch[3]?.toLowerCase() || '';
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const target = new Date(nowMs);
      target.setHours(hour, minute, 0, 0);
      if (target.getTime() <= nowMs + 60_000) {
        target.setDate(target.getDate() + 1);
      }
      return target.getTime();
    }
  }
  return nowMs + defaultCooldownMs;
}

function poolFilePath(mediaDir) {
  return join(mediaDir, POOL_FILENAME);
}

/** Normalizes a v1 or v2 account pool object into the v2 schema without losing existing fields. */
function migrateAccountPool(raw) {
  const accounts = {};
  if (raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object') {
    for (const [key, entry] of Object.entries(raw.accounts)) {
      if (!entry || typeof entry !== 'object') continue;
      const email = normalizeEmail(entry.email || key);
      if (!email) continue;
      accounts[email] = { ...entry, email };
    }
  }
  return { version: POOL_SCHEMA_VERSION, accounts };
}

function loadGeminiAccountPool(mediaDir) {
  const empty = { version: POOL_SCHEMA_VERSION, accounts: {} };
  if (typeof mediaDir !== 'string' || !mediaDir.trim()) return empty;
  const file = poolFilePath(mediaDir);
  if (!existsSync(file)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return migrateAccountPool(parsed);
  } catch { /* ignore corrupted ledger and start clean */ }
  return empty;
}

/**
 * Removes any stale account entries matching `excludedAccounts` from `pool.accounts`.
 * Returns the list of pruned email addresses.
 */
function pruneExcludedAccounts(pool, excludedAccounts = []) {
  const removed = [];
  if (!pool || typeof pool !== 'object' || !pool.accounts || typeof pool.accounts !== 'object') {
    return removed;
  }
  if (!Array.isArray(excludedAccounts) || excludedAccounts.length === 0) {
    return removed;
  }
  for (const key of Object.keys(pool.accounts)) {
    const entry = pool.accounts[key];
    const email = normalizeEmail(entry?.email || key);
    if (email && isExcludedGeminiAccount(email, excludedAccounts)) {
      delete pool.accounts[key];
      removed.push(email);
    }
  }
  return removed;
}

function saveGeminiAccountPool(mediaDir, pool, excludedAccounts = []) {
  if (typeof mediaDir !== 'string' || !mediaDir.trim()) return;
  if (Array.isArray(excludedAccounts) && excludedAccounts.length > 0) {
    pruneExcludedAccounts(pool, excludedAccounts);
  }
  const file = poolFilePath(mediaDir);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ version: POOL_SCHEMA_VERSION, accounts: pool?.accounts || {} }, null, 2)}\n`,
      'utf8',
    );
  } catch { /* non-fatal persistence error */ }
}

/** Preserves independent Flow fields when Gemini records are updated. */
function preservedFlowFields(prev, nowMs) {
  const out = {};
  if (Number.isFinite(prev?.flowCooldownUntil) && prev.flowCooldownUntil > nowMs) {
    out.flowCooldownUntil = prev.flowCooldownUntil;
    if (typeof prev.flowLastReason === 'string' && prev.flowLastReason.trim()) {
      out.flowLastReason = prev.flowLastReason;
    }
  }
  if (Number.isFinite(prev?.flowCreditsRemaining) && prev.flowCreditsRemaining >= 0) {
    out.flowCreditsRemaining = prev.flowCreditsRemaining;
  }
  if (typeof prev?.flowUpdatedAt === 'string' && prev.flowUpdatedAt.trim()) {
    out.flowUpdatedAt = prev.flowUpdatedAt;
  }
  if (Number.isFinite(prev?.flowConsecutiveErrors) && prev.flowConsecutiveErrors > 0) {
    out.flowConsecutiveErrors = prev.flowConsecutiveErrors;
  }
  if (typeof prev?.flowPartition === 'string' && prev.flowPartition.trim()) {
    out.flowPartition = prev.flowPartition.trim();
  }
  return out;
}

/** Preserves independent Gemini fields when Flow records are updated. */
function preservedGeminiFields(prev, nowMs) {
  const out = {};
  if (Number.isFinite(prev?.cooldownUntil) && prev.cooldownUntil > nowMs) {
    out.cooldownUntil = prev.cooldownUntil;
    if (typeof prev.lastQuotaReason === 'string' && prev.lastQuotaReason.trim()) {
      out.lastQuotaReason = prev.lastQuotaReason;
    }
  }
  if (Number.isFinite(prev?.consecutiveRefusals) && prev.consecutiveRefusals > 0) {
    out.consecutiveRefusals = prev.consecutiveRefusals;
  }
  if (Number.isFinite(prev?.refusalCooldownUntil) && prev.refusalCooldownUntil > nowMs) {
    out.refusalCooldownUntil = prev.refusalCooldownUntil;
    if (typeof prev.lastRefusalReason === 'string' && prev.lastRefusalReason.trim()) {
      out.lastRefusalReason = prev.lastRefusalReason;
    }
  }
  if (typeof prev?.updatedAt === 'string' && prev.updatedAt.trim()) {
    out.updatedAt = prev.updatedAt;
  }
  return out;
}

function recordGeminiAccountSeen(pool, info, nowMs = Date.now()) {
  const email = normalizeEmail(info?.email);
  if (!email) return null;
  const prev = pool.accounts[email] || {};
  const authUserIndex = Number.isInteger(info?.authUserIndex) && info.authUserIndex >= 0
    ? info.authUserIndex
    : (Number.isInteger(prev.authUserIndex) ? prev.authUserIndex : 0);
  const partition = typeof info?.partition === 'string' && info.partition.trim()
    ? info.partition.trim()
    : (typeof prev.partition === 'string' && prev.partition.trim()
      ? prev.partition.trim()
      : DEFAULT_PROFILE_PARTITIONS[authUserIndex % DEFAULT_PROFILE_PARTITIONS.length]);
  const next = {
    email,
    authUserIndex,
    partition,
    isPro: info?.isPro === true ? true : (info?.isPro === false ? false : prev.isPro === true),
    ...(prev.cooldownUntil && prev.cooldownUntil > nowMs ? { cooldownUntil: prev.cooldownUntil } : {}),
    ...(prev.lastQuotaReason && prev.cooldownUntil > nowMs ? { lastQuotaReason: prev.lastQuotaReason } : {}),
    ...(Number.isFinite(prev.consecutiveRefusals) && prev.consecutiveRefusals > 0 ? { consecutiveRefusals: prev.consecutiveRefusals } : {}),
    ...(prev.refusalCooldownUntil && prev.refusalCooldownUntil > nowMs ? { refusalCooldownUntil: prev.refusalCooldownUntil } : {}),
    ...(prev.lastRefusalReason && prev.refusalCooldownUntil > nowMs ? { lastRefusalReason: prev.lastRefusalReason } : {}),
    ...preservedFlowFields(prev, nowMs),
    updatedAt: new Date(nowMs).toISOString(),
  };
  pool.version = POOL_SCHEMA_VERSION;
  pool.accounts[email] = next;
  return next;
}

function markGeminiAccountQuotaLimited(pool, emailOrInfo, opts = {}, nowMs = Date.now()) {
  const email = normalizeEmail(typeof emailOrInfo === 'string' ? emailOrInfo : emailOrInfo?.email);
  if (!email) return null;
  const existing = recordGeminiAccountSeen(
    pool,
    typeof emailOrInfo === 'string' ? { email, authUserIndex: opts.authUserIndex, isPro: opts.isPro, partition: opts.partition } : emailOrInfo,
    nowMs,
  );
  const cooldownUntil = parseQuotaResetUntilMs(opts.resetHint, nowMs);
  existing.cooldownUntil = cooldownUntil;
  if (typeof opts.reason === 'string' && opts.reason.trim()) {
    existing.lastQuotaReason = opts.reason.trim().slice(0, 200);
  }
  existing.updatedAt = new Date(nowMs).toISOString();
  pool.accounts[email] = existing;
  return existing;
}

/**
 * Crawlee SessionPool-style refusal tracking (P1-F):
 * Records consecutive image-generation refusals for a Gemini account/profile.
 * Once `consecutiveRefusals >= threshold` (default 2), places the profile into
 * a cooldown (`cooldownMs`, default 30m) and signals `shouldRotate: true`.
 */
function recordGeminiAccountRefusal(pool, emailOrInfo, opts = {}, nowMs = Date.now()) {
  const email = normalizeEmail(typeof emailOrInfo === 'string' ? emailOrInfo : emailOrInfo?.email);
  if (!email) return { entry: null, consecutiveRefusals: 0, shouldRotate: false, refusalCooldownUntil: 0 };
  const existing = recordGeminiAccountSeen(
    pool,
    typeof emailOrInfo === 'string' ? { email, authUserIndex: opts.authUserIndex, isPro: opts.isPro, partition: opts.partition } : emailOrInfo,
    nowMs,
  );
  const threshold = Math.max(1, Number.isInteger(opts.threshold) ? opts.threshold : MAX_CONSECUTIVE_REFUSALS);
  const cooldownMs = Math.max(60_000, Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : DEFAULT_REFUSAL_COOLDOWN_MS);
  const consecutiveRefusals = (Number.isFinite(existing.consecutiveRefusals) ? existing.consecutiveRefusals : 0) + 1;
  existing.consecutiveRefusals = consecutiveRefusals;
  if (typeof opts.reason === 'string' && opts.reason.trim()) {
    existing.lastRefusalReason = opts.reason.trim().slice(0, 200);
  }
  const shouldRotate = consecutiveRefusals >= threshold;
  if (shouldRotate) {
    existing.refusalCooldownUntil = nowMs + cooldownMs;
  }
  existing.updatedAt = new Date(nowMs).toISOString();
  pool.accounts[email] = existing;
  return {
    entry: existing,
    consecutiveRefusals,
    shouldRotate,
    refusalCooldownUntil: existing.refusalCooldownUntil || 0,
  };
}

function recordGeminiAccountSuccess(pool, emailOrInfo, nowMs = Date.now()) {
  const email = normalizeEmail(typeof emailOrInfo === 'string' ? emailOrInfo : emailOrInfo?.email);
  if (!email) return null;
  const existing = recordGeminiAccountSeen(
    pool,
    typeof emailOrInfo === 'string' ? { email } : emailOrInfo,
    nowMs,
  );
  delete existing.consecutiveRefusals;
  delete existing.refusalCooldownUntil;
  delete existing.lastRefusalReason;
  existing.updatedAt = new Date(nowMs).toISOString();
  pool.accounts[email] = existing;
  return existing;
}

/**
 * Records an observed Google Flow account without touching Gemini cooldown state.
 */
function recordFlowAccountSeen(pool, info, nowMs = Date.now()) {
  const email = normalizeEmail(info?.email);
  if (!email) return null;
  const prev = pool.accounts[email] || {};
  const authUserIndex = Number.isInteger(info?.authUserIndex) && info.authUserIndex >= 0
    ? info.authUserIndex
    : (Number.isInteger(prev.authUserIndex) ? prev.authUserIndex : 0);
  const partition = typeof info?.partition === 'string' && info.partition.trim()
    ? info.partition.trim()
    : (typeof prev.partition === 'string' && prev.partition.trim()
      ? prev.partition.trim()
      : DEFAULT_PROFILE_PARTITIONS[authUserIndex % DEFAULT_PROFILE_PARTITIONS.length]);
  const flowPartition = typeof info?.flowPartition === 'string' && info.flowPartition.trim()
    ? info.flowPartition.trim()
    : (typeof prev.flowPartition === 'string' && prev.flowPartition.trim()
      ? prev.flowPartition.trim()
      : DEFAULT_FLOW_ISOLATED_PARTITIONS[authUserIndex % DEFAULT_FLOW_ISOLATED_PARTITIONS.length]);
  const flowCreditsRemaining = Number.isFinite(info?.flowCreditsRemaining) && info.flowCreditsRemaining >= 0
    ? Math.floor(info.flowCreditsRemaining)
    : (Number.isFinite(prev.flowCreditsRemaining) && prev.flowCreditsRemaining >= 0
      ? Math.floor(prev.flowCreditsRemaining)
      : undefined);

  const next = {
    email,
    authUserIndex,
    partition,
    isPro: info?.isPro === true ? true : (info?.isPro === false ? false : prev.isPro === true),
    ...preservedGeminiFields(prev, nowMs),
    ...preservedFlowFields(prev, nowMs),
    flowPartition,
    ...(flowCreditsRemaining !== undefined ? { flowCreditsRemaining } : {}),
    flowUpdatedAt: new Date(nowMs).toISOString(),
  };
  pool.version = POOL_SCHEMA_VERSION;
  pool.accounts[email] = next;
  return next;
}

/**
 * Marks a Google Flow account on cooldown (rate limit 253 / quota / 403) without affecting Gemini cooldown.
 */
function markFlowAccountCooldown(pool, emailOrInfo, opts = {}, nowMs = Date.now()) {
  const email = normalizeEmail(typeof emailOrInfo === 'string' ? emailOrInfo : emailOrInfo?.email);
  if (!email) return null;
  const baseInfo = typeof emailOrInfo === 'string'
    ? {
        email,
        authUserIndex: opts.authUserIndex,
        isPro: opts.isPro,
        partition: opts.partition,
        flowPartition: opts.flowPartition,
        flowCreditsRemaining: opts.flowCreditsRemaining,
      }
    : emailOrInfo;
  const existing = recordFlowAccountSeen(pool, baseInfo, nowMs);
  const cooldownMs = Number.isFinite(opts.cooldownMs) && opts.cooldownMs > 0
    ? opts.cooldownMs
    : DEFAULT_FLOW_COOLDOWN_MS;
  existing.flowCooldownUntil = typeof opts.resetHint === 'string' && opts.resetHint.trim()
    ? parseQuotaResetUntilMs(opts.resetHint, nowMs, cooldownMs)
    : nowMs + cooldownMs;
  if (typeof opts.reason === 'string' && opts.reason.trim()) {
    existing.flowLastReason = opts.reason.trim().slice(0, 200);
  }
  existing.flowConsecutiveErrors = (Number.isFinite(existing.flowConsecutiveErrors) ? existing.flowConsecutiveErrors : 0) + 1;
  if (Number.isFinite(opts.flowCreditsRemaining) && opts.flowCreditsRemaining >= 0) {
    existing.flowCreditsRemaining = Math.floor(opts.flowCreditsRemaining);
  }
  existing.flowUpdatedAt = new Date(nowMs).toISOString();
  pool.accounts[email] = existing;
  return existing;
}

function recordFlowAccountSuccess(pool, emailOrInfo, opts = {}, nowMs = Date.now()) {
  const email = normalizeEmail(typeof emailOrInfo === 'string' ? emailOrInfo : emailOrInfo?.email);
  if (!email) return null;
  const existing = recordFlowAccountSeen(
    pool,
    typeof emailOrInfo === 'string'
      ? { email, flowCreditsRemaining: opts.flowCreditsRemaining, flowPartition: opts.flowPartition }
      : { ...emailOrInfo, ...(opts.flowCreditsRemaining !== undefined ? { flowCreditsRemaining: opts.flowCreditsRemaining } : {}) },
    nowMs,
  );
  delete existing.flowCooldownUntil;
  delete existing.flowLastReason;
  delete existing.flowConsecutiveErrors;
  existing.flowUpdatedAt = new Date(nowMs).toISOString();
  pool.accounts[email] = existing;
  return existing;
}

/**
 * Selects the best next Gemini account slot to switch to:
 * - Strictly skips all accounts matching `excludedAccounts`.
 * - Strictly skips accounts still in Gemini quota cooldown or refusal cooldown.
 * - Ignores independent Flow cooldowns.
 * - Prefers known `Pro` accounts first, then fewest `consecutiveRefusals`, then lower `authUserIndex`.
 */
function rankEligibleGeminiAccounts(pool, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const excludedAccounts = Array.isArray(opts.excludedAccounts) ? opts.excludedAccounts : [];
  const currentEmail = normalizeEmail(opts.currentEmail || '');
  const entries = Object.values(pool?.accounts || {});
  return entries
    .filter((entry) => {
      if (!entry?.email) return false;
      if (isExcludedGeminiAccount(entry.email, excludedAccounts)) return false;
      if (Number.isFinite(entry.cooldownUntil) && entry.cooldownUntil > nowMs) return false;
      if (Number.isFinite(entry.refusalCooldownUntil) && entry.refusalCooldownUntil > nowMs) return false;
      if (opts.excludeCurrent && currentEmail && entry.email === currentEmail) return false;
      return Number.isInteger(entry.authUserIndex) && entry.authUserIndex >= 0;
    })
    .sort((a, b) => {
      const proDiff = (b.isPro ? 1 : 0) - (a.isPro ? 1 : 0);
      if (proDiff !== 0) return proDiff;
      const refDiff = (a.consecutiveRefusals || 0) - (b.consecutiveRefusals || 0);
      if (refDiff !== 0) return refDiff;
      return a.authUserIndex - b.authUserIndex;
    });
}

/**
 * Selects eligible Google Flow accounts independently of Gemini cooldown state.
 * Prefers Pro accounts, higher known Flow credits, fewer Flow errors, and lower `authUserIndex`.
 */
function rankEligibleFlowAccounts(pool, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const excludedAccounts = Array.isArray(opts.excludedAccounts) ? opts.excludedAccounts : [];
  const currentEmail = normalizeEmail(opts.currentEmail || '');
  const minCredits = Number.isFinite(opts.minCredits) && opts.minCredits > 0 ? opts.minCredits : 0;
  const entries = Object.values(pool?.accounts || {});
  return entries
    .filter((entry) => {
      if (!entry?.email) return false;
      if (isExcludedGeminiAccount(entry.email, excludedAccounts)) return false;
      if (Number.isFinite(entry.flowCooldownUntil) && entry.flowCooldownUntil > nowMs) return false;
      if (minCredits > 0 && Number.isFinite(entry.flowCreditsRemaining) && entry.flowCreditsRemaining < minCredits) return false;
      if (opts.excludeCurrent && currentEmail && entry.email === currentEmail) return false;
      return Number.isInteger(entry.authUserIndex) && entry.authUserIndex >= 0;
    })
    .sort((a, b) => {
      const proDiff = (b.isPro ? 1 : 0) - (a.isPro ? 1 : 0);
      if (proDiff !== 0) return proDiff;
      const errDiff = (a.flowConsecutiveErrors || 0) - (b.flowConsecutiveErrors || 0);
      if (errDiff !== 0) return errDiff;
      const aCredits = Number.isFinite(a.flowCreditsRemaining) ? a.flowCreditsRemaining : -1;
      const bCredits = Number.isFinite(b.flowCreditsRemaining) ? b.flowCreditsRemaining : -1;
      if (aCredits !== bCredits) return bCredits - aCredits;
      return a.authUserIndex - b.authUserIndex;
    });
}

function pickNextFlowAccount(pool, excludedAccounts = [], nowMs = Date.now(), opts = {}) {
  const ranked = rankEligibleFlowAccounts(pool, {
    excludedAccounts,
    nowMs,
    currentEmail: opts.currentEmail || '',
    excludeCurrent: opts.excludeCurrent === true,
    minCredits: opts.minCredits,
  });
  return ranked[0] || null;
}

/**
 * Resolves the next isolated Electron partition from the configured profile pool
 * (2–3 isolated partitions, e.g. `persist:coo-browser`, `persist:coo-browser-p2`, `persist:coo-browser-p3`).
 */
function selectGeminiProfilePartition(pool, opts = {}) {
  const partitions = Array.isArray(opts.partitions) && opts.partitions.length > 0
    ? opts.partitions.filter((p) => typeof p === 'string' && p.trim())
    : DEFAULT_PROFILE_PARTITIONS;
  const ranked = rankEligibleGeminiAccounts(pool, opts);
  const preferred = ranked.find((entry) => entry.partition && partitions.includes(entry.partition));
  if (preferred) {
    return { partition: preferred.partition, email: preferred.email, authUserIndex: preferred.authUserIndex, isPro: preferred.isPro === true };
  }
  const currentPartition = typeof opts.currentPartition === 'string' ? opts.currentPartition.trim() : '';
  const idx = partitions.indexOf(currentPartition);
  const nextPartition = partitions[(idx + 1) % partitions.length] || DEFAULT_PROFILE_PARTITIONS[0];
  return { partition: nextPartition, email: '', authUserIndex: 0, isPro: false };
}

function earliestCooldownResetIso(pool, excludedAccounts = [], nowMs = Date.now()) {
  const candidates = [];
  for (const entry of Object.values(pool?.accounts || {})) {
    if (!entry?.email || isExcludedGeminiAccount(entry.email, excludedAccounts)) continue;
    if (Number.isFinite(entry.cooldownUntil) && entry.cooldownUntil > nowMs) candidates.push(entry.cooldownUntil);
    if (Number.isFinite(entry.refusalCooldownUntil) && entry.refusalCooldownUntil > nowMs) candidates.push(entry.refusalCooldownUntil);
  }
  if (!candidates.length) return '';
  return new Date(Math.min(...candidates)).toISOString();
}

function earliestFlowCooldownResetIso(pool, excludedAccounts = [], nowMs = Date.now()) {
  const candidates = [];
  for (const entry of Object.values(pool?.accounts || {})) {
    if (!entry?.email || isExcludedGeminiAccount(entry.email, excludedAccounts)) continue;
    if (Number.isFinite(entry.flowCooldownUntil) && entry.flowCooldownUntil > nowMs) candidates.push(entry.flowCooldownUntil);
  }
  if (!candidates.length) return '';
  return new Date(Math.min(...candidates)).toISOString();
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FLOW_COOLDOWN_MS,
  DEFAULT_FLOW_ISOLATED_PARTITIONS,
  DEFAULT_PROFILE_PARTITIONS,
  DEFAULT_REFUSAL_COOLDOWN_MS,
  MAX_CONSECUTIVE_REFUSALS,
  POOL_SCHEMA_VERSION,
  buildGeminiSlotUrl,
  earliestCooldownResetIso,
  earliestFlowCooldownResetIso,
  geminiAuthUserIndex,
  isExcludedGeminiAccount,
  loadGeminiAccountPool,
  markFlowAccountCooldown,
  markGeminiAccountQuotaLimited,
  migrateAccountPool,
  normalizeEmail,
  parseQuotaResetUntilMs,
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
};
