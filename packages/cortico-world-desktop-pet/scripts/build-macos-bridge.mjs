import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const swiftSrc = resolve(pkgRoot, 'host/swift/solis-macos-bridge.swift');
const objcSrc = resolve(pkgRoot, 'host/swift/solis-macos-bridge.m');
const outDir = resolve(pkgRoot, 'host/bin');
const outPath = resolve(outDir, 'solis-macos-bridge');

if (process.platform !== 'darwin') {
  console.log('[build-macos-bridge] skipped on non-darwin platform:', process.platform);
  process.exit(0);
}

const force = process.argv.includes('--force');
if (!force && existsSync(outPath)) {
  const outMtime = statSync(outPath).mtimeMs;
  const newestSrcMtime = Math.max(
    existsSync(swiftSrc) ? statSync(swiftSrc).mtimeMs : 0,
    existsSync(objcSrc) ? statSync(objcSrc).mtimeMs : 0,
  );
  if (outMtime >= newestSrcMtime) {
    console.log('[build-macos-bridge] up to date:', outPath);
    process.exit(0);
  }
}

mkdirSync(outDir, { recursive: true });

let built = false;
if (existsSync(swiftSrc) && existsSync('/usr/bin/swiftc')) {
  try {
    console.log('[build-macos-bridge] compiling Swift:', swiftSrc, '->', outPath);
    execFileSync('/usr/bin/swiftc', [
      '-O',
      '-parse-as-library',
      '-framework', 'AppKit',
      '-framework', 'ApplicationServices',
      '-framework', 'CoreGraphics',
      swiftSrc,
      '-o', outPath,
    ], { stdio: 'pipe' });
    built = true;
    console.log('[build-macos-bridge] built with swiftc:', outPath);
  } catch (err) {
    console.warn('[build-macos-bridge] swiftc failed (SDK/toolchain mismatch?), falling back to clang Objective-C:', (err?.stderr?.toString() || err?.message || '').split('\n')[0]);
  }
}

if (!built) {
  if (!existsSync(objcSrc)) {
    console.error('[build-macos-bridge] missing fallback source:', objcSrc);
    process.exit(1);
  }
  console.log('[build-macos-bridge] compiling Objective-C:', objcSrc, '->', outPath);
  execFileSync('/usr/bin/clang', [
    '-O2',
    '-fobjc-arc',
    '-framework', 'AppKit',
    '-framework', 'ApplicationServices',
    '-framework', 'CoreGraphics',
    objcSrc,
    '-o', outPath,
  ], { stdio: 'inherit' });
  console.log('[build-macos-bridge] built with clang:', outPath);
}
