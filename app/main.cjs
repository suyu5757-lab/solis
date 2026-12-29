/**
 * Coopanion main process (macOS).
 *
 * Two modes share this executable:
 * - the app: menu-bar tray icon, the settings window (`build/console`, served under `/coopanion/`
 *   on the Core child's console origin in a dedicated session), the Core child process (`core-host.cjs`),
 *   and the bundled browser window (`browser.cjs`).
 * - `--pet-host --pet-url=… --parent-pid=…`: the desktop pet's transparent window, started by
 *   the desktop-pet World through `CORTICO_DESKTOP_PET_HOST`.
 *
 * All runtime data lives under one data directory: `CORTICO_COMPANION_DATA` when set, `build/data`
 * when running from source, or `~/Library/Application Support/Coopanion` when packaged.
 *
 * Text follows the app language (`zh` or `en`, tables in `app/i18n/`).
 */
const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, screen, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { delimiter, dirname, extname, join, resolve, sep } = require('node:path');

const MAC = process.platform === 'darwin';
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
const APP_ROOT = app.getAppPath();
const ICONS = join(__dirname, 'icons');
const WINDOW_ICON = join(ICONS, 'icon.png');
const RUN_ID = `app-${process.pid}`;
const APP_NAME = 'Solis';
const APP_ID = 'app.solis.desktop';
const findCuaDriverBin = () => {
  if (!MAC) return '';
  const candidates = [
    '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
    join(app.getPath('home'), 'Applications', 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? '';
};
const CUA_DRIVER_BIN = process.env.CORTICO_CUA_DRIVER_BIN || findCuaDriverBin();
const CUA_DRIVER_SOCKET = process.env.CORTICO_CUA_DRIVER_SOCKET || join('/tmp', `cua-${RUN_ID}.sock`);
const CUA_DRIVER_SESSION = process.env.CORTICO_CUA_DRIVER_SESSION || `r-${RUN_ID.slice(0, 24)}-${randomUUID().slice(0, 6)}`;
const PET_HOST = process.argv.includes('--pet-host');
const { resolvePackagedDataDir } = require('./solis-data-dir.cjs');
const packagedData = app.isPackaged ? resolvePackagedDataDir({ appDataDir: app.getPath('appData') }) : null;
const DATA = process.env.SOLIS_DATA_DIR
  || process.env.CORTICO_COMPANION_DATA
  || (!app.isPackaged ? join(APP_ROOT, 'build', 'data') : packagedData.dataDir);
if (packagedData?.reusedLegacy && !process.env.SOLIS_DATA_DIR && !process.env.CORTICO_COMPANION_DATA && !PET_HOST) {
  console.info(`[solis] Solis data dir not migrated yet; reusing legacy Coopanion data at ${DATA}. Run "pnpm run solis:migrate" when ready.`);
}
const CORE_HOME = join(DATA, 'home');
const PROFILE = DATA;

/**
 * The development settings window is opt-in and source-only. Its data root is checked before
 * `app.setPath('userData', DATA)`: a rejected path must not become the Electron profile, the
 * Core data root, or any writer. `scratch/` is the only allowed parent.
 */
const DEV_OPEN_SETTINGS = process.env.COOPANION_DEV_OPEN_SETTINGS === '1';
if (DEV_OPEN_SETTINGS && !app.isPackaged) {
  try {
    require('./dev-data-guard.cjs').assertDevDataRoot({
      dataRoot: process.env.SOLIS_DATA_DIR || process.env.CORTICO_COMPANION_DATA,
      scratchRoot: process.env.COOPANION_DEV_SETTINGS_SCRATCH,
      appScratch: join(APP_ROOT, 'scratch'),
      productionRoot: join(app.getPath('appData'), 'Solis'),
      extraProductionRoots: [join(app.getPath('appData'), 'Coopanion')],
    });
  } catch (error) {
    console.error(`[dev-data-guard] ${error instanceof Error ? error.message : String(error)}`);
    app.exit(1);
    return;
  }
}

// before anything asks Electron for a path: the single-instance lock and the profile live in userData
app.setPath('userData', PROFILE);
app.setPath('crashDumps', join(PROFILE, 'Crashpad'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = join(PROFILE, 'tmp');
mkdirSync(process.env.TEMP, { recursive: true });

/* ---------- pet window mode ---------- */
if (PET_HOST) {
  const arg = (name) => { const hit = process.argv.find((a) => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : ''; };
  const petData = join(app.getPath('userData'), 'pet-window');
  app.setPath('userData', petData);
  if (MAC) app.dock?.hide();
  const { runPetHost } = require(require.resolve('cortico-world-desktop-pet/host/electron-main.cjs'));
  runPetHost({ url: arg('pet-url'), parentPid: Number(arg('parent-pid')) || 0, tray: false });
  return;
}

/* ---------- app mode ---------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

const { CoreHost } = require('./core-host.cjs');
const { createBrowserHost } = require('./browser.cjs');
const { configuredLanguage, systemLanguage, textOf } = require('./i18n/index.cjs');
const { RELEASES_URL, canUpdate, startUpdater } = require('./updater.cjs');
const SELF_UPDATE = canUpdate();

const userData = app.getPath('userData');
const shimDir = join(__dirname, 'shims');
const petHost = app.isPackaged ? [process.execPath, '--pet-host'] : [process.execPath, APP_ROOT, '--pet-host'];
const PNPM_DIR = join(PROFILE, 'pnpm');

const core = new CoreHost({
  appRoot: APP_ROOT,
  logDir: join(userData, 'logs'),
  resolveProxy: (url) => session.defaultSession.resolveProxy(url),
  env: {
    ...process.env,
    CORTICO_HOME: CORE_HOME,
    CORTICO_EXTENSIONS_DIR: join(PROFILE, 'extensions'),
    CORTICO_TEST_CHANNEL: '0',
    CORTICO_CUA_DRIVER_BIN: CUA_DRIVER_BIN,
    CORTICO_CUA_DRIVER_SOCKET: CUA_DRIVER_SOCKET,
    CORTICO_CUA_DRIVER_SESSION: CUA_DRIVER_SESSION,
    CORTICO_SUPERVISED: '1',
    CORTICO_START_PAUSED: '0',
    CORTICO_DESKTOP_PET_HOST: JSON.stringify(petHost),
    pnpm_config_store_dir: join(PNPM_DIR, 'store'),
    pnpm_config_cache_dir: join(PNPM_DIR, 'cache'),
    pnpm_config_state_dir: join(PNPM_DIR, 'state'),
    PATH: [shimDir, process.env.PATH ?? ''].join(delimiter),
    CORTICO_NODE_EXE: process.execPath,
    CORTICO_PNPM_CJS: join(APP_ROOT, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    COOPANION_VERSION: app.getVersion(),
    COOPANION_CHANNEL: 'github',
  },
});

// Coo's own browser window: the browser World drives it through the Core child (core/browser)
const browser = createBrowserHost({
  appRoot: APP_ROOT,
  icon: WINDOW_ICON,
  log: console,
  send: (msg) => core.send(msg),
  mediaDir: () => core.dataDir ? join(core.dataDir, 'video', 'media') : null,
});
core.on('browser', (msg) => void browser.handle(msg));
core.on('browser-cancel', (id) => browser.cancel(id));

let settings = null;
/** The route the settings window showed when it was last closed, where it opens next unless asked for another. */
let settingsRoute = '';
let tray = null;
let quitting = false;
/** The quit was asked for from the pet's update bubble: the updated app starts once installed. */
let restartAfterUpdate = false;
let updater = null;
/** The updater's last step, told again to a Core that starts after it (`core/companion.ts` says it in the bubble). */
let updateStep = null;
/** What the settings window's version line shows of the updater (`settings-preload.cjs`). */
const updateLine = () => updateStep && { phase: updateStep.phase, version: updateStep.version };

/** The app language, set once the app is ready (see the module header). */
let language = 'en';
const T = () => textOf(language);

const consoleUrl = (path = '') => (core.port ? `http://127.0.0.1:${core.port}/${path}` : null);
/** The settings window's page; `path` is a hash route such as `#/dress`. */
const settingsUrl = (path = '') => consoleUrl(`coopanion/${path}`);

/**
 * The settings window lives in a session of its own (SETTINGS_PARTITION), and serveWindow answers every
 * http request of that session. Its files (scripts/stage.ts builds them) are served for `/coopanion/…` on
 * the Core's WebUI origin, so the page and the WebUI API share one origin and Core's same-origin check
 * applies.
 *
 * Who runs what in that session: the settings page, and the extension panels it loads into its own
 * document, run with the Core's full rights, as in Cortico's own WebUI. The pet's pages (its preview on
 * 开始, the 装扮 page) are frames from the desktop-pet World's own server, and a figure pack's code runs
 * inside them sandboxed: it is not trusted, and must neither read nor write the Core's API.
 *
 * Responses made here skip Chromium's CORS check, so the handler checks instead. A request goes out, through
 * Node's http with its method, headers and body, only to the Core when it comes from the Core's own origin,
 * and only to the pet's server when it comes from the Core's origin or the pet's own, or is a read of the figure
 * frame's files (`/figure-frame`, `/web/…`, `/packs/…`) with no referrer, sent on with Origin `null`; everything
 * else is refused (403). The origin is the request's
 * referrer: Chromium hands this handler neither the Origin
 * header nor cookies, so the Origin sent on is the referrer's and no cookie goes along (a console behind a
 * login password does not open here). The answer streams back as it arrives; a redirect comes back as it
 * is, unfollowed. WebSockets do not pass through here; keepRemoteOut keeps the session's other traffic on
 * this machine, apart from the release check and the extension market's images, and its frames too.
 */
const SETTINGS_PARTITION = 'persist:coopanion-settings';
const WINDOW_DIR = join(APP_ROOT, 'build', 'console');
const WINDOW_PREFIX = '/coopanion/';
const WINDOW_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.map': 'application/json' };
/**
 * The window's own files run only scripts from the Core's origin, which serves the extensions' page bundles too; where its
 * other requests may go is kept by keepRemoteOut.
 */
const WINDOW_CSP = "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const refused = () => new Response(null, { status: 403 });
const coreOrigin = () => (core.port ? `http://127.0.0.1:${core.port}` : null);
/** The desktop-pet World's server, as its panel reports it; asked again when a request names another origin. */
let petOrigin = null;
async function learnPetOrigin() {
  const state = await panel('world:desktop-pet', 'pet', 'state').catch(() => null);
  petOrigin = state?.url ? new URL(state.url).origin : null;
  return petOrigin;
}

async function serveWindow(request) {
  const url = new URL(request.url);
  const from = request.referrer ? new URL(request.referrer).origin : null;
  if (url.origin === coreOrigin()) {
    if (url.pathname.startsWith(WINDOW_PREFIX)) return windowFile(url);
    return from === coreOrigin() ? forward(request, url, from) : refused();
  }
  if (url.origin !== petOrigin && url.origin !== await learnPetOrigin()) return refused();
  if (from === coreOrigin() || from === petOrigin) return forward(request, url, from);
  // the figure pack's sandboxed frame loads its files with no referrer: it gets those files and nothing else, sent as
  // the opaque origin it is so the pet server's own rule for it applies
  const frameFile = url.pathname === '/figure-frame' || /^\/(web|packs)\//.test(url.pathname);
  return !from && frameFile && (request.method === 'GET' || request.method === 'HEAD') ? forward(request, url, 'null') : refused();
}

function windowFile(url) {
  try {
    const file = resolve(WINDOW_DIR, decodeURIComponent(url.pathname.slice(WINDOW_PREFIX.length)) || 'index.html');
    if (!file.startsWith(WINDOW_DIR + sep)) return new Response(null, { status: 404 });
    return new Response(readFileSync(file), { headers: { 'content-type': WINDOW_TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'content-security-policy': WINDOW_CSP } });
  } catch {
    // a malformed escape, a directory, a file that is not there
    return new Response(null, { status: 404 });
  }
}

function forward(request, url, origin) {
  const headers = {};
  for (const [key, value] of request.headers) headers[key] = value;
  headers.host = url.host;
  if (origin) headers.origin = origin;
  return new Promise((done) => {
    const out = http.request({ host: url.hostname, port: url.port || 80, method: request.method, path: url.pathname + url.search, headers }, (res) => {
      const back = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) for (const v of value) back.append(key, v);
        else if (value !== undefined) back.set(key, value);
      }
      const empty = request.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
      done(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: back }));
    });
    out.on('error', () => done(new Response(null, { status: 502 })));
    if (!request.body) { out.end(); return; }
    // a body that breaks off is not sent as if complete
    const body = Readable.fromWeb(request.body);
    body.on('error', (err) => out.destroy(err));
    body.pipe(out);
  });
}

/** The only remote address the settings page asks: the latest Coopanion release, for the hint under the wordmark. */
const RELEASE_CHECK = 'https://api.github.com/repos/suyu5757-lab/coopanion-personal-usage/releases/latest';
/** Images of the extension market: package icons and screenshots of the official index, and GitHub avatars. */
const MARKET_IMAGES = ['https://raw.githubusercontent.com/Pal-AI-Lab/cortico-extensions/', 'https://avatars.githubusercontent.com/'];
const isLocal = (url) => /^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url);
/** Requests of the settings session leave the machine only for the release check and the market's images. */
function keepRemoteOut(ses) {
  // A dev-source profile is local-only: its page may not reach the release check or the market.
  const devLocalOnly = DEV_OPEN_SETTINGS && !app.isPackaged;
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, answer) => {
    const marketImage = details.resourceType === 'image' && MARKET_IMAGES.some((prefix) => details.url.startsWith(prefix));
    const allowed = isLocal(details.url) || (!devLocalOnly && (details.url === RELEASE_CHECK || marketImage));
    answer({ cancel: !allowed });
  });
}

