/**
 * WorldDefinition for Coopanion's bundled Mac Local Control World (`mac-control`).
 */
import type { Language } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import type { ModelLanguage } from '../language.ts';
import type { MacControlExecutorDeps } from './actions.ts';
import { MAC_CONTROL_DEFAULTS, type MacControlConfig } from './config.ts';
import { MAC_CONTROL_TOOL_DECLS } from './tools.ts';
import { MAC_CONTROL_WORLD_ID, MacControlWorld } from './world.ts';

export const MAC_CONTROL_ID = MAC_CONTROL_WORLD_ID;

export interface MacControlAssembly extends MacControlExecutorDeps {
  modelLanguage: () => ModelLanguage;
  language?: () => Language;
  enabled: () => boolean;
  config: () => MacControlConfig;
  getSkillPlaybooksHint?: () => string | null;
}

const SUMMARIES = {
  mac_open: {
    zh: '在访达打开授权目录、选中或用默认程序打开文件、启动/切换已安装应用或打开安全网址。',
    en: 'Opens an authorized folder/file in Finder, launches an installed macOS app, or opens an http/https URL.',
  },
  mac_fs_list: {
    zh: '列出已授权本地目录内的文件和子目录（自动过滤敏感凭证文件）。',
    en: 'Lists files and subfolders inside an authorized local directory (excluding sensitive credential files).',
  },
  mac_fs_find: {
    zh: '在已授权本地目录内按文件名关键词或后缀递归搜索文件。',
    en: 'Searches files by filename substring or extension inside an authorized local directory.',
  },
  mac_fs_read: {
    zh: '安全读取已授权本地目录内的 UTF-8 文本文件（受字节上限保护）。',
    en: 'Safely reads a UTF-8 text file inside an authorized local directory with a byte cap.',
  },
  mac_fs_organize: {
    zh: '在已授权目录内新建文件夹、移动、重命名、复制或移入废纸篓（永不永久删除）。',
    en: 'Creates folders, moves, renames, copies, or moves files to macOS Trash inside authorized directories.',
  },
  mac_system: {
    zh: '查询运行中应用、读写剪贴板、查询或调节音量与深色模式、运行 Apple 快捷指令。',
    en: 'Checks running apps, reads/writes clipboard, gets/sets volume or dark mode, or runs an Apple Shortcut.',
  },
  mac_run_command: {
    zh: '受控执行本机 Shell 或 AppleScript（只读白名单直通，写命令需单次确认，永久拦截危险提权与破坏命令）。',
    en: 'Runs a controlled local shell command or AppleScript with read-only allowlist, confirmation gate, and permanent redlines.',
  },
} as const;

export function macControlDefinition(assembly: MacControlAssembly): WorldDefinition<WorldSection> {
  return {
    id: MAC_CONTROL_ID,
    get label() {
      const language = assembly.language?.();
      return language === 'zh' || language === 'zh-Hant' ? 'Mac 本机控制' : 'Mac Local Control';
    },
    defaults: () => ({
      enabled: true,
      ...MAC_CONTROL_DEFAULTS,
    }),
    create: () => new MacControlWorld({
      modelLanguage: assembly.modelLanguage,
      enabled: assembly.enabled,
      config: assembly.config,
      execFile: assembly.execFile,
      confirm: assembly.confirm,
      authorizeDir: assembly.authorizeDir,
      policyEnv: assembly.policyEnv,
      workspaceRoot: assembly.workspaceRoot,
      extraAuthorizedRoots: assembly.extraAuthorizedRoots,
      ...(assembly.getSkillPlaybooksHint ? { getSkillPlaybooksHint: assembly.getSkillPlaybooksHint } : {}),
    }),
    describe: {
      tools: describeTools(MAC_CONTROL_TOOL_DECLS, SUMMARIES),
      events: [],
    },
  };
}
