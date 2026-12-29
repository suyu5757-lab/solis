/**
 * Douyin Personal-Account Full-Chain CLI Adapter (`sau` / `douyin-cli`).
 *
 * Dormancy & Safety Invariants:
 * - Only instantiated and invoked when `features.douyinCli === true` (default `false`).
 * - Strictly uses `execFile` with `shell: false` (never `exec` or shell interpolation).
 * - Never accepts or passes passwords, cookies, or tokens in argv; redacts secrets from stdout/stderr.
 * - Enforces the pre-submit-only fallback rule: `shouldFallbackToBrowser()` returns `true` ONLY when
 *   policy is `cli_with_browser_fallback` AND `result.submitted === false`. Once a publish or reply
 *   submission has been dispatched (including timeout or post-submit ambiguous error), fallback is
 *   strictly forbidden to prevent duplicate posts or duplicate comments.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExclusiveFileLock } from './tracks/xhs/adapters.ts';
import { MAX_PROBE_KEYWORDS, type HashtagProbeKeywordResult } from './tracks/douyin/hashtag-engine.ts';

export type DouyinCliPolicyMode = 'cli_with_browser_fallback' | 'cli_only' | 'browser_only';
export type DouyinCliCapability = 'publish' | 'engage' | 'analytics' | 'research';
export type DouyinCliPolicy = Record<DouyinCliCapability, DouyinCliPolicyMode>;
export type DouyinCliProvider = 'sau' | 'douyin-cli' | 'douyin-open-cli';
export type DouyinCliWriteProvider = 'sau' | 'douyin-cli';

export interface DouyinCliBinaries {
  sau?: string;
  douyin?: string;
  openCli?: string;
}

export const DEFAULT_DOUYIN_CLI_POLICY: Readonly<DouyinCliPolicy> = {
  publish: 'cli_with_browser_fallback',
  engage: 'cli_with_browser_fallback',
  analytics: 'cli_with_browser_fallback',
  research: 'cli_with_browser_fallback',
};

const VALID_POLICY_MODES = new Set<DouyinCliPolicyMode>([
  'cli_with_browser_fallback',
  'cli_only',
  'browser_only',
]);

export function normalizeDouyinCliPolicy(raw: unknown): DouyinCliPolicy {
  const out: DouyinCliPolicy = { ...DEFAULT_DOUYIN_CLI_POLICY };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const rec = raw as Record<string, unknown>;
  for (const cap of ['publish', 'engage', 'analytics', 'research'] as const) {
    const val = rec[cap];
    if (typeof val === 'string' && VALID_POLICY_MODES.has(val as DouyinCliPolicyMode)) {
      out[cap] = val as DouyinCliPolicyMode;
    }
  }
  return out;
}

export type DouyinCliResultStage = 'PRE_SUBMIT' | 'POST_SUBMIT_UNKNOWN' | 'RISK_CONTROL' | 'COMPLETED';

export interface DouyinCliResult<T = unknown> {
  ok: boolean;
  provider: DouyinCliProvider;
  stage: DouyinCliResultStage;
  /** True once a mutating CLI command was dispatched and may have taken effect remotely. */
  submitted: boolean;
  data?: T;
  error?: string;
  rawStdout?: string;
  rawStderr?: string;
  exitCode?: number | null;
}

export interface DouyinCliExecOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  errorCode?: string;
  timedOut?: boolean;
  errorMessage?: string;
}

export type DouyinCliExecFn = (
  binary: string,
  args: readonly string[],
  opts: { timeoutMs: number },
) => Promise<DouyinCliExecOutcome>;

export interface DouyinCliAdapterOptions {
  policy?: Partial<DouyinCliPolicy>;
  publishProvider?: DouyinCliWriteProvider;
  opsProvider?: DouyinCliWriteProvider;
  binaries?: DouyinCliBinaries;
  defaultAccount?: string;
  opsTimeoutMs?: number;
  publishTimeoutMs?: number;
  lockFilePath?: string;
  execFileImpl?: DouyinCliExecFn;
}

export interface DouyinCliDoctorProviderStatus {
  provider: DouyinCliProvider;
  binary: string;
  available: boolean;
  version?: string;
  error?: string;
}

export interface DouyinCliDoctorReport {
  ok: boolean;
  policy: DouyinCliPolicy;
  publishProvider: DouyinCliWriteProvider;
  opsProvider: DouyinCliWriteProvider;
  providers: Record<DouyinCliProvider, DouyinCliDoctorProviderStatus>;
}

export interface DouyinCliPublishInput {
  mediaMode: 'video' | 'images';
  title: string;
  body: string;
  tags: readonly string[];
  videoPath?: string;
  images?: readonly string[];
  account?: string;
  scheduledAt?: string;
  /** Whether to declare platform official AI-generated content label ("内容由AI生成"). */
  aiDisclosure?: boolean;
}

export interface DouyinCliPublishData {
  postId?: string;
  postUrl?: string;
  status?: 'PUBLISHED' | 'UNDER_REVIEW';
  reviewStatus?: string;
}

const MAX_CLI_OUTPUT_CHARS = 16_384;
const DEFAULT_OPS_TIMEOUT_MS = 30_000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 180_000;

/**
 * Truncates CLI stdout/stderr to a safe bounded length.
 */
export function truncateCliOutput(text: string, maxChars = MAX_CLI_OUTPUT_CHARS): string {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 16))}\n...[truncated]`;
}

/**
 * Redacts cookies, session tokens, bearer headers, and passwords from CLI output before
 * logging or returning tool receipts.
 */
export function redactCliSecrets(text: string): string {
  if (!text) return '';
  let out = text;
  // Bearer tokens first so "Authorization: Bearer <token>" redacts the full credential
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]');
  // JSON string fields like "cookie": "..." or "sessionid": "..."
  out = out.replace(
    /"(sessionid_ss|sessionid|sid_tt|uid_tt|passport_csrf_token|ttwid|msToken|odin_tt|cookie|cookies|authorization|access_token|refresh_token|oauth_token|client_secret|open_id|password|passwd|secret|token)"\s*:\s*"[^"]*"/gi,
    (_m, key: string) => `"${key}":"[REDACTED]"`,
  );
  // Cookie / key=value secrets
  out = out.replace(
    /\b(sessionid_ss|sessionid|sid_tt|uid_tt|passport_csrf_token|ttwid|msToken|odin_tt|cookie|authorization|access_token|refresh_token|oauth_token|client_secret|open_id|password|passwd|secret|token)\s*([=:])\s*([^\s"',;}\]]+)/gi,
    (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`,
  );
  return out;
}

