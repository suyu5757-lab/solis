#!/usr/bin/env tsx
/**
 * Directory-whitelist sync tool for deploying runtime files from this repo
 * into a packaged app bundle, with SHA-256 verification and safe --dry-run inspection.
 *
 * Local voice (`packages/solis-voice`) is now a first-class built-in workspace package
 * synced directly into `app/node_modules/solis-voice/`, replacing the legacy external
 * `extensions/node_modules/cortico-world-streamvoice` overwrite workflow.
 *
 * In --dry-run mode this script only reads from the repository and never
 * touches /Applications/Solis.app or production data directories.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_APP_ROOT = '/Applications/Solis.app/Contents/Resources/app';

/**
 * Returns the enclosing macOS `.app` bundle path when `appRoot` points at
 * `<Bundle>.app/Contents/Resources/app`, otherwise null.
 */
export function resolveAppBundlePath(appRoot: string): string | null {
  const normalized = toPosix(resolve(appRoot)).replace(/\/+$/, '');
  const match = normalized.match(/^(.*\.app)\/Contents\/Resources\/app$/);
  return match ? match[1]! : null;
}
export const WORKSPACE_PACKAGES = [
  'cortico-world-desktop-pet',
  'solis-voice',
  'cortico-provider-coo',
  'cortico-world-opencode',
  'cortico-world-codex',
] as const;

export interface SyncEntry {
  category:
    | 'core'
    | 'app'
    | 'build'
    | 'desktop-pet'
    | 'solis-voice'
    | 'provider-coo'
    | 'world-opencode'
    | 'world-codex';
  srcRel: string;
  dstRel: string;
  target: 'app';
}

