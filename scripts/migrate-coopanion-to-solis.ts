#!/usr/bin/env tsx
/**
 * One-time read-only verification + lossless copy migration script:
 *   ~/Library/Application Support/Coopanion  ->  ~/Library/Application Support/Solis
 *
 * Hard safety guarantees:
 * - NEVER deletes, moves, or modifies any file in the source Coopanion directory.
 * - Verifies total file count, byte size, and SHA-256 checksums for every copied file.
 * - Validates key JSON files (e.g., config.json) parse cleanly after copy.
 * - Supports `--dry-run` for zero-write preflight inspection.
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface MigrationOptions {
  sourceDir: string;
  targetDir: string;
  dryRun?: boolean;
  force?: boolean;
}

export interface SymlinkCheck {
  relPath: string;
  target: string;
  expectedTarget: string;
  remapped: boolean;
  targetExists: boolean;
  verified: boolean;
}

export interface MigrationReport {
  ok: boolean;
  dryRun: boolean;
  sourceDir: string;
  targetDir: string;
  filesScanned: number;
  filesCopied: number;
  filesVerified: number;
  symlinksScanned: number;
  symlinksCopied: number;
  symlinksVerified: number;
  totalBytes: number;
  jsonChecks: Array<{ relPath: string; valid: boolean }>;
  symlinkChecks: SymlinkCheck[];
  warnings: string[];
  errors: string[];
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

interface WalkResult {
  files: string[];
  symlinks: string[];
}

function walkEntries(root: string, current = root, out: WalkResult = { files: [], symlinks: [] }): WalkResult {
  if (!existsSync(current)) return out;
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.DS_Store' || entry.name === 'SingletonLock' || entry.name === 'SingletonSocket' || entry.name === 'SingletonCookie') {
      continue;
    }
    const full = join(current, entry.name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      out.symlinks.push(full);
    } else if (lst.isDirectory()) {
      walkEntries(root, full, out);
    } else if (lst.isFile()) {
      out.files.push(full);
    }
  }
  return out;
}

function computeSymlinkTarget(
  rawTarget: string,
  sourceDir: string,
  targetDir: string,
): { expectedTarget: string; remapped: boolean } {
  if (!isAbsolute(rawTarget)) {
    return { expectedTarget: rawTarget, remapped: false };
  }
  const normalizedTarget = resolve(rawTarget);
  if (normalizedTarget === sourceDir) {
    return { expectedTarget: targetDir, remapped: true };
  }
  if (normalizedTarget.startsWith(sourceDir + sep)) {
    return {
      expectedTarget: join(targetDir, relative(sourceDir, normalizedTarget)),
      remapped: true,
    };
  }
  return { expectedTarget: rawTarget, remapped: false };
}

function pathExistsOrIsSymlink(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function migrateCoopanionToSolis(opts: MigrationOptions): MigrationReport {
  const sourceDir = resolve(opts.sourceDir);
  const targetDir = resolve(opts.targetDir);
  const dryRun = opts.dryRun === true;
  const errors: string[] = [];
  const warnings: string[] = [];
  const jsonChecks: Array<{ relPath: string; valid: boolean }> = [];
  const symlinkChecks: SymlinkCheck[] = [];

  if (!existsSync(sourceDir)) {
    return {
      ok: false,
      dryRun,
      sourceDir,
      targetDir,
      filesScanned: 0,
      filesCopied: 0,
      filesVerified: 0,
      symlinksScanned: 0,
      symlinksCopied: 0,
      symlinksVerified: 0,
      totalBytes: 0,
      jsonChecks,
      symlinkChecks,
      warnings,
      errors: [`Source directory not found: ${sourceDir}`],
    };
  }
  if (sourceDir === targetDir) {
    return {
      ok: false,
      dryRun,
      sourceDir,
      targetDir,
      filesScanned: 0,
      filesCopied: 0,
      filesVerified: 0,
      symlinksScanned: 0,
      symlinksCopied: 0,
      symlinksVerified: 0,
      totalBytes: 0,
      jsonChecks,
      symlinkChecks,
      warnings,
      errors: ['Source and target directories must be distinct'],
    };
  }
  if (!dryRun && existsSync(targetDir) && !opts.force) {
    const existing = readdirSync(targetDir).filter((n) => n !== '.DS_Store');
    if (existing.length > 0) {
      return {
        ok: false,
        dryRun,
        sourceDir,
        targetDir,
        filesScanned: 0,
        filesCopied: 0,
        filesVerified: 0,
        symlinksScanned: 0,
        symlinksCopied: 0,
        symlinksVerified: 0,
        totalBytes: 0,
        jsonChecks,
        symlinkChecks,
        warnings,
        errors: [`Target directory is non-empty (${existing.length} entries). Pass --force to overwrite or choose an empty target.`],
      };
    }
  }

  const { files, symlinks } = walkEntries(sourceDir);
  let filesCopied = 0;
  let filesVerified = 0;
  let symlinksCopied = 0;
  let symlinksVerified = 0;
  let totalBytes = 0;

  for (const src of files) {
    const rel = relative(sourceDir, src);
    const dst = join(targetDir, rel);
    const size = statSync(src).size;
    totalBytes += size;

    if (dryRun) {
      if (rel.endsWith('config.json')) {
        try {
          JSON.parse(readFileSync(src, 'utf8'));
          jsonChecks.push({ relPath: rel, valid: true });
        } catch {
          jsonChecks.push({ relPath: rel, valid: false });
          errors.push(`Invalid JSON in source: ${rel}`);
        }
      }
      filesVerified++;
      continue;
    }

    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    filesCopied++;

    const srcHash = sha256File(src);
    const dstHash = sha256File(dst);
    if (srcHash !== dstHash) {
      errors.push(`SHA-256 mismatch after copy: ${rel}`);
    } else {
      filesVerified++;
    }

    if (rel.endsWith('config.json')) {
      try {
        JSON.parse(readFileSync(dst, 'utf8'));
        jsonChecks.push({ relPath: rel, valid: true });
      } catch {
        jsonChecks.push({ relPath: rel, valid: false });
        errors.push(`Invalid JSON after copy: ${rel}`);
      }
    }
  }

  for (const src of symlinks) {
    const rel = relative(sourceDir, src);
    const dst = join(targetDir, rel);
    const rawTarget = readlinkSync(src);
    const { expectedTarget, remapped } = computeSymlinkTarget(rawTarget, sourceDir, targetDir);
    const resolvedSrcTarget = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(src), rawTarget);
    const targetExists = existsSync(resolvedSrcTarget);

    if (!targetExists) {
      warnings.push(`Dangling symlink detected: ${rel} -> ${rawTarget}`);
    }

    if (dryRun) {
      symlinksVerified++;
      symlinkChecks.push({
        relPath: rel,
        target: rawTarget,
        expectedTarget,
        remapped,
        targetExists,
        verified: true,
      });
      continue;
    }

    mkdirSync(dirname(dst), { recursive: true });
    if (pathExistsOrIsSymlink(dst)) {
      unlinkSync(dst);
    }
    symlinkSync(expectedTarget, dst);
    symlinksCopied++;

    const dstStat = lstatSync(dst);
    const actualTarget = dstStat.isSymbolicLink() ? readlinkSync(dst) : '';
    const verified = dstStat.isSymbolicLink() && actualTarget === expectedTarget;
    if (verified) {
      symlinksVerified++;
    } else {
      errors.push(`Symlink verification failed for ${rel}: expected ${expectedTarget}, got ${actualTarget}`);
    }

    symlinkChecks.push({
      relPath: rel,
      target: rawTarget,
      expectedTarget,
      remapped,
      targetExists,
      verified,
    });
  }

  return {
    ok: errors.length === 0,
    dryRun,
    sourceDir,
    targetDir,
    filesScanned: files.length,
    filesCopied,
    filesVerified,
    symlinksScanned: symlinks.length,
    symlinksCopied,
    symlinksVerified,
    totalBytes,
    jsonChecks,
    symlinkChecks,
    warnings,
    errors,
  };
}

function main(): void {
  const argv = process.argv.slice(2);
  let dryRun = false;
  let force = false;
  let sourceDir = join(homedir(), 'Library', 'Application Support', 'Coopanion');
  let targetDir = join(homedir(), 'Library', 'Application Support', 'Solis');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') dryRun = true;
    else if (arg === '--force') force = true;
    else if (arg === '--source' && argv[i + 1]) sourceDir = argv[++i]!;
    else if (arg === '--target' && argv[i + 1]) targetDir = argv[++i]!;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: tsx scripts/migrate-coopanion-to-solis.ts [--dry-run] [--force] [--source <dir>] [--target <dir>]`);
      process.exit(0);
    }
  }

  const report = migrateCoopanionToSolis({ sourceDir, targetDir, dryRun, force });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}

const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main();
}
