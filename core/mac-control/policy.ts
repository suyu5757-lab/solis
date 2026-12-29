/**
 * Fail-Closed security policy engine for `mac-control` (L1 + L2 + L3).
 *
 * Pure & side-effect-free (only reads filesystem metadata via `realpathSync`/`existsSync`
 * when resolving paths), guaranteeing:
 *   1. Symlink escape & `../` traversal defense via recursive `realpathSync`.
 *   2. Permanent un-overridable sensitive path & credential file blacklist.
 *   3. Safe macOS application & URL validation.
 *   4. Permanent L3 dangerous command redlines + read-only allowlist classification.
 */
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import type { MacControlConfig } from './config.ts';

export interface PolicyEnvOptions {
  /** Override `os.homedir()` for isolated unit testing. */
  homeDir?: string;
  /** Test-only temp root prefix exemption when tests create fixtures under macOS `/var/folders`. */
  testTempRoot?: string;
  /** Optional injectable `existsSync` for testing app resolution without touching `/Applications`. */
  exists?: (path: string) => boolean;
}

export type PathCheckResult =
  | { ok: true; realPath: string; root: string }
  | { ok: false; code: 'INVALID_PATH' | 'SENSITIVE_BLOCKED' | 'OUTSIDE_AUTHORIZED'; reason: string };

export type AppCheckResult =
  | { ok: true; appTarget: string; isPath: boolean }
  | { ok: false; code: 'INVALID_APP' | 'BLOCKED_APP' | 'APP_NOT_FOUND'; reason: string };

export type UrlCheckResult =
  | { ok: true; url: string }
  | { ok: false; code: 'INVALID_URL' | 'BLOCKED_SCHEME'; reason: string };

export type CommandPolicyResult =
  | { decision: 'auto_allow'; reason: string }
  | { decision: 'require_confirm'; reason: string }
  | { decision: 'deny'; code: 'L3_DISABLED' | 'EMPTY_COMMAND' | 'HARD_REDLINE'; reason: string };

/** Home-relative directories permanently blocked regardless of `authorizedDirs`. */
const SENSITIVE_HOME_REL_DIRS: readonly string[] = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.config/gh',
  'Library/Keychains',
  'Library/Cookies',
]);

/** System root directories permanently blocked regardless of `authorizedDirs`. */
const SENSITIVE_SYSTEM_DIRS: readonly string[] = Object.freeze([
  '/System',
  '/etc',
  '/private',
  '/var',
]);

/** Credential / secret filenames permanently blocked anywhere in the filesystem. */
const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials\.json|[^/]+\.(?:pem|key|p12|pfx))$/i;

/** Security-sensitive macOS apps that `mac_open` must never launch. */
const BLOCKED_APPS = new Set([
  'keychain access',
  'keychain access.app',
  'com.apple.keychainaccess',
  'system settings',
  'system settings.app',
  'system preferences',
  'system preferences.app',
  'com.apple.systempreferences',
  'com.apple.systemsettings',
]);

/** Safe application root directories on macOS. */
function safeAppRoots(homeDir: string): string[] {
  return [
    '/Applications',
    '/System/Applications',
    '/System/Library/CoreServices',
    join(homeDir, 'Applications'),
  ];
}

