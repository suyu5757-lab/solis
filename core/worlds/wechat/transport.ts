/**
 * WeChat replica transport. Read queries use the read-only MCP server; authenticated SourceV3
 * writes use the official CLI with account/recipient preflight. Legacy sends use their MCP server.
 * A submitted request retains its original ID and is reconciled without resending.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash, createDecipheriv } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ALLOWED_WECHAT_REPLICA_BUNDLE_ID, isAllowedWeChatReplicaBundle } from '../../action-gate.ts';
import { McpStdioClient, type McpToolCallResult } from '../../anime-studio/stdio-client.ts';

const execFileAsync = promisify(execFile);

export interface WeChatTransportStatus {
  installed: boolean;
  cliPath: string | null;
  readMcpPath: string | null;
  sendMcpPath: string | null;
  replicaBundleId: string;
  managedAccountId: string | null;
  doctorSummary: string;
  doctorRaw?: Record<string, unknown> | null;
  queryReady?: boolean;
  submissionReady?: boolean;
  deliveryVerified?: boolean;
  sendBackend?: 'mcp' | 'cli';
  permissionRequired?: boolean;
}

export interface WeChatSendResult {
  text: string;
  isError: boolean;
  requestId?: string;
  ambiguous: boolean;
  structured?: unknown;
}

export function isWeChatSubmissionAccepted(result: WeChatSendResult): boolean {
  if (result.isError || !result.structured || typeof result.structured !== 'object') return false;
  const parsed = result.structured as Record<string, unknown>;
  const receipt = parsed.receipt && typeof parsed.receipt === 'object' && !Array.isArray(parsed.receipt)
    ? parsed.receipt as Record<string, unknown>
    : parsed.diagnostic && typeof parsed.diagnostic === 'object' && !Array.isArray(parsed.diagnostic)
      ? parsed.diagnostic as Record<string, unknown>
      : parsed;
  const status = String(receipt.status ?? receipt.submission_state ?? receipt.state ?? '').toLowerCase();
  const submittedUnconfirmed = receipt.submitted === true && status === 'submitted_unconfirmed' && receipt.reason == null;
  if (submittedUnconfirmed) return true;
  return receipt.submitted === true && parsed.ok !== false
    && ['', 'submitted', 'submitted_unconfirmed', 'sent', 'delivered', 'verified', 'ok', 'success'].includes(status);
}

export function sanitizeWeChatMediaError(error: unknown): { exitCode: string | number | null; summary: string } {
  const detail = error as { code?: unknown; stderr?: unknown; message?: unknown } | null;
  const raw = String(detail?.stderr || detail?.message || 'Media unavailable');
  return {
    exitCode: typeof detail?.code === 'number' || typeof detail?.code === 'string' ? detail.code : null,
    summary: raw.replace(/<msg\b[\s\S]*<\/msg>/gi, '[message]')
      .replace(/(?:https?:\/\/|\/Users\/|\/private\/|\/tmp\/)[^\s<>"']+/gi, '[location]')
      .replace(/((?:aes[_-]?key|token|authorization|password|secret|cdnurl|encrypturl)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
      .replace(/\bBearer\s+[a-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
      .replace(/\b[a-f0-9]{32,}\b/gi, '[digest]').replace(/\s+/g, ' ').slice(0, 160),
  };
}

export interface WeChatSendOptions {
  bundleId?: string;
  requestId?: string;
  expectedAccount?: string;
  imagePath?: string;
  filePath?: string;
  mentions?: string[];
  backend?: 'mcp' | 'cli';
}

export interface WeChatTranscribeResult {
  ok: boolean;
  transcript: string;
  rawText: string;
  missingDeps?: boolean;
  failureReason?: 'dependencies' | 'audio-unavailable' | 'key-capture-unavailable' | 'transport';
}

export interface WeChatVoiceSynthesizeResult {
  ok: boolean;
  audioPath?: string;
  format?: 'mp3' | 'wav';
  error?: string;
}

export interface WeChatTransport {
  getStatus(): Promise<WeChatTransportStatus>;
  listSessions(limit?: number): Promise<McpToolCallResult>;
  listContacts(query?: string, limit?: number): Promise<McpToolCallResult>;
  getHistory(chatId: string, limit?: number, includeImages?: boolean): Promise<McpToolCallResult>;
  searchMessages(query: string, chatId?: string, limit?: number, includeImages?: boolean): Promise<McpToolCallResult>;
  getImage(params: {
    mediaKind?: 'image' | 'emoji';
    chatId: string;
    serverId?: string;
    localId?: string;
    md5?: string;
    imageRef?: string;
    emojiCdnUrl?: string;
    emojiEncryptUrl?: string;
    emojiAesKey?: string;
  }): Promise<McpToolCallResult>;
  transcribeAudio(serverId: string, language?: string): Promise<WeChatTranscribeResult>;
  /** CAPABILITY-GAP: retained for future native SILK voice bubble support; outbound voice tool is disabled by policy. */
  synthesizeVoice(text: string, options?: { ttsBaseUrl?: string; voice?: string; model?: string }): Promise<WeChatVoiceSynthesizeResult>;
  sendMessage(
    chatId: string,
    text: string,
    options?: WeChatSendOptions,
  ): Promise<WeChatSendResult>;
  close(): Promise<void>;
}

function detectSupportedImageMime(bytes: Buffer): string | null {
  if (bytes.length < 12) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

const MAX_STICKER_BYTES = 10 * 1024 * 1024;
const ALLOWED_STICKER_CDN_HOST_RE = /(?:^|\.)(?:tc\.qq\.com|qpic\.cn|weixin\.qq\.com)$/i;

/** Validates that a sticker CDN URL points exclusively to official WeChat emoticon CDN domains (anti-SSRF). */
export function isAllowedWeChatStickerCdnUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || /^[\d.]+$/.test(host) || host.includes(':')) return null;
    if (!ALLOWED_STICKER_CDN_HOST_RE.test(host)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function fetchAllowlistedCdnBytes(
  rawUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Buffer | null> {
  let current = isAllowedWeChatStickerCdnUrl(rawUrl);
  if (!current) return null;
  for (let hop = 0; hop < 3; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'MicroMessenger Client' },
        signal: controller.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location) return null;
        current = isAllowedWeChatStickerCdnUrl(new URL(location, current).toString());
        if (!current) return null;
        continue;
      }
      if (!resp.ok) return null;
      const declaredLen = Number(resp.headers.get('content-length') ?? 0);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_STICKER_BYTES + 1024) return null;
      const arr = Buffer.from(await resp.arrayBuffer());
      if (arr.length === 0 || arr.length > MAX_STICKER_BYTES + 1024) return null;
      return arr;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * Fetches and decrypts a type=47 custom sticker from official WeChat CDN URLs carried in its XML.
 * Prefers end-to-end encrypted `encrypturl` + `aeskey` (AES-128-CBC, IV=key), then `cdnurl`,
 * and strictly enforces message MD5 + supported image magic header verification.
 */
export async function fetchWeChatStickerFromCdn(params: {
  md5: string;
  encryptUrl?: string;
  aesKey?: string;
  cdnUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<McpToolCallResult> {
  if (!/^[a-f0-9]{32}$/i.test(params.md5)) {
    return { isError: true, text: 'Sticker CDN fetch requires a valid message MD5' };
  }
  const expectedMd5 = params.md5.toLowerCase();
  const timeoutMs = Math.max(1_000, Math.min(20_000, params.timeoutMs ?? 10_000));
  const fetchImpl = params.fetchImpl ?? fetch;

  const verifyPlain = (bytes: Buffer): McpToolCallResult | null => {
    if (bytes.length === 0 || bytes.length > MAX_STICKER_BYTES) return null;
    if (createHash('md5').update(bytes).digest('hex') !== expectedMd5) return null;
    const mime = detectSupportedImageMime(bytes);
    if (!mime) return null;
    return {
      isError: false,
      text: JSON.stringify({ content: [{ type: 'image', mimeType: mime, data: bytes.toString('base64') }] }),
    };
  };

  // 1. Prefer AES-128-CBC encrypted sticker payload (`encrypturl` + `aeskey`)
  if (params.encryptUrl && params.aesKey && /^[a-f0-9]{32}$/i.test(params.aesKey.trim())) {
    const cipherBytes = await fetchAllowlistedCdnBytes(params.encryptUrl, timeoutMs, fetchImpl);
    if (cipherBytes && cipherBytes.length >= 16 && cipherBytes.length % 16 === 0) {
      try {
        const keyBuf = Buffer.from(params.aesKey.trim(), 'hex');
        const decipher = createDecipheriv('aes-128-cbc', keyBuf, keyBuf);
        const plain = Buffer.concat([decipher.update(cipherBytes), decipher.final()]);
        const verified = verifyPlain(plain);
        if (verified) return verified;
      } catch {
        // Fall through to cdnUrl if decryption fails
      }
    }
  }

  // 2. Fallback to direct `cdnurl` strictly verified against message MD5 and image header
  if (params.cdnUrl) {
    const rawBytes = await fetchAllowlistedCdnBytes(params.cdnUrl, timeoutMs, fetchImpl);
    if (rawBytes) {
      const verified = verifyPlain(rawBytes);
      if (verified) return verified;
    }
  }

  return {
    isError: true,
    text: 'Sticker Emoticon cache has no decoded image and CDN decryption/MD5 verification did not yield a valid image; image snapshot download was not attempted',
  };
}

/** Reads only digest-bound sticker assets in one replica account's Emoticon directories. */
export function readWeChatStickerCache(accountRoot: string, md5: string): McpToolCallResult {
  if (!/^[a-f0-9]{32}$/i.test(md5)) return { isError: true, text: 'Sticker requires a valid message MD5' };
  md5 = md5.toLowerCase();
  if (!existsSync(accountRoot)) return { isError: true, text: 'Sticker account cache unavailable' };
  const root = realpathSync(accountRoot);
  const bases = [join(root, 'business', 'emoticon', 'Persist', md5.slice(0, 2))];
  const cache = join(root, 'cache');
  if (existsSync(cache) && realpathSync(cache).startsWith(root + '/')) {
    for (const month of readdirSync(cache).filter(name => /^\d{4}-\d{2}$/.test(name)).sort().reverse().slice(0, 24)) {
      bases.push(join(cache, month, 'Emoticon', md5.slice(0, 2)));
    }
  }
  for (const base of bases) {
    for (const suffix of ['', '.gif', '.png', '.webp', '.jpg', '.pic']) {
      const file = join(base, md5 + suffix);
      if (!existsSync(file)) continue;
      const canonical = realpathSync(file);
      if (!canonical.startsWith(root + '/') || !statSync(canonical).isFile()) continue;
      const size = statSync(canonical).size;
      if (size === 0 || size > MAX_STICKER_BYTES) continue;
      const bytes = readFileSync(canonical);
      if (createHash('md5').update(bytes).digest('hex') !== md5) continue;
      const mime = detectSupportedImageMime(bytes);
      if (mime) return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: mime, data: bytes.toString('base64') }] }) };
    }
  }
  return { isError: true, text: 'Sticker Emoticon cache has no decoded image matching the message MD5; image snapshot download was not attempted' };
}

