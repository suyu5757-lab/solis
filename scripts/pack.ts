/**
 * Assembles `build/app/`, the directory electron-builder packages for macOS, then runs electron-builder.
 *
 * Run: `pnpm run build:installer` (builds build/cortico first).
 * Output: `dist/Solis-<version>-mac-<arch>.dmg` and `.zip`.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileInventory } from './package-manifest.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const run = (cmd: string, args: string[], cwd: string) => {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

const ARCH = process.env.PACK_ARCH || process.arch;
const OUT = join(ROOT, 'build', 'app');

const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown> & {
  version: string;
  productName: string;
  devDependencies?: Record<string, string>;
};
const WORKSPACE = ['cortico-world-desktop-pet', 'cortico-world-opencode', 'cortico-provider-coo', 'cortico-world-codex', 'solis-voice'];

const dependencySources = new Map<string, Set<string>>();
function addDependency(name: string, source: string): void {
  if (WORKSPACE.includes(name)) return;
  const sources = dependencySources.get(name) ?? new Set<string>();
  sources.add(source);
  dependencySources.set(name, sources);
}
for (const name of ['@vectorize-io/hindsight-client', 'express', 'ws', 'undici', 'tsx', 'pnpm', 'satori', '@resvg/resvg-js', 'electron-updater']) {
  addDependency(name, ROOT);
}
for (const name of WORKSPACE) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', name, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  const source = join(ROOT, 'packages', name);
  for (const dependency of Object.keys(pkg.dependencies ?? {})) addDependency(dependency, source);
}

function installedVersion(name: string): string {
  const paths = [...dependencySources.get(name) ?? [], ROOT]
    .map((source) => join(source, 'node_modules', name, 'package.json'));
  const path = paths.find(existsSync);
  if (!path) throw new Error(`Runtime dependency ${name} is absent from the frozen workspace install`);
  return (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version;
}

const DEPS = Object.fromEntries([...dependencySources.keys()].sort().map((name) => [name, installedVersion(name)])) as Record<string, string>;

const skip = (base: string) => (src: string) => {
  const rel = relative(base, src).split(sep);
  if (rel[0] === 'extensions') return false;
  return !rel.some((p) => ['node_modules', '.git', 'test', 'tests', 'scratch'].includes(p));
};

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function copyRuntimePackage(name: string, fromDir?: string, seen = new Set<string>()): void {
  if (seen.has(name)) return;
  seen.add(name);
  const from = realpathSync(fromDir ?? join(ROOT, 'node_modules', name));
  const to = join(OUT, 'node_modules', name);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, dereference: true });
  const pkg = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  for (const dependency of Object.keys(pkg.dependencies ?? {})) {
    let dir = dirname(createRequire(join(from, 'package.json')).resolve(dependency));
    while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir);
    copyRuntimePackage(dependency, dir, seen);
  }
}

function packageInventory(root: string, rel = ''): Array<{ path: string; name: string; version: string }> {
  const abs = join(root, rel);
  return readdirSync(abs).sort().flatMap((name) => {
    const child = join(rel, name);
    const path = join(root, child);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [];
    if (stat.isDirectory()) return packageInventory(root, child);
    if (name !== 'package.json') return [];
    const pkg = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; version?: string };
    return pkg.name && pkg.version ? [{ path: child.split(sep).join('/'), name: pkg.name, version: pkg.version }] : [];
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(join(ROOT, 'app'), join(OUT, 'app'), { recursive: true });
cpSync(join(ROOT, 'core'), join(OUT, 'core'), { recursive: true });
if (existsSync(join(ROOT, 'docs', 'releases'))) {
  cpSync(join(ROOT, 'docs', 'releases'), join(OUT, 'docs', 'releases'), { recursive: true });
}
cpSync(join(ROOT, 'build', 'cortico'), join(OUT, 'build', 'cortico'), {
  recursive: true,
  filter: (src) => !src.endsWith('.map') && skip(join(ROOT, 'build', 'cortico'))(src),
});
cpSync(join(ROOT, 'build', 'console'), join(OUT, 'build', 'console'), {
  recursive: true,
  filter: (src) => !src.endsWith('.map'),
});
cpSync(join(ROOT, 'build', 'browser-agent.js'), join(OUT, 'build', 'browser-agent.js'));
if (existsSync(join(ROOT, 'build', 'browser-agent-gemini.js'))) {
  cpSync(join(ROOT, 'build', 'browser-agent-gemini.js'), join(OUT, 'build', 'browser-agent-gemini.js'));
}
cpSync(join(ROOT, 'build', 'panels'), join(OUT, 'build', 'panels'), {
  recursive: true,
  filter: (src) => !src.endsWith('.map'),
});
writeFileSync(join(OUT, 'package.json'), JSON.stringify({
  name: rootPkg.name,
  productName: rootPkg.productName,
  version: rootPkg.version,
  description: rootPkg.description,
  license: rootPkg.license,
  author: rootPkg.author,
  homepage: rootPkg.homepage,
  type: 'module',
  main: 'app/main.cjs',
  dependencies: DEPS,
  coopanion: { channel: 'github' },
}, null, 2));
run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', `--os=${process.platform}`, `--cpu=${ARCH}`], OUT);
run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', `--os=${process.platform}`, `--cpu=${ARCH}`], OUT);
copyRuntimePackage('tar-stream');

const stagedPackage = JSON.parse(readFileSync(join(OUT, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  productName: string;
  version: string;
};
for (const name of WORKSPACE) {
  const from = join(ROOT, 'packages', name);
  cpSync(from, join(OUT, 'node_modules', name), { recursive: true, filter: skip(from) });
  stagedPackage.dependencies[name] = (JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')) as { version: string }).version;
}
stagedPackage.dependencies['tar-stream'] = installedVersion('tar-stream');
writeFileSync(join(OUT, 'package.json'), JSON.stringify(stagedPackage, null, 2));

const packageLock = join(OUT, 'package-lock.json');
const fileManifest = fileInventory(OUT);
const explicitCommit = (process.env.COOPANION_BUILD_COMMIT ?? '').trim();
const explicitDirty = (process.env.COOPANION_BUILD_DIRTY ?? '').trim();
const sourceCommit = explicitCommit || execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const sourceDirty = explicitDirty ? explicitDirty === '1'
  : execFileSync('git', ['-C', ROOT, 'status', '--porcelain=v1'], { encoding: 'utf8' }).trim().length > 0;
const driverBinary = '/Applications/CuaDriver.app/Contents/MacOS/cua-driver';
const buildManifest = {
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  channel: 'github',
  source: { commit: sourceCommit, worktreeDirty: sourceDirty },
  platform: { os: process.platform, architecture: ARCH, node: process.version, electron: rootPkg.devDependencies?.electron ?? null },
  app: { productName: stagedPackage.productName, version: stagedPackage.version, appId: 'app.solis.desktop' },
  signature: 'ad-hoc (identity -); not notarized',
  npmResolvedLockSha256: existsSync(packageLock) ? sha256(packageLock) : null,
  directRuntimeDependencies: Object.fromEntries(Object.entries(stagedPackage.dependencies).sort(([a], [b]) => a.localeCompare(b))),
  installedPackages: packageInventory(join(OUT, 'node_modules')).sort((a, b) => a.path.localeCompare(b.path)),
  externalRuntimes: existsSync(driverBinary) ? [{ name: 'Cua Driver', path: driverBinary, sha256: sha256(driverBinary) }] : [],
  content: {
    scope: 'staged-app-directory-before-electron-builder',
    files: fileManifest,
    filesSha256: createHash('sha256').update(JSON.stringify(fileManifest)).digest('hex'),
  },
};
writeFileSync(join(OUT, 'build-manifest.json'), JSON.stringify(buildManifest, null, 2) + '\n');
console.log(`app directory ready: ${relative(ROOT, OUT)}`);

run(
  join(ROOT, 'node_modules', '.bin', 'electron-builder'),
  ['--mac', `--${ARCH}`, '--publish', 'never', ...process.argv.slice(2)],
  ROOT,
);
