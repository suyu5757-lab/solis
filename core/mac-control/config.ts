/**
 * Configuration schema & defaults for the native `mac-control` World (`worlds.mac-control.*`).
 *
 * Implements the 3-tier macOS personal assistant permission model:
 *   - L1: Direct open & read inside authorized directories, apps, clipboard, system controls
 *   - L2: Organize files (mkdir, move, rename, copy, move-to-Trash — never permanent delete)
 *   - L3: Controlled local shell / AppleScript execution with confirmation gate & hard redlines
 */
import { getByPath, type ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';

export interface MacControlConfig {
  /** Authorized local directories (supports `~` prefix). Default: Desktop, Documents, Downloads. */
  authorizedDirs: string[];
  /** Allow L2 file organization (mkdir/move/rename/copy) inside authorizedDirs without extra prompt. */
  autoAllowL2Organize: boolean;
  /** Require confirmation bubble before moving files to macOS Trash. */
  confirmTrash: boolean;
  /** Enable L3 controlled local command / AppleScript execution. */
  allowL3Commands: boolean;
  /** Require per-call confirmation bubble before running non-allowlisted L3 commands. */
  confirmL3Commands: boolean;
  /** Read-only shell commands that may run without confirmation when no chaining/redirection is used. */
  readOnlyShellAllowlist: string[];
  /** Maximum bytes returned by `mac_fs_read`. */
  maxReadBytes: number;
  /** Maximum execution time in milliseconds for L3 commands. */
  commandTimeoutMs: number;
}

export const DEFAULT_AUTHORIZED_DIRS: readonly string[] = Object.freeze([
  '~/Desktop',
  '~/Documents',
  '~/Downloads',
]);

export const DEFAULT_READONLY_SHELL_ALLOWLIST: readonly string[] = Object.freeze([
  'ls',
  'pwd',
  'df',
  'du',
  'sw_vers',
  'date',
  'mdfind',
  'stat',
  'file',
  'wc',
  'head',
  'tail',
]);

export const MAC_CONTROL_DEFAULTS: Readonly<MacControlConfig> = Object.freeze({
  authorizedDirs: [...DEFAULT_AUTHORIZED_DIRS],
  autoAllowL2Organize: true,
  confirmTrash: true,
  allowL3Commands: true,
  confirmL3Commands: true,
  readOnlyShellAllowlist: [...DEFAULT_READONLY_SHELL_ALLOWLIST],
  maxReadBytes: 256 * 1024,
  commandTimeoutMs: 30_000,
});

function readStringList(value: unknown, fallback: readonly string[]): string[] {
  if (Array.isArray(value)) {
    const cleaned = value
      .filter((item): item is string => typeof item === 'string')
      .map((s) => s.trim())
      .filter(Boolean);
    return cleaned;
  }
  if (typeof value === 'string') {
    const cleaned = value
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    return cleaned;
  }
  return [...fallback];
}

function readBool(root: Record<string, unknown>, path: string, fallback: boolean): boolean {
  const v = getByPath(root, path);
  return typeof v === 'boolean' ? v : fallback;
}

function readInt(root: Record<string, unknown>, path: string, fallback: number, min: number, max: number): number {
  const v = getByPath(root, path);
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

export function readMacControlConfig(config: unknown): MacControlConfig {
  const root = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  const rawDirs = getByPath(root, 'worlds.mac-control.authorizedDirs');
  const rawAllow = getByPath(root, 'worlds.mac-control.readOnlyShellAllowlist');
  return {
    authorizedDirs: rawDirs !== undefined
      ? readStringList(rawDirs, DEFAULT_AUTHORIZED_DIRS)
      : [...DEFAULT_AUTHORIZED_DIRS],
    autoAllowL2Organize: readBool(root, 'worlds.mac-control.autoAllowL2Organize', MAC_CONTROL_DEFAULTS.autoAllowL2Organize),
    confirmTrash: readBool(root, 'worlds.mac-control.confirmTrash', MAC_CONTROL_DEFAULTS.confirmTrash),
    allowL3Commands: readBool(root, 'worlds.mac-control.allowL3Commands', MAC_CONTROL_DEFAULTS.allowL3Commands),
    confirmL3Commands: readBool(root, 'worlds.mac-control.confirmL3Commands', MAC_CONTROL_DEFAULTS.confirmL3Commands),
    readOnlyShellAllowlist: rawAllow !== undefined
      ? readStringList(rawAllow, DEFAULT_READONLY_SHELL_ALLOWLIST)
      : [...DEFAULT_READONLY_SHELL_ALLOWLIST],
    maxReadBytes: readInt(root, 'worlds.mac-control.maxReadBytes', MAC_CONTROL_DEFAULTS.maxReadBytes, 4096, 2 * 1024 * 1024),
    commandTimeoutMs: readInt(root, 'worlds.mac-control.commandTimeoutMs', MAC_CONTROL_DEFAULTS.commandTimeoutMs, 1000, 120_000),
  };
}

const K = 'worlds.mac-control';

export function macControlConfigGroup(language: Language = 'zh'): ConfigGroup {
  const en = language === 'en';
  return {
    id: 'world:mac-control',
    owner: 'world:mac-control',
    schema: {
      type: 'object',
      title: en ? 'Mac Control & Authorized Folders' : 'Mac 本机控制与授权目录',
      properties: {
        [`${K}.authorizedDirs`]: {
          type: 'string',
          title: en ? 'Authorized Folders' : '已授权本地目录',
          description: en
            ? 'Folders Xi can open, inspect, and organize (comma or newline separated; ~/.ssh and Keychains are always blocked).'
            : '允许 Xi 打开、查看与整理的本地目录（支持逗号或换行分隔；~/.ssh、钥匙串等敏感路径永久拦截）。',
          'x-path': { kind: 'directory' },
          'x-hot': true,
        },
        [`${K}.autoAllowL2Organize`]: {
          type: 'boolean',
          title: en ? 'Allow Folder Organization (L2)' : '允许目录内整理文件（L2）',
          description: en
            ? 'Allow creating folders, moving, renaming, and copying files inside authorized directories.'
            : '允许在授权目录内新建文件夹、移动、重命名和复制文件。',
          'x-hot': true,
        },
        [`${K}.confirmTrash`]: {
          type: 'boolean',
          title: en ? 'Confirm Before Moving to Trash' : '移入废纸篓前确认',
          description: en
            ? 'Ask via confirmation bubble before moving any file to macOS Trash (permanent deletion is never allowed).'
            : '将文件移入废纸篓前弹出确认气泡（系统永不执行永久删除）。',
          'x-hot': true,
        },
        [`${K}.allowL3Commands`]: {
          type: 'boolean',
          title: en ? 'Allow Controlled Local Commands (L3)' : '允许受控本机命令（L3）',
          description: en
            ? 'Allow controlled shell and AppleScript execution with hard redline blocks.'
            : '允许执行受控 Shell 与 AppleScript 命令，危险提权与破坏性命令永久拦截。',
          'x-hot': true,
        },
        [`${K}.confirmL3Commands`]: {
          type: 'boolean',
          title: en ? 'Confirm Before Running Local Commands' : '执行本机命令前确认',
          description: en
            ? 'Require single-use confirmation before running non-readonly shell commands or AppleScript.'
            : '执行非只读白名单的 Shell 或 AppleScript 前需要单次确认。',
          'x-hot': true,
        },
        [`${K}.commandTimeoutMs`]: {
          type: 'integer',
          title: en ? 'Command Timeout' : '命令超时时间',
          minimum: 1000,
          maximum: 120000,
          'x-suffix': 'ms',
          'x-hot': true,
        },
      },
    },
  };
}
