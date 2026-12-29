/**
 * Global tool-receipt truncation middleware & `list_files` entry/char bounding (P1-C).
 *
 * Prevents oversized tool outputs (such as `list_files` returning 17,097 chars) from
 * bloating LLM context or tripping Cortico's 8,000-char warning threshold.
 * Implements an OpenHands-style Truncation-to-File pattern: when any receipt exceeds
 * `maxChars`, the full original output is written to a temp file and replaced with
 * a compact head summary + tail summary + full file path.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolOutcome } from 'cortico/core/types.ts';

export const GLOBAL_TOOL_RECEIPT_MAX_CHARS = 7_800;
export const WORKSPACE_READ_MAX_CHARS = 7_400;
export const LIST_FILES_MAX_ENTRIES = 150;
export const LIST_FILES_MAX_CHARS = 6_000;

export interface TruncateReceiptOptions {
  maxChars?: number;
  headChars?: number;
  tailChars?: number;
  tempDir?: string;
}

export interface TruncatedReceiptResult {
  text: string;
  truncated: boolean;
  originalChars: number;
  fullOutputPath?: string;
}

function sanitizeToolSlug(toolName: string): string {
  return String(toolName || 'tool').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'tool';
}

function persistFullReceipt(toolName: string, content: string, tempDir?: string): string {
  const dir = tempDir || join(tmpdir(), 'coopanion-tool-receipts');
  mkdirSync(dir, { recursive: true });
  const slug = sanitizeToolSlug(toolName);
  const filePath = join(dir, `receipt_${slug}_${Date.now()}_${randomUUID().slice(0, 8)}.txt`);
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

/**
 * Bounds any tool output text to `<= maxChars` (default 7,800).
 * When truncated, persists the full output to a temp file and returns
 * head summary + truncation notice with full file path + tail summary.
 */
export function truncateToolReceiptToFile(
  toolName: string,
  text: string,
  opts: TruncateReceiptOptions = {},
): TruncatedReceiptResult {
  const maxChars = Math.max(512, opts.maxChars ?? GLOBAL_TOOL_RECEIPT_MAX_CHARS);
  if (typeof text !== 'string' || text.length <= maxChars) {
    return { text: String(text ?? ''), truncated: false, originalChars: String(text ?? '').length };
  }

  let fullOutputPath = '';
  try {
    fullOutputPath = persistFullReceipt(toolName, text, opts.tempDir);
  } catch {
    fullOutputPath = '(temp file unavailable)';
  }

  const notice = `\n\n...[truncated ${toolName}: original=${text.length} chars > limit=${maxChars}; full output saved to ${fullOutputPath}]...\n\n`;
  const remaining = Math.max(120, maxChars - notice.length);
  const defaultHead = Math.floor(remaining * 0.58);
  const defaultTail = Math.max(40, remaining - defaultHead);
  let headBudget = opts.headChars !== undefined ? Math.min(opts.headChars, remaining - 40) : defaultHead;
  let tailBudget = opts.tailChars !== undefined ? Math.min(opts.tailChars, remaining - headBudget) : defaultTail;
  if (headBudget + tailBudget > remaining) {
    headBudget = defaultHead;
    tailBudget = defaultTail;
  }

  const head = text.slice(0, headBudget).trimEnd();
  const tail = text.slice(text.length - tailBudget).trimStart();
  let bounded = `${head}${notice}${tail}`;
  if (bounded.length > maxChars) {
    bounded = bounded.slice(0, maxChars);
  }
  return {
    text: bounded,
    truncated: true,
    originalChars: text.length,
    fullOutputPath,
  };
}

export interface BoundListFilesOptions {
  maxEntries?: number;
  maxChars?: number;
  tempDir?: string;
}

/**
 * Bounds `list_files` output by both entry count (default 150 lines) and total char count
 * (default 6,000 chars), preserving complete leading entries in original order without
 * cutting mid-path, appending a structured truncation summary, and spilling the full
 * listing to a temp file when truncated.
 */
