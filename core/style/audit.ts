/**
 * Lightweight asynchronous rotating JSONL audit log for Stage-2 local Style-Rewriter.
 * - Default path: `~/Library/Application Support/Coopanion/logs/style-rewrite-audit.jsonl`
 *   (overridable via `COOPANION_STYLE_AUDIT_LOG` for tests).
 * - Controlled by hot-reloadable config `worlds.wechat.styleRewriteAuditLog` (default: false).
 * - Serialized non-blocking `fs/promises` queue; rotates at 5 MB to `.old.jsonl` (1 backup).
 * - Never throws or blocks the main reply/TTS pipeline.
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type StyleRewriteAuditChannel =
  | 'desktop_voice'
  | 'desktop_text'
  | 'wechat_dm'
  | 'wechat_group';

export interface StyleRewriteAuditEntry {
  ts?: string;
  channel: StyleRewriteAuditChannel;
  turnId?: string;
  chunkIdx?: number;
  route: string;
  model?: string;
  latencyMs?: number;
  fallbackReason?: string;
  raw: string;
  rewritten: string;
}

export const STYLE_REWRITE_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function defaultAuditLogPath(): string {
  const override = process.env.COOPANION_STYLE_AUDIT_LOG?.trim();
  if (override) return override;
  return join(homedir(), 'Library', 'Application Support', 'Coopanion', 'logs', 'style-rewrite-audit.jsonl');
}

function oldAuditLogPath(filePath: string): string {
  if (filePath.endsWith('.jsonl')) {
    return `${filePath.slice(0, -'.jsonl'.length)}.old.jsonl`;
  }
  return `${filePath}.old`;
}

let writeQueue: Promise<void> = Promise.resolve();

/**
 * Enqueues a single paired rewrite record for asynchronous JSONL persistence with 5 MB rotation.
 * No-ops immediately when `enabled` is not `true`.
 */
export function appendStyleRewriteAudit(
  entry: StyleRewriteAuditEntry,
  enabled: boolean,
  opts?: { filePath?: string; maxBytes?: number },
): void {
  if (!enabled) return;
  const filePath = opts?.filePath ?? defaultAuditLogPath();
  const maxBytes = Math.max(1024, opts?.maxBytes ?? STYLE_REWRITE_AUDIT_MAX_BYTES);
  const record = {
    ts: entry.ts ?? new Date().toISOString(),
    channel: entry.channel,
    turnId: entry.turnId ?? null,
    chunkIdx: entry.chunkIdx ?? null,
    route: entry.route,
    model: entry.model ?? null,
    latencyMs: entry.latencyMs ?? null,
    fallbackReason: entry.fallbackReason ?? null,
    raw: entry.raw,
    rewritten: entry.rewritten,
  };
  const line = `${JSON.stringify(record)}\n`;

  writeQueue = writeQueue
    .then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      try {
        const info = await stat(filePath);
        if (info.size >= maxBytes) {
          await rename(filePath, oldAuditLogPath(filePath)).catch(() => undefined);
        }
      } catch {
        // File does not exist yet; appendFile will create it.
      }
      await appendFile(filePath, line, 'utf8');
    })
    .catch(() => undefined);
}

/** Flushes pending audit writes (primarily for deterministic unit tests). */
export function flushStyleRewriteAudit(): Promise<void> {
  return writeQueue;
}