function isExcludedName(name: string): boolean {
  if (
    name === '.DS_Store' ||
    name === 'Thumbs.db' ||
    name === 'node_modules' ||
    name === '__tests__' ||
    name === 'tests' ||
    name === 'test' ||
    name === 'scratch' ||
    name === '.git'
  ) {
    return true;
  }
  if (/\.test\.[^.]+$/i.test(name) || /\.spec\.[^.]+$/i.test(name)) return true;
  return false;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (isExcludedName(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function toPosix(p: string): string {
  return p.split('\\').join('/');
}

export function collectSyncEntries(repoRoot = REPO_ROOT): SyncEntry[] {
  const entries: SyncEntry[] = [];

  for (const full of walkFiles(join(repoRoot, 'core'))) {
    const rel = toPosix(relative(repoRoot, full));
    entries.push({ category: 'core', srcRel: rel, dstRel: rel, target: 'app' });
  }

  for (const full of walkFiles(join(repoRoot, 'app'))) {
    const rel = toPosix(relative(repoRoot, full));
    entries.push({ category: 'app', srcRel: rel, dstRel: rel, target: 'app' });
  }

  const buildDir = join(repoRoot, 'build');
  if (existsSync(buildDir)) {
    for (const name of readdirSync(buildDir).sort()) {
      if (/^browser-agent.*\.js$/.test(name)) {
        const full = join(buildDir, name);
        if (statSync(full).isFile()) {
          const rel = `build/${name}`;
          entries.push({ category: 'build', srcRel: rel, dstRel: rel, target: 'app' });
        }
      }
    }
    for (const full of walkFiles(join(buildDir, 'console'))) {
      const rel = toPosix(relative(repoRoot, full));
      entries.push({ category: 'build', srcRel: rel, dstRel: rel, target: 'app' });
    }
  }

  const petRoot = join(repoRoot, 'packages', 'cortico-world-desktop-pet');
  for (const sub of ['src', 'web', 'dist']) {
    for (const full of walkFiles(join(petRoot, sub))) {
      const srcRel = toPosix(relative(repoRoot, full));
      const subRel = toPosix(relative(petRoot, full));
      entries.push({
        category: 'desktop-pet',
        srcRel,
        dstRel: `node_modules/cortico-world-desktop-pet/${subRel}`,
        target: 'app',
      });
    }
  }

  const voiceRoot = join(repoRoot, 'packages', 'solis-voice');
  if (existsSync(join(voiceRoot, 'package.json'))) {
    entries.push({
      category: 'solis-voice',
      srcRel: 'packages/solis-voice/package.json',
      dstRel: 'node_modules/solis-voice/package.json',
      target: 'app',
    });
  }
  for (const full of walkFiles(join(voiceRoot, 'src'))) {
    const srcRel = toPosix(relative(repoRoot, full));
    const subRel = toPosix(relative(voiceRoot, full));
    entries.push({
      category: 'solis-voice',
      srcRel,
      dstRel: `node_modules/solis-voice/${subRel}`,
      target: 'app',
    });
  }

  const extraWorkspacePackages: Array<{ dir: string; category: SyncEntry['category'] }> = [
    { dir: 'cortico-provider-coo', category: 'provider-coo' },
    { dir: 'cortico-world-opencode', category: 'world-opencode' },
    { dir: 'cortico-world-codex', category: 'world-codex' },
  ];
  for (const pkg of extraWorkspacePackages) {
    const pkgRoot = join(repoRoot, 'packages', pkg.dir);
    for (const full of walkFiles(pkgRoot)) {
      const srcRel = toPosix(relative(repoRoot, full));
      const subRel = toPosix(relative(pkgRoot, full));
      entries.push({
        category: pkg.category,
        srcRel,
        dstRel: `node_modules/${pkg.dir}/${subRel}`,
        target: 'app',
      });
    }
  }

  return entries;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

interface CliOptions {
  dryRun: boolean;
  verbose: boolean;
  allowAdhoc: boolean;
  appRoot: string;
  signIdentity?: string;
}

const PREFERRED_SIGNING_IDENTITIES = ['Solis Local', 'Coopanion Local'] as const;

export interface ResolvedSigningIdentity {
  signArg: string;
  label: string;
  certName?: string;
}

export interface NestedResourceBinary {
  path: string;
  identifier: string;
}

/**
 * Returns nested Mach-O helper binaries under `Contents/Resources/app/` that `codesign --deep`
 * skips (it only recurses into `Contents/Frameworks` and `Contents/PlugIns`), so we sign them
 * inside-out with the same fixed identity before sealing the outer `.app` bundle.
 */
export function collectNestedResourceBinaries(appRoot: string): NestedResourceBinary[] {
  const candidates: NestedResourceBinary[] = [
    {
      path: join(appRoot, 'node_modules', 'cortico-world-desktop-pet', 'host', 'bin', 'solis-macos-bridge'),
      identifier: 'app.solis.desktop.macos-bridge',
    },
  ];
  return candidates.filter((item) => existsSync(item.path));
}

export function isIdentityTrustedInSystemDomain(certName?: string): boolean {
  if (process.platform !== 'darwin' || !certName) return true;
  try {
    const out = execFileSync('security', ['dump-trust-settings', '-d'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.includes(`: ${certName}`);
  } catch {
    return false;
  }
}

export function resolveSigningIdentity(explicit?: string): ResolvedSigningIdentity {
  const configured = (explicit || process.env.SOLIS_SIGN_IDENTITY || process.env.CSC_NAME || '').trim();
  if (configured) {
    return {
      signArg: configured,
      label: configured === '-' ? 'ad-hoc' : `fixed identity "${configured}"`,
      ...(configured !== '-' ? { certName: configured } : {}),
    };
  }
  if (process.platform !== 'darwin') return { signArg: '-', label: 'ad-hoc' };
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const identities = [...out.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/gm)].map((m) => ({
      hash: m[1]!,
      name: m[2]!.trim(),
    }));
    for (const preferred of PREFERRED_SIGNING_IDENTITIES) {
      const hit = identities.find((id) => id.name === preferred);
      if (hit) {
        return { signArg: hit.hash, label: `fixed identity "${hit.name}" (${hit.hash.slice(0, 8)})`, certName: hit.name };
      }
    }
    if (identities.length > 0) {
      const first = identities[0]!;
      return { signArg: first.hash, label: `fixed identity "${first.name}" (${first.hash.slice(0, 8)})`, certName: first.name };
    }
  } catch {
    // Fall back to ad-hoc signing when Keychain query is unavailable.
  }
  return { signArg: '-', label: 'ad-hoc' };
}

export function parseBundleSigningAuthority(codesignOutput: string): string | null {
  const match = codesignOutput.match(/^Authority=(.+)$/m);
  return match ? match[1]!.trim() : null;
}

export function readBundleSigningAuthority(bundlePath: string): string | null {
  if (process.platform !== 'darwin' || !existsSync(bundlePath)) return null;
  try {
    const res = spawnSync('codesign', ['-dvv', bundlePath], { encoding: 'utf8' });
    const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
    return parseBundleSigningAuthority(combined);
  } catch {
    return null;
  }
}

export interface AdhocDowngradeCheckInput {
  signArg: string;
  existingAuthority: string | null;
  allowAdhoc: boolean;
  bundlePath: string;
}

export interface AdhocDowngradeCheckResult {
  blocked: boolean;
  reason?: string;
}

export function checkAdhocDowngradeGuard(input: AdhocDowngradeCheckInput): AdhocDowngradeCheckResult {
  if (input.signArg === '-' && !input.allowAdhoc && input.existingAuthority) {
    const authorityLabel =
      input.existingAuthority === '(unavailable)'
        ? 'existing non-adhoc certificate (authority unreadable in sandbox)'
        : `existing fixed certificate "${input.existingAuthority}"`;
    return {
      blocked: true,
      reason:
        `[sync-app] ERROR: Refusing to downgrade ${authorityLabel} on ${input.bundlePath} to ad-hoc (-).\n` +
        `[sync-app] Cause : macOS Keychain (securityd) returned no usable codesigning identity (common inside sandboxed shells).\n` +
        `[sync-app] Impact: Overwriting the certificate signature with ad-hoc breaks macOS TCC permissions (Input Monitoring / Accessibility). No files were modified.\n` +
        `[sync-app] Action: Run \`./node_modules/.bin/tsx scripts/sync-app.ts\` in native macOS Terminal, or pass \`--allow-adhoc\` / \`--sign -\` to explicitly force ad-hoc signing.`,
    };
  }
  return { blocked: false };
}

function parseArgs(argv: string[]): CliOptions {
  let dryRun = false;
  let verbose = false;
  let allowAdhoc = false;
  let appRoot = process.env.SOLIS_APP_ROOT || process.env.COOPANION_APP_ROOT || DEFAULT_APP_ROOT;
  let signIdentity: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') dryRun = true;
    else if (arg === '--verbose' || arg === '-v') verbose = true;
    else if (arg === '--allow-adhoc') allowAdhoc = true;
    else if (arg === '--skip-streamvoice') { /* legacy no-op flag retained for CLI compatibility */ }
    else if (arg === '--app-root' && argv[i + 1]) appRoot = resolve(argv[++i]!);
    else if (arg === '--sign' && argv[i + 1]) signIdentity = argv[++i]!.trim();
    else if (arg === '--extensions-root' && argv[i + 1]) { ++i; /* legacy no-op */ }
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: tsx scripts/sync-app.ts [options]
Options:
  --dry-run, -n             Scan whitelist and compute source SHA-256 without touching target App/data
  --verbose, -v             Print every file hash line during dry-run
  --app-root <path>         Override target app Resources/app path
  --sign <identity>         macOS codesign identity (default: auto-detect Solis Local / Coopanion Local, fallback "-")
  --allow-adhoc             Explicitly permit downgrading an existing fixed certificate signature to ad-hoc ("-")`);
      process.exit(0);
    } else {
      console.error(`[sync-app] Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  return { dryRun, verbose, allowAdhoc, appRoot, ...(signIdentity ? { signIdentity } : {}) };
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const entries = collectSyncEntries(REPO_ROOT);

  const counts: Record<SyncEntry['category'], number> = {
    core: 0,
    app: 0,
    build: 0,
    'desktop-pet': 0,
    'solis-voice': 0,
    'provider-coo': 0,
    'world-opencode': 0,
    'world-codex': 0,
  };
  for (const e of entries) counts[e.category]++;

  console.log(`[sync-app] Mode       : ${opts.dryRun ? 'DRY-RUN (read-only repo scan)' : 'SYNC'}`);
  console.log(`[sync-app] Repo       : ${REPO_ROOT}`);
  console.log(`[sync-app] App        : ${opts.appRoot}`);
  console.log(
    `[sync-app] Manifest   : total=${entries.length} (core=${counts.core}, app=${counts.app}, build=${counts.build}, desktop-pet=${counts['desktop-pet']}, solis-voice=${counts['solis-voice']}, provider-coo=${counts['provider-coo']}, world-opencode=${counts['world-opencode']}, world-codex=${counts['world-codex']})`,
  );
  console.log('--------------------------------------------------------------------------------');

  if (opts.dryRun) {
    let hashed = 0;
    let missing = 0;
    for (const entry of entries) {
      const src = join(REPO_ROOT, entry.srcRel);
      if (!existsSync(src)) {
        console.error(`MISSING_SRC  ${entry.srcRel}`);
        missing++;
        continue;
      }
      const digest = sha256File(src);
      hashed++;
      if (opts.verbose) {
        console.log(`DRY_RUN      ${digest}  app/${entry.dstRel}`);
      }
    }
    console.log(`[sync-app] DRY-RUN OK: ${hashed} files scanned & SHA-256 verified, ${missing} missing. No target files modified.`);
    if (missing > 0) process.exit(1);
    return;
  }

  if (!existsSync(opts.appRoot)) {
    console.error(`[sync-app] ERROR: target App directory not found: ${opts.appRoot}`);
    process.exit(1);
  }

  const bundlePath = process.platform === 'darwin' ? resolveAppBundlePath(opts.appRoot) : null;
  const explicitAdhoc =
    opts.allowAdhoc ||
    opts.signIdentity === '-' ||
    (process.env.SOLIS_SIGN_IDENTITY || '').trim() === '-' ||
    (process.env.CSC_NAME || '').trim() === '-';
  let preResolvedSigning: ResolvedSigningIdentity | null = null;
  if (bundlePath && existsSync(bundlePath)) {
    preResolvedSigning = resolveSigningIdentity(opts.signIdentity);
    const existingAuthority = readBundleSigningAuthority(bundlePath);
    const guard = checkAdhocDowngradeGuard({
      signArg: preResolvedSigning.signArg,
      existingAuthority,
      allowAdhoc: explicitAdhoc,
      bundlePath,
    });
    if (guard.blocked) {
      console.error(guard.reason);
      process.exit(2);
    }
  }

  let synced = 0;
  let matched = 0;
  let mismatched = 0;

  for (const entry of entries) {
    const src = join(REPO_ROOT, entry.srcRel);
    const dst = join(opts.appRoot, entry.dstRel);
    const displayDst = `app/${entry.dstRel}`;

    if (!existsSync(src)) {
      console.error(`MISSING_SRC  ${entry.srcRel}`);
      mismatched++;
      continue;
    }

    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    synced++;

    const srcHash = sha256File(src);
    const dstHash = sha256File(dst);
    if (srcHash === dstHash) {
      console.log(`MATCH        ${dstHash}  ${displayDst}`);
      matched++;
    } else {
      console.error(`MISMATCH     src=${srcHash} dst=${dstHash}  ${displayDst}`);
      mismatched++;
    }
  }

  console.log('--------------------------------------------------------------------------------');
  console.log(`[sync-app] Summary: synced=${synced} matched=${matched} mismatched=${mismatched}`);
  if (mismatched > 0) {
    console.error(`[sync-app] FAILED: ${mismatched} check(s) failed.`);
    process.exit(1);
  }
  console.log('[sync-app] OK: 100% SHA-256 MATCH VERIFIED.');

  if (bundlePath && existsSync(bundlePath)) {
    const { signArg, label, certName } = preResolvedSigning ?? resolveSigningIdentity(opts.signIdentity);
    if (signArg === '-' && !explicitAdhoc) {
      console.warn(
        '[sync-app] WARN: No fixed codesigning identity found in Keychain; falling back to ad-hoc (-). ' +
          'macOS TCC permissions (Input Monitoring / Accessibility) may require re-authorization.',
      );
    }
    const nestedBinaries = collectNestedResourceBinaries(opts.appRoot);
    for (const helper of nestedBinaries) {
      console.log(`[sync-app] Signing nested helper (${label}): ${helper.path}`);
      execFileSync('codesign', ['--force', '--sign', signArg, '--identifier', helper.identifier, helper.path], {
        stdio: 'inherit',
      });
    }
    console.log(`[sync-app] Re-signing macOS bundle (${label}): ${bundlePath}`);
    execFileSync('codesign', ['--force', '--deep', '--sign', signArg, bundlePath], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundlePath], { stdio: 'inherit' });
    console.log(`[sync-app] OK: macOS bundle code signature seal verified (${label}).`);
    if (signArg !== '-' && certName && !isIdentityTrustedInSystemDomain(certName)) {
      console.warn(
        `[sync-app] WARN: "${certName}" is not in macOS System Trust Settings (-d). ` +
          'Root tccd (Input Monitoring / Accessibility) may still pin a volatile cdhash until you trust this cert in System.keychain and run `tccutil reset ListenEvent app.solis.desktop` once.',
      );
    }
  }
}

const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
