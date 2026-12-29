/**
 * Lightweight download watcher for external Gemini web image downloads (e.g. via Chrome
 * extension such as GeminiAutoGen or manual "Download full size" clicks).
 *
 * Usage:
 *   node scripts/watch-creator-downloads.ts --watch-dir ~/Downloads --track xhs-coffee --task xhs_demo_02
 *   node scripts/watch-creator-downloads.ts --watch-dir ~/Downloads --dest /path/to/raw --once
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { computeFileSha256 } from '../core/worlds/creator/post-store.ts';
import { readImageDimensions } from '../core/worlds/creator/upscaler.ts';

export interface WatchDownloadsOptions {
  watchDir: string;
  destDir: string;
  minWidth?: number;
  minHeight?: number;
  filenamePattern?: RegExp;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const DEFAULT_GEMINI_NAME_RE = /(?:gemini|generated|imagen|whisk|creator)/i;

export function archiveMatchingDownloadsOnce(opts: WatchDownloadsOptions): {
  archived: Array<{ source: string; dest: string; sha256: string; width: number; height: number }>;
  skipped: Array<{ source: string; reason: string }>;
} {
  const watchDir = resolve(opts.watchDir);
  const destDir = resolve(opts.destDir);
  const minWidth = opts.minWidth ?? 512;
  const minHeight = opts.minHeight ?? 512;
  const nameRe = opts.filenamePattern ?? DEFAULT_GEMINI_NAME_RE;

  mkdirSync(destDir, { recursive: true });
  const existingHashes = new Set<string>();
  for (const name of readdirSync(destDir)) {
    const sha = computeFileSha256(join(destDir, name));
    if (sha) existingHashes.add(sha);
  }

  const archived: Array<{ source: string; dest: string; sha256: string; width: number; height: number }> = [];
  const skipped: Array<{ source: string; reason: string }> = [];

  if (!existsSync(watchDir)) return { archived, skipped };

  const files = readdirSync(watchDir)
    .filter((f) => IMAGE_EXT_RE.test(f) && !f.startsWith('.') && nameRe.test(f))
    .map((f) => join(watchDir, f))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);

  let nextIdx = readdirSync(destDir).filter((f) => IMAGE_EXT_RE.test(f)).length + 1;

  for (const src of files) {
    const dims = readImageDimensions(src);
    if (!dims) {
      skipped.push({ source: src, reason: 'unreadable_image_header' });
      continue;
    }
    if (dims.width < minWidth || dims.height < minHeight) {
      skipped.push({ source: src, reason: `below_min_resolution (${dims.width}x${dims.height} < ${minWidth}x${minHeight})` });
      continue;
    }
    const sha = computeFileSha256(src);
    if (!sha) {
      skipped.push({ source: src, reason: 'hash_failed' });
      continue;
    }
    if (existingHashes.has(sha)) {
      skipped.push({ source: src, reason: 'duplicate_sha256' });
      continue;
    }
    const ext = extname(src).toLowerCase() || '.png';
    const destName = `raw_${String(nextIdx).padStart(2, '0')}_${basename(src, ext).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 32)}${ext}`;
    const dest = join(destDir, destName);
    copyFileSync(src, dest);
    existingHashes.add(sha);
    nextIdx += 1;
    archived.push({ source: src, dest, sha256: sha, width: dims.width, height: dims.height });
  }

  return { archived, skipped };
}

function parseCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const watchDir = parseCliArg('--watch-dir') || join(homedir(), 'Downloads');
  const track = parseCliArg('--track') || 'xhs-coffee';
  const taskId = parseCliArg('--task') || 'manual_batch';
  const defaultDest = join(
    homedir(),
    'Library',
    'Application Support',
    'Coopanion',
    'home',
    'companion',
    'workspace',
    'creator-ops',
    track,
    'posts',
    taskId,
    'raw',
  );
  const destDir = parseCliArg('--dest') || defaultDest;
  const once = process.argv.includes('--once');
  const minWidth = Number(parseCliArg('--min-width')) || 512;
  const minHeight = Number(parseCliArg('--min-height')) || 512;

  const run = () => {
    const res = archiveMatchingDownloadsOnce({ watchDir, destDir, minWidth, minHeight });
    if (res.archived.length > 0) {
      console.log(JSON.stringify({ event: 'archived', count: res.archived.length, items: res.archived }, null, 2));
    }
  };

  run();
  if (!once) {
    console.log(`[watch-creator-downloads] watching ${watchDir} -> ${destDir} (min ${minWidth}x${minHeight})`);
    watch(watchDir, () => {
      setTimeout(run, 400);
    });
  }
}