export interface WeChatUseTransportConfig {
  cliCommand: string;
  readMcpCommand: string;
  sendMcpCommand: string;
  replicaBundleId: string;
  timeoutMs: number;
  ttsBaseUrl?: string;
  ttsVoice?: string;
  ttsModel?: string;
  voiceOutputDir?: string;
}

function candidateBinPaths(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  if (trimmed.includes('/')) return [trimmed];
  const home = process.env.HOME || homedir();
  return [
    join(home, '.local', 'bin', trimmed),
    join('/opt/homebrew/bin', trimmed),
    join('/usr/local/bin', trimmed),
  ];
}

export function resolveExecutable(command: string): string | null {
  for (const candidate of candidateBinPaths(command)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function bundleDirSlug(bundleId: string): string {
  return bundleId.trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
}

function readManagedWeChatMeta(fallbackBundleId?: string): { bundleId?: string; accountId?: string } {
  const homes = [...new Set([process.env.HOME || homedir()])];
  let bundleId: string | undefined;
  let accountId: string | undefined;

  for (const base of homes) {
    const file = join(base, '.wx-rs', 'managed-wechat.json');
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (!bundleId) {
        bundleId = typeof parsed.bundle_id === 'string'
          ? parsed.bundle_id
          : typeof parsed.bundleId === 'string' ? parsed.bundleId : undefined;
      }
      if (!accountId) {
        accountId = typeof parsed.account_wxid === 'string'
          ? parsed.account_wxid
          : typeof parsed.account_id === 'string'
            ? parsed.account_id
            : typeof parsed.accountId === 'string'
              ? parsed.accountId
              : typeof parsed.wxid === 'string' ? parsed.wxid : undefined;
      }
    } catch {
      /* ignore malformed metadata */
    }
  }

  const effectiveBundle = bundleId || fallbackBundleId || ALLOWED_WECHAT_REPLICA_BUNDLE_ID;
  if (!accountId && effectiveBundle) {
    const slug = bundleDirSlug(effectiveBundle);
    for (const base of homes) {
      const cfgFile = join(base, '.wx-rs', slug, 'config.json');
      if (!existsSync(cfgFile)) continue;
      try {
        const parsed = JSON.parse(readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
        accountId = typeof parsed.account_wxid === 'string'
          ? parsed.account_wxid
          : typeof parsed.account_id === 'string'
            ? parsed.account_id
            : typeof parsed.wxid === 'string' ? parsed.wxid : undefined;
        if (accountId) break;
      } catch {
        /* ignore malformed per-bundle config */
      }
    }
  }

  return { ...(bundleId ? { bundleId } : {}), ...(accountId ? { accountId } : {}) };
}

function tryParseJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to extracting JSON payload when wechat-use prints leading warning/profile lines
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function matchesWeChatAccountCache(cacheId: string, accountId: string): boolean {
  return cacheId === accountId || cacheId.startsWith(`${accountId}_`) && /^[0-9a-f]{4}$/i.test(cacheId.slice(accountId.length + 1));
}

export function wechatDoctorReadiness(report: Record<string, unknown>): {
  queryReady: boolean; submissionReady: boolean; deliveryVerified: boolean;
  sendBackend: 'mcp' | 'cli'; permissionRequired: boolean;
} {
  const checks = Array.isArray(report.checks) ? report.checks as Array<Record<string, unknown>> : [];
  const access = checks.find(check => check.name === 'daemon_accessibility');
  const native = access?.ok === true && String(access.detail ?? '').includes('authenticated SourceV3');
  return {
    queryReady: report.query_ready === true,
    submissionReady: native ? report.submission_ready === true : report.send_ready === true,
    deliveryVerified: report.send_ready === true,
    sendBackend: native ? 'cli' : 'mcp',
    permissionRequired: !native && access?.ok === false,
  };
}

export function parseWeChatSendResult(res: McpToolCallResult, requestId: string): WeChatSendResult {
  const parsed = res.structured && typeof res.structured === 'object' && !Array.isArray(res.structured)
    ? res.structured as Record<string, unknown> : tryParseJson(res.text);
  const receipt = parsed?.receipt && typeof parsed.receipt === 'object' && !Array.isArray(parsed.receipt)
    ? parsed.receipt as Record<string, unknown>
    : parsed?.diagnostic && typeof parsed.diagnostic === 'object' && !Array.isArray(parsed.diagnostic)
      ? parsed.diagnostic as Record<string, unknown>
      : parsed;
  const status = String(receipt?.status ?? receipt?.state ?? receipt?.submission_state ?? receipt?.receipt_state ?? '').toLowerCase();
  const rejected = receipt?.submitted === false || ['failed', 'error', 'rejected', 'cancelled'].includes(status);
  const submittedUnconfirmed = !rejected && receipt?.submitted === true && status === 'submitted_unconfirmed' && receipt?.reason == null;
  const acknowledged = (['delivered', 'verified', 'sent', 'ok', 'success'].includes(status) || receipt?.delivered === true || receipt?.verified === true || receipt?.delivered_verified === true)
    && receipt?.delivery_verified !== false && receipt?.delivered_verified !== false;
  const verified = receipt?.verified === true || receipt?.delivered_verified === true || receipt?.delivered === true;
  const ambiguous = !rejected && (!acknowledged || !verified && (status.includes('unknown') || status.includes('unconfirmed')
    || /submitted_unconfirmed|status_unknown/i.test(res.text)));
  return { text: res.text, isError: submittedUnconfirmed ? false : (res.isError || parsed?.ok === false || rejected), ambiguous,
    requestId: typeof parsed?.request_id === 'string' ? parsed.request_id : requestId,
    ...(parsed ? { structured: parsed } : {}) };
}

export class WeChatUseStdioTransport implements WeChatTransport {
  private readonly readClient: McpStdioClient;
  private readonly sendClient: McpStdioClient;
  private readToolsCache: string[] | null = null;
  private sendToolsCache: string[] | null = null;
  private statusCache: { key: string; value: WeChatTransportStatus; expiresAt: number } | null = null;
  /** Short-lived preflight verification cache keyed by `(bundleId, expectedAccount, chatId)` so multi-bubble turns skip redundant `--dry-run` CLI spawns. */
  private readonly cliPreflightCache = new Map<string, number>();
  /**
   * Priority mutex serializing wechat-use CLI commands that attach LLDB / talk to wechatd on the
   * single WeChat PID. High-priority outbound sends & status probes preempt queued image decrypts.
   */
  private cliBusy = false;
  private readonly cliHighQueue: Array<() => void> = [];
  private readonly cliNormalQueue: Array<() => void> = [];

  private readonly getConfig: () => WeChatUseTransportConfig;

  private withCliLock<T>(fn: () => Promise<T>, priority: 'high' | 'normal' = 'normal', settleMs = 0): Promise<T> {
    const acquire = (): Promise<void> => {
      if (!this.cliBusy) {
        this.cliBusy = true;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const queue = priority === 'high' ? this.cliHighQueue : this.cliNormalQueue;
        queue.push(resolve);
      });
    };
    const release = (): void => {
      const next = this.cliHighQueue.shift() ?? this.cliNormalQueue.shift();
      if (next) next();
      else this.cliBusy = false;
    };
    return acquire().then(() => fn()).finally(async () => {
      // wechatd needs time to resume the target after a send detaches LLDB.
      if (settleMs) await new Promise(resolve => setTimeout(resolve, settleMs));
      release();
    });
  }

  constructor(getConfig: () => WeChatUseTransportConfig,
    private readonly warn?: (message: string, fields: Record<string, unknown>) => void) {
    this.getConfig = getConfig;
    this.readClient = new McpStdioClient(() => {
      const cfg = this.getConfig();
      const command = resolveExecutable(cfg.readMcpCommand) ?? cfg.readMcpCommand;
      return {
        command,
        args: [],
        env: this.buildEnv(cfg),
        timeoutMs: cfg.timeoutMs,
      };
    });
    this.sendClient = new McpStdioClient(() => {
      const cfg = this.getConfig();
      const command = resolveExecutable(cfg.sendMcpCommand) ?? cfg.sendMcpCommand;
      return {
        command,
        args: ['--allow-send'],
        env: this.buildEnv(cfg),
        timeoutMs: cfg.timeoutMs,
      };
    });
  }

  private buildEnv(cfg: WeChatUseTransportConfig): Record<string, string> {
    const extraBins = [
      join(homedir(), '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ];
    const currentPath = (process.env.PATH ?? '').split(':').filter(Boolean);
    const mergedPath = [...new Set([...extraBins, ...currentPath])].join(':');
    const env: Record<string, string> = {
      PATH: mergedPath,
      HOME: process.env.HOME || homedir(),
    };
    if (cfg.replicaBundleId && isAllowedWeChatReplicaBundle(cfg.replicaBundleId)) {
      env.WECHAT_BUNDLE_ID = cfg.replicaBundleId;
    }
    return env;
  }

  private async pickTool(client: McpStdioClient, kind: 'read' | 'send', candidates: readonly string[]): Promise<string> {
    let tools = kind === 'read' ? this.readToolsCache : this.sendToolsCache;
    if (!tools) {
      try {
        tools = await client.listTools(15_000);
        if (kind === 'read') this.readToolsCache = tools;
        else this.sendToolsCache = tools;
      } catch {
        tools = [];
      }
    }
    for (const name of candidates) {
      if (tools.includes(name)) return name;
    }
    return candidates[0]!;
  }

  async getStatus(): Promise<WeChatTransportStatus> {
    const cfg = this.getConfig();
    const cliPath = resolveExecutable(cfg.cliCommand);
    const readMcpPath = resolveExecutable(cfg.readMcpCommand);
    const sendMcpPath = resolveExecutable(cfg.sendMcpCommand);
    const managed = readManagedWeChatMeta(cfg.replicaBundleId);
    const replicaBundleId = (managed.bundleId && isAllowedWeChatReplicaBundle(managed.bundleId))
      ? managed.bundleId
      : (cfg.replicaBundleId || ALLOWED_WECHAT_REPLICA_BUNDLE_ID);
    let managedAccountId = managed.accountId ?? null;

    if (!cliPath) {
      this.statusCache = null;
      return {
        installed: false,
        cliPath,
        readMcpPath,
        sendMcpPath,
        replicaBundleId,
        managedAccountId,
        doctorSummary: '未检测到 wechat-use CLI，请在终端安装并运行 `wechat auth activate <激活码>` 与 `wechat-use setup`。',
      };
    }

    const cacheKey = `${cliPath}::${replicaBundleId}::${managedAccountId ?? ''}`;
    if (this.statusCache && this.statusCache.key === cacheKey && Date.now() < this.statusCache.expiresAt) {
      return this.statusCache.value;
    }

    return this.withCliLock(async () => {
      if (this.statusCache && this.statusCache.key === cacheKey && Date.now() < this.statusCache.expiresAt) {
        return this.statusCache.value;
      }

      const probeOnce = async (): Promise<WeChatTransportStatus> => {
        let resolvedAccountId = managedAccountId;
        try {
          const { stdout, stderr } = await execFileAsync(cliPath, ['doctor', '--bundle-id', replicaBundleId, '--json'], {
            timeout: Math.min(cfg.timeoutMs, 15_000),
            env: { ...process.env, ...this.buildEnv(cfg), WECHAT_USE_NO_UPDATE_CHECK: '1' },
          });
          const rawText = stdout.trim() || stderr.trim();
          const parsed = tryParseJson(rawText);
          const readiness = parsed ? wechatDoctorReadiness(parsed) : undefined;
          if (readiness?.sendBackend === 'cli') {
            try {
              const probe = await execFileAsync(cliPath, ['--bundle-id', replicaBundleId, 'send', '--wxid', 'filehelper',
                '--text', 'Coopanion account diagnostic', '--dry-run', '--json'], {
                timeout: Math.min(cfg.timeoutMs, 15_000), env: { ...process.env, ...this.buildEnv(cfg), WECHAT_USE_NO_UPDATE_CHECK: '1' },
              });
              const identity = tryParseJson(probe.stdout.trim());
              const canonical = typeof identity?.expected_account === 'string' ? identity.expected_account.trim() : '';
              resolvedAccountId = identity?.ok === true && identity.dry_run === true && identity.resolved_wxid === 'filehelper'
                && canonical && resolvedAccountId && matchesWeChatAccountCache(resolvedAccountId, canonical) ? canonical : null;
            } catch { resolvedAccountId = null; }
          }
          return {
            installed: true,
            cliPath,
            readMcpPath,
            sendMcpPath,
            replicaBundleId,
            managedAccountId: resolvedAccountId,
            ...(readiness ?? { submissionReady: false }),
            doctorSummary: parsed ? `query_ready=${parsed.query_ready === true}, submission_ready=${parsed.submission_ready === true}, delivery_verified=${parsed.send_ready === true}` : (rawText.slice(0, 400) || 'wechat-use doctor 已执行。'),
            doctorRaw: parsed,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            installed: true,
            cliPath,
            readMcpPath,
            sendMcpPath,
            replicaBundleId,
            managedAccountId: resolvedAccountId,
            submissionReady: false,
            doctorSummary: `wechat-use doctor 调用失败：${msg.slice(0, 240)}`,
          };
        }
      };

      let status = await probeOnce();
      if (!status.managedAccountId || status.submissionReady === false) {
        // Retry once after a brief settle pause in case wechatd/WeChat just finished an LLDB detach or profile refresh
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        status = await probeOnce();
      }
      if (status.managedAccountId && status.submissionReady !== false && !status.permissionRequired) {
        this.statusCache = { key: cacheKey, value: status, expiresAt: Date.now() + 5 * 60_000 };
      } else {
        this.statusCache = null;
      }
      return status;
    }, 'high');
  }

  async listSessions(limit = 20): Promise<McpToolCallResult> {
    const tool = await this.pickTool(this.readClient, 'read', [
      'wechat_list_sessions',
      'wechat_sessions',
      'list_sessions',
    ]);
    return this.readClient.callTool(tool, { limit });
  }

  async listContacts(query = '', limit = 30): Promise<McpToolCallResult> {
    const tool = await this.pickTool(this.readClient, 'read', [
      'wechat_list_contacts',
      'wechat_contacts',
      'list_contacts',
    ]);
    const args: Record<string, unknown> = { limit };
    if (query.trim()) args.query = query.trim();
    return this.readClient.callTool(tool, args);
  }

  async getHistory(chatId: string, limit = 20, includeImages = false): Promise<McpToolCallResult> {
    const tool = await this.pickTool(this.readClient, 'read', [
      'wechat_get_history',
      'wechat_history',
      'get_history',
    ]);
    return this.readClient.callTool(tool, {
      chat: chatId,
      limit,
      include_images: includeImages,
    });
  }

  async searchMessages(query: string, chatId = '', limit = 20, includeImages = false): Promise<McpToolCallResult> {
    const tool = await this.pickTool(this.readClient, 'read', [
      'wechat_search_messages',
      'wechat_search',
      'search_messages',
    ]);
    const args: Record<string, unknown> = {
      keyword: query,
      limit,
      include_images: includeImages,
    };
    if (chatId.trim()) {
      args.chat = chatId.trim();
    }
    return this.readClient.callTool(tool, args);
  }

  async getImage(params: {
    mediaKind?: 'image' | 'emoji';
    chatId: string;
    serverId?: string;
    localId?: string;
    md5?: string;
    imageRef?: string;
    emojiCdnUrl?: string;
    emojiEncryptUrl?: string;
    emojiAesKey?: string;
  }): Promise<McpToolCallResult> {
    // 1. Prefer official `wechat-use image get <localId>` CLI when localId is known (supports cache + native CDN decrypt)
    const cfg = this.getConfig();
    if (params.mediaKind === 'emoji') {
      const managed = readManagedWeChatMeta(cfg.replicaBundleId);
      if (!isAllowedWeChatReplicaBundle(cfg.replicaBundleId) || managed.bundleId && managed.bundleId !== cfg.replicaBundleId
        || !managed.accountId || !/^[a-zA-Z0-9_]+$/.test(managed.accountId)) {
        return { isError: true, text: 'Sticker replica account is unavailable or mismatched' };
      }
      const localCached = readWeChatStickerCache(join(homedir(), 'Library', 'Containers', cfg.replicaBundleId, 'Data', 'Documents',
        'xwechat_files', managed.accountId), params.md5 ?? '');
      if (!localCached.isError) return localCached;
      if (params.emojiEncryptUrl || params.emojiCdnUrl) {
        return fetchWeChatStickerFromCdn({
          md5: params.md5 ?? '',
          ...(params.emojiEncryptUrl ? { encryptUrl: params.emojiEncryptUrl } : {}),
          ...(params.emojiAesKey ? { aesKey: params.emojiAesKey } : {}),
          ...(params.emojiCdnUrl ? { cdnUrl: params.emojiCdnUrl } : {}),
          timeoutMs: Math.min(cfg.timeoutMs, 12_000),
        });
      }
      return localCached;
    }
    const cliPath = resolveExecutable(cfg.cliCommand);
    const localId = params.localId !== undefined ? String(params.localId).trim() : '';
    const bundleId = cfg.replicaBundleId || ALLOWED_WECHAT_REPLICA_BUNDLE_ID;
    if (cliPath && localId && /^\d+$/.test(localId) && params.chatId.trim()) {
      const cliArgs = [
        '--bundle-id', bundleId,
        'image', 'get', localId,
        '--chat', params.chatId.trim(),
        ...(params.serverId && /^\d+$/.test(params.serverId.trim()) ? ['--server-id', params.serverId.trim()] : []),
        '--json',
      ];
      const busyRetryDelays = [1_200, 2_200, 3_500];
      for (let attempt = 0; attempt <= busyRetryDelays.length; attempt += 1) {
        try {
          const { stdout } = await this.withCliLock(() => execFileAsync(cliPath, cliArgs, {
            timeout: Math.max(cfg.timeoutMs, 25_000),
            env: { ...process.env, ...this.buildEnv(cfg), WECHAT_USE_NO_UPDATE_CHECK: '1' },
          }));
          const parsed = tryParseJson(stdout.trim());
          const absPath = typeof parsed?.absolutePath === 'string' ? parsed.absolutePath.trim() : '';
          const mime = typeof parsed?.mime === 'string' && parsed.mime.startsWith('image/')
            ? parsed.mime
            : (absPath.endsWith('.jpg') || absPath.endsWith('.jpeg') ? 'image/jpeg'
              : absPath.endsWith('.gif') ? 'image/gif'
              : absPath.endsWith('.webp') ? 'image/webp'
              : 'image/png');
          if (absPath && existsSync(absPath)) {
            const bytes = readFileSync(absPath);
            if (bytes.length > 0 && bytes.length <= 10 * 1024 * 1024) {
              return {
                isError: false,
                text: JSON.stringify({
                  content: [{ type: 'image', mimeType: mime, data: bytes.toString('base64') }],
                }),
              };
            }
          }
          this.warn?.('WeChat CLI image unavailable', { localId, serverId: params.serverId, exitCode: 0, summary: 'CLI returned no usable image bytes' });
          break;
        } catch (error) {
          const diag = sanitizeWeChatMediaError(error);
          const isTransientBusy = /snapshot native operation busy|capture_busy|temporarily busy/i.test(diag.summary);
          if (isTransientBusy && attempt < busyRetryDelays.length) {
            await new Promise((resolve) => setTimeout(resolve, busyRetryDelays[attempt]!));
            continue;
          }
          this.warn?.('WeChat CLI image failed', { localId, serverId: params.serverId, ...diag });
          break;
        }
      }
    }

    // 2. Fallback to wechat-mcp `wechat_get_image`
    const tool = await this.pickTool(this.readClient, 'read', ['wechat_get_image', 'get_image']);
    const args: Record<string, unknown> = {};
    if (params.imageRef) {
      args.imageRef = params.imageRef;
    } else {
      args.chatId = params.chatId;
      if (params.serverId) args.serverId = params.serverId;
      if (localId) args.localId = localId;
      if (params.md5) args.md5 = params.md5;
    }
    return this.readClient.callTool(tool, args);
  }

  async transcribeAudio(serverId: string, language = 'zh'): Promise<WeChatTranscribeResult> {
    const cfg = this.getConfig();
    const cliPath = resolveExecutable(cfg.cliCommand);
    if (!cliPath) {
      return { ok: false, transcript: '', rawText: 'wechat-use CLI not installed', missingDeps: true };
    }
    const bundleId = cfg.replicaBundleId || ALLOWED_WECHAT_REPLICA_BUNDLE_ID;
    try {
      const { stdout, stderr } = await execFileAsync(
        cliPath,
        [
          'audio', 'transcribe', serverId.trim(),
          '--bundle-id', bundleId,
          '--language', language || 'zh',
          '--include-transcript',
          '--json',
        ],
        {
          timeout: Math.max(cfg.timeoutMs, 60_000),
          env: { ...process.env, ...this.buildEnv(cfg) },
        },
      );
      const rawText = stdout.trim() || stderr.trim();
      const parsed = tryParseJson(rawText);
      const transcript = typeof parsed?.transcript === 'string'
        ? parsed.transcript.trim()
        : typeof parsed?.text === 'string'
          ? parsed.text.trim()
          : rawText;
      return { ok: Boolean(transcript), transcript, rawText };
    } catch (err) {
      const failure = err as Error & { stdout?: string; stderr?: string };
      const parsed = tryParseJson(failure.stdout?.trim() ?? '');
      const detail = typeof parsed?.error === 'string' ? parsed.error
        : typeof parsed?.reason === 'string' ? parsed.reason : failure.message;
      const missingDeps = /NoDeps|audio setup|silk-decoder|whisper-cli.*not found/i.test(detail);
      const keyBoundary = /capture_boundary.{0,8}keys|keys_missing|key_capture_unavailable/i.test(detail);
      const unavailable = keyBoundary || /audio_unavailable|capture_refused/i.test(detail);
      return {
        ok: false, transcript: '', missingDeps,
        failureReason: missingDeps ? 'dependencies' : keyBoundary ? 'key-capture-unavailable' : unavailable ? 'audio-unavailable' : 'transport',
        rawText: missingDeps ? 'Audio transcription dependencies are unavailable; run wechat-use audio setup.'
          : unavailable ? 'audio_unavailable: validated voice snapshot is unavailable. Download/play this voice in the dedicated WeChat replica, then retry once. Do not repeatedly initialize or request private keys.'
          : detail.slice(0, 300),
      };
    }
  }

  async synthesizeVoice(
    text: string,
    options?: { ttsBaseUrl?: string; voice?: string; model?: string },
  ): Promise<WeChatVoiceSynthesizeResult> {
    const cfg = this.getConfig();
    const baseUrl = (options?.ttsBaseUrl || cfg.ttsBaseUrl || 'http://127.0.0.1:9882').replace(/\/+$/, '');
    const voice = (options?.voice || cfg.ttsVoice || 'n1t2').trim();
    const model = (options?.model || cfg.ttsModel || 'mlx-e12-8bit').trim();
    const outDir = cfg.voiceOutputDir ?? join(tmpdir(), 'coopanion-wechat-voice');
    mkdirSync(outDir, { recursive: true });
    const id = `xi_voice_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const wavPath = join(outDir, `${id}.wav`);
    const mp3Path = join(outDir, `${id}.mp3`);

    try {
      const resp = await fetch(`${baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, voice, input: text, response_format: 'wav' }),
        signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 45_000)),
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        return { ok: false, error: `E12 TTS HTTP ${resp.status}: ${body.slice(0, 180)}` };
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 128) {
        return { ok: false, error: 'E12 TTS returned empty audio buffer' };
      }
      writeFileSync(wavPath, buf);

      const ffmpegPath = resolveExecutable('ffmpeg');
      if (ffmpegPath) {
        try {
          await execFileAsync(ffmpegPath, ['-y', '-i', wavPath, '-vn', '-ar', '24000', '-ac', '1', '-b:a', '64k', mp3Path], {
            timeout: 15_000,
          });
          if (existsSync(mp3Path)) {
            unlinkSync(wavPath);
            return { ok: true, audioPath: mp3Path, format: 'mp3' };
          }
        } catch {
          /* fall back to wav */
        }
      }
      return { ok: true, audioPath: wavPath, format: 'wav' };
    } catch (err) {
      for (const file of [wavPath, mp3Path]) { try { unlinkSync(file); } catch {} }
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `E12 TTS synthesis failed: ${msg.slice(0, 220)}` };
    }
  }

  async sendMessage(
    chatId: string,
    text: string,
    options?: WeChatSendOptions,
  ): Promise<WeChatSendResult> {
    const cfg = this.getConfig();
    const bundleId = (options?.bundleId || cfg.replicaBundleId || ALLOWED_WECHAT_REPLICA_BUNDLE_ID).trim();
    if (!isAllowedWeChatReplicaBundle(bundleId)) {
      return {
        text: `[wechat] refused: bundleId=${bundleId} is not an isolated WeChat replica (main WeChat is permanently blocked).`,
        isError: true,
        ambiguous: false,
      };
    }

    const expectedAccount = (options?.expectedAccount || readManagedWeChatMeta(bundleId).accountId || '').trim();
    if (!expectedAccount) {
      return {
        text: '[wechat] refused: could not determine active account_wxid for the isolated WeChat replica; run `wechat-use init` or login first.',
        isError: true,
        ambiguous: false,
      };
    }

    const requestId = (options?.requestId || randomUUID()).trim();
    if (options?.backend === 'cli') {
      const cliRes = await this.withCliLock(() => this.sendViaCli(chatId, text, { ...options, bundleId, expectedAccount, requestId }), 'high', 500);
      if (cliRes.isError) this.statusCache = null;
      return cliRes;
    }
    const tool = await this.pickTool(this.sendClient, 'send', [
      'wechat_send',
      'wechat_send_message',
      'send_message',
    ]);
    const args: Record<string, unknown> = {
      wxid: chatId,
      request_id: requestId,
      expected_account: expectedAccount,
    };
    if (options?.imagePath) {
      args.image_path = options.imagePath;
    } else if (options?.filePath) {
      args.file_path = options.filePath;
    } else {
      args.text = text;
      if (options?.mentions && options.mentions.length > 0) {
        args.mentions = options.mentions;
      }
    }
    const res = await this.sendClient.callTool(tool, args);
    return parseWeChatSendResult(res, requestId);
  }

  private async sendViaCli(chatId: string, text: string, options: WeChatSendOptions & {
    bundleId: string; expectedAccount: string; requestId: string;
  }): Promise<WeChatSendResult> {
    const cfg = this.getConfig();
    const command = resolveExecutable(cfg.cliCommand);
    if (!command) return { text: '[wechat] CLI unavailable', isError: true, ambiguous: false };
    const args = ['--bundle-id', options.bundleId, 'send',
      '--wxid', chatId, '--request-id', options.requestId, '--json'];
    if (options.imagePath) args.push('--image', options.imagePath);
    else if (options.filePath) args.push('--file', options.filePath);
    else { args.push('--text', text); for (const mention of options.mentions ?? []) args.push('--mention', mention); }
    const invoke = (argv: string[]) => execFileAsync(command, argv, {
      timeout: cfg.timeoutMs, maxBuffer: 512 * 1024,
      env: { ...process.env, ...this.buildEnv(cfg), WECHAT_USE_NO_UPDATE_CHECK: '1' },
    });
    const exactChatId = /^(?:wxid_[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+@chatroom|filehelper)$/.test(chatId);
    const preflightKey = `${options.bundleId}::${options.expectedAccount}::${chatId}`;
    const nowMs = Date.now();
    const preflightCached = exactChatId && (this.cliPreflightCache.get(preflightKey) ?? 0) > nowMs;
    let attempted = false;
    let preflightMs = 0;
    try {
      if (!preflightCached) {
        const preflightStart = Date.now();
        let probe: Record<string, unknown> | null = null;
        for (let preflightAttempt = 0; preflightAttempt < 2; preflightAttempt += 1) {
          try {
            probe = tryParseJson((await invoke([...args, '--dry-run'])).stdout.trim());
            break;
          } catch (preflightErr) {
            const out = (preflightErr as Error & { stdout?: string; stderr?: string });
            const diagText = `${out.stdout ?? ''} ${out.stderr ?? ''} ${out.message ?? ''}`;
            if (preflightAttempt === 0 && /live account identity unavailable|temporarily busy/i.test(diagText)) {
              await new Promise((resolve) => setTimeout(resolve, 1_200));
              continue;
            }
            throw preflightErr;
          }
        }
        preflightMs = Date.now() - preflightStart;
        if (probe?.ok !== true || probe.dry_run !== true || probe.expected_account !== options.expectedAccount
          || probe.resolved_wxid !== chatId) {
          this.cliPreflightCache.delete(preflightKey);
          return { text: '[wechat] CLI dry-run did not confirm the authorized account and recipient', isError: true, ambiguous: false };
        }
        if (exactChatId) {
          this.cliPreflightCache.set(preflightKey, Date.now() + 5 * 60_000);
        }
      }
      attempted = true;
      const dispatchStart = Date.now();
      const response = await invoke(args);
      const dispatchMs = Date.now() - dispatchStart;
      const parsed = tryParseJson(response.stdout.trim());
      if (!parsed) return { text: '[wechat] status_unknown: CLI returned no structured receipt', isError: false, ambiguous: true, requestId: options.requestId };
      const outcome = parseWeChatSendResult({ text: JSON.stringify(parsed), structured: parsed, isError: false }, options.requestId);
      if (outcome.isError) this.cliPreflightCache.delete(preflightKey);
      if (preflightMs + dispatchMs >= 8_000) {
        this.warn?.('WeChat CLI send latency summary', {
          preflightCached,
          preflightMs,
          dispatchMs,
          totalMs: preflightMs + dispatchMs,
          ambiguous: outcome.ambiguous,
          isError: outcome.isError,
        });
      }
      return outcome;
    } catch (error) {
      this.cliPreflightCache.delete(preflightKey);
      const output = error as Error & { stdout?: string };
      const parsed = tryParseJson(output.stdout?.trim() ?? '');
      if (parsed) return parseWeChatSendResult({ text: JSON.stringify(parsed), structured: parsed, isError: true }, options.requestId);
      if (attempted) {
        const receipt = await this.readCliReceipt(options.requestId, options.expectedAccount).catch(() => null);
        if (receipt && !receipt.isError) return parseWeChatSendResult(receipt, options.requestId);
      }
      return { text: attempted ? '[wechat] status_unknown: CLI interrupted after dispatch began'
        : '[wechat] CLI preflight failed; no message dispatched', isError: !attempted, ambiguous: attempted, requestId: options.requestId };
    }
  }

  private async readCliReceipt(requestId: string, expectedAccount: string): Promise<McpToolCallResult> {
    const cfg = this.getConfig();
    const command = resolveExecutable(cfg.cliCommand);
    if (!command) return { text: 'CLI unavailable', isError: true };
    const result = await execFileAsync(command, ['send-receipt', '--request-id', requestId,
      '--expected-account', expectedAccount, '--json'], {
      timeout: Math.min(cfg.timeoutMs, 10_000), maxBuffer: 512 * 1024,
      env: { ...process.env, WECHAT_USE_NO_UPDATE_CHECK: '1' },
    });
    const parsed = tryParseJson(result.stdout.trim());
    return { text: parsed ? JSON.stringify(parsed) : 'No structured receipt', isError: !parsed, structured: parsed };
  }

  async getSendReceipt(requestId: string, expectedAccount?: string): Promise<McpToolCallResult> {
    const cfg = this.getConfig();
    const account = (expectedAccount || readManagedWeChatMeta(cfg.replicaBundleId).accountId || '').trim();
    const tool = await this.pickTool(this.sendClient, 'send', ['wechat_send_receipt', 'wechat_send_status']);
    return this.sendClient.callTool(tool, {
      request_id: requestId,
      expected_account: account,
    });
  }

  async getSendCapabilities(): Promise<McpToolCallResult> {
    const tool = await this.pickTool(this.sendClient, 'send', ['wechat_send_capabilities']);
    return this.sendClient.callTool(tool, {});
  }

  async close(): Promise<void> {
    this.statusCache = null;
    await Promise.all([
      this.readClient.close().catch(() => undefined),
      this.sendClient.close().catch(() => undefined),
    ]);
  }
}

