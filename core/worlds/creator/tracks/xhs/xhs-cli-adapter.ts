/**
 * Xiaohongshu Full-Chain CLI Adapter (`sau xiaohongshu` / `xiaohongshu-cli`).
 *
 * Dormancy & Safety Invariants:
 * - Only instantiated and invoked when `features.xhsCli === true` (default `false`).
 * - Strictly uses `execFile` with `shell: false` (never `exec` or shell interpolation).
 * - Never accepts or passes passwords, cookies, or tokens in argv; redacts secrets from stdout/stderr.
 * - Uses an isolated lock (`xhs-cli.lock`), completely separate from `douyin-cli.lock`.
 * - Enforces the pre-submit-only fallback rule: `shouldFallbackXhsToMcp()` returns `true` ONLY when
 *   policy is `cli_with_mcp_fallback`, `!result.ok`, `result.submitted === false`, and `result.stage === 'PRE_SUBMIT'`.
 *   Once a publish or reply has been dispatched (`POST_SUBMIT_UNKNOWN`) or hits `RISK_CONTROL`, fallback to
 *   `xiaohongshu-mcp` is strictly forbidden.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExclusiveFileLock } from './adapters.ts';
import { MAX_XHS_PROBE_KEYWORDS, type XhsHashtagProbeKeywordResult } from './hashtag-engine.ts';

export type XhsCliPolicyMode = 'cli_with_mcp_fallback' | 'cli_only' | 'mcp_only';
export type XhsCliCapability = 'publish' | 'engage' | 'research';
export type XhsCliPolicy = Record<XhsCliCapability, XhsCliPolicyMode>;
export type XhsCliProvider = 'sau' | 'xhs-cli';

export interface XhsCliBinaries {
  sau?: string;
  xhs?: string;
}

export const DEFAULT_XHS_CLI_POLICY: Readonly<XhsCliPolicy> = {
  publish: 'cli_with_mcp_fallback',
  engage: 'cli_with_mcp_fallback',
  research: 'cli_with_mcp_fallback',
};

const VALID_XHS_POLICY_MODES = new Set<XhsCliPolicyMode>([
  'cli_with_mcp_fallback',
  'cli_only',
  'mcp_only',
]);

export function normalizeXhsCliPolicy(raw: unknown): XhsCliPolicy {
  const out: XhsCliPolicy = { ...DEFAULT_XHS_CLI_POLICY };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const rec = raw as Record<string, unknown>;
  for (const cap of ['publish', 'engage', 'research'] as const) {
    const val = rec[cap];
    if (typeof val === 'string' && VALID_XHS_POLICY_MODES.has(val as XhsCliPolicyMode)) {
      out[cap] = val as XhsCliPolicyMode;
    }
  }
  return out;
}

export type XhsCliResultStage = 'PRE_SUBMIT' | 'POST_SUBMIT_UNKNOWN' | 'RISK_CONTROL' | 'COMPLETED';

export interface XhsCliResult<T = unknown> {
  ok: boolean;
  provider: XhsCliProvider;
  stage: XhsCliResultStage;
  /** True once a mutating CLI command was dispatched and may have taken effect remotely. */
  submitted: boolean;
  data?: T;
  error?: string;
  rawStdout?: string;
  rawStderr?: string;
  exitCode?: number | null;
}

export interface XhsCliExecOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  errorCode?: string;
  timedOut?: boolean;
  errorMessage?: string;
}

export type XhsCliExecFn = (
  binary: string,
  args: readonly string[],
  opts: { timeoutMs: number },
) => Promise<XhsCliExecOutcome>;

export interface XhsCliAdapterOptions {
  policy?: Partial<XhsCliPolicy>;
  publishProvider?: XhsCliProvider;
  opsProvider?: XhsCliProvider;
  binaries?: XhsCliBinaries;
  defaultAccount?: string;
  opsTimeoutMs?: number;
  publishTimeoutMs?: number;
  lockFilePath?: string;
  execFileImpl?: XhsCliExecFn;
}

export interface XhsCliDoctorProviderStatus {
  provider: XhsCliProvider;
  binary: string;
  available: boolean;
  version?: string;
  error?: string;
}

export interface XhsCliDoctorReport {
  ok: boolean;
  policy: XhsCliPolicy;
  publishProvider: XhsCliProvider;
  opsProvider: XhsCliProvider;
  providers: Record<XhsCliProvider, XhsCliDoctorProviderStatus>;
}