export function expandHome(rawPath: string, homeDir = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${sep}`)) {
    return join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function isWithinDir(target: string, root: string): boolean {
  const cleanRoot = root.endsWith(sep) && root.length > 1 ? root.slice(0, -1) : root;
  if (target === cleanRoot) return true;
  return target.startsWith(cleanRoot + sep);
}

/**
 * Resolves `targetPath` using `realpathSync` on the deepest existing ancestor so both
 * existing paths and not-yet-created destination paths are protected against symlink escapes.
 */
export function resolveRealPathSafe(targetPath: string): string {
  const abs = resolve(normalize(targetPath));
  const missingTail: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      const realBase = realpathSync(cursor);
      return missingTail.length > 0 ? join(realBase, ...missingTail.reverse()) : realBase;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    missingTail.push(basename(cursor));
    cursor = parent;
  }
}

/** Checks whether `candidatePath` hits the permanent un-overridable sensitive path blacklist. */
export function isSensitivePath(candidatePath: string, opts: PolicyEnvOptions = {}): boolean {
  const homeDir = opts.homeDir ?? homedir();
  const realHome = existsSync(homeDir) ? realpathSync(homeDir) : resolve(homeDir);
  const norm = resolve(candidatePath);

  if (SENSITIVE_FILE_RE.test(norm)) return true;

  for (const rel of SENSITIVE_HOME_REL_DIRS) {
    if (isWithinDir(norm, join(homeDir, rel)) || isWithinDir(norm, join(realHome, rel))) {
      return true;
    }
  }

  const testTempRaw = opts.testTempRoot ? resolve(opts.testTempRoot) : null;
  const testTempReal = opts.testTempRoot
    ? (existsSync(opts.testTempRoot) ? realpathSync(opts.testTempRoot) : resolve(opts.testTempRoot))
    : null;
  const inTestTemp = Boolean(
    (testTempReal && isWithinDir(norm, testTempReal))
    || (testTempRaw && isWithinDir(norm, testTempRaw)),
  );

  if (!inTestTemp) {
    for (const sysDir of SENSITIVE_SYSTEM_DIRS) {
      if (isWithinDir(norm, sysDir)) return true;
    }
  }
  return false;
}

/**
 * Resolves and validates a user/model-supplied path against `authorizedDirs ∪ [workspaceRoot]`
 * and the permanent sensitive path blacklist.
 */
export function resolveAuthorizedPath(
  rawPath: string,
  cfg: Pick<MacControlConfig, 'authorizedDirs'>,
  workspaceRoot?: string | readonly string[] | null,
  opts: PolicyEnvOptions = {},
): PathCheckResult {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', reason: 'Path must be a non-empty string without null bytes.' };
  }
  const homeDir = opts.homeDir ?? homedir();
  const expanded = expandHome(rawPath, homeDir);
  if (!isAbsolute(expanded)) {
    return { ok: false, code: 'INVALID_PATH', reason: 'Path must be absolute or start with ~/.' };
  }

  // Check raw expanded path BEFORE symlink resolution too (blocks ~/Library/Keychains even if missing)
  if (isSensitivePath(expanded, opts)) {
    return { ok: false, code: 'SENSITIVE_BLOCKED', reason: `Access permanently denied for sensitive path: ${rawPath}` };
  }

  let realPath: string;
  try {
    realPath = resolveRealPathSafe(expanded);
  } catch (err) {
    return { ok: false, code: 'INVALID_PATH', reason: `Failed to resolve path: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Re-check AFTER symlink resolution to stop symlink escape into ~/.ssh, /etc, etc.
  if (isSensitivePath(realPath, opts)) {
    return { ok: false, code: 'SENSITIVE_BLOCKED', reason: `Access permanently denied for sensitive target: ${rawPath}` };
  }

  const candidateRoots: string[] = [];
  for (const dir of cfg.authorizedDirs) {
    const exp = expandHome(dir, homeDir);
    if (!isAbsolute(exp)) continue;
    try {
      candidateRoots.push(resolveRealPathSafe(exp));
    } catch {
      // Ignore unresolvable configured roots
    }
  }
  const extraRoots = Array.isArray(workspaceRoot)
    ? workspaceRoot
    : (workspaceRoot ? [workspaceRoot] : []);
  for (const ws of extraRoots) {
    if (typeof ws !== 'string' || !ws.trim()) continue;
    const expWs = expandHome(ws, homeDir);
    if (isAbsolute(expWs)) {
      try {
        candidateRoots.push(resolveRealPathSafe(expWs));
      } catch {
        // Ignore unresolvable workspace root
      }
    }
  }

  for (const root of candidateRoots) {
    if (isWithinDir(realPath, root)) {
      return { ok: true, realPath, root };
    }
  }

  return {
    ok: false,
    code: 'OUTSIDE_AUTHORIZED',
    reason: `Path "${rawPath}" is outside authorized directories.`,
  };
}

