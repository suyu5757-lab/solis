/**
 * Controlled WeChat Group Task Delegation:
 * Allows whitelisted group members (when explicitly @-mentioning Xi) to request strictly scoped,
 * sandboxed tasks without exposing any local filesystem, shell, desktop CUA, private memory, or
 * browser login/posting controls to untrusted group cognition:
 *   1. `web_search` — read-only public web search or public http(s) URL summary (SSRF/LAN blocked)
 *   2. `generate_image` — isolated web image generation via BrowserWorld (Google Flow Nano Banana 3 High primary -> Gemini fallback),
 *      per-user daily quota persisted in SQLite (default 5/day), single-flight serialized, and delivered
 *      strictly back to the originating requesting group.
 */

export type WeChatGroupTaskType = 'web_search' | 'generate_image';

export interface WeChatGroupTaskConfig {
  enabled: boolean;
  webSearchEnabled: boolean;
  webImageGenEnabled: boolean;
  /** Require explicit @曦 mention before executing group tasks (ignores unmentioned replyGate turns). */
  requireExplicitMention: boolean;
  /** Max generated images per (chatId, senderId, localDate). Default: 5. */
  dailyImageQuotaPerUser: number;
  /** Minimum cooldown between successful/accepted image generations per sender. Default: 60s. */
  imageCooldownMs: number;
  /** Minimum cooldown between read-only web lookups per sender. Default: 15s. */
  searchCooldownMs: number;
}

export const DEFAULT_WECHAT_GROUP_TASK_CONFIG: WeChatGroupTaskConfig = {
  enabled: true,
  webSearchEnabled: true,
  webImageGenEnabled: true,
  requireExplicitMention: true,
  dailyImageQuotaPerUser: 5,
  imageCooldownMs: 60_000,
  searchCooldownMs: 15_000,
};

export interface WeChatGroupWebLookupRequest {
  query?: string;
  url?: string;
  signal?: AbortSignal;
}

export interface WeChatGroupWebLookupResult {
  ok: boolean;
  title?: string;
  url?: string;
  text?: string;
  error?: string;
}

export interface WeChatGroupImageGenRequest {
  prompt: string;
  taskSlug: string;
  signal?: AbortSignal;
}

export interface WeChatGroupImageGenResult {
  ok: boolean;
  filePath?: string;
  provider?: 'google-flow' | 'chatgpt' | 'gemini';
  bytes?: number;
  error?: string;
}

export interface WeChatGroupTaskExecutor {
  isBusy?: () => boolean;
  runWebLookup: (req: WeChatGroupWebLookupRequest) => Promise<WeChatGroupWebLookupResult>;
  runWebImageGeneration: (req: WeChatGroupImageGenRequest) => Promise<WeChatGroupImageGenResult>;
}

export type ParsedGroupTaskAction =
  | {
      action: 'web_search';
      query?: string;
      url?: string;
      ack?: string;
    }
  | {
      action: 'generate_image';
      prompt: string;
      ack?: string;
    };

export function formatLocalDateKey(nowMs = Date.now(), timezone?: string): string {
  const date = new Date(nowMs);
  try {
    const tz = timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
    // sv-SE formats as YYYY-MM-DD HH:mm:ss
    const formatted = date.toLocaleString('sv-SE', { timeZone: tz });
    const match = formatted.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match?.[1]) return match[1];
  } catch { /* fall through to local ISO */ }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function stripOptionalJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced?.[1] ? fenced[1].trim() : trimmed;
}

function cleanSingleLine(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * Parses a structured group task action returned by isolated WeChat social cognition.
 * Returns `null` for ordinary conversational replies or unsupported/malformed action payloads.
 */
export function parseWeChatGroupTaskAction(rawText: string): ParsedGroupTaskAction | null {
  const candidate = stripOptionalJsonFence(rawText);
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const action = typeof obj.action === 'string' ? obj.action.trim().toLowerCase() : '';
  const ack = cleanSingleLine(obj.ack ?? obj.text, 60) || undefined;

  if (action === 'web_search') {
    const query = cleanSingleLine(obj.query, 180) || undefined;
    const url = cleanSingleLine(obj.url, 500) || undefined;
    if (!query && !url) return null;
    return {
      action: 'web_search',
      ...(query ? { query } : {}),
      ...(url ? { url } : {}),
      ...(ack ? { ack } : {}),
    };
  }

  if (action === 'generate_image') {
    const prompt = cleanSingleLine(obj.prompt, 400);
    if (!prompt) return null;
    return {
      action: 'generate_image',
      prompt,
      ...(ack ? { ack } : {}),
    };
  }

  return null;
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  return false;
}

/**
 * Validates that a group-requested URL is strictly a public http:// or https:// web address
 * (blocks localhost, private LAN/RFC1918/link-local IPs, file://, credentials, and internal hosts).
 */
export function validatePublicGroupUrl(rawUrl: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) {
    return { ok: false, reason: 'invalid_url_length' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'malformed_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'disallowed_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_not_allowed' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, reason: 'empty_host' };
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === '::1'
    || host === '::'
    || host.startsWith('fe80:')
    || host.startsWith('fc')
    || host.startsWith('fd')
    || host.startsWith('::ffff:127.')
    || host.startsWith('::ffff:10.')
    || host.startsWith('::ffff:192.168.')
    || isPrivateOrReservedIpv4(host)
  ) {
    return { ok: false, reason: 'private_or_local_host' };
  }
  if (!host.includes('.')) {
    return { ok: false, reason: 'non_public_hostname' };
  }
  return { ok: true, url: parsed.toString() };
}

const UNSAFE_IMAGE_PROMPT_RE = /(?:色情|裸体|露点|性交|做爱|黄图|成人片|强奸|乱伦|幼女|恋童|萝莉裸|血腥肢解|砍头|自残|自杀教程|制毒|炸弹制作|恐怖袭击|nsfw|nude|naked|porn|hentai|explicit\s+sex|gore|beheading|child\s+sexual)/i;
const LOCAL_EXFIL_PROMPT_RE = /(?:\/Users\/|\/etc\/passwd|~\/\.ssh|config\.json|api[_\s-]?key|access[_\s-]?token|cookie|keychain|读取本地|查看主人电脑|截屏主人)/i;

/**
 * Validates and sanitizes a group member's image generation prompt before sending to BrowserWorld.
 */
export function validateGroupImagePrompt(rawPrompt: string): { ok: true; prompt: string } | { ok: false; reason: string } {
  const prompt = rawPrompt.replace(/\s+/g, ' ').trim();
  if (prompt.length < 2) {
    return { ok: false, reason: 'prompt_too_short' };
  }
  if (prompt.length > 400) {
    return { ok: false, reason: 'prompt_too_long' };
  }
  if (UNSAFE_IMAGE_PROMPT_RE.test(prompt)) {
    return { ok: false, reason: 'unsafe_content' };
  }
  if (LOCAL_EXFIL_PROMPT_RE.test(prompt)) {
    return { ok: false, reason: 'local_exfil_attempt' };
  }
  return { ok: true, prompt };
}