/**
 * Pre-submit-only fallback rule:
 * Fallback to BrowserWorld is allowed ONLY when policy is `cli_with_browser_fallback`
 * AND the CLI call failed BEFORE submitting (`result.submitted === false`).
 */
export function shouldFallbackToBrowser(
  policy: DouyinCliPolicyMode,
  result: Pick<DouyinCliResult, 'ok' | 'submitted'> & { stage?: DouyinCliResultStage },
): boolean {
  if (result.stage === 'RISK_CONTROL') return false;
  return !result.ok && policy === 'cli_with_browser_fallback' && result.submitted === false;
}

const RISK_CONTROL_PATTERNS = [
  /captcha|slider|verify\s*(?:that\s*)?you(?:'re|\s*are)\s*human/i,
  /滑块|验证码|安全验证|风控|行为验证|操作过于频繁/,
  /risk[_\s-]?control|anti[_\s-]?bot|rate\s*limit/i,
];

function isRiskControlFailure(combinedText: string): boolean {
  return RISK_CONTROL_PATTERNS.some((re) => re.test(combinedText));
}

const PRE_SUBMIT_ERROR_PATTERNS = [
  /not\s+logged\s+in/i,
  /login\s+required/i,
  /cookie\s*(?:expired|invalid|missing|not\s+found)/i,
  /cookie\s*(?:文件)?(?:不存在|失效|过期|无效)/i,
  /^\s*invalid\s*$/im,
  /未登录|登录失效|请先登录|会话过期|需要重新登录|请先运行.*login/i,
  /invalid\s+(?:arg|argument|option|flag|param|input)/i,
  /unrecognized\s+arguments?/i,
  /unknown\s+(?:option|command|flag)/i,
  /file\s+not\s+found|no\s+such\s+file/i,
  /pre[_-]?submit|validation\s+failed|schema\s+error/i,
  /account\s+not\s+found|profile\s+not\s+found/i,
];

function isPreSubmitFailure(outcome: DouyinCliExecOutcome, combinedText: string): boolean {
  if (outcome.timedOut) return false;
  if (outcome.errorCode === 'ENOENT' || outcome.errorCode === 'EACCES' || outcome.errorCode === 'EPERM') {
    return true;
  }
  return PRE_SUBMIT_ERROR_PATTERNS.some((re) => re.test(combinedText));
}

function resolveStandardBinary(binary: string): string {
  if (!binary || binary.includes('/') || binary.includes('\\')) return binary;
  const candidates = [
    join(homedir(), '.local', 'bin', binary),
    join('/opt/homebrew/bin', binary),
    join('/usr/local/bin', binary),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return binary;
}

function defaultExecFile(
  binary: string,
  args: readonly string[],
  opts: { timeoutMs: number },
): Promise<DouyinCliExecOutcome> {
  const resolvedBinary = resolveStandardBinary(binary);
  return new Promise((resolve) => {
    nodeExecFile(
      resolvedBinary,
      [...args],
      {
        shell: false,
        timeout: opts.timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          resolve({ ok: true, stdout: outStr, stderr: errStr, exitCode: 0 });
          return;
        }
        const errObj = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: string | number };
        const timedOut = Boolean(errObj.killed && (errObj.signal === 'SIGTERM' || errObj.signal === 'SIGKILL'))
          || errObj.code === 'ETIMEDOUT';
        const exitCode = typeof errObj.code === 'number' ? errObj.code : null;
        const errorCode = typeof errObj.code === 'string' ? errObj.code : undefined;
        resolve({
          ok: false,
          stdout: outStr,
          stderr: errStr,
          exitCode,
          ...(errorCode ? { errorCode } : {}),
          timedOut,
          errorMessage: err.message,
        });
      },
    );
  });
}

/**
 * Preserves 64-bit integer IDs (16+ digits, e.g. Douyin aweme/item IDs) as strings
 * before `JSON.parse`, avoiding IEEE-754 float precision loss on the trailing digits.
 */
function quoteLargeJsonIntegers(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i;
      while (j < raw.length && raw[j]! >= '0' && raw[j]! <= '9') j++;
      const digits = raw.slice(i, j);
      const prev = out.trimEnd().slice(-1);
      const next = raw.slice(j).trimStart()[0] ?? '';
      const isBareJsonInt = (prev === ':' || prev === '[' || prev === ',')
        && (next === ',' || next === ']' || next === '}' || next === '')
        && raw[j] !== '.' && raw[j] !== 'e' && raw[j] !== 'E';
      if (isBareJsonInt && digits.length >= 16) {
        out += `"${digits}"`;
      } else {
        out += digits;
      }
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const safe = quoteLargeJsonIntegers(trimmed);
  try {
    return JSON.parse(safe);
  } catch {
    // Some CLIs print log lines before a trailing JSON array/object; attempt block parse.
    const firstBracket = safe.indexOf('[');
    if (firstBracket >= 0) {
      try { return JSON.parse(safe.slice(firstBracket)); } catch { /* ignore */ }
    }
    const lastBrace = safe.lastIndexOf('{');
    if (lastBrace > 0) {
      try { return JSON.parse(safe.slice(lastBrace)); } catch { /* ignore */ }
    }
    return null;
  }
}