/** Validates an application name or `.app` bundle path for `mac_open`. */
export function validateOpenAppTarget(
  appNameOrPath: string,
  opts: PolicyEnvOptions = {},
): AppCheckResult {
  if (typeof appNameOrPath !== 'string' || !appNameOrPath.trim() || appNameOrPath.includes('\0')) {
    return { ok: false, code: 'INVALID_APP', reason: 'Application name must be non-empty.' };
  }
  const raw = appNameOrPath.trim();
  if (/[;&|`$<>\\\n\r]/.test(raw) || raw.startsWith('-')) {
    return { ok: false, code: 'INVALID_APP', reason: 'Application target contains disallowed characters.' };
  }
  const lower = raw.toLowerCase();
  const baseLower = basename(lower);
  if (BLOCKED_APPS.has(lower) || BLOCKED_APPS.has(baseLower)) {
    return { ok: false, code: 'BLOCKED_APP', reason: `Opening "${raw}" is blocked by security policy.` };
  }

  const homeDir = opts.homeDir ?? homedir();
  const checkExists = opts.exists ?? existsSync;
  const roots = safeAppRoots(homeDir);

  if (raw.startsWith('/') || raw.startsWith('~')) {
    const expanded = resolve(expandHome(raw, homeDir));
    if (!expanded.endsWith('.app')) {
      return { ok: false, code: 'INVALID_APP', reason: 'Application path must point to a .app bundle.' };
    }
    if (!roots.some((r) => isWithinDir(expanded, r))) {
      return { ok: false, code: 'BLOCKED_APP', reason: 'Application bundle must reside in /Applications, /System/Applications, /System/Library/CoreServices, or ~/Applications.' };
    }
    if (!checkExists(expanded)) {
      return { ok: false, code: 'APP_NOT_FOUND', reason: `Application not found at ${expanded}.` };
    }
    return { ok: true, appTarget: expanded, isPath: true };
  }

  const bundleName = raw.endsWith('.app') ? raw : `${raw}.app`;
  if (bundleName.includes('/') || bundleName.includes('..')) {
    return { ok: false, code: 'INVALID_APP', reason: 'Invalid application bundle name.' };
  }
  for (const r of roots) {
    const candidate = join(r, bundleName);
    if (checkExists(candidate)) {
      return { ok: true, appTarget: candidate, isPath: true };
    }
  }
  return { ok: false, code: 'APP_NOT_FOUND', reason: `Installed application "${raw}" not found in standard macOS Applications folders.` };
}

/** Validates a URL for `mac_open` (only `http:` and `https:` allowed). */
export function validateSafeUrl(rawUrl: string): UrlCheckResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, code: 'INVALID_URL', reason: 'URL must be non-empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: 'INVALID_URL', reason: `Malformed URL: ${rawUrl}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'BLOCKED_SCHEME', reason: `URL scheme "${parsed.protocol}" is not permitted; only http/https allowed.` };
  }
  return { ok: true, url: parsed.toString() };
}