export function boundListFilesOutput(
  rawText: string,
  opts: BoundListFilesOptions = {},
): TruncatedReceiptResult {
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? LIST_FILES_MAX_ENTRIES));
  const maxChars = Math.max(128, Math.floor(opts.maxChars ?? LIST_FILES_MAX_CHARS));
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { text: typeof rawText === 'string' ? rawText : '', truncated: false, originalChars: 0 };
  }

  const lines = rawText.split(/\r?\n/);
  const totalEntries = lines.length;
  if (totalEntries <= maxEntries && rawText.length <= maxChars) {
    return { text: rawText, truncated: false, originalChars: rawText.length };
  }

  let fullOutputPath = '';
  try {
    fullOutputPath = persistFullReceipt('list_files', rawText, opts.tempDir);
  } catch {
    fullOutputPath = '(temp file unavailable)';
  }

  const makeNotice = (shownEntries: number, shownChars: number, includePath: boolean): string =>
    includePath
      ? `... [truncated: showing ${shownEntries}/${totalEntries} entries, ${shownChars}/${rawText.length} chars; pass a narrower subdirectory or pattern; full listing: ${fullOutputPath}]`
      : `... [truncated: showing ${shownEntries}/${totalEntries} entries, ${shownChars}/${rawText.length} chars; pass a narrower subdirectory or pattern]`;

  const tryAssemble = (includePath: boolean): { text: string; keptCount: number } => {
    const kept: string[] = [];
    let bodyChars = 0;
    const entryCap = Math.min(totalEntries, maxEntries);
    for (let i = 0; i < entryCap; i += 1) {
      const line = lines[i]!;
      const nextBodyChars = kept.length === 0 ? line.length : bodyChars + 1 + line.length;
      const candidateNotice = makeNotice(kept.length + 1, nextBodyChars, includePath);
      const candidateTotal = nextBodyChars + 1 + candidateNotice.length;
      if (candidateTotal > maxChars) break;
      kept.push(line);
      bodyChars = nextBodyChars;
    }
    const body = kept.join('\n');
    const notice = makeNotice(kept.length, body.length, includePath);
    const assembled = body.length > 0 ? `${body}\n${notice}` : notice;
    return { text: assembled, keptCount: kept.length };
  };

  let result = tryAssemble(true);
  if (result.text.length > maxChars) {
    result = tryAssemble(false);
  }
  if (result.text.length > maxChars) {
    result = { text: result.text.slice(0, maxChars), keptCount: 0 };
  }

  return {
    text: result.text,
    truncated: true,
    originalChars: rawText.length,
    fullOutputPath,
  };
}

/**
 * Middleware helper for World tool handlers: bounds string or `ToolOutcome` results
 * under `GLOBAL_TOOL_RECEIPT_MAX_CHARS` (8,000-char safety margin), updating `sourceMapSpans`
 * cleanly if present so Cortico's strict evidence gate remains satisfied.
 */
export function applyToolReceiptTruncation(
  toolName: string,
  outcome: string | ToolOutcome,
  opts: TruncateReceiptOptions = {},
): string | ToolOutcome {
  if (typeof outcome === 'string') {
    return truncateToolReceiptToFile(toolName, outcome, opts).text;
  }
  if (!outcome || typeof outcome !== 'object' || typeof outcome.text !== 'string') {
    return outcome;
  }
  const maxChars = opts.maxChars ?? GLOBAL_TOOL_RECEIPT_MAX_CHARS;
  if (outcome.text.length <= maxChars) {
    return outcome;
  }
  const res = truncateToolReceiptToFile(toolName, outcome.text, opts);
  const next: ToolOutcome = { ...outcome, text: res.text };
  if (Array.isArray(outcome.sourceMapSpans) && outcome.sourceMapSpans.length > 0) {
    next.sourceMapSpans = [{
      start: 0,
      end: res.text.length,
      digest: createHash('sha256').update(res.text, 'utf8').digest('hex'),
      origin: 'core-generated',
    }];
  }
  return next;
}
