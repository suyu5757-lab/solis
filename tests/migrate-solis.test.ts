import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateCoopanionToSolis } from '../scripts/migrate-coopanion-to-solis.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('migrate-coopanion-to-solis (Step 3.4 & Step R2)', () => {
  it('performs dry-run inspection and lossless SHA-256-verified copy without mutating source', () => {
    const root = mkdtempSync(join(tmpdir(), 'solis-migrate-'));
    tempDirs.push(root);
    const src = join(root, 'Coopanion');
    const dst = join(root, 'Solis');
    mkdirSync(join(src, 'home', 'companion'), { recursive: true });
    const cfgJson = JSON.stringify({ language: 'zh', features: { desktopCua: false } }, null, 2);
    writeFileSync(join(src, 'home', 'companion', 'config.json'), cfgJson, 'utf8');
    writeFileSync(join(src, 'home', 'companion', 'notes.txt'), 'xi-memory-payload', 'utf8');

    const dry = migrateCoopanionToSolis({ sourceDir: src, targetDir: dst, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.filesScanned).toBe(2);
    expect(dry.filesCopied).toBe(0);
    expect(dry.symlinksScanned).toBe(0);
    expect(dry.jsonChecks).toEqual([{ relPath: join('home', 'companion', 'config.json'), valid: true }]);

    const real = migrateCoopanionToSolis({ sourceDir: src, targetDir: dst, dryRun: false });
    expect(real.ok).toBe(true);
    expect(real.filesCopied).toBe(2);
    expect(real.filesVerified).toBe(2);
    expect(readFileSync(join(dst, 'home', 'companion', 'config.json'), 'utf8')).toBe(cfgJson);
    expect(readFileSync(join(dst, 'home', 'companion', 'notes.txt'), 'utf8')).toBe('xi-memory-payload');
    // Source remains untouched for 1-click rollback
    expect(readFileSync(join(src, 'home', 'companion', 'config.json'), 'utf8')).toBe(cfgJson);

    // Non-empty target refused without --force
    const blocked = migrateCoopanionToSolis({ sourceDir: src, targetDir: dst, dryRun: false });
    expect(blocked.ok).toBe(false);
    expect(blocked.errors[0]).toContain('non-empty');
  });

  it('preserves external model symlinks verbatim, remaps internal symlinks, and warns on dangling symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'solis-migrate-sym-'));
    tempDirs.push(root);
    const src = join(root, 'Coopanion');
    const dst = join(root, 'Solis');
    const externalModelDir = join(root, 'external-models', 'Qwen3-TTS-12Hz-1.7B-Gold28-E12-MLX-8bit');

    mkdirSync(join(src, 'tts', 'mlx'), { recursive: true });
    mkdirSync(join(src, 'home', 'companion'), { recursive: true });
    mkdirSync(externalModelDir, { recursive: true });
    writeFileSync(join(externalModelDir, 'weights.safetensors'), 'mock-e12-weights', 'utf8');
    writeFileSync(join(src, 'home', 'companion', 'notes.txt'), 'xi-memory-payload', 'utf8');

    // External absolute symlink (model weights should NOT be copied)
    const extLinkSrc = join(src, 'tts', 'mlx', 'model');
    symlinkSync(externalModelDir, extLinkSrc);

    // Internal absolute symlink (should remap to targetDir)
    const intLinkSrc = join(src, 'home', 'companion', 'latest.txt');
    symlinkSync(join(src, 'home', 'companion', 'notes.txt'), intLinkSrc);

    // Dangling symlink (should warn instead of silently skipping)
    const danglingSrc = join(src, 'tts', 'mlx', 'broken-ref');
    symlinkSync(join(root, 'does-not-exist', 'missing.bin'), danglingSrc);

    // 1. Dry-run: zero writes, zero source mutations
    const dry = migrateCoopanionToSolis({ sourceDir: src, targetDir: dst, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.filesScanned).toBe(1);
    expect(dry.filesCopied).toBe(0);
    expect(dry.symlinksScanned).toBe(3);
    expect(dry.symlinksCopied).toBe(0);
    expect(dry.symlinksVerified).toBe(3);
    expect(dry.warnings.some((w) => w.includes('broken-ref'))).toBe(true);
    expect(existsSync(dst)).toBe(false);

    // 2. Real copy: symlinks recreated and verified
    const real = migrateCoopanionToSolis({ sourceDir: src, targetDir: dst, dryRun: false });
    expect(real.ok).toBe(true);
    expect(real.filesCopied).toBe(1);
    expect(real.filesVerified).toBe(1);
    expect(real.symlinksScanned).toBe(3);
    expect(real.symlinksCopied).toBe(3);
    expect(real.symlinksVerified).toBe(3);
    expect(real.warnings.some((w) => w.includes('broken-ref'))).toBe(true);

    // External symlink preserved verbatim without copying weights
    const extLinkDst = join(dst, 'tts', 'mlx', 'model');
    expect(lstatSync(extLinkDst).isSymbolicLink()).toBe(true);
    expect(readlinkSync(extLinkDst)).toBe(externalModelDir);
    expect(readFileSync(join(extLinkDst, 'weights.safetensors'), 'utf8')).toBe('mock-e12-weights');

    // Internal symlink remapped into targetDir
    const intLinkDst = join(dst, 'home', 'companion', 'latest.txt');
    expect(lstatSync(intLinkDst).isSymbolicLink()).toBe(true);
    expect(readlinkSync(intLinkDst)).toBe(join(dst, 'home', 'companion', 'notes.txt'));
    expect(readFileSync(intLinkDst, 'utf8')).toBe('xi-memory-payload');

    // Dangling symlink recreated with warning recorded
    const danglingDst = join(dst, 'tts', 'mlx', 'broken-ref');
    expect(lstatSync(danglingDst).isSymbolicLink()).toBe(true);
    expect(readlinkSync(danglingDst)).toBe(join(root, 'does-not-exist', 'missing.bin'));
    const danglingCheck = real.symlinkChecks.find((c) => c.relPath === join('tts', 'mlx', 'broken-ref'));
    expect(danglingCheck?.targetExists).toBe(false);
    expect(danglingCheck?.verified).toBe(true);

    // Source remains completely untouched
    expect(lstatSync(extLinkSrc).isSymbolicLink()).toBe(true);
    expect(readlinkSync(extLinkSrc)).toBe(externalModelDir);
    expect(readlinkSync(intLinkSrc)).toBe(join(src, 'home', 'companion', 'notes.txt'));
  });
});
