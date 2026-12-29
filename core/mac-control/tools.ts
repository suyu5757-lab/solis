/**
 * Tool declarations for the native `mac-control` World (7 concise L1 + L2 + L3 tools).
 */
import type { ToolDef } from 'cortico/core/types.ts';

export const MAC_CONTROL_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'mac_open',
    tags: ['act'],
    description: 'Open an authorized local folder in Finder, reveal or open a file, launch/focus an installed macOS app, or open an http/https URL in the default browser.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['folder', 'file', 'reveal', 'app', 'url'],
          description: 'What to open: folder (Finder), file (default app), reveal (select in Finder), app (launch/focus macOS app), or url (http/https).',
        },
        target: {
          type: 'string',
          description: 'Authorized path (e.g. ~/Desktop/Projects), app name/path (e.g. Notes or /Applications/JianyingPro.app), or https URL.',
        },
      },
      required: ['kind', 'target'],
    },
  },
  {
    name: 'mac_fs_list',
    tags: ['read'],
    description: 'List files and folders inside an authorized local directory (capped at 200 entries; sensitive files are automatically excluded).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Authorized directory path (e.g. ~/Downloads).' },
        includeHidden: { type: 'boolean', description: 'Include dotfiles except permanently blocked sensitive files.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum entries to return (default 200).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'mac_fs_find',
    tags: ['read'],
    description: 'Search files by name substring or extension inside an authorized local directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Authorized directory path to search within.' },
        query: { type: 'string', description: 'Case-insensitive filename substring filter.' },
        extension: { type: 'string', description: 'Optional file extension filter (e.g. pdf, md).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 8, description: 'Maximum recursion depth (default 4).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum matches to return (default 50).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'mac_fs_read',
    tags: ['read'],
    description: 'Safely read a UTF-8 text file inside an authorized local directory (bounded by maxReadBytes).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Authorized text file path.' },
        maxBytes: { type: 'integer', minimum: 1024, maximum: 2097152, description: 'Optional byte cap.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'mac_fs_organize',
    tags: ['act'],
    description: 'Organize files inside authorized directories: create folder (mkdir), move, rename, copy, or move to macOS Trash (trash; permanent deletion is never supported).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mkdir', 'move', 'rename', 'copy', 'trash'] },
        source: { type: 'string', description: 'Target directory (for mkdir) or source file/folder path.' },
        destination: { type: 'string', description: 'Destination path (required for move, rename, copy).' },
      },
      required: ['action', 'source'],
    },
  },
  {
    name: 'mac_system',
    tags: ['act'],
    description: 'Inspect or adjust macOS system state: running apps, clipboard read/write, output volume (0-100), dark mode, or run an Apple Shortcut.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['running_apps', 'clipboard_read', 'clipboard_write', 'volume_get', 'volume_set', 'dark_mode_get', 'dark_mode_set', 'run_shortcut'],
        },
        value: {
          description: 'Value for clipboard_write (string), volume_set (0-100), dark_mode_set (boolean), or run_shortcut (shortcut name).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'mac_run_command',
    tags: ['act'],
    description: 'Run a controlled local shell command or AppleScript on macOS. Read-only allowlisted shell commands run directly; mutating commands require single-use user confirmation; privilege escalation and destructive commands are permanently blocked.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['shell', 'applescript'], description: 'Execution engine (default: shell).' },
        command: { type: 'string', description: 'Shell command or AppleScript source to execute.' },
      },
      required: ['command'],
    },
  },
];