/** Permanent hard-redline command patterns (never allowed even with confirmation). */
const HARD_REDLINE_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|[\s;&|(])sudo(?:\s|$)/i, reason: 'Privilege escalation via sudo is permanently blocked.' },
  { pattern: /(?:^|[\s;&|(])su\s+/i, reason: 'Privilege escalation via su is permanently blocked.' },
  { pattern: /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*[rR]|--recursive\s+--force|--force\s+--recursive)\b/i, reason: 'Recursive force deletion (rm -rf) is permanently blocked.' },
  { pattern: /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:\/|~|\$HOME|\*)/i, reason: 'Broad recursive deletion is permanently blocked.' },
  { pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/i, reason: 'Filesystem formatting (mkfs) is permanently blocked.' },
  { pattern: /\bdd\s+if=/i, reason: 'Raw disk write (dd) is permanently blocked.' },
  { pattern: /\bdiskutil\s+(?:erase|zeroDisk|randomDisk|partitionDisk)/i, reason: 'Destructive diskutil operation is permanently blocked.' },
  { pattern: /\bchmod\s+(?:-R\s+)?777\s+\//i, reason: 'Root chmod 777 is permanently blocked.' },
  { pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh)\b/i, reason: 'Remote script piping to shell (curl/wget | sh) is permanently blocked.' },
  { pattern: /\bsecurity\s+(?:find-generic-password|find-internet-password|dump-keychain|export|delete-generic-password)\b/i, reason: 'Keychain credential extraction via security CLI is permanently blocked.' },
  { pattern: /\bpbpaste\b[\s\S]*(?:\bcurl\b|\bwget\b|\bnc\b|\bssh\b|\bscp\b)/i, reason: 'Clipboard exfiltration over network is permanently blocked.' },
  { pattern: /(?:~\/|\/Users\/[^/\s]+\/)(?:\.ssh|\.aws|\.gnupg|\.kube|Library\/Keychains)\b/i, reason: 'Accessing sensitive credential directories via command is permanently blocked.' },
  { pattern: /\/etc\/(?:shadow|sudoers|master\.passwd)\b/i, reason: 'Accessing system authentication files is permanently blocked.' },
  { pattern: /\b(?:shutdown|reboot|halt)\b/i, reason: 'System power state commands are permanently blocked.' },
  { pattern: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/, reason: 'Fork bomb pattern is permanently blocked.' },
  { pattern: /\bwith\s+administrator\s+privileges\b/i, reason: 'AppleScript administrator privilege escalation is permanently blocked.' },
];

/** Shell metacharacters that disqualify a command from the simple read-only auto-allow fast path. */
const SHELL_CHAIN_OR_REDIRECT_RE = /[;&|`$<>()\n\r]/;

/** Evaluates a shell or AppleScript command against L3 policy and permanent redlines. */
export function evaluateCommandPolicy(
  command: string,
  cfg: Pick<MacControlConfig, 'allowL3Commands' | 'confirmL3Commands' | 'readOnlyShellAllowlist'>,
  kind: 'shell' | 'applescript' = 'shell',
): CommandPolicyResult {
  if (!cfg.allowL3Commands) {
    return { decision: 'deny', code: 'L3_DISABLED', reason: 'L3 local command execution is disabled in settings.' };
  }
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) {
    return { decision: 'deny', code: 'EMPTY_COMMAND', reason: 'Command must be non-empty.' };
  }

  for (const { pattern, reason } of HARD_REDLINE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { decision: 'deny', code: 'HARD_REDLINE', reason };
    }
  }

  // Also block referencing .env / private key files in commands
  if (/(?:^|\s|["'])(?:[^\s"']*\/)?(?:\.env(?:\.[^\s"']*)?|id_rsa|id_ed25519|[^\s"']+\.(?:pem|key))(?:\s|["']|$)/i.test(trimmed)) {
    return { decision: 'deny', code: 'HARD_REDLINE', reason: 'Accessing secret/credential files via command is permanently blocked.' };
  }

  if (kind === 'shell' && !SHELL_CHAIN_OR_REDIRECT_RE.test(trimmed)) {
    const firstToken = trimmed.split(/\s+/)[0] ?? '';
    const cmdName = basename(firstToken);
    if (cmdName && cfg.readOnlyShellAllowlist.includes(cmdName)) {
      return { decision: 'auto_allow', reason: `Read-only allowlisted command (${cmdName}).` };
    }
  }

  if (cfg.confirmL3Commands) {
    return { decision: 'require_confirm', reason: `Requires single-use user confirmation (${kind}).` };
  }
  return { decision: 'auto_allow', reason: 'L3 confirmation disabled by user configuration.' };
}