export interface WeChatInboundConfig {
  enabled: boolean;
  bridgePort: number;
  replicaBundleId: string;
  cliCommand?: string;
  /** Maintain an active `wechat-use listen` subscription so wechat-use v1.19.13+ keeps capture active. */
  keepaliveListen?: boolean;
}

export interface WeChatInboundStatus {
  enabled: boolean;
  connected: boolean;
  listenActive: boolean;
  bridgePort: number;
  lastEventAt: number | null;
  receivedCount: number;
  droppedCount: number;
  unparsedCount: number;
  pollCount: number;
  lastRawKeys: string[] | null;
  lastError: string | null;
}

const DEFAULT_BRIDGE_PORT = 18400;
const MAX_SEEN_IDS = 500;
const MIN_RECONNECT_MS = 3_000;
const MAX_RECONNECT_MS = 30_000;
const FALLBACK_POLL_MS = 6_000;

function firstNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

function isTruthyFlag(val: unknown): boolean {
  return val === true || val === 1 || val === '1' || val === 'true';
}

function isWeChatIdentifier(val: string): boolean {
  return Boolean(val) && !/^\d{1,6}$/.test(val);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function extractXmlTagText(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  if (!m?.[1]) return '';
  const inner = m[1].trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
  return decodeXmlEntities(inner).trim();
}

function normalizeQuotedContent(raw: string, referType?: string): string {
  const cleaned = decodeXmlEntities(raw).trim();
  const typeNorm = String(referType ?? '').trim();
  if (typeNorm === '3' || /<img\b/i.test(cleaned)) return '[图片]';
  if (typeNorm === '47' || /<emoji\b/i.test(cleaned)) return '[表情包]';
  if (typeNorm === '34' || /<voicemsg\b/i.test(cleaned)) return '[语音]';
  if (typeNorm === '43' || /<videomsg\b/i.test(cleaned)) return '[视频]';
  if (/<appmsg\b/i.test(cleaned)) {
    const nestedTitle = extractXmlTagText(cleaned.replace(/<refermsg\b[\s\S]*?<\/refermsg>/gi, ''), 'title');
    if (nestedTitle) return nestedTitle;
    return '[卡片/消息]';
  }
  return cleaned;
}

function formatReadableFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

function parseWeChatAppMsgXml(xml: string): {
  text: string;
  appMsgType: number;
  fileName?: string;
  emojiMd5?: string;
  overrideMsgType?: number;
} | null {
  if (!/<appmsg\b/i.test(xml)) return null;
  const appMsgBlock = xml.match(/<appmsg\b[^>]*>([\s\S]*?)<\/appmsg>/i)?.[1] ?? xml;
  const withoutRefer = appMsgBlock.replace(/<refermsg\b[\s\S]*?<\/refermsg>/gi, '');
  const typeRaw = extractXmlTagText(withoutRefer, 'type');
  const appMsgType = Number.parseInt(typeRaw, 10);
  if (!Number.isFinite(appMsgType) || appMsgType === 57) return null;

  const title = extractXmlTagText(withoutRefer, 'title');
  const des = extractXmlTagText(withoutRefer, 'des');
  const url = extractXmlTagText(withoutRefer, 'url');
  const sourceName = extractXmlTagText(xml, 'sourcedisplayname')
    || extractXmlTagText(withoutRefer, 'appname')
    || extractXmlTagText(withoutRefer, 'sourcedisplayname');

  // type=19: 合并转发聊天记录
  if (appMsgType === 19) {
    const rawRecordItem = extractXmlTagText(withoutRefer, 'recorditem');
    const decodedRecord = rawRecordItem.includes('&lt;') ? decodeXmlEntities(rawRecordItem) : rawRecordItem;
    const items: string[] = [];
    const dataItemRe = /<dataitem\b[^>]*>([\s\S]*?)<\/dataitem>/gi;
    let m: RegExpExecArray | null;
    while ((m = dataItemRe.exec(decodedRecord)) !== null) {
      const itemXml = m[1] ?? '';
      const speaker = extractXmlTagText(itemXml, 'sourcename') || '群友';
      let content = extractXmlTagText(itemXml, 'datadesc');
      if (!content) {
        const dt = extractXmlTagText(itemXml, 'datatype');
        const dtTitle = extractXmlTagText(itemXml, 'datatitle');
        if (dt === '2') content = '[图片]';
        else if (dt === '3') content = '[语音]';
        else if (dt === '4') content = '[视频]';
        else if (dt === '17') content = dtTitle ? `[合并转发: ${dtTitle}]` : '[合并转发]';
        else if (dtTitle) content = dtTitle;
        else content = '[非文本消息]';
      }
      items.push(`${speaker}: ${content.replace(/\s+/g, ' ').trim()}`);
      if (items.length >= 40) break;
    }
    const header = `[合并转发聊天记录${title ? `: ${title}` : ''}]`;
    const body = items.length > 0 ? items.join('\n') : (des || '');
    const full = body ? `${header}\n${body}` : header;
    return { text: full.slice(0, 1_200), appMsgType: 19 };
  }

  // type=5 / 4: 公众号 / 网页 / 视频链接
  if (appMsgType === 5 || appMsgType === 4) {
    const parts = [
      `[分享链接${sourceName ? ` · ${sourceName}` : ''}]`,
      ...(title ? [`标题：${title}`] : []),
      ...(des ? [`摘要：${des.replace(/\s+/g, ' ').slice(0, 180)}`] : []),
      ...(url ? [`链接：${url.slice(0, 220)}`] : []),
    ];
    return { text: parts.join(' | '), appMsgType };
  }

  // type=33 / 36: 小程序卡片
  if (appMsgType === 33 || appMsgType === 36) {
    const miniAppSource = sourceName
      || extractXmlTagText(withoutRefer, 'nickname')
      || extractXmlTagText(withoutRefer, 'weappinfo')
        .match(/<sourcedisplayname>([\s\S]*?)<\/sourcedisplayname>/i)?.[1]?.trim()
      || '';
    const parts = [
      `[小程序${miniAppSource ? ` · ${miniAppSource}` : ''}]`,
      ...(title ? [title] : []),
      ...(des ? [des.replace(/\s+/g, ' ').slice(0, 160)] : []),
    ];
    return { text: parts.join(' | '), appMsgType };
  }

  // type=6: 文件
  if (appMsgType === 6) {
    const ext = extractXmlTagText(withoutRefer, 'fileext');
    const totalLen = Number(extractXmlTagText(withoutRefer, 'totallen'));
    const sizeStr = formatReadableFileSize(totalLen);
    const displayName = title || '未命名文件';
    const withExt = ext && !displayName.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${displayName}.${ext}` : displayName;
    return {
      text: `[文件: ${withExt}${sizeStr ? ` (${sizeStr})` : ''}]`,
      appMsgType: 6,
      fileName: withExt,
    };
  }

  // type=8: 自定义大表情 -> 直接路由至 emoji 视觉管线
  if (appMsgType === 8) {
    const emojiMd5 = extractXmlTagText(withoutRefer, 'emoticonmd5')
      || withoutRefer.match(/\bmd5\s*=\s*"([a-fA-F0-9]{16,64})"/i)?.[1]
      || undefined;
    return {
      text: '[表情包]',
      appMsgType: 8,
      ...(emojiMd5 ? { emojiMd5 } : {}),
      overrideMsgType: 47,
    };
  }

  // Fallback for other appmsg subtypes: never leak raw XML
  const fallbackParts = [
    `[卡片消息${sourceName ? ` · ${sourceName}` : ''}]`,
    ...(title ? [title] : []),
    ...(des ? [des.replace(/\s+/g, ' ').slice(0, 140)] : []),
  ];
  return { text: fallbackParts.join(' | '), appMsgType };
}

function parseSingleBridgeRecord(
  record: Record<string, unknown>,
  fallbackChatId = '',
): import('./policy.ts').WeChatInboundMessage | null {
  const nested = (record.message && typeof record.message === 'object' && !Array.isArray(record.message))
    ? record.message as Record<string, unknown>
    : (record.data && typeof record.data === 'object' && !Array.isArray(record.data))
      ? record.data as Record<string, unknown>
      : (record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload))
        ? record.payload as Record<string, unknown>
        : record;

  const merged: Record<string, unknown> = nested === record ? record : { ...record, ...nested };

  const rawChatId = firstNonEmptyString(merged, [
    'chat_id', 'chatId', 'chat_wxid', 'chatWxid', 'chat_username', 'chatUser', 'chat_user',
    'room_id', 'roomId', 'room_wxid', 'roomWxid', 'conversation_id', 'conversationId',
    'peer_wxid', 'peerWxid', 'chat', 'talker', 'wxid', 'session_id', 'sessionId', 'username',
  ]) || fallbackChatId;

  const explicitSender = firstNonEmptyString(merged, [
    'sender_wxid', 'senderWxid', 'from_wxid', 'fromWxid', 'from_user', 'fromUser',
    'sender_id', 'senderId', 'sender', 'from',
  ]);
  const rawRealSender = firstNonEmptyString(merged, ['real_sender_id', 'realSenderId']);
  const candidateSender = explicitSender || (isWeChatIdentifier(rawRealSender) ? rawRealSender : '');

  const chatId = rawChatId || candidateSender;
  const rawMessageContent = firstNonEmptyString(merged, ['message_content', 'messageContent', 'msg_content', 'msgContent']);
  let text = firstNonEmptyString(merged, [
    'display_text', 'message_content', 'messageContent', 'msg_content', 'msgContent',
    'text', 'content', 'body', 'summary',
  ]);

  // Enrich WeChat pat/tickle XML (`<patinfo>`) where display_text is stripped to "[拍一拍]" and sender_wxid is null
  let patSender = '';
  let pattedTargetId: string | undefined;
  const xmlForPat = rawMessageContent || text;
  if (/<patinfo\b/i.test(xmlForPat)) {
    const titleMatch = xmlForPat.match(/<title>([\s\S]*?)<\/title>/i);
    if (titleMatch?.[1]?.trim()) {
      text = titleMatch[1].trim();
    }
    const fromMatch = xmlForPat.match(/<patinfo>[\s\S]*?<fromusername>([^<]+)<\/fromusername>/i);
    if (fromMatch?.[1]?.trim()) patSender = fromMatch[1].trim();
    const pattedMatch = xmlForPat.match(/<patinfo>[\s\S]*?<pattedusername>([^<]+)<\/pattedusername>/i);
    if (pattedMatch?.[1]?.trim()) pattedTargetId = pattedMatch[1].trim();
  }

  // Extract clean reply title when WeChat quote-reply XML (`<appmsg><type>57</type>...<refermsg>`) leaks into `text`
  const xmlForQuote = rawMessageContent || text;
  const referXmlMatch = xmlForQuote.match(/<refermsg\b[^>]*>([\s\S]*?)<\/refermsg>/i);
  const referXml = referXmlMatch?.[1] ?? '';
  const isQuoteXml = Boolean(referXml) || (/<appmsg\b/i.test(text) && /<type>\s*57\s*<\/type>/i.test(text));
  if (isQuoteXml && /<appmsg\b/i.test(text)) {
    const outerXml = text.replace(/<refermsg\b[\s\S]*?<\/refermsg>/gi, '');
    const replyTitle = extractXmlTagText(outerXml, 'title');
    if (replyTitle) text = replyTitle;
  }

  // Translate non-quote `msgType=49` `<appmsg>` subtypes (merged forward, links, mini-programs, files, custom emojis)
  const parsedAppMsg = !isQuoteXml ? parseWeChatAppMsgXml(rawMessageContent || text) : null;
  if (parsedAppMsg) {
    text = parsedAppMsg.text;
  }

  if (!chatId || !text) return null;

  const isGroup = isTruthyFlag(merged.is_group) || isTruthyFlag(merged.isGroup) || chatId.endsWith('@chatroom');
  const senderId = candidateSender || patSender || (isGroup ? '' : chatId);
  const senderName = firstNonEmptyString(merged, [
    'sender_display_name', 'senderDisplayName', 'sender_name', 'senderName',
    'sender_nickname', 'senderNickname', 'chat_display_name', 'chatDisplayName',
    'display_name', 'displayName', 'nickname',
  ]) || undefined;
  const fromSelf = isTruthyFlag(merged.sender_is_self)
    || isTruthyFlag(merged.senderIsSelf)
    || isTruthyFlag(merged.from_self)
    || isTruthyFlag(merged.fromSelf)
    || isTruthyFlag(merged.is_self)
    || isTruthyFlag(merged.isSelf)
    || isTruthyFlag(merged.is_sender)
    || isTruthyFlag(merged.isSender);
  const isMentionedMe = isTruthyFlag(merged.is_mentioned)
    || isTruthyFlag(merged.isMentioned)
    || isTruthyFlag(merged.mentioned_me)
    || isTruthyFlag(merged.mentionedMe);
  const serverId = firstNonEmptyString(merged, [
    'server_id_str', 'serverIdStr', 'svr_id_str', 'svrIdStr',
    'server_id', 'serverId', 'svr_id', 'svrId',
  ]) || undefined;
  const localId = firstNonEmptyString(merged, [
    'local_id_str', 'localIdStr', 'local_id', 'localId',
  ]) || undefined;
  const xmlForMd5 = rawMessageContent || text;
  const md5Match = xmlForMd5.match(/\bmd5\s*=\s*"([a-fA-F0-9]{16,64})"/);
  const mediaMd5 = parsedAppMsg?.emojiMd5 || firstNonEmptyString(merged, ['md5', 'media_md5', 'mediaMd5']) || md5Match?.[1] || undefined;
  const msgId = firstNonEmptyString(merged, [
    'event_id', 'eventId', 'server_id_str', 'serverIdStr', 'svr_id_str', 'svrIdStr',
    'server_id', 'serverId', 'svr_id', 'svrId',
    'msg_id', 'msgId', 'local_id_str', 'localIdStr', 'local_id', 'localId', 'id',
  ]) || undefined;
  const rawMsgType = (typeof merged.msg_type === 'string' || typeof merged.msg_type === 'number')
    ? merged.msg_type
    : (typeof merged.local_type === 'string' || typeof merged.local_type === 'number')
      ? merged.local_type
      : (typeof merged.message_kind === 'string' && merged.message_kind.trim())
        ? merged.message_kind.trim()
        : (typeof merged.type === 'string' || typeof merged.type === 'number') ? merged.type : undefined;
  const msgType = parsedAppMsg?.overrideMsgType ?? rawMsgType;
  const fileName = parsedAppMsg?.fileName || firstNonEmptyString(merged, ['file_name', 'fileName', 'filename', 'title']) || undefined;

  // Parse WeChat quote/reply metadata from flat keys, nested `refer` object, `<refermsg>` XML, or `display_text_rendered`
  const referObj = (merged.refer && typeof merged.refer === 'object' && !Array.isArray(merged.refer))
    ? merged.refer as Record<string, unknown>
    : (merged.refermsg && typeof merged.refermsg === 'object' && !Array.isArray(merged.refermsg))
      ? merged.refermsg as Record<string, unknown>
      : (merged.refer_msg && typeof merged.refer_msg === 'object' && !Array.isArray(merged.refer_msg))
        ? merged.refer_msg as Record<string, unknown>
        : (merged.quote && typeof merged.quote === 'object' && !Array.isArray(merged.quote))
          ? merged.quote as Record<string, unknown>
          : null;
  const referType = (referObj ? firstNonEmptyString(referObj, ['type', 'msg_type', 'msgType']) : '')
    || (referXml ? extractXmlTagText(referXml, 'type') : '');
  const quotedServerId = firstNonEmptyString(merged, [
    'quoted_server_id', 'quotedServerId', 'refer_svrid', 'referSvrId', 'refer_server_id', 'referServerId',
  ])
    || (referObj ? firstNonEmptyString(referObj, ['svrid', 'svr_id', 'svrId', 'server_id', 'serverId']) : '')
    || (referXml ? extractXmlTagText(referXml, 'svrid') : '')
    || undefined;
  const referFromUser = (referObj ? firstNonEmptyString(referObj, ['from_user', 'fromUser', 'fromusr', 'from_wxid', 'fromWxid']) : '')
    || (referXml ? extractXmlTagText(referXml, 'fromusr') : '');
  let quotedSenderId = firstNonEmptyString(merged, [
    'quoted_sender_id', 'quotedSenderId', 'refer_sender_id', 'referSenderId', 'refer_chat_user', 'referChatUser',
  ])
    || (referObj ? firstNonEmptyString(referObj, ['chat_user', 'chatUser', 'chatusr', 'sender_wxid', 'senderWxid', 'sender_id', 'senderId']) : '')
    || (referXml ? extractXmlTagText(referXml, 'chatusr') : '')
    || (referFromUser && !referFromUser.endsWith('@chatroom') ? referFromUser : '')
    || undefined;
  let quotedSender = firstNonEmptyString(merged, [
    'quoted_sender', 'quotedSender', 'refer_sender', 'referSender', 'refer_display_name', 'referDisplayName',
  ])
    || (referObj ? firstNonEmptyString(referObj, ['display_name', 'displayName', 'displayname', 'sender_name', 'senderName', 'nickname']) : '')
    || (referXml ? extractXmlTagText(referXml, 'displayname') : '')
    || quotedSenderId
    || undefined;
  const rawQuotedText = firstNonEmptyString(merged, [
    'quoted_text', 'quotedText', 'refer_content', 'referContent', 'quote_text',
  ])
    || (referObj ? firstNonEmptyString(referObj, ['content', 'text', 'summary']) : '')
    || (referXml ? extractXmlTagText(referXml, 'content') : '');
  let quotedText = rawQuotedText
    ? normalizeQuotedContent(rawQuotedText, referType)
    : ((referObj || referXml) ? normalizeQuotedContent('', referType) || '[消息]' : undefined);

  if (!quotedText) {
    const rendered = firstNonEmptyString(merged, ['display_text_rendered', 'displayTextRendered']);
    const renderedMatch = rendered.match(/^\[引用\s+([^\s「]+)\s+「([\s\S]+?)」\]/);
    if (renderedMatch?.[2]?.trim()) {
      quotedSender = quotedSender || renderedMatch[1]?.trim() || undefined;
      quotedText = renderedMatch[2].trim();
    }
  }
  if (!quotedSender && quotedSenderId) quotedSender = quotedSenderId;

  const recalledMsgId = firstNonEmptyString(merged, ['recalled_msg_id', 'recalledMsgId', 'revoked_msg_id', 'revokedMsgId']) || undefined;
  const rawTs = Number(
    merged.create_time ?? merged.createTime ?? merged.create_time_ms ?? merged.createTimeMs
    ?? merged.timestamp ?? merged.ts ?? merged.sent_at ?? merged.sentAt,
  );
  const timestamp = Number.isFinite(rawTs) && rawTs > 0
    ? (rawTs < 10_000_000_000 ? rawTs * 1000 : rawTs)
    : Date.now();

  return {
    chatId,
    senderId,
    ...(senderName ? { senderName } : {}),
    isGroup,
    ...(isGroup ? { groupId: chatId } : {}),
    isMentionedMe,
    ...(isTruthyFlag(merged.is_quoted_me ?? merged.isQuotedMe ?? merged.quoted_is_self) ? { isQuotedMe: true } : {}),
    ...(isTruthyFlag(merged.is_patted_me ?? merged.isPattedMe ?? merged.pat_target_is_self) ? { isPattedMe: true } : {}),
    fromSelf,
    text,
    ...(msgId ? { msgId } : {}),
    ...(serverId ? { serverId } : {}),
    ...(localId ? { localId } : {}),
    ...(mediaMd5 ? { mediaMd5 } : {}),
    ...(pattedTargetId ? { pattedTargetId } : {}),
    ...(msgType !== undefined ? { msgType } : {}),
    ...(fileName ? { fileName } : {}),
    ...(quotedText ? { quotedText } : {}),
    ...(quotedSender ? { quotedSender } : {}),
    ...(quotedSenderId ? { quotedSenderId } : {}),
    ...(quotedServerId ? { quotedServerId } : {}),
    ...(recalledMsgId ? { recalledMsgId } : {}),
    timestamp,
  };
}

export function parseBridgeSsePayload(raw: string): import('./policy.ts').WeChatInboundMessage | null {
  const list = parseBridgeSsePayloads(raw);
  return list[0] ?? null;
}

export function parseBridgeSsePayloads(
  raw: string,
  fallbackChatId = '',
): import('./policy.ts').WeChatInboundMessage[] {
  let parsed: unknown;
  try {
    // Preserve 64-bit WeChat server_id / svr_id integers before JSON.parse rounds beyond MAX_SAFE_INTEGER
    const safeRaw = raw.replace(
      /("(?:server_id|serverId|svr_id|svrId|svrid|quoted_server_id|quotedServerId|refer_svrid|referSvrId|recalled_msg_id|recalledMsgId)"\s*:\s*)(-?\d{16,})/g,
      '$1"$2"',
    );
    parsed = JSON.parse(safeRaw);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) {
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
      .map((item) => parseSingleBridgeRecord(item, fallbackChatId))
      .filter((msg): msg is import('./policy.ts').WeChatInboundMessage => msg !== null);
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, unknown>;
  for (const listKey of ['rows', 'messages', 'events', 'items']) {
    const arr = obj[listKey];
    if (Array.isArray(arr)) {
      return arr
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .map((item) => parseSingleBridgeRecord(item, fallbackChatId))
        .filter((msg): msg is import('./policy.ts').WeChatInboundMessage => msg !== null);
    }
  }
  const single = parseSingleBridgeRecord(obj, fallbackChatId);
  return single ? [single] : [];
}

export type WeChatListenSpawn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe'] },
) => ChildProcess;

export class WeChatBridgeInboundListener {
  private stopped = false;
  private connected = false;
  private listenActive = false;
  private activeReq: import('node:http').ClientRequest | null = null;
  private listenProc: ChildProcess | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private listenReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private pollTick = 0;
  private backoffMs = MIN_RECONNECT_MS;
  private listenBackoffMs = MIN_RECONNECT_MS;
  private lastEventAt: number | null = null;
  private lastError: string | null = null;
  private receivedCount = 0;
  private droppedCount = 0;
  private unparsedCount = 0;
  private pollCount = 0;
  private lastRawKeys: string[] | null = null;
  private startedEpochSec = Math.floor(Date.now() / 1000);
  private cursorEpochSec = Math.floor(Date.now() / 1000);
  private readonly seenIds = new Set<string>();
  private readonly seenOrder: string[] = [];

  private readonly getConfig: () => WeChatInboundConfig;
  private readonly policy: import('./policy.ts').WeChatPolicyEngine;
  private readonly onMessage: (msg: import('./policy.ts').WeChatInboundMessage) => void;
  private readonly onControl?: (chatId: string) => void;
  private readonly onGroupObserve?: (msg: import('./policy.ts').WeChatInboundMessage) => void;
  private readonly spawnListen: WeChatListenSpawn;

  constructor(
    getConfig: () => WeChatInboundConfig,
    policy: import('./policy.ts').WeChatPolicyEngine,
    onMessage: (msg: import('./policy.ts').WeChatInboundMessage) => void,
    onGroupObserve?: (msg: import('./policy.ts').WeChatInboundMessage) => void,
    onControl?: (chatId: string) => void,
    spawnListen?: WeChatListenSpawn,
  ) {
    this.getConfig = getConfig;
    this.policy = policy;
    this.onMessage = onMessage;
    this.onGroupObserve = onGroupObserve;
    this.onControl = onControl;
    this.spawnListen = spawnListen ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
  }

  status(): WeChatInboundStatus {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      connected: this.connected,
      listenActive: this.listenActive,
      bridgePort: cfg.bridgePort || DEFAULT_BRIDGE_PORT,
      lastEventAt: this.lastEventAt,
      receivedCount: this.receivedCount,
      droppedCount: this.droppedCount,
      unparsedCount: this.unparsedCount,
      pollCount: this.pollCount,
      lastRawKeys: this.lastRawKeys,
      lastError: this.lastError,
    };
  }

  start(): void {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;
    this.stopped = false;
    const nowSec = Math.floor(Date.now() / 1000);
    this.startedEpochSec = nowSec;
    this.cursorEpochSec = nowSec;
    this.startListenKeepalive();
    void this.connectLoop();
    this.startFallbackPoll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    this.listenActive = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.listenReconnectTimer) {
      clearTimeout(this.listenReconnectTimer);
      this.listenReconnectTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activeReq) {
      try { this.activeReq.destroy(); } catch { /* ignore */ }
      this.activeReq = null;
    }
    const proc = this.listenProc;
    this.listenProc = null;
    if (proc && proc.exitCode === null && !proc.killed) {
      try { proc.kill('SIGINT'); } catch { /* ignore */ }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { if (proc.exitCode === null) proc.kill('SIGTERM'); } catch { /* ignore */ }
          resolve();
        }, 1_500);
        timer.unref();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private scheduleListenReconnect(): void {
    if (this.stopped) return;
    if (this.listenReconnectTimer) clearTimeout(this.listenReconnectTimer);
    const delay = this.listenBackoffMs;
    this.listenBackoffMs = Math.min(MAX_RECONNECT_MS, Math.floor(this.listenBackoffMs * 1.6));
    this.listenReconnectTimer = setTimeout(() => {
      this.listenReconnectTimer = null;
      this.startListenKeepalive();
    }, delay);
    this.listenReconnectTimer.unref();
  }

  /**
   * Maintains an active `wechat-use --bundle-id <replica> listen --format json --no-images`
   * subscription so wechat-use v1.19.13+ keeps background receive capture active instead of
   * falling back to `receive_inactive`. Never touches primary WeChat.
   */
  private startListenKeepalive(): void {
    if (this.stopped || this.listenProc) return;
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.keepaliveListen) return;
    const bundleId = (cfg.replicaBundleId || '').trim();
    if (!isAllowedWeChatReplicaBundle(bundleId)) return;
    const cliCmd = (cfg.cliCommand || 'wechat-use').trim();
    const resolved = resolveExecutable(cliCmd) ?? (cliCmd.includes('/') ? cliCmd : null);
    if (!resolved) return;

    let proc: ChildProcess;
    try {
      proc = this.spawnListen(
        resolved,
        ['--bundle-id', bundleId, 'listen', '--format', 'json', '--no-images'],
        {
          env: {
            ...process.env,
            WECHAT_USE_NO_UPDATE_CHECK: '1',
            WECHAT_TARGET_BUNDLE_ID: bundleId,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err) {
      this.lastError = `listen spawn failed: ${err instanceof Error ? err.message : String(err)}`;
      this.scheduleListenReconnect();
      return;
    }

    this.listenProc = proc;
    this.listenActive = true;
    const startedAt = Date.now();
    let stdoutBuf = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      if (this.stopped) return;
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          if (Date.now() - startedAt > 5_000) this.listenBackoffMs = MIN_RECONNECT_MS;
          this.handleSseData(line);
        }
        nl = stdoutBuf.indexOf('\n');
      }
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      const msg = String(chunk).trim();
      if (msg && !this.stopped) this.lastError = `listen: ${msg.slice(0, 180)}`;
    });
    const onDown = () => {
      if (this.listenProc === proc) this.listenProc = null;
      this.listenActive = false;
      if (Date.now() - startedAt > 15_000) this.listenBackoffMs = MIN_RECONNECT_MS;
      if (!this.stopped) this.scheduleListenReconnect();
    };
    proc.once('exit', onDown);
    proc.once('error', (err) => {
      if (!this.stopped) this.lastError = `listen error: ${err.message}`;
      onDown();
    });
  }

  private rememberId(id: string): boolean {
    if (this.seenIds.has(id)) return false;
    this.seenIds.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > MAX_SEEN_IDS) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenIds.delete(oldest);
    }
    return true;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(MAX_RECONNECT_MS, Math.floor(this.backoffMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectLoop();
    }, delay);
    this.reconnectTimer.unref();
  }

  private startFallbackPoll(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTick = 0;
    this.pollTimer = setInterval(() => {
      this.pollTick += 1;
      // When live SSE or managed `wechat-use listen` is active, reduce history polling to 30s
      // so we don't contend with wechatd's snapshot capture workers.
      if ((this.connected || this.listenActive) && this.pollTick % 5 !== 0) return;
      void this.pollWhitelistedHistories();
    }, FALLBACK_POLL_MS);
    this.pollTimer.unref();
  }

  private async httpGetText(port: number, path: string, timeoutMs = 4_000): Promise<string | null> {
    const http = await import('node:http');
    return await new Promise<string | null>((resolve) => {
      let settled = false;
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Accept: 'application/json' },
      }, (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          done(null);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 512_000) {
            req.destroy();
            done(null);
          }
        });
        res.on('end', () => done(body));
        res.on('error', () => done(null));
      });
      req.setTimeout(timeoutMs, () => {
        try { req.destroy(); } catch { /* ignore */ }
        done(null);
      });
      req.on('error', () => done(null));
      req.end();
    });
  }

  private async pollWhitelistedHistories(): Promise<void> {
    if (this.stopped || this.pollInFlight) return;
    const cfg = this.getConfig();
    if (!cfg.enabled) return;
    const snap = this.policy.snapshot();
    const targets = [
      ...snap.allowedPrivateUsers.filter((id) => id !== 'filehelper'),
      ...snap.allowedGroupChats,
    ];
    if (targets.length === 0) return;

    this.pollInFlight = true;
    const port = cfg.bridgePort || DEFAULT_BRIDGE_PORT;
    try {
      this.pollCount += 1;
      for (const chatId of targets) {
        if (this.stopped) break;
        const body = await this.httpGetText(port, `/chat/${encodeURIComponent(chatId)}/history?limit=20`);
        if (!body) continue;
        const messages = parseBridgeSsePayloads(body, chatId);
        messages.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
        for (const msg of messages) {
          const tsSec = Math.floor((msg.timestamp ?? 0) / 1000);
          if (tsSec < this.startedEpochSec) continue;
          this.dispatchParsedMessage(msg);
        }
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  private async connectLoop(): Promise<void> {
    if (this.stopped) return;
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    const port = cfg.bridgePort || DEFAULT_BRIDGE_PORT;
    const http = await import('node:http');
    const path = `/messages/stream?since=${this.cursorEpochSec}`;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.connected = false;
        this.activeReq = null;
        resolve();
      };

      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      }, (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          this.lastError = `bridge HTTP ${String(res.statusCode ?? 0)}`;
          res.resume();
          done();
          return;
        }
        this.connected = true;
        this.lastError = null;
        this.backoffMs = MIN_RECONNECT_MS;
        let buf = '';
        let dataLines: string[] = [];

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (this.stopped) return;
          buf += chunk;
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (line === '') {
              if (dataLines.length > 0) {
                this.handleSseData(dataLines.join('\n'));
                dataLines = [];
              }
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).replace(/^ /, ''));
            }
            nl = buf.indexOf('\n');
          }
        });
        res.on('end', done);
        res.on('error', (err) => {
          if (!this.stopped) this.lastError = err.message;
          done();
        });
      });

      this.activeReq = req;
      req.on('error', (err) => {
        if (!this.stopped) this.lastError = err.message;
        done();
      });
      req.end();
    });

    if (!this.stopped) this.scheduleReconnect();
  }

  private dispatchParsedMessage(msg: import('./policy.ts').WeChatInboundMessage): void {
    const dedupeId = msg.msgId ? `${msg.chatId}:${msg.msgId}` : `${msg.chatId}:${msg.senderId}:${msg.timestamp}:${msg.text.slice(0, 64)}`;
    if (!this.rememberId(dedupeId)) return;

    const tsSec = Math.floor((msg.timestamp ?? Date.now()) / 1000);
    if (tsSec > this.cursorEpochSec) this.cursorEpochSec = tsSec;

    if (!this.policy.shouldProcessInbound(msg)) {
      if (this.policy.isChatMuted(msg.chatId)) this.onControl?.(msg.chatId);
      const snap = this.policy.snapshot();
      const groupId = msg.groupId || msg.chatId;
      if (!msg.fromSelf && msg.isGroup && snap.allowedGroupChats.includes(groupId) && !this.policy.isChatMuted(groupId)) {
        this.onGroupObserve?.(msg);
      }
      this.droppedCount += 1;
      return;
    }

    this.receivedCount += 1;
    this.lastEventAt = Date.now();
    this.onMessage(msg);
  }

  private handleSseData(payload: string): void {
    const trimmed = payload.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    const messages = parseBridgeSsePayloads(trimmed);
    if (messages.length === 0) {
      if (!/heartbeat|ping/i.test(trimmed)) {
        this.unparsedCount += 1;
        const parsed = tryParseJson(trimmed);
        if (parsed) this.lastRawKeys = Object.keys(parsed).slice(0, 20);
      }
      return;
    }
    // wechat-bridge batch payloads often arrive newest-first; sort ascending so @mention wakes Engaged
    // BEFORE its trailing rapid follow-up messages are dispatched!
    messages.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    for (const msg of messages) {
      this.dispatchParsedMessage(msg);
    }
  }
}