/**
 * Pages of the settings partition stay on Core's console, and their frames on this machine; a link anywhere
 * else opens in the system browser.
 */
function keepOnConsole(contents) {
  const ours = (url) => !!core.port && url.startsWith(`${coreOrigin()}/`);
  contents.setWindowOpenHandler(({ url }) => {
    if (ours(url)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: WINDOW_ICON } };
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => {
    if (ours(url)) return;
    e.preventDefault();
    if (/^https?:/.test(url)) void shell.openExternal(url);
  });
  // a frame (the pet's pages and what a figure pack loads in them) stays on this machine and off the Core's
  // own origin, whose pages would run with its rights
  contents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame || /^about:(blank|srcdoc)$/.test(e.url)) return;
    if (isLocal(e.url) && !e.url.startsWith(`${coreOrigin()}/`)) return;
    e.preventDefault();
  });
  contents.on('did-create-window', (child) => keepOnConsole(child.webContents));
}

function loadingPage(text) {
  // with lang set, Chromium takes the system's Chinese, Japanese or Korean font for the language
  const html = `<!doctype html><html lang="${language}"><meta charset="utf-8"><style>html,body{height:100%;margin:0;display:grid;place-items:center;background:#f4f5f4;color:#5c5c60;font:15px system-ui,-apple-system,"Segoe UI",sans-serif}@media(prefers-color-scheme:dark){html,body{background:#0e1113;color:#9aa0a6}}</style><body>${text}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * Shows the window in front. Windows lets only the process that took the last input come to the
 * front, and a click in the pet's bubble lands in the pet's own process: topmost for a moment brings it forward there.
 */
function bringForward(win) {
  if (!MAC) win.setAlwaysOnTop(true);
  win.show();
  win.focus();
  if (!MAC) win.setAlwaysOnTop(false);
}

function openSettings(path = '') {
  // a menu-bar app shows in the Dock only while it has a window to switch to
  if (MAC) void app.dock?.show();
  if (settings) {
    if (settings.isMinimized()) settings.restore();
    bringForward(settings);
    const url = settingsUrl(path);
    if (url && path) settings.loadURL(url);
    return;
  }
  // 1200 wide keeps the 开始 page's model list on two rows; a smaller screen gets its work area
  const area = screen.getPrimaryDisplay().workAreaSize;
  settings = new BrowserWindow({
    width: Math.min(1200, area.width), height: Math.min(800, area.height), minWidth: 880, minHeight: 600,
    title: APP_NAME, icon: WINDOW_ICON, autoHideMenuBar: true, show: false,
    backgroundColor: '#f4f5f4',
    webPreferences: { partition: SETTINGS_PARTITION, preload: join(__dirname, 'settings-preload.cjs'), contextIsolation: true, sandbox: true, spellcheck: false },
  });
  // the taskbar button takes its icon and relaunch target from the running program, not from a pinned
  // shortcut to the same app id whose program has moved (a reinstall elsewhere, a new portable folder)
  if (process.platform === 'win32' && app.isPackaged) {
    settings.setAppDetails({ appId: APP_ID, appIconPath: process.execPath, appIconIndex: 0, relaunchCommand: `"${process.execPath}"`, relaunchDisplayName: APP_NAME });
  }
  settings.once('ready-to-show', () => bringForward(settings));
  settings.on('page-title-updated', (e) => e.preventDefault());
  keepOnConsole(settings.webContents);
  const win = settings;
  let closing = false;
  win.on('close', () => {
    closing = true;
    // the loading page, shown until the Core is up, has no route
    const page = win.webContents.getURL();
    if (page.startsWith('http://')) settingsRoute = new URL(page).hash;
  });
  // A page with unsaved edits (a leave guard, console/base/router.ts) refuses to unload: closing the window
  // then hides it with the edits kept. A load the app starts itself, and a quit, go ahead.
  win.webContents.on('will-prevent-unload', (e) => {
    if (quitting || !closing) { e.preventDefault(); return; }
    closing = false;
    win.hide();
    if (MAC) app.dock?.hide();
  });
  win.on('closed', () => {
    settings = null;
    if (MAC && !quitting) app.dock?.hide();
  });
  const url = settingsUrl(path || settingsRoute);
  settings.loadURL(url ?? loadingPage(T().starting));
}

/** Calls a panel method of a World page through the WebUI API. */
async function panel(pageId, panelId, method) {
  const url = consoleUrl(`api/webui/providers/${encodeURIComponent(pageId)}/panels/${panelId}/${method}`);
  if (!url) return null;
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ args: [] }), signal: AbortSignal.timeout(5000) });
  return res.ok ? res.json() : null;
}

async function showPet() {
  await panel('world:desktop-pet', 'pet', 'closeWindow');
  await panel('world:desktop-pet', 'pet', 'openWindow');
}

/** Brings the pet back unless its page is on screen already (reopening it would make it blink). */
async function ensurePet() {
  const state = await panel('world:desktop-pet', 'pet', 'state').catch(() => null);
  if (!state?.connected) await showPet();
}

/**
 * Start at login. Electron's login items cover Windows and macOS; on Linux it is an XDG autostart entry
 * (~/.config/autostart/coopanion.desktop) that runs the AppImage, or the installed executable.
 * Windows reads `openAtLogin` back only for the value named after the app's id and with the same arguments;
 * the portable build names its value after its folder, so each copy has its own, and reads it from `launchItems`.
 */
const LOGIN_ARGS = ['--background'];
const loginItem = {
  get: () => app.getLoginItemSettings({ args: LOGIN_ARGS }).openAtLogin,
  set(on) {
    app.setLoginItemSettings({ openAtLogin: on, args: LOGIN_ARGS });
  },
};

function noteAutostart() {
  core.opts.env.COOPANION_AUTOSTART = app.isPackaged && loginItem.get() ? '1' : '0';
}

function refreshTray() {
  if (!tray) return;
  const t = T(), login = loginItem.get();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: t.trayOpenSettings, click: () => openSettings() },
    { label: t.trayShowPet, enabled: core.state === 'running', click: () => void showPet().catch(() => { /* Core went away meanwhile */ }) },
    { type: 'separator' },
    { label: t.trayLaunchAtLogin, type: 'checkbox', checked: login, enabled: app.isPackaged, click: (item) => { loginItem.set(item.checked); noteAutostart(); refreshTray(); } },
    { label: t.trayRestart, click: () => void core.restart() },
    { label: t.trayQuit, click: () => app.quit() },
  ]));
}

/** A language the Core reports: the tray menu is rebuilt, and the settings window reloads to show the console in it. */
function followLanguage(next) {
  if (typeof next !== 'string' || next === language) return;
  language = next;
  refreshTray();
  if (settings && consoleUrl()) settings.webContents.reload();
}

function buildTray() {
  // macOS: a black template image the menu bar tints to its own color
  const name = MAC ? 'trayTemplate' : 'tray';
  const icon = nativeImage.createFromPath(join(ICONS, `${name}.png`));
  icon.addRepresentation({ scaleFactor: 2, buffer: nativeImage.createFromPath(join(ICONS, `${name}@2x.png`)).toPNG() });
  if (MAC) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(APP_NAME);
  refreshTray();
  core.on('state', refreshTray);
  // on macOS a click opens the menu, as every menu-bar icon does
  if (!MAC) tray.on('click', () => openSettings());
}

core.on('ready', ({ language: next }) => {
  followLanguage(next);
  if (settings) settings.loadURL(settingsUrl());
  if (updateStep) core.send(updateStep);
});
core.on('language', followLanguage);
// the quit stops the Core and takes the tray icon down before the installer runs; the installer kills a
// Coopanion still running, which would leave its icon in the notification area
core.on('update-install', () => {
  if (!updater?.hasUpdate()) return;
  restartAfterUpdate = true;
  app.quit();
});
core.on('releases', () => void shell.openExternal(RELEASES_URL));
// the ChatGPT sign-in page the introduction sends to the system browser; no other address is opened
core.on('browse', (url) => { if (url.startsWith('https://auth.openai.com/')) void shell.openExternal(url); });
core.on('state', (state, exit) => {
  if (!exit) return;
  const detail = exit.kind === 'locked' ? T().coreLocked(exit.pid, exit.file)
    : exit.kind === 'ports-busy' ? T().corePortsBusy(exit.from, exit.to)
      : exit.kind === 'failed' ? T().coreFailed(exit.times, exit.code, exit.logFile) : T().coreRestarting(exit.code);
  if (Notification.isSupported()) new Notification({ title: APP_NAME, body: detail, icon: WINDOW_ICON }).show();
  if (state === 'failed') dialog.showErrorBox(APP_NAME, detail);
});

core.on('notify', (note) => {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title: note.title || APP_NAME, body: note.body, icon: WINDOW_ICON });
  notification.on('click', () => openSettings(''));
  notification.show();
});
core.on('open', (path) => openSettings(path));
// the introduction runs again on the desktop, where Coo is
core.on('hide', () => settings?.close());
core.on('quit', () => app.quit());
const bringBack = () => {
  if (core.state === 'failed') void core.start();
  else if (core.state === 'running') ensurePet().catch(() => { /* Core went away meanwhile */ });
};
app.on('second-instance', bringBack);
// macOS: opening the app again while it runs
app.on('activate', bringBack);
app.on('window-all-closed', () => { /* stays in the tray */ });
let cuaDriverProc = null;
let cuaDriverRespawnTimer = null;
const cuaDriverRestarts = [];
function isDesktopCuaEnabled() {
  try {
    const file = join(CORE_HOME, 'companion', 'config.json');
    if (!existsSync(file)) return false;
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    return cfg?.features?.desktopCua === true;
  } catch {
    return false;
  }
}
function scheduleCuaDriverRespawn() {
  if (quitting || cuaDriverRespawnTimer || !isDesktopCuaEnabled() || !MAC || !CUA_DRIVER_BIN || !existsSync(CUA_DRIVER_BIN)) return;
  const now = Date.now();
  while (cuaDriverRestarts.length && now - cuaDriverRestarts[0] > 60_000) cuaDriverRestarts.shift();
  if (cuaDriverRestarts.length >= 5) return;
  cuaDriverRestarts.push(now);
  cuaDriverRespawnTimer = setTimeout(() => {
    cuaDriverRespawnTimer = null;
    if (quitting) return;
    try { if (existsSync(CUA_DRIVER_SOCKET)) rmSync(CUA_DRIVER_SOCKET, { force: true }); } catch { /* ignore */ }
    startPrivateCuaDriver();
  }, 1000);
}
function startPrivateCuaDriver() {
  if (!isDesktopCuaEnabled() || !MAC || !CUA_DRIVER_BIN || !existsSync(CUA_DRIVER_BIN) || existsSync(CUA_DRIVER_SOCKET) || cuaDriverProc) return;
  try {
    const proc = spawn(CUA_DRIVER_BIN, ['serve', '--socket', CUA_DRIVER_SOCKET], { stdio: 'ignore' });
    cuaDriverProc = proc;
    proc.on('exit', () => {
      if (cuaDriverProc === proc) cuaDriverProc = null;
      if (!quitting) scheduleCuaDriverRespawn();
    });
    proc.on('error', () => {
      if (cuaDriverProc === proc) cuaDriverProc = null;
      if (!quitting) scheduleCuaDriverRespawn();
    });
  } catch { cuaDriverProc = null; }
}
function stopPrivateCuaDriver() {
  if (cuaDriverRespawnTimer) {
    clearTimeout(cuaDriverRespawnTimer);
    cuaDriverRespawnTimer = null;
  }
  if (cuaDriverProc) {
    try { cuaDriverProc.kill('SIGTERM'); } catch { /* already exited */ }
    cuaDriverProc = null;
  }
  try { if (existsSync(CUA_DRIVER_SOCKET)) rmSync(CUA_DRIVER_SOCKET, { force: true }); } catch { /* ignore */ }
}

function notifyMlxTtsStandby() {
  const baseUrl = (
    process.env.SOLIS_MLX_TTS_URL
    || process.env.COOPANION_MLX_TTS_URL
    || process.env.COOPANION_MLX_URL
    || 'http://127.0.0.1:9882'
  ).trim().replace(/\/+$/, '');
  return fetch(`${baseUrl}/standby`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ delay_s: 120, source: 'app.before-quit' }),
    signal: AbortSignal.timeout(400),
  }).catch(() => undefined);
}

app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  tray?.destroy();
  tray = null;
  browser.close();
  stopPrivateCuaDriver();
  void Promise.allSettled([notifyMlxTtsStandby(), core.stop()]).finally(() => {
    // a downloaded update installs now; its quit comes back here with quitting set and goes through
    if (updater?.installOnQuit(restartAfterUpdate)) setTimeout(() => app.exit(0), 10_000);
    else app.exit(0);
  });
});


ipcMain.on('settings:language', (e) => { e.returnValue = language; });
ipcMain.on('settings:update', (e) => { e.returnValue = { auto: SELF_UPDATE, step: updateLine() }; });

app.whenReady().then(() => {
  const settingsSession = session.fromPartition(SETTINGS_PARTITION);
  settingsSession.protocol.handle('http', serveWindow);
  keepRemoteOut(settingsSession);
  app.setAppUserModelId(APP_ID);
  const system = systemLanguage(app);
  core.opts.env.COOPANION_SYSTEM_LANGUAGE = system;
  language = configuredLanguage(join(userData, 'home')) ?? system;

  buildTray();
  noteAutostart();
  startPrivateCuaDriver();
  void core.start();
  // Source runs can opt into the real settings window only with an explicit data root.
  const openSettingsForSource = !app.isPackaged
    && !!process.env.CORTICO_COMPANION_DATA && DEV_OPEN_SETTINGS;
  if (openSettingsForSource) {
    openSettings('');
  }
  if (SELF_UPDATE) updater = startUpdater({
    logDir: join(userData, 'logs'),
    tell: (step) => {
      updateStep = { type: 'companion:update', ...step };
      core.send(updateStep);
      settings?.webContents.send('settings:update', updateLine());
    },
  });
});