export interface XhsCliPublishInput {
  mediaMode?: 'images' | 'video';
  title: string;
  body: string;
  tags: readonly string[];
  images?: readonly string[];
  videoPath?: string;
  account?: string;
  scheduledAt?: string;
  /** Optional Xiaohongshu AI-generated content disclosure preference (defaults to false). */
  aiDisclosure?: boolean;
}

export interface XhsCliPublishData {
  noteId?: string;
  url?: string;
  status?: 'PUBLISHED' | 'UNDER_REVIEW';
}

const MAX_CLI_OUTPUT_CHARS = 16_384;
const DEFAULT_OPS_TIMEOUT_MS = 30_000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 180_000;

export function truncateXhsCliOutput(text: string, maxChars = MAX_CLI_OUTPUT_CHARS): string {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 16))}\n...[truncated]`;
}

/**
 * Redacts cookies (`a1`, `web_session`, `webId`, `xsec_token`, `gid`), bearer headers,
 * tokens, and passwords from CLI output before logging or returning tool receipts.
 */
export function redactCliSecrets(text: string): string {
  if (!text) return '';
  let out = text;
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /"(a1|web_session|webId|websectiga|xsec_token|gid|sessionid_ss|sessionid|cookie|cookies|authorization|access_token|refresh_token|password|passwd|secret|token)"\s*:\s*"[^"]*"/gi,
    (_m, key: string) => `"${key}":"[REDACTED]"`,
  );
  out = out.replace(
    /\b(a1|web_session|webId|websectiga|xsec_token|gid|sessionid_ss|sessionid|cookie|authorization|access_token|refresh_token|password|passwd|secret|token)\s*([=:])\s*([^\s"',;}\]]+)/gi,
    (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`,
  );
  return out;
}

/**
 * Pre-submit-only fallback rule:
 * Fallback to `xiaohongshu-mcp` is allowed ONLY when policy is `cli_with_mcp_fallback`
 * AND `!result.ok && result.submitted === false && result.stage === 'PRE_SUBMIT'`.
 */
export function shouldFallbackXhsToMcp(
  policy: XhsCliPolicyMode,
  result: Pick<XhsCliResult, 'ok' | 'submitted' | 'stage'>,
): boolean {
  if (result.stage === 'RISK_CONTROL') return false;
  return policy === 'cli_with_mcp_fallback' && !result.ok && result.submitted === false && result.stage === 'PRE_SUBMIT';
}

