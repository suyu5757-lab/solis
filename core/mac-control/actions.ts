/**
 * Dependency-injectable macOS execution layer for `mac-control` (L1 + L2 + L3).
 *
 * Security invariants:
 *   - All L1/L2 operations use `execFile` with argument arrays (zero shell string concatenation).
 *   - All filesystem operations validate every path via `resolveAuthorizedPath`.
 *   - Zero permanent deletion: `trash` moves items to macOS Trash via Finder AppleScript.
 *   - L3 commands enforce `evaluateCommandPolicy`, confirmation gate, timeout, and 16KB output cap.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { MacControlConfig } from './config.ts';
import {
  evaluateCommandPolicy,
  isSensitivePath,
  resolveAuthorizedPath,
  validateOpenAppTarget,
  validateSafeUrl,
  type PathCheckResult,
  type PolicyEnvOptions,
} from './policy.ts';

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number; input?: string },
) => Promise<ExecFileResult>;

export type ConfirmFn = (question: string) => Promise<boolean>;

export type AuthorizeDirDecision = 'once' | 'always' | 'deny';
export type AuthorizeDirFn = (dirPath: string, actionLabel: string) => Promise<AuthorizeDirDecision>;

export interface MacControlExecutorDeps {
  execFile?: ExecFileFn;
  confirm?: ConfirmFn;
  authorizeDir?: AuthorizeDirFn;
  policyEnv?: PolicyEnvOptions;
  workspaceRoot?: () => string | null;
  extraAuthorizedRoots?: () => readonly string[];
}

export interface ActionResult {
  ok: boolean;
  code?: string;
  data?: Record<string, unknown>;
  error?: string;
}

const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_FIND_ENTRIES = 100;

export const defaultExecFile: ExecFileFn = (file, args, options = {}) => new Promise((resolve, reject) => {
  const child = nodeExecFile(
    file,
    [...args],
    {
      timeout: options.timeout ?? 15_000,
      maxBuffer: options.maxBuffer ?? 512 * 1024,
      encoding: 'utf8',
    },
    (error, stdout, stderr) => {
      if (error) {
        const msg = stderr?.trim() || error.message || String(error);
        reject(new Error(msg));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    },
  );
  if (options.input !== undefined && child.stdin) {
    child.stdin.end(options.input);
  }
});

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  return {
    text: buf.subarray(0, maxBytes).toString('utf8') + '\n...[truncated]',
    truncated: true,
  };
}

export class MacControlActions {
  private readonly execFile: ExecFileFn;
  private readonly confirm: ConfirmFn;
  private readonly authorizeDir?: AuthorizeDirFn;
  private readonly policyEnv: PolicyEnvOptions;
  private readonly workspaceRoot: () => string | null;
  private readonly extraAuthorizedRoots: () => readonly string[];

  constructor(deps: MacControlExecutorDeps = {}) {
    this.execFile = deps.execFile ?? defaultExecFile;
    this.confirm = deps.confirm ?? (async () => false);
    this.authorizeDir = deps.authorizeDir;
    this.policyEnv = deps.policyEnv ?? {};
    this.workspaceRoot = deps.workspaceRoot ?? (() => null);
    this.extraAuthorizedRoots = deps.extraAuthorizedRoots ?? (() => []);
  }

  private builtinRoots(): readonly string[] {
    const roots: string[] = [];
    const ws = this.workspaceRoot();
    if (ws) roots.push(ws);
    for (const extra of this.extraAuthorizedRoots()) {
      if (extra) roots.push(extra);
    }
    return roots;
  }

  /**
   * Validates `rawPath` against configured authorized dirs + built-in roots.
   * When a non-sensitive path is outside authorized directories and `authorizeDir`
   * is provided, asks once with `once` / `always` / `deny`. Permanent sensitive
   * redlines (`SENSITIVE_BLOCKED`) are never prompted and always rejected.
   */
  private async ensureAuthorizedPath(
    rawPath: string,
    cfg: Pick<MacControlConfig, 'authorizedDirs'>,
    opts: { treatAsDir?: boolean; actionLabel: string },
  ): Promise<{ check: PathCheckResult; approvedDir?: string }> {
    const initial = resolveAuthorizedPath(rawPath, cfg, this.builtinRoots(), this.policyEnv);
    if (initial.ok || initial.code !== 'OUTSIDE_AUTHORIZED' || !this.authorizeDir) {
      return { check: initial };
    }

    const homeDir = this.policyEnv.homeDir ?? homedir();
    const trimmed = rawPath.trim();
    const expanded = trimmed === '~'
      ? homeDir
      : trimmed.startsWith('~/')
        ? join(homeDir, trimmed.slice(2))
        : resolve(trimmed);
    let candidateDir = expanded;
    if (!opts.treatAsDir) {
      try {
        if (!statSync(expanded).isDirectory()) candidateDir = dirname(expanded);
      } catch {
        candidateDir = dirname(expanded);
      }
    }
    if (isSensitivePath(candidateDir, this.policyEnv)) {
      return {
        check: {
          ok: false,
          code: 'SENSITIVE_BLOCKED',
          reason: `Access permanently denied for sensitive directory: ${candidateDir}`,
        },
      };
    }

    const decision = await this.authorizeDir(candidateDir, opts.actionLabel);
    if (decision !== 'once' && decision !== 'always') {
      return { check: initial };
    }
    const rechecked = resolveAuthorizedPath(
      rawPath,
      { authorizedDirs: [...cfg.authorizedDirs, candidateDir] },
      this.builtinRoots(),
      this.policyEnv,
    );
    return { check: rechecked, approvedDir: rechecked.ok ? candidateDir : undefined };
  }

  /** L1: Open authorized folder/file in Finder or default app, launch/focus an installed app, or open http/https URL. */
  async openTarget(
    args: { kind: 'folder' | 'file' | 'reveal' | 'app' | 'url'; target: string },
    cfg: MacControlConfig,
  ): Promise<ActionResult> {
    const kind = args.kind;
    const rawTarget = typeof args.target === 'string' ? args.target.trim() : '';
    if (!rawTarget) return { ok: false, code: 'INVALID_ARGS', error: 'target is required.' };

    if (kind === 'url') {
      const checked = validateSafeUrl(rawTarget);
      if (!checked.ok) return { ok: false, code: checked.code, error: checked.reason };
      await this.execFile('/usr/bin/open', [checked.url]);
      return { ok: true, data: { kind, target: checked.url } };
    }

    if (kind === 'app') {
      const checked = validateOpenAppTarget(rawTarget, this.policyEnv);
      if (!checked.ok) return { ok: false, code: checked.code, error: checked.reason };
      await this.execFile('/usr/bin/open', ['-a', checked.appTarget]);
      return { ok: true, data: { kind, target: checked.appTarget } };
    }

    if (kind === 'folder' || kind === 'file' || kind === 'reveal') {
      const { check: checked } = await this.ensureAuthorizedPath(rawTarget, cfg, {
        treatAsDir: kind === 'folder',
        actionLabel: kind === 'folder' ? '打开文件夹' : kind === 'reveal' ? '在访达显示文件' : '打开文件',
      });
      if (!checked.ok) return { ok: false, code: checked.code, error: checked.reason };
      const openArgs = kind === 'reveal' ? ['-R', checked.realPath] : [checked.realPath];
      await this.execFile('/usr/bin/open', openArgs);
      return { ok: true, data: { kind, path: checked.realPath } };
    }

    return { ok: false, code: 'INVALID_KIND', error: `Unsupported open kind: ${String(kind)}` };
  }

  /** L1: List directory entries inside an authorized directory (capped at 200 items, skipping sensitive files). */
  async listDirectory(
    args: { path: string; includeHidden?: boolean; limit?: number },
    cfg: MacControlConfig,
  ): Promise<ActionResult> {
    const { check: checked } = await this.ensureAuthorizedPath(args.path, cfg, {
      treatAsDir: true,
      actionLabel: '查看目录列表',
    });
    if (!checked.ok) return { ok: false, code: checked.code, error: checked.reason };

    const limit = Math.max(1, Math.min(MAX_LIST_ENTRIES, Number(args.limit) || MAX_LIST_ENTRIES));
    const includeHidden = args.includeHidden === true;

    let dirents;
    try {
      dirents = readdirSync(checked.realPath, { withFileTypes: true });
    } catch (err) {
      return { ok: false, code: 'READ_FAILED', error: err instanceof Error ? err.message : String(err) };
    }

    const entries: Array<{ name: string; type: 'dir' | 'file' | 'symlink' | 'other'; size?: number; mtime?: string }> = [];
    for (const d of dirents) {
      if (!includeHidden && d.name.startsWith('.')) continue;
      const full = join(checked.realPath, d.name);
      if (isSensitivePath(full, this.policyEnv)) continue;
      let size: number | undefined;
      let mtime: string | undefined;
      try {
        const st = statSync(full);
        size = st.isFile() ? st.size : undefined;
        mtime = st.mtime.toISOString();
      } catch {
        // Skip unreadable stat
      }
      entries.push({
        name: d.name,
        type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : d.isSymbolicLink() ? 'symlink' : 'other',
        ...(size !== undefined ? { size } : {}),
        ...(mtime !== undefined ? { mtime } : {}),
      });
      if (entries.length >= limit) break;
    }

    return {
      ok: true,
      data: {
        path: checked.realPath,
        count: entries.length,
        truncated: dirents.length > entries.length,
        entries,
      },
    };
  }

  /** L1: Recursively search files by keyword or extension inside an authorized directory. */
  async findFiles(
    args: { path: string; query?: string; extension?: string; maxDepth?: number; limit?: number },
    cfg: MacControlConfig,
  ): Promise<ActionResult> {
    const { check: checked, approvedDir } = await this.ensureAuthorizedPath(args.path, cfg, {
      treatAsDir: true,
      actionLabel: '搜索目录文件',
    });
    if (!checked.ok) return { ok: false, code: checked.code, error: checked.reason };
    const effectiveCfg = approvedDir
      ? { ...cfg, authorizedDirs: [...cfg.authorizedDirs, approvedDir] }
      : cfg;

    const queryLower = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const extLower = typeof args.extension === 'string'
      ? args.extension.trim().toLowerCase().replace(/^\./, '')
      : '';
    const maxDepth = Math.max(1, Math.min(8, Number(args.maxDepth) || 4));
    const limit = Math.max(1, Math.min(MAX_FIND_ENTRIES, Number(args.limit) || 50));

    const matches: Array<{ path: string; name: string; type: 'dir' | 'file' }> = [];
    const walk = (dir: string, depth: number) => {
      if (depth > maxDepth || matches.length >= limit) return;
      let dirents;
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (matches.length >= limit) return;
        if (d.name.startsWith('.')) continue;
        const full = join(dir, d.name);
        if (isSensitivePath(full, this.policyEnv)) continue;
        // Skip symlinks pointing outside authorized dirs
        if (d.isSymbolicLink()) {
          const symCheck = resolveAuthorizedPath(full, effectiveCfg, this.builtinRoots(), this.policyEnv);
          if (!symCheck.ok) continue;
        }
        const nameLower = d.name.toLowerCase();
        const queryOk = !queryLower || nameLower.includes(queryLower);
        const extOk = !extLower || (d.isFile() && nameLower.endsWith(`.${extLower}`));
        if (queryOk && extOk) {
          matches.push({ path: full, name: d.name, type: d.isDirectory() ? 'dir' : 'file' });
        }
        if (d.isDirectory()) {
          walk(full, depth + 1);
        }
      }
    };

    walk(checked.realPath, 1);
    return {
      ok: true,
      data: {
        root: checked.realPath,
        count: matches.length,
        truncated: matches.length >= limit,
        matches,
      },
    };
  }

  /** L1: Safely read a UTF-8 text file inside an authorized directory (bounded by `maxReadBytes`). */
  async readTextFile(
    args: { path: string; maxBytes?: number },
    cfg: MacControlConfig,
  ): Promise<ActionResult> {
    const { check: checked } = await this.ensureAuthorizedPath(args.path, cfg, {
      treatAsDir: false,
      actionLabel: '读取文本文件',
    });
    if (!checked.ok) return { ok: false, code: checked.code, error: checked.reason };

    const cap = Math.max(1024, Math.min(cfg.maxReadBytes, Number(args.maxBytes) || cfg.maxReadBytes));
    try {
      const st = statSync(checked.realPath);
      if (!st.isFile()) {
        return { ok: false, code: 'NOT_A_FILE', error: 'Target path is not a regular file.' };
      }
      const raw = readFileSync(checked.realPath);
      const sliced = raw.byteLength > cap ? raw.subarray(0, cap) : raw;
      return {
        ok: true,
        data: {
          path: checked.realPath,
          size: raw.byteLength,
          truncated: raw.byteLength > cap,
          content: sliced.toString('utf8'),
        },
      };
    } catch (err) {
      return { ok: false, code: 'READ_FAILED', error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * L2: Organize files inside authorized directories (`mkdir`, `move`, `rename`, `copy`, `trash`).
   * Permanent deletion is NEVER implemented; `trash` uses macOS Finder AppleScript with optional confirmation.
   */
  async organizeFile(
    args: { action: 'mkdir' | 'move' | 'rename' | 'copy' | 'trash'; source: string; destination?: string },
    cfg: MacControlConfig,
  ): Promise<ActionResult> {
    const { check: srcChecked, approvedDir: srcApprovedDir } = await this.ensureAuthorizedPath(args.source, cfg, {
      treatAsDir: args.action === 'mkdir',
      actionLabel: `文件整理（${args.action}）`,
    });
    if (!srcChecked.ok) return { ok: false, code: srcChecked.code, error: srcChecked.reason };
    const effectiveCfg = srcApprovedDir
      ? { ...cfg, authorizedDirs: [...cfg.authorizedDirs, srcApprovedDir] }
      : cfg;

    if (args.action === 'trash') {
      if (cfg.confirmTrash) {
        const approved = await this.confirm(`确定要将「${basename(srcChecked.realPath)}」移入废纸篓吗？\n路径：${srcChecked.realPath}`);
        if (!approved) {
          return { ok: false, code: 'USER_DENIED', error: 'User declined moving item to Trash.' };
        }
      }
      await this.execFile('/usr/bin/osascript', [
        '-e', 'on run argv',
        '-e', 'tell application "Finder" to move POSIX file (item 1 of argv) to trash',
        '-e', 'end run',
        '--',
        srcChecked.realPath,
      ]);
      return { ok: true, data: { action: 'trash', path: srcChecked.realPath } };
    }

    if (!cfg.autoAllowL2Organize) {
      const approved = await this.confirm(`允许执行文件整理操作（${args.action}）？\n目标：${srcChecked.realPath}`);
      if (!approved) {
        return { ok: false, code: 'USER_DENIED', error: 'User declined file organization action.' };
      }
    }

    if (args.action === 'mkdir') {
      mkdirSync(srcChecked.realPath, { recursive: true });
      return { ok: true, data: { action: 'mkdir', path: srcChecked.realPath } };
    }

    if (args.action === 'move' || args.action === 'rename' || args.action === 'copy') {
      if (!args.destination || typeof args.destination !== 'string') {
        return { ok: false, code: 'INVALID_ARGS', error: `destination is required for ${args.action}.` };
      }
      const { check: dstChecked } = await this.ensureAuthorizedPath(args.destination, effectiveCfg, {
        treatAsDir: false,
        actionLabel: `文件整理目标目录（${args.action}）`,
      });
      if (!dstChecked.ok) return { ok: false, code: dstChecked.code, error: dstChecked.reason };
      if (args.action === 'copy') {
        copyFileSync(srcChecked.realPath, dstChecked.realPath);
      } else {
        renameSync(srcChecked.realPath, dstChecked.realPath);
      }
      return {
        ok: true,
        data: { action: args.action, source: srcChecked.realPath, destination: dstChecked.realPath },
      };
    }

    return { ok: false, code: 'INVALID_ACTION', error: `Unsupported organize action: ${String(args.action)}` };
  }

  /** L1: macOS system controls (running apps, clipboard, volume, dark mode, Apple Shortcuts). */
  async systemControl(
    args: {
      action: 'running_apps' | 'clipboard_read' | 'clipboard_write' | 'volume_get' | 'volume_set' | 'dark_mode_get' | 'dark_mode_set' | 'run_shortcut';
      value?: string | number | boolean;
    },
  ): Promise<ActionResult> {
    switch (args.action) {
      case 'running_apps': {
        const res = await this.execFile('/usr/bin/osascript', [
          '-e',
          'tell application "System Events" to get name of (processes where background only is false)',
        ]);
        const apps = res.stdout.split(',').map((s) => s.trim()).filter(Boolean);
        return { ok: true, data: { action: args.action, apps } };
      }
      case 'clipboard_read': {
        const res = await this.execFile('/usr/bin/pbpaste', []);
        const capped = truncateUtf8(res.stdout, MAX_COMMAND_OUTPUT_BYTES);
        return { ok: true, data: { action: args.action, text: capped.text, truncated: capped.truncated } };
      }
      case 'clipboard_write': {
        const text = typeof args.value === 'string' ? args.value : String(args.value ?? '');
        await this.execFile('/usr/bin/pbcopy', [], { input: text });
        return { ok: true, data: { action: args.action, bytes: Buffer.byteLength(text, 'utf8') } };
      }
      case 'volume_get': {
        const res = await this.execFile('/usr/bin/osascript', ['-e', 'output volume of (get volume settings)']);
        return { ok: true, data: { action: args.action, volume: Number.parseInt(res.stdout.trim(), 10) } };
      }
      case 'volume_set': {
        const raw = Number(args.value);
        if (!Number.isFinite(raw)) return { ok: false, code: 'INVALID_ARGS', error: 'volume must be a number 0–100.' };
        const vol = Math.max(0, Math.min(100, Math.round(raw)));
        await this.execFile('/usr/bin/osascript', ['-e', `set volume output volume ${vol}`]);
        return { ok: true, data: { action: args.action, volume: vol } };
      }
      case 'dark_mode_get': {
        const res = await this.execFile('/usr/bin/osascript', [
          '-e',
          'tell application "System Events" to tell appearance preferences to get dark mode',
        ]);
        return { ok: true, data: { action: args.action, darkMode: res.stdout.trim().toLowerCase() === 'true' } };
      }
      case 'dark_mode_set': {
        const enabled = args.value === true || args.value === 'true';
        await this.execFile('/usr/bin/osascript', [
          '-e',
          `tell application "System Events" to tell appearance preferences to set dark mode to ${enabled ? 'true' : 'false'}`,
        ]);
        return { ok: true, data: { action: args.action, darkMode: enabled } };
      }
      case 'run_shortcut': {
        const name = typeof args.value === 'string' ? args.value.trim() : '';
        if (!name || /[\0\n\r]/.test(name)) {
          return { ok: false, code: 'INVALID_ARGS', error: 'Shortcut name must be a non-empty single-line string.' };
        }
        const res = await this.execFile('/usr/bin/shortcuts', ['run', name], { timeout: 30_000 });
        const capped = truncateUtf8(res.stdout, MAX_COMMAND_OUTPUT_BYTES);
        return { ok: true, data: { action: args.action, shortcut: name, output: capped.text, truncated: capped.truncated } };
      }
      default:
        return { ok: false, code: 'INVALID_ACTION', error: `Unsupported system action: ${String(args.action)}` };
    }
  }

  /** L3: Controlled local shell or AppleScript execution with hard redlines, confirmation gate, timeout, and 16KB cap. */
  async runControlledCommand(
    args: { kind?: 'shell' | 'applescript'; command: string },
    cfg: MacControlConfig,
  ): Promise<ActionResult> {
    const kind = args.kind === 'applescript' ? 'applescript' : 'shell';
    const verdict = evaluateCommandPolicy(args.command, cfg, kind);
    if (verdict.decision === 'deny') {
      return { ok: false, code: verdict.code, error: verdict.reason };
    }

    if (verdict.decision === 'require_confirm') {
      const preview = args.command.length > 180 ? `${args.command.slice(0, 180)}…` : args.command;
      const approved = await this.confirm(`允许执行本机 ${kind === 'applescript' ? 'AppleScript' : 'Shell'} 命令吗？\n${preview}`);
      if (!approved) {
        return { ok: false, code: 'USER_DENIED', error: 'User declined local command execution.' };
      }
    }

    try {
      const execResult = kind === 'applescript'
        ? await this.execFile('/usr/bin/osascript', ['-e', args.command], { timeout: cfg.commandTimeoutMs })
        : await this.execFile('/bin/zsh', ['-lc', args.command], { timeout: cfg.commandTimeoutMs });
      const out = truncateUtf8(execResult.stdout, MAX_COMMAND_OUTPUT_BYTES);
      const err = truncateUtf8(execResult.stderr, MAX_COMMAND_OUTPUT_BYTES);
      return {
        ok: true,
        data: {
          kind,
          stdout: out.text,
          stderr: err.text,
          truncated: out.truncated || err.truncated,
        },
      };
    } catch (err) {
      return {
        ok: false,
        code: 'EXEC_FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