function sanitizeBinaryName(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  // Reject shell metacharacters or control chars in configured binary path.
  if (/[;&|`$<>()\r\n\0]/.test(trimmed)) return fallback;
  return trimmed;
}

function unwrapOpenCliEnvelope(parsed: unknown): {
  envelopeOk: boolean | null;
  envelopeError: string | null;
  payload: Record<string, unknown> | null;
  rawArray: unknown[] | null;
} {
  if (Array.isArray(parsed)) {
    return { envelopeOk: null, envelopeError: null, payload: null, rawArray: parsed };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { envelopeOk: null, envelopeError: null, payload: null, rawArray: null };
  }
  const obj = parsed as Record<string, unknown>;
  let envelopeOk = typeof obj.ok === 'boolean' ? obj.ok : null;
  let envelopeError = typeof obj.error === 'string' && obj.error.trim()
    ? obj.error.trim()
    : (typeof obj.message === 'string' && envelopeOk === false && obj.message.trim() ? obj.message.trim() : null);
  let current: unknown = obj.data !== undefined ? obj.data : obj;
  // douyin-open-cli v1.0.12 wraps API responses twice: { ok, data: { err_no, err_msg, data: { ... } } }.
  for (let depth = 0; depth < 2; depth++) {
    if (Array.isArray(current)) {
      return { envelopeOk, envelopeError, payload: obj, rawArray: current };
    }
    if (!current || typeof current !== 'object') break;
    const rec = current as Record<string, unknown>;
    if (typeof rec.err_no === 'number' && rec.err_no !== 0) {
      envelopeOk = false;
      const errMsg = typeof rec.err_msg === 'string' && rec.err_msg.trim() ? rec.err_msg.trim() : `err_no=${rec.err_no}`;
      if (!envelopeError) envelopeError = errMsg;
    }
    if (rec.data !== undefined && (Array.isArray(rec.data) || (typeof rec.data === 'object' && rec.data !== null))) {
      current = rec.data;
      continue;
    }
    return { envelopeOk, envelopeError, payload: rec, rawArray: null };
  }
  if (Array.isArray(current)) {
    return { envelopeOk, envelopeError, payload: obj, rawArray: current };
  }
  if (current && typeof current === 'object') {
    return { envelopeOk, envelopeError, payload: current as Record<string, unknown>, rawArray: null };
  }
  return { envelopeOk, envelopeError, payload: obj, rawArray: null };
}

function normalizeOpenCliVideoItem(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const rec = entry as Record<string, unknown>;
  const itemInfo = rec.ItemInfo && typeof rec.ItemInfo === 'object' ? (rec.ItemInfo as Record<string, unknown>) : null;
  if (!itemInfo) return entry;
  const base = itemInfo.BaseInfo && typeof itemInfo.BaseInfo === 'object' ? (itemInfo.BaseInfo as Record<string, unknown>) : null;
  const share = itemInfo.ShareInfo && typeof itemInfo.ShareInfo === 'object' ? (itemInfo.ShareInfo as Record<string, unknown>) : null;
  const stats = itemInfo.StatisticsInfo && typeof itemInfo.StatisticsInfo === 'object' ? (itemInfo.StatisticsInfo as Record<string, unknown>) : null;
  const rawId = base?.Id ?? base?.GroupId;
  const itemId = rawId !== undefined && rawId !== null ? String(rawId) : '';
  const title = typeof base?.ItemTitle === 'string' && base.ItemTitle.trim()
    ? base.ItemTitle.trim()
    : (typeof base?.Desc === 'string' ? base.Desc.trim().slice(0, 120) : '');
  const shareUrl = typeof share?.Url === 'string' && share.Url.trim()
    ? share.Url.trim()
    : (itemId ? `https://www.douyin.com/video/${itemId}` : '');
  return {
    ...(itemId ? { itemId, videoId: itemId } : {}),
    ...(title ? { title } : {}),
    ...(typeof base?.Caption === 'string' && base.Caption.trim() ? { caption: base.Caption.trim() } : {}),
    ...(shareUrl ? { url: shareUrl } : {}),
    ...(typeof base?.CreateTime === 'number' ? { createTime: base.CreateTime } : {}),
    ...(stats ? {
      stats: {
        diggCount: typeof stats.DiggCountI64 === 'number' ? stats.DiggCountI64 : undefined,
        commentCount: typeof stats.CommentCountI64 === 'number' ? stats.CommentCountI64 : undefined,
        collectCount: typeof stats.CollectCount === 'number' ? stats.CollectCount : undefined,
        shareCount: typeof stats.ShareCountI64 === 'number' ? stats.ShareCountI64 : undefined,
      },
    } : {}),
  };
}

function mapOpenCliItemIds(ids: unknown): unknown[] {
  if (!Array.isArray(ids)) return [];
  return ids
    .map((id) => (id !== undefined && id !== null ? String(id).trim() : ''))
    .filter((id) => /^\d{5,24}$/.test(id))
    .map((id) => ({
      itemId: id,
      videoId: id,
      url: `https://www.douyin.com/video/${id}`,
    }));
}

function pickOpenCliList(
  rawArray: unknown[] | null,
  payload: Record<string, unknown> | null,
  keys: readonly string[],
): unknown[] {
  if (rawArray && rawArray.length > 0) return rawArray.map(normalizeOpenCliVideoItem);
  for (const key of keys) {
    const val = payload?.[key];
    if (Array.isArray(val) && val.length > 0) {
      return val.map(normalizeOpenCliVideoItem);
    }
  }
  const fromIds = mapOpenCliItemIds(payload?.ItemIds ?? payload?.item_ids);
  if (fromIds.length > 0) return fromIds;
  return rawArray ?? [];
}

function pickOpenCliHasMore(payload: Record<string, unknown> | null): boolean | undefined {
  if (typeof payload?.has_more === 'boolean') return payload.has_more;
  if (typeof payload?.hasMore === 'boolean') return payload.hasMore;
  if (typeof payload?.HasMore === 'boolean') return payload.HasMore;
  return undefined;
}

export function extractNumericDouyinVideoId(raw: string): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (/^\d{5,24}$/.test(trimmed)) return trimmed;
  const pathMatch = /\/(?:video|note)\/(\d{5,24})(?:[/?#]|$)/i.exec(trimmed);
  if (pathMatch?.[1]) return pathMatch[1];
  const queryMatch = /[?&](?:item_id|modal_id|video_id|aweme_id)=(\d{5,24})(?:[&#]|$)/i.exec(trimmed);
  if (queryMatch?.[1]) return queryMatch[1];
  return null;
}

export class DouyinCliAdapter {
  readonly policy: DouyinCliPolicy;
  readonly publishProvider: DouyinCliWriteProvider;
  readonly opsProvider: DouyinCliWriteProvider;
  readonly binaries: { sau: string; douyin: string; openCli: string };
  readonly defaultAccount: string;
  readonly opsTimeoutMs: number;
  readonly publishTimeoutMs: number;
  private readonly lock: ExclusiveFileLock | null;
  private readonly execFn: DouyinCliExecFn;

  constructor(opts: DouyinCliAdapterOptions = {}) {
    this.policy = normalizeDouyinCliPolicy(opts.policy);
    this.publishProvider = opts.publishProvider === 'douyin-cli' ? 'douyin-cli' : 'sau';
    this.opsProvider = opts.opsProvider === 'sau' ? 'sau' : 'douyin-cli';
    this.binaries = {
      sau: sanitizeBinaryName(opts.binaries?.sau, 'sau'),
      douyin: sanitizeBinaryName(opts.binaries?.douyin, 'douyin'),
      openCli: sanitizeBinaryName(opts.binaries?.openCli, 'douyin-open-cli'),
    };
    this.defaultAccount = (opts.defaultAccount ?? '').trim();
    this.opsTimeoutMs = opts.opsTimeoutMs && opts.opsTimeoutMs > 0 ? opts.opsTimeoutMs : DEFAULT_OPS_TIMEOUT_MS;
    this.publishTimeoutMs = opts.publishTimeoutMs && opts.publishTimeoutMs > 0 ? opts.publishTimeoutMs : DEFAULT_PUBLISH_TIMEOUT_MS;
    this.lock = opts.lockFilePath ? new ExclusiveFileLock(opts.lockFilePath, { staleMs: Math.max(this.publishTimeoutMs + 30_000, 120_000) }) : null;
    this.execFn = opts.execFileImpl ?? defaultExecFile;
  }

  private async withExclusiveLock<T>(
    provider: DouyinCliProvider,
    fn: () => Promise<DouyinCliResult<T>>,
  ): Promise<DouyinCliResult<T>> {
    if (!this.lock) return fn();
    const acq = this.lock.acquire();
    if (!acq.ok) {
      return {
        ok: false,
        provider,
        stage: 'PRE_SUBMIT',
        submitted: false,
        error: `douyin CLI lock busy: ${acq.error || 'another Douyin CLI session is active'}`,
      };
    }
    try {
      return await fn();
    } finally {
      this.lock.release();
    }
  }

  policyFor(capability: DouyinCliCapability): DouyinCliPolicyMode {
    return this.policy[capability];
  }

  binaryFor(provider: DouyinCliProvider): string {
    if (provider === 'sau') return this.binaries.sau;
    if (provider === 'douyin-open-cli') return this.binaries.openCli;
    return this.binaries.douyin;
  }

  private async runCommand(
    provider: DouyinCliProvider,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{
    outcome: DouyinCliExecOutcome;
    safeStdout: string;
    safeStderr: string;
    parsed: unknown;
  }> {
    const binary = this.binaryFor(provider);
    const outcome = await this.execFn(binary, args, { timeoutMs });
    const safeStdout = truncateCliOutput(redactCliSecrets(outcome.stdout));
    const safeStderr = truncateCliOutput(redactCliSecrets(outcome.stderr));
    const parsed = tryParseJson(safeStdout);
    return { outcome, safeStdout, safeStderr, parsed };
  }

  async doctor(): Promise<DouyinCliDoctorReport> {
    const checkProvider = async (provider: DouyinCliProvider): Promise<DouyinCliDoctorProviderStatus> => {
      const binary = this.binaryFor(provider);
      const probeArgs = provider === 'sau' ? ['--help'] : ['--version'];
      const probeTimeoutMs = provider === 'douyin-open-cli'
        ? Math.min(this.opsTimeoutMs, 20_000)
        : Math.min(this.opsTimeoutMs, 10_000);
      const { outcome, safeStdout, safeStderr } = await this.runCommand(provider, probeArgs, probeTimeoutMs);
      if (outcome.ok) {
        const versionLine = (safeStdout || safeStderr).split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'available';
        return { provider, binary, available: true, version: versionLine.slice(0, 120) };
      }
      return {
        provider,
        binary,
        available: false,
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || outcome.errorCode || 'unavailable').slice(0, 240),
      };
    };

    const [sauStatus, douyinStatus, openCliStatus] = await Promise.all([
      checkProvider('sau'),
      checkProvider('douyin-cli'),
      checkProvider('douyin-open-cli'),
    ]);
    return {
      ok: sauStatus.available || douyinStatus.available || openCliStatus.available,
      policy: { ...this.policy },
      publishProvider: this.publishProvider,
      opsProvider: this.opsProvider,
      providers: {
        sau: sauStatus,
        'douyin-cli': douyinStatus,
        'douyin-open-cli': openCliStatus,
      },
    };
  }

  /**
   * Official read-only `douyin-open-cli` OAuth status check (`auth status --output json`).
   * Strictly read-only (`submitted: false`); AUTH_REQUIRED maps to `PRE_SUBMIT`.
   */
  async checkOpenCliAuth(): Promise<DouyinCliResult<{
    authenticated: boolean;
    authRequired?: boolean;
    credentialStatus?: string;
    tokenExpired?: boolean;
    missingScopes?: string[];
    detail?: Record<string, unknown>;
  }>> {
    const provider: DouyinCliProvider = 'douyin-open-cli';
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(
      provider,
      ['auth', 'status', '--output', 'json'],
      this.opsTimeoutMs,
    );
    const { envelopeOk, envelopeError, payload } = unwrapOpenCliEnvelope(parsed);
    const combined = `${outcome.errorMessage ?? ''}\n${envelopeError ?? ''}\n${safeStdout}\n${safeStderr}`;
    const loggedIn = payload
      ? (typeof payload.logged_in === 'boolean'
          ? payload.logged_in
          : (typeof payload.authenticated === 'boolean' ? payload.authenticated : true))
      : outcome.ok;
    const tokenExpired = typeof payload?.token_expired === 'boolean' ? payload.token_expired : undefined;
    const credentialStatus = typeof payload?.credential_status === 'string' ? payload.credential_status : undefined;
    const missingScopes = Array.isArray(payload?.missing_scopes)
      ? payload.missing_scopes.filter((s): s is string => typeof s === 'string')
      : undefined;
    const authRequired = /AUTH_REQUIRED|not\s+logged\s+in|unauthorized|未授权|请先.*login/i.test(combined)
      || loggedIn === false
      || tokenExpired === true;
    if (!outcome.ok || envelopeOk === false || authRequired) {
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        data: {
          authenticated: false,
          ...(authRequired ? { authRequired: true } : {}),
          ...(credentialStatus ? { credentialStatus } : {}),
          ...(tokenExpired !== undefined ? { tokenExpired } : {}),
          ...(missingScopes ? { missingScopes } : {}),
          ...(payload ? { detail: payload } : {}),
        },
        error: redactCliSecrets(
          authRequired
            ? 'AUTH_REQUIRED: douyin-open-cli is not authenticated; run `douyin-open-cli auth login` interactively'
            : (envelopeError || outcome.errorMessage || safeStderr || safeStdout || 'douyin-open-cli auth status failed'),
        ),
      };
    }
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: {
        authenticated: loggedIn,
        ...(credentialStatus ? { credentialStatus } : {}),
        ...(tokenExpired !== undefined ? { tokenExpired } : {}),
        ...(missingScopes ? { missingScopes } : {}),
        ...(payload ? { detail: payload } : {}),
      },
    };
  }

  /**
   * Official read-only `douyin-open-cli video list` — lists the authenticated account's published works.
   * Official CLI v1.0.12 flags: `--count <1..30>`, `--min-time <ms>`, `--max-time <ms>`, `--output json`.
   */
  async listPublishedVideos(opts?: {
    count?: number;
    minTimeMs?: number;
    maxTimeMs?: number;
  }): Promise<DouyinCliResult<{ videos: unknown[]; hasMore?: boolean }>> {
    const provider: DouyinCliProvider = 'douyin-open-cli';
    const count = Math.max(1, Math.min(30, Math.floor(opts?.count ?? 20) || 20));
    const args: string[] = ['video', 'list', '--count', String(count)];
    if (typeof opts?.minTimeMs === 'number' && Number.isFinite(opts.minTimeMs) && opts.minTimeMs > 0) {
      args.push('--min-time', String(Math.floor(opts.minTimeMs)));
    }
    if (typeof opts?.maxTimeMs === 'number' && Number.isFinite(opts.maxTimeMs) && opts.maxTimeMs > 0) {
      args.push('--max-time', String(Math.floor(opts.maxTimeMs)));
    }
    args.push('--output', 'json');
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
    const { envelopeOk, envelopeError, payload, rawArray } = unwrapOpenCliEnvelope(parsed);
    const combined = `${outcome.errorMessage ?? ''}\n${envelopeError ?? ''}\n${safeStdout}\n${safeStderr}`;
    if (!outcome.ok || envelopeOk === false || /AUTH_REQUIRED/i.test(combined)) {
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(envelopeError || outcome.errorMessage || safeStderr || safeStdout || 'douyin-open-cli video list failed'),
      };
    }
    const videos = pickOpenCliList(rawArray, payload, ['AwemeList', 'aweme_list', 'list', 'videos', 'items', 'Items']);
    const hasMore = pickOpenCliHasMore(payload);
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: {
        videos,
        ...(hasMore !== undefined ? { hasMore } : {}),
      },
    };
  }

  /**
   * Official read-only `douyin-open-cli video text --video-id <id> --output json` — extracts
   * `data.high_quality_text` spoken transcript for learning.
   * Does NOT retry when `item_id not available` is returned (returns structured PRE_SUBMIT error).
   */
  async extractVideoText(videoIdOrUrl: string): Promise<DouyinCliResult<{
    videoId: string;
    videoUrl: string;
    text: string;
    title?: string;
    itemId?: string;
    itemIdUnavailable?: boolean;
  }>> {
    const provider: DouyinCliProvider = 'douyin-open-cli';
    const target = videoIdOrUrl.trim();
    if (!target) {
      return {
        ok: false,
        provider,
        stage: 'PRE_SUBMIT',
        submitted: false,
        error: 'videoId or videoUrl is required for extractVideoText',
      };
    }
    const videoId = extractNumericDouyinVideoId(target);
    if (!videoId) {
      return {
        ok: false,
        provider,
        stage: 'PRE_SUBMIT',
        submitted: false,
        data: { videoId: '', videoUrl: target, text: '', itemIdUnavailable: true },
        error: 'item_id not available: could not extract numeric video_id from input',
      };
    }
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(
      provider,
      ['video', 'text', '--video-id', videoId, '--output', 'json'],
      this.opsTimeoutMs,
    );
    const { envelopeOk, envelopeError, payload } = unwrapOpenCliEnvelope(parsed);
    const combined = `${outcome.errorMessage ?? ''}\n${envelopeError ?? ''}\n${safeStdout}\n${safeStderr}`;
    const itemIdUnavailable = /item_id\s+not\s+available/i.test(combined);
    if (!outcome.ok || envelopeOk === false || itemIdUnavailable || /AUTH_REQUIRED/i.test(combined)) {
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        ...(itemIdUnavailable ? { data: { videoId, videoUrl: target, text: '', itemIdUnavailable: true } } : {}),
        error: redactCliSecrets(
          itemIdUnavailable
            ? 'item_id not available (official video text API unavailable for this video; do not retry)'
            : (envelopeError || outcome.errorMessage || safeStderr || safeStdout || 'douyin-open-cli video text failed'),
        ),
      };
    }
    const text = (typeof payload?.high_quality_text === 'string' && payload.high_quality_text)
      || (typeof payload?.text === 'string' && payload.text)
      || (typeof payload?.transcript === 'string' && payload.transcript)
      || (typeof payload?.content === 'string' && payload.content)
      || (parsed === null ? safeStdout.trim() : '');
    const title = typeof payload?.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined;
    const itemId = typeof payload?.item_id === 'string'
      ? payload.item_id
      : (typeof payload?.itemId === 'string' ? payload.itemId : videoId);
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: {
        videoId,
        videoUrl: target,
        text,
        ...(title ? { title } : {}),
        ...(itemId ? { itemId } : {}),
      },
    };
  }

  /**
   * Official read-only `douyin-open-cli user favorites` — lists the authenticated user's favorited videos.
   * Official CLI v1.0.12 flags: `--count <1..30>`, `--min-time <us>`, `--max-time <us>`, `--output json`.
   */
  async listFavoriteVideos(opts?: {
    count?: number;
    minTimeUs?: number;
    maxTimeUs?: number;
  }): Promise<DouyinCliResult<{ favorites: unknown[]; hasMore?: boolean }>> {
    const provider: DouyinCliProvider = 'douyin-open-cli';
    const count = Math.max(1, Math.min(30, Math.floor(opts?.count ?? 20) || 20));
    const args: string[] = ['user', 'favorites', '--count', String(count)];
    if (typeof opts?.minTimeUs === 'number' && Number.isFinite(opts.minTimeUs) && opts.minTimeUs > 0) {
      args.push('--min-time', String(Math.floor(opts.minTimeUs)));
    }
    if (typeof opts?.maxTimeUs === 'number' && Number.isFinite(opts.maxTimeUs) && opts.maxTimeUs > 0) {
      args.push('--max-time', String(Math.floor(opts.maxTimeUs)));
    }
    args.push('--output', 'json');
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
    const { envelopeOk, envelopeError, payload, rawArray } = unwrapOpenCliEnvelope(parsed);
    const combined = `${outcome.errorMessage ?? ''}\n${envelopeError ?? ''}\n${safeStdout}\n${safeStderr}`;
    if (!outcome.ok || envelopeOk === false || /AUTH_REQUIRED/i.test(combined)) {
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(envelopeError || outcome.errorMessage || safeStderr || safeStdout || 'douyin-open-cli user favorites failed'),
      };
    }
    const favorites = pickOpenCliList(rawArray, payload, ['Items', 'AwemeList', 'list', 'favorites', 'items']);
    const hasMore = pickOpenCliHasMore(payload);
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: {
        favorites,
        ...(hasMore !== undefined ? { hasMore } : {}),
      },
    };
  }

  async checkLogin(account?: string): Promise<DouyinCliResult<{ loggedIn: boolean; account?: string }>> {
    const provider = this.publishProvider;
    const acc = (account ?? this.defaultAccount).trim();
    const args = provider === 'sau'
      ? ['douyin', 'check', '--account', acc || 'default']
      : ['whoami', ...(acc ? ['--account', acc] : []), '-o', 'json'];
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
    if (!outcome.ok) {
      const combined = `${outcome.errorMessage ?? ''}\n${safeStdout}\n${safeStderr}`;
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'check_login failed'),
      };
    }
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const loggedIn = obj
      ? obj.loggedIn !== false && obj.logged_in !== false && obj.authenticated !== false
      : !/(?:not\s+logged\s+in|\binvalid\b|未登录|expired)/i.test(`${safeStdout} ${safeStderr}`);
    const resolvedAccount = (typeof obj?.account === 'string' && obj.account)
      || (typeof obj?.nickname === 'string' && obj.nickname)
      || (typeof obj?.username === 'string' && obj.username)
      || acc
      || undefined;
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: {
        loggedIn,
        ...(resolvedAccount ? { account: resolvedAccount } : {}),
      },
    };
  }

  async publish(input: DouyinCliPublishInput): Promise<DouyinCliResult<DouyinCliPublishData>> {
    const provider = this.publishProvider;
    const title = input.title.trim();
    const body = input.body.trim();
    const account = (input.account ?? this.defaultAccount).trim();

    // Pre-submit local validation: never spawn subprocess if media is missing.
    if (input.mediaMode === 'video') {
      if (!input.videoPath || !existsSync(input.videoPath)) {
        return {
          ok: false,
          provider,
          stage: 'PRE_SUBMIT',
          submitted: false,
          error: `videoPath not found: ${input.videoPath || '(empty)'}`,
        };
      }
    } else {
      const imgs = input.images ?? [];
      if (!imgs.length || imgs.some((p) => !p || !existsSync(p))) {
        return {
          ok: false,
          provider,
          stage: 'PRE_SUBMIT',
          submitted: false,
          error: 'one or more publish image paths do not exist on disk',
        };
      }
    }

    const args: string[] = provider === 'sau'
      ? ['douyin', input.mediaMode === 'video' ? 'upload-video' : 'upload-note']
      : ['publish', '--type', input.mediaMode];

    if (provider === 'sau') {
      args.push('--account', account || 'default');
    } else if (account) {
      args.push('--account', account);
    }
    if (input.mediaMode === 'video' && input.videoPath) {
      args.push(provider === 'sau' ? '--file' : '--video', input.videoPath);
    } else if (provider === 'sau') {
      const imgs = input.images ?? [];
      if (imgs.length > 0) args.push('--images', ...imgs);
    } else {
      for (const img of input.images ?? []) {
        args.push('--image', img);
      }
    }
    if (title) args.push('--title', title);
    if (body) args.push(provider === 'sau' && input.mediaMode === 'images' ? '--note' : '--desc', body);
    const cleanedTags = input.tags.map((t) => t.replace(/^#+/, '').trim()).filter(Boolean);
    if (provider === 'sau') {
      if (cleanedTags.length > 0) args.push('--tags', cleanedTags.join(','));
    } else {
      for (const cleaned of cleanedTags) args.push('--tag', cleaned);
    }
    if (input.scheduledAt) args.push('--schedule', input.scheduledAt);
    if (provider === 'sau') {
      if (input.mediaMode === 'video' && input.aiDisclosure !== false) {
        args.push('--declaration', '内容由AI生成');
      }
      args.push('--headless');
    } else {
      args.push('-o', 'json');
    }

    return this.withExclusiveLock(provider, async () => {
      const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.publishTimeoutMs);
      if (!outcome.ok) {
        const combined = `${outcome.errorMessage ?? ''}\n${safeStdout}\n${safeStderr}`;
        if (isRiskControlFailure(combined)) {
          return {
            ok: false,
            provider,
            stage: 'RISK_CONTROL',
            submitted: true,
            exitCode: outcome.exitCode,
            rawStdout: safeStdout,
            rawStderr: safeStderr,
            error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'douyin cli risk control triggered'),
          };
        }
        const preSubmit = isPreSubmitFailure(outcome, combined);
        return {
          ok: false,
          provider,
          stage: preSubmit ? 'PRE_SUBMIT' : 'POST_SUBMIT_UNKNOWN',
          submitted: !preSubmit,
          exitCode: outcome.exitCode,
          rawStdout: safeStdout,
          rawStderr: safeStderr,
          error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'douyin cli publish failed'),
        };
      }

      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const postId = typeof obj?.postId === 'string'
        ? obj.postId
        : (typeof obj?.awemeId === 'string' ? obj.awemeId : (typeof obj?.aweme_id === 'string' ? obj.aweme_id : undefined));
      const postUrl = typeof obj?.postUrl === 'string'
        ? obj.postUrl
        : (typeof obj?.url === 'string' ? obj.url : undefined);
      const rawStatus = typeof obj?.status === 'string' ? obj.status.toUpperCase() : '';
      const status: 'PUBLISHED' | 'UNDER_REVIEW' = rawStatus === 'UNDER_REVIEW' || rawStatus === 'REVIEWING'
        ? 'UNDER_REVIEW'
        : 'PUBLISHED';
      const reviewStatus = typeof obj?.reviewStatus === 'string' ? obj.reviewStatus : undefined;

      return {
        ok: true,
        provider,
        stage: 'COMPLETED',
        submitted: true,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        data: {
          ...(postId ? { postId } : {}),
          ...(postUrl ? { postUrl } : {}),
          status,
          ...(reviewStatus ? { reviewStatus } : {}),
        },
      };
    });
  }

  async fetchComments(awemeId: string, limit = 20): Promise<DouyinCliResult<{ comments: unknown[] }>> {
    const provider = this.opsProvider;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 20));
    const args = provider === 'sau'
      ? ['douyin', 'comments', awemeId, '--limit', String(safeLimit)]
      : ['comments', awemeId, '-q', '-n', String(safeLimit), '-o', 'json'];
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
    if (!outcome.ok) {
      const combined = `${outcome.errorMessage ?? ''}\n${safeStdout}\n${safeStderr}`;
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'fetch_comments failed'),
      };
    }
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    const comments = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(obj?.comments) ? obj.comments : []);
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: { comments },
    };
  }

  async replyComment(input: {
    awemeId: string;
    commentId: string;
    text: string;
    account?: string;
  }): Promise<DouyinCliResult<{ replyId?: string }>> {
    const provider = this.opsProvider;
    const account = (input.account ?? this.defaultAccount).trim();
    const args = provider === 'sau'
      ? ['reply-comment', '--platform', 'douyin', '--aweme-id', input.awemeId, '--comment-id', input.commentId, '--text', input.text, ...(account ? ['--account', account] : []), '--json']
      : ['comments', 'reply', '--aweme-id', input.awemeId, '--comment-id', input.commentId, '--text', input.text, ...(account ? ['--account', account] : []), '--json'];
    return this.withExclusiveLock(provider, async () => {
      const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
      if (!outcome.ok) {
        const combined = `${outcome.errorMessage ?? ''}\n${safeStdout}\n${safeStderr}`;
        if (isRiskControlFailure(combined)) {
          return {
            ok: false,
            provider,
            stage: 'RISK_CONTROL',
            submitted: true,
            exitCode: outcome.exitCode,
            rawStdout: safeStdout,
            rawStderr: safeStderr,
            error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'reply_comment risk control triggered'),
          };
        }
        const preSubmit = isPreSubmitFailure(outcome, combined);
        return {
          ok: false,
          provider,
          stage: preSubmit ? 'PRE_SUBMIT' : 'POST_SUBMIT_UNKNOWN',
          submitted: !preSubmit,
          exitCode: outcome.exitCode,
          rawStdout: safeStdout,
          rawStderr: safeStderr,
          error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'reply_comment failed'),
        };
      }
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const replyId = typeof obj?.replyId === 'string'
        ? obj.replyId
        : (typeof obj?.commentId === 'string' ? obj.commentId : undefined);
      return {
        ok: true,
        provider,
        stage: 'COMPLETED',
        submitted: true,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        data: { ...(replyId ? { replyId } : {}) },
      };
    });
  }

  async fetchAnalytics(awemeId?: string): Promise<DouyinCliResult<Record<string, unknown>>> {
    const provider = this.opsProvider;
    const args = provider === 'sau'
      ? ['douyin', 'check', '--account', this.defaultAccount || 'default']
      : (awemeId ? ['video', awemeId, '-q', '-o', 'json'] : ['hot', '-q', '-n', '5', '-o', 'json']);
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
    if (!outcome.ok) {
      const combined = `${outcome.errorMessage ?? ''}\n${safeStdout}\n${safeStderr}`;
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'fetch_analytics failed'),
      };
    }
    const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { raw: safeStdout };
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data,
    };
  }

  async searchResearch(keyword: string, limit = 10): Promise<DouyinCliResult<{ items: unknown[] }>> {
    const provider = this.opsProvider;
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit) || 10));
    const kw = keyword.trim();
    const args = kw
      ? (provider === 'sau'
          ? ['douyin', 'search', kw, '--limit', String(safeLimit)]
          : ['search', kw, '-q', '-n', String(safeLimit), '-o', 'json'])
      : (provider === 'sau'
          ? ['douyin', 'hot', '--limit', String(safeLimit)]
          : ['hot', '-q', '-n', String(safeLimit), '-o', 'json']);
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.opsTimeoutMs);
    if (!outcome.ok) {
      const combined = `${outcome.errorMessage ?? ''}\n${safeStdout}\n${safeStderr}`;
      return {
        ok: false,
        provider,
        stage: isRiskControlFailure(combined) ? 'RISK_CONTROL' : 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'search_research failed'),
      };
    }
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    const items = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(obj?.items) ? obj.items : (Array.isArray(obj?.feeds) ? obj.feeds : []));
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: { items },
    };
  }

  async downloadMaterial(urlOrId: string, outputDir: string): Promise<DouyinCliResult<{ savedPath?: string }>> {
    const provider = this.opsProvider;
    const target = urlOrId.trim();
    if (!target || !outputDir.trim()) {
      return {
        ok: false,
        provider,
        stage: 'PRE_SUBMIT',
        submitted: false,
        error: 'urlOrId and outputDir are required',
      };
    }
    const args = provider === 'sau'
      ? ['download', '--platform', 'douyin', target, '--output', outputDir, '--json']
      : ['download', target, '--output', outputDir, '--json'];
    const { outcome, safeStdout, safeStderr, parsed } = await this.runCommand(provider, args, this.publishTimeoutMs);
    if (!outcome.ok) {
      return {
        ok: false,
        provider,
        stage: 'PRE_SUBMIT',
        submitted: false,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'download_material failed'),
      };
    }
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const savedPath = typeof obj?.savedPath === 'string'
      ? obj.savedPath
      : (typeof obj?.path === 'string' ? obj.path : undefined);
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: { ...(savedPath ? { savedPath } : {}) },
    };
  }

  /**
   * Read-only lookup of live Douyin Creator Center hashtag play counts (`challengesug`)
   * using the existing authenticated `sau` session cookie. Never clicks Publish or Save Draft.
   */
  async queryHashtagVolumes(
    keywords: readonly string[],
    opts?: { account?: string; sampleImagePath?: string; timeoutMs?: number },
  ): Promise<DouyinCliResult<{ results: HashtagProbeKeywordResult[] }>> {
    const provider: DouyinCliProvider = 'sau';
    const cleaned = [...new Set(keywords.map((k) => k.trim().replace(/^#+/, '')).filter(Boolean))].slice(0, MAX_PROBE_KEYWORDS);
    if (cleaned.length === 0) {
      return { ok: true, provider, stage: 'COMPLETED', submitted: false, data: { results: [] } };
    }

    const sauBin = this.binaries.sau;
    const sauBinDir = dirname(sauBin);
    const pythonBin = join(sauBinDir, 'python');
    const sauRoot = dirname(dirname(sauBinDir));
    const acc = (opts?.account ?? this.defaultAccount).trim() || 'creator';
    const cookiePath = join(sauRoot, 'cookies', `douyin_${acc}.json`);
    const probeScript = fileURLToPath(new URL('./tracks/douyin/douyin-hashtag-probe.py', import.meta.url));

    const usingCustomExec = this.execFn !== defaultExecFile;
    if (!usingCustomExec) {
      if (!existsSync(pythonBin)) {
        return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: `sau venv python not found: ${pythonBin}` };
      }
      if (!existsSync(cookiePath)) {
        return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: `douyin cookie not found for account "${acc}"` };
      }
      if (!existsSync(probeScript)) {
        return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: `hashtag probe script missing: ${probeScript}` };
      }
    }

    let tempImagePath: string | null = null;
    let imagePath = opts?.sampleImagePath && existsSync(opts.sampleImagePath) ? opts.sampleImagePath : '';
    if (!imagePath) {
      // Minimal valid 1x1 PNG so read-only caption-editor probing works even before frame generation.
      tempImagePath = join(tmpdir(), `solis-hashtag-probe-${process.pid}-${Date.now()}.png`);
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      writeFileSync(tempImagePath, tinyPng);
      imagePath = tempImagePath;
    }

    try {
      return await this.withExclusiveLock(provider, async () => {
        const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 45_000;
        const outcome = await this.execFn(
          usingCustomExec ? (existsSync(pythonBin) ? pythonBin : 'python3') : pythonBin,
          [probeScript, '--cookie', cookiePath, '--image', imagePath, '--keywords', cleaned.join(',')],
          { timeoutMs },
        );
        const safeStdout = truncateCliOutput(redactCliSecrets(outcome.stdout));
        const safeStderr = truncateCliOutput(redactCliSecrets(outcome.stderr));
        const parsed = tryParseJson(safeStdout);
        const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
        if (!outcome.ok || !obj || obj.ok !== true || !Array.isArray(obj.results)) {
          return {
            ok: false,
            provider,
            stage: 'PRE_SUBMIT',
            submitted: false,
            exitCode: outcome.exitCode,
            rawStdout: safeStdout,
            rawStderr: safeStderr,
            error: redactCliSecrets(
              (typeof obj?.error === 'string' && obj.error)
              || outcome.errorMessage
              || safeStderr
              || 'douyin hashtag volume probe failed',
            ),
          };
        }
        const results: HashtagProbeKeywordResult[] = [];
        for (const item of obj.results) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const keyword = typeof rec.keyword === 'string' ? rec.keyword.trim() : '';
          const rawSugs = Array.isArray(rec.suggestions) ? rec.suggestions : [];
          const suggestions = rawSugs
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
            .map((s) => ({
              name: typeof s.name === 'string' ? s.name.trim() : '',
              viewCount: typeof s.viewCount === 'number' && Number.isFinite(s.viewCount) ? Math.round(s.viewCount) : 0,
            }))
            .filter((s) => s.name.length > 0 && s.viewCount > 0);
          if (keyword) results.push({ keyword, suggestions });
        }
        return {
          ok: true,
          provider,
          stage: 'COMPLETED',
          submitted: false,
          exitCode: outcome.exitCode,
          rawStdout: safeStdout,
          rawStderr: safeStderr,
          data: { results },
        };
      });
    } finally {
      if (tempImagePath) {
        try { rmSync(tempImagePath, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}