const RISK_CONTROL_PATTERNS = [
  /captcha|slider|verify\s*(?:that\s*)?you(?:'re|\s*are)\s*human/i,
  /滑块|验证码|安全验证|风控|行为验证|操作过于频繁|异常访问/,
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
  /未登录|登录失效|请先登录|会话过期|需要重新登录|请先运行.*login|请先完成小红书登录/i,
  /invalid\s+(?:arg|argument|option|flag|param|input)/i,
  /unrecognized\s+arguments?/i,
  /unknown\s+(?:option|command|flag)/i,
  /file\s+not\s+found|no\s+such\s+file/i,
  /pre[_-]?submit|validation\s+failed|schema\s+error/i,
  /account\s+not\s+found|profile\s+not\s+found/i,
];

function isPreSubmitFailure(outcome: XhsCliExecOutcome, combinedText: string): boolean {
  if (outcome.timedOut) return false;
  if (outcome.errorCode === 'ENOENT' || outcome.errorCode === 'EACCES' || outcome.errorCode === 'EPERM') {
    return true;
  }
  return PRE_SUBMIT_ERROR_PATTERNS.some((re) => re.test(combinedText));
}

function defaultExecFile(
  binary: string,
  args: readonly string[],
  opts: { timeoutMs: number },
): Promise<XhsCliExecOutcome> {
  return new Promise((resolve) => {
    nodeExecFile(
      binary,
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

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBracket = trimmed.indexOf('[');
    if (firstBracket >= 0) {
      try { return JSON.parse(trimmed.slice(firstBracket)); } catch { /* ignore */ }
    }
    const lastBrace = trimmed.lastIndexOf('{');
    if (lastBrace > 0) {
      try { return JSON.parse(trimmed.slice(lastBrace)); } catch { /* ignore */ }
    }
    return null;
  }
}

function sanitizeBinaryName(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  if (/[;&|`$<>()\r\n\0]/.test(trimmed)) return fallback;
  return trimmed;
}

export class XhsCliAdapter {
  readonly policy: XhsCliPolicy;
  readonly publishProvider: XhsCliProvider;
  readonly opsProvider: XhsCliProvider;
  readonly binaries: { sau: string; xhs: string };
  readonly defaultAccount: string;
  readonly opsTimeoutMs: number;
  readonly publishTimeoutMs: number;
  private readonly lock: ExclusiveFileLock | null;
  private readonly execFn: XhsCliExecFn;

  constructor(opts: XhsCliAdapterOptions = {}) {
    this.policy = normalizeXhsCliPolicy(opts.policy);
    this.publishProvider = opts.publishProvider === 'xhs-cli' ? 'xhs-cli' : 'sau';
    this.opsProvider = opts.opsProvider === 'sau' ? 'sau' : 'xhs-cli';
    this.binaries = {
      sau: sanitizeBinaryName(opts.binaries?.sau, 'sau'),
      xhs: sanitizeBinaryName(opts.binaries?.xhs, 'xhs'),
    };
    this.defaultAccount = (opts.defaultAccount ?? '').trim();
    this.opsTimeoutMs = opts.opsTimeoutMs && opts.opsTimeoutMs > 0 ? opts.opsTimeoutMs : DEFAULT_OPS_TIMEOUT_MS;
    this.publishTimeoutMs = opts.publishTimeoutMs && opts.publishTimeoutMs > 0 ? opts.publishTimeoutMs : DEFAULT_PUBLISH_TIMEOUT_MS;
    this.lock = opts.lockFilePath
      ? new ExclusiveFileLock(opts.lockFilePath, { staleMs: Math.max(this.publishTimeoutMs + 30_000, 120_000) })
      : null;
    this.execFn = opts.execFileImpl ?? defaultExecFile;
  }

  private async withExclusiveLock<T>(
    provider: XhsCliProvider,
    fn: () => Promise<XhsCliResult<T>>,
  ): Promise<XhsCliResult<T>> {
    if (!this.lock) return fn();
    const acq = this.lock.acquire();
    if (!acq.ok) {
      return {
        ok: false,
        provider,
        stage: 'PRE_SUBMIT',
        submitted: false,
        error: `xhs CLI lock busy: ${acq.error || 'another Xiaohongshu CLI session is active'}`,
      };
    }
    try {
      return await fn();
    } finally {
      this.lock.release();
    }
  }

  policyFor(capability: XhsCliCapability): XhsCliPolicyMode {
    return this.policy[capability];
  }

  binaryFor(provider: XhsCliProvider): string {
    return provider === 'sau' ? this.binaries.sau : this.binaries.xhs;
  }

  private async runCommand(
    provider: XhsCliProvider,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{
    outcome: XhsCliExecOutcome;
    safeStdout: string;
    safeStderr: string;
    parsed: unknown;
  }> {
    const binary = this.binaryFor(provider);
    const outcome = await this.execFn(binary, args, { timeoutMs });
    const safeStdout = truncateXhsCliOutput(redactCliSecrets(outcome.stdout));
    const safeStderr = truncateXhsCliOutput(redactCliSecrets(outcome.stderr));
    const parsed = tryParseJson(safeStdout);
    return { outcome, safeStdout, safeStderr, parsed };
  }

  async doctor(): Promise<XhsCliDoctorReport> {
    const checkProvider = async (provider: XhsCliProvider): Promise<XhsCliDoctorProviderStatus> => {
      const binary = this.binaryFor(provider);
      const probeArgs = provider === 'sau' ? ['--help'] : ['--version'];
      const { outcome, safeStdout, safeStderr } = await this.runCommand(provider, probeArgs, Math.min(this.opsTimeoutMs, 10_000));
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

    const [sauStatus, xhsStatus] = await Promise.all([
      checkProvider('sau'),
      checkProvider('xhs-cli'),
    ]);
    return {
      ok: sauStatus.available || xhsStatus.available,
      policy: { ...this.policy },
      publishProvider: this.publishProvider,
      opsProvider: this.opsProvider,
      providers: {
        sau: sauStatus,
        'xhs-cli': xhsStatus,
      },
    };
  }

  async checkLogin(account?: string): Promise<XhsCliResult<{ loggedIn: boolean; account?: string }>> {
    const provider = this.publishProvider;
    const acc = (account ?? this.defaultAccount).trim();
    const args = provider === 'sau'
      ? ['xiaohongshu', 'check', '--account', acc || 'default']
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
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs check_login failed'),
      };
    }
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const combinedOut = `${safeStdout}\n${safeStderr}`;
    const loggedIn = obj
      ? obj.loggedIn !== false && obj.logged_in !== false && obj.authenticated !== false
      : !/(?:not\s+logged\s+in|\binvalid\b|cookie\s*(?:文件)?(?:不存在|失效|过期|无效)|未登录|expired)/i.test(combinedOut);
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

  async publish(input: XhsCliPublishInput): Promise<XhsCliResult<XhsCliPublishData>> {
    const provider = this.publishProvider;
    const mediaMode = input.mediaMode === 'video' ? 'video' : 'images';
    const title = input.title.trim();
    const body = input.body.trim();
    const account = (input.account ?? this.defaultAccount).trim();

    if (mediaMode === 'video') {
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
      ? ['xiaohongshu', mediaMode === 'video' ? 'upload-video' : 'upload-note']
      : ['publish', '--type', mediaMode];

    if (provider === 'sau') {
      args.push('--account', account || 'default');
    } else if (account) {
      args.push('--account', account);
    }

    if (mediaMode === 'video' && input.videoPath) {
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
    if (body) args.push(provider === 'sau' && mediaMode === 'images' ? '--note' : '--desc', body);

    const cleanedTags = input.tags.map((t) => t.replace(/^#+/, '').trim()).filter(Boolean);
    if (provider === 'sau') {
      if (cleanedTags.length > 0) args.push('--tags', cleanedTags.join(','));
    } else {
      for (const cleaned of cleanedTags) args.push('--tag', cleaned);
    }

    if (input.scheduledAt) args.push('--schedule', input.scheduledAt);
    if (provider === 'sau') {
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
            error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs cli risk control triggered'),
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
          error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs cli publish failed'),
        };
      }

      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const noteId = typeof obj?.noteId === 'string'
        ? obj.noteId
        : (typeof obj?.note_id === 'string' ? obj.note_id : (typeof obj?.id === 'string' ? obj.id : undefined));
      const url = typeof obj?.url === 'string'
        ? obj.url
        : (typeof obj?.noteUrl === 'string' ? obj.noteUrl : undefined);
      const rawStatus = typeof obj?.status === 'string' ? obj.status.toUpperCase() : '';
      const status: 'PUBLISHED' | 'UNDER_REVIEW' = rawStatus === 'UNDER_REVIEW' || rawStatus === 'REVIEWING'
        ? 'UNDER_REVIEW'
        : 'PUBLISHED';

      return {
        ok: true,
        provider,
        stage: 'COMPLETED',
        submitted: true,
        exitCode: outcome.exitCode,
        rawStdout: safeStdout,
        rawStderr: safeStderr,
        data: {
          ...(noteId ? { noteId } : {}),
          ...(url ? { url } : {}),
          status,
        },
      };
    });
  }

  async searchNotes(keyword: string, limit = 10): Promise<XhsCliResult<{ feeds: unknown[] }>> {
    const provider = this.opsProvider;
    const kw = keyword.trim();
    if (!kw) {
      return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: 'keyword is required' };
    }
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit) || 10));
    const args = provider === 'sau'
      ? ['xiaohongshu', 'search', kw, '--limit', String(safeLimit)]
      : ['search', kw, '-n', String(safeLimit), '-o', 'json'];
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
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs search_notes failed'),
      };
    }
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    const feeds = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(obj?.feeds) ? obj.feeds : (Array.isArray(obj?.items) ? obj.items : (Array.isArray(obj?.notes) ? obj.notes : [])));
    return {
      ok: true,
      provider,
      stage: 'COMPLETED',
      submitted: false,
      exitCode: outcome.exitCode,
      rawStdout: safeStdout,
      rawStderr: safeStderr,
      data: { feeds },
    };
  }

  async getNoteDetail(noteId: string, xsecToken?: string): Promise<XhsCliResult<Record<string, unknown>>> {
    const provider = this.opsProvider;
    const id = noteId.trim();
    if (!id) {
      return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: 'noteId is required' };
    }
    const args = provider === 'sau'
      ? ['xiaohongshu', 'detail', id]
      : ['read', id, ...(xsecToken ? ['--xsec-token', xsecToken] : []), '-o', 'json'];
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
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs get_note_detail failed'),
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

  async fetchComments(noteId: string, limit = 20): Promise<XhsCliResult<{ comments: unknown[] }>> {
    const provider = this.opsProvider;
    const id = noteId.trim();
    if (!id) {
      return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: 'noteId is required' };
    }
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 20));
    const args = provider === 'sau'
      ? ['xiaohongshu', 'comments', id, '--limit', String(safeLimit)]
      : ['comments', id, '-n', String(safeLimit), '-o', 'json'];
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
        error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs fetch_comments failed'),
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
    noteId: string;
    commentId: string;
    text: string;
    account?: string;
  }): Promise<XhsCliResult<{ replyId?: string }>> {
    const provider = this.opsProvider;
    const account = (input.account ?? this.defaultAccount).trim();
    const args = provider === 'sau'
      ? ['reply-comment', '--platform', 'xiaohongshu', '--note-id', input.noteId, '--comment-id', input.commentId, '--text', input.text, ...(account ? ['--account', account] : []), '--json']
      : ['comments', 'reply', '--note-id', input.noteId, '--comment-id', input.commentId, '--text', input.text, ...(account ? ['--account', account] : []), '-o', 'json'];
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
            error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs reply_comment risk control triggered'),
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
          error: redactCliSecrets(outcome.errorMessage || safeStderr || safeStdout || 'xhs reply_comment failed'),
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

  /**
   * Read-only lookup of live Xiaohongshu Creator Center topic view counts (`search/topic`)
   * using the existing authenticated `sau` session cookie. Never clicks Publish or Save Draft.
   */
  async queryTopicVolumes(
    keywords: readonly string[],
    opts?: { account?: string; sampleImagePath?: string; timeoutMs?: number },
  ): Promise<XhsCliResult<{ results: XhsHashtagProbeKeywordResult[] }>> {
    const provider: XhsCliProvider = 'sau';
    const cleaned = [...new Set(keywords.map((k) => k.trim().replace(/^#+/, '')).filter(Boolean))].slice(0, MAX_XHS_PROBE_KEYWORDS);
    if (cleaned.length === 0) {
      return { ok: true, provider, stage: 'COMPLETED', submitted: false, data: { results: [] } };
    }

    const sauBin = this.binaries.sau;
    const sauBinDir = dirname(sauBin);
    const pythonBin = join(sauBinDir, 'python');
    const sauRoot = dirname(dirname(sauBinDir));
    const acc = (opts?.account ?? this.defaultAccount).trim() || 'xhs_coffee';
    const cookiePath = join(sauRoot, 'cookies', `xiaohongshu_${acc}.json`);
    const probeScript = fileURLToPath(new URL('./xhs-hashtag-probe.py', import.meta.url));

    const usingCustomExec = this.execFn !== defaultExecFile;
    if (!usingCustomExec) {
      if (!existsSync(pythonBin)) {
        return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: `sau venv python not found: ${pythonBin}` };
      }
      if (!existsSync(cookiePath)) {
        return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: `xiaohongshu cookie not found for account "${acc}"` };
      }
      if (!existsSync(probeScript)) {
        return { ok: false, provider, stage: 'PRE_SUBMIT', submitted: false, error: `xhs hashtag probe script missing: ${probeScript}` };
      }
    }

    let tempImagePath: string | null = null;
    let imagePath = opts?.sampleImagePath && existsSync(opts.sampleImagePath) ? opts.sampleImagePath : '';
    if (!imagePath) {
      tempImagePath = join(tmpdir(), `solis-xhs-hashtag-probe-${process.pid}-${Date.now()}.png`);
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
        const safeStdout = truncateXhsCliOutput(redactCliSecrets(outcome.stdout));
        const safeStderr = truncateXhsCliOutput(redactCliSecrets(outcome.stderr));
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
              || 'xiaohongshu topic volume probe failed',
            ),
          };
        }
        const results: XhsHashtagProbeKeywordResult[] = [];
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
