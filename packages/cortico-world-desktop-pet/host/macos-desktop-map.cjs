/**
 * macOS Desktop Spatial Mapper & Native Swift Bridge Client.
 *
 * Uses the compiled native Swift helper (`host/bin/solis-macos-bridge`) for <5ms AXUIElement
 * Dock/Finder mapping, <5ms NSWorkspace frontmost-app event streaming, and 5-guardrail window
 * nudge / mouse tug. Gracefully degrades to lightweight async JXA if the native binary is absent.
 */
const { execFile, spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const BRIDGE_BIN = join(__dirname, 'bin', 'solis-macos-bridge');

const JXA_DESKTOP_MAP = `
function run() {
  var se = Application("System Events");
  var out = { dock: null, dockIcons: [], desktopIcons: [] };
  try {
    var dockProc = se.processes.byName("Dock");
    if (dockProc.exists()) {
      var lists = dockProc.lists();
      if (lists.length > 0) {
        var list = lists[0];
        var lp = list.position();
        var ls = list.size();
        if (lp && ls && ls[0] > 0 && ls[1] > 0) {
          out.dock = { x: lp[0], y: lp[1], w: ls[0], h: ls[1], edge: ls[0] >= ls[1] ? "bottom" : (lp[0] < 100 ? "left" : "right") };
        }
        var items = list.uiElements();
        var cap = Math.min(items.length, 48);
        for (var i = 0; i < cap; i++) {
          try {
            var it = items[i];
            var p = it.position();
            var s = it.size();
            var title = "";
            try { title = String(it.name() || ""); } catch (e) {}
            if (p && s && s[0] > 8 && s[1] > 8) {
              out.dockIcons.push({ title: title, x: p[0], y: p[1], w: s[0], h: s[1] });
            }
          } catch (e) {}
        }
      }
    }
  } catch (e) {}

  try {
    var finderProc = se.processes.byName("Finder");
    if (finderProc.exists()) {
      var groups = finderProc.scrollAreas();
      if (groups.length > 0) {
        var area = groups[0];
        var topEls = area.uiElements();
        var candidates = [];
        for (var g = 0; g < topEls.length; g++) {
          try {
            var rootEl = topEls[g];
            var rRole = "";
            try { rRole = String(rootEl.role() || ""); } catch (e) {}
            if (rRole === "AXGroup") {
              var sub = rootEl.uiElements();
              for (var k = 0; k < sub.length; k++) candidates.push(sub[k]);
            } else {
              candidates.push(rootEl);
            }
          } catch (e) {}
        }
        var fcap = Math.min(candidates.length, 64);
        for (var j = 0; j < fcap; j++) {
          try {
            var el = candidates[j];
            var ep = el.position();
            var es = el.size();
            var ename = "";
            var erole = "";
            try { ename = String(el.name() || ""); } catch (e) {}
            try { erole = String(el.role() || ""); } catch (e) {}
            if (ep && es && es[0] >= 24 && es[1] >= 24 && es[0] <= 300 && es[1] <= 300) {
              out.desktopIcons.push({ name: ename, kind: erole, x: ep[0], y: ep[1], w: es[0], h: es[1] });
            }
          } catch (e) {}
        }
      }
    }
  } catch (e) {}

  return JSON.stringify(out);
}
`;

function resolveBridgeBinary(overridePath) {
  if (overridePath && existsSync(overridePath)) return overridePath;
  if (existsSync(BRIDGE_BIN)) return BRIDGE_BIN;
  return null;
}

/**
 * Reads macOS Dock & Finder desktop icon rects in global screen DIPs, then projects them into
 * the pet window's page coordinates (`origin: { x, y }`, `view: { width, height }`).
 */
function projectDesktopMap(raw, origin, view) {
  if (!raw || typeof raw !== 'object') return null;
  const dock = raw.dock && typeof raw.dock.x === 'number'
    ? {
        x: raw.dock.x - origin.x,
        y: raw.dock.y - origin.y,
        w: raw.dock.w,
        h: raw.dock.h,
        edge: typeof raw.dock.edge === 'string'
          ? raw.dock.edge
          : (raw.dock.w >= raw.dock.h ? 'bottom' : (raw.dock.x - origin.x < view.width * 0.5 ? 'left' : 'right')),
      }
    : null;
  const dockIcons = Array.isArray(raw.dockIcons)
    ? raw.dockIcons
        .map((ic) => ({
          title: String(ic.title || ''),
          x: ic.x - origin.x,
          y: ic.y - origin.y,
          w: ic.w,
          h: ic.h,
        }))
        .filter((ic) => ic.x + ic.w > 0 && ic.x < view.width && ic.y + ic.h > 0 && ic.y < view.height + 120)
    : [];
  const desktopIcons = Array.isArray(raw.desktopIcons)
    ? raw.desktopIcons
        .map((ic) => ({
          name: String(ic.name || ''),
          kind: String(ic.kind || ''),
          x: ic.x - origin.x,
          y: ic.y - origin.y,
          w: ic.w,
          h: ic.h,
        }))
        .filter((ic) => ic.x + ic.w > 0 && ic.x < view.width && ic.y + ic.h > 0 && ic.y < view.height)
    : [];
  return {
    dock,
    dockIcons,
    desktopIcons,
    ...(raw.frontApp && typeof raw.frontApp === 'object' ? { frontApp: raw.frontApp } : {}),
    ...(typeof raw.trusted === 'boolean' ? { trusted: raw.trusted } : {}),
  };
}

function createMacDesktopMapSource({ platform = process.platform, timeoutMs = 1800, bridgePath } = {}) {
  if (platform !== 'darwin') {
    return { available: false, nativeBridge: false, read: async () => null };
  }
  const bin = resolveBridgeBinary(bridgePath);
  let busy = false;
  let lastRaw = null;

  const runJxa = (origin, view, resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_DESKTOP_MAP], { timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout) => {
      busy = false;
      if (err || !stdout) {
        resolve(lastRaw ? projectDesktopMap(lastRaw, origin, view) : null);
        return;
      }
      try {
        lastRaw = JSON.parse(stdout.trim());
        resolve(projectDesktopMap(lastRaw, origin, view));
      } catch {
        resolve(lastRaw ? projectDesktopMap(lastRaw, origin, view) : null);
      }
    });
  };

  const readFinderFallback = (rawObj, origin, view, resolve) => {
    // When Accessibility (AX) is unavailable, Finder desktop item positions can still be queried cleanly via JXA
    const script = `
      function run() {
        var out = [];
        try {
          var f = Application("Finder");
          var items = f.desktop.items();
          var cap = Math.min(items.length, 48);
          for (var i = 0; i < cap; i++) {
            try {
              var it = items[i];
              var pos = it.desktopPosition();
              if (pos && pos.length >= 2) {
                out.push({ name: String(it.name() || ""), kind: "FinderItem", x: Math.round(pos[0] - 32), y: Math.round(pos[1] - 32), w: 64, h: 64 });
              }
            } catch (e) {}
          }
        } catch (e) {}
        return JSON.stringify(out);
      }
    `;
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: Math.min(timeoutMs, 1200), maxBuffer: 256 * 1024 }, (err, stdout) => {
      busy = false;
      if (!err && stdout) {
        try {
          const icons = JSON.parse(stdout.trim());
          if (Array.isArray(icons) && icons.length > 0) {
            rawObj.desktopIcons = icons;
          }
        } catch { /* keep original */ }
      }
      lastRaw = rawObj;
      resolve(projectDesktopMap(lastRaw, origin, view));
    });
  };

  const read = (origin, view) => new Promise((resolve) => {
    if (busy) { resolve(lastRaw ? projectDesktopMap(lastRaw, origin, view) : null); return; }
    busy = true;
    const activeBin = resolveBridgeBinary(bridgePath);
    if (activeBin) {
      execFile(activeBin, ['--map'], { timeout: Math.min(timeoutMs, 1000), maxBuffer: 512 * 1024 }, (err, stdout) => {
        if (!err && stdout) {
          try {
            const parsed = JSON.parse(stdout.trim());
            if ((!Array.isArray(parsed.desktopIcons) || parsed.desktopIcons.length === 0) && parsed.trusted === false) {
              readFinderFallback(parsed, origin, view, resolve);
              return;
            }
            busy = false;
            lastRaw = parsed;
            resolve(projectDesktopMap(lastRaw, origin, view));
            return;
          } catch { /* fall back to JXA below */ }
        }
        runJxa(origin, view, resolve);
      });
      return;
    }
    runJxa(origin, view, resolve);
  });

  return { available: true, nativeBridge: !!bin, read };
}

/**
 * Long-lived NDJSON watcher wrapping `solis-macos-bridge --watch`.
 * Pushes <5ms frontApp switches and handles guarded windowNudge / mouseTug / abort commands.
 */
function createMacBridgeWatcher({ platform = process.platform, bridgePath, onFrontApp, onMap, onNudgeResult, onTugResult } = {}) {
  const bin = platform === 'darwin' ? resolveBridgeBinary(bridgePath) : null;
  if (!bin) {
    return {
      available: false,
      start: () => false,
      stop: () => {},
      send: () => false,
      requestMap: () => false,
      windowNudge: () => false,
      mouseTug: () => false,
      abort: () => false,
    };
  }

  let child = null;
  let stopped = false;
  let buf = '';

  const start = () => {
    if (child || stopped) return !!child;
    try {
      child = spawn(bin, ['--watch'], { stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.t === 'frontApp') onFrontApp?.(msg);
            else if (msg.t === 'map') onMap?.(msg);
            else if (msg.t === 'nudgeResult') onNudgeResult?.(msg);
            else if (msg.t === 'tugResult') onTugResult?.(msg);
          } catch { /* ignore malformed NDJSON */ }
        }
      });
      child.on('exit', () => { child = null; });
      child.on('error', () => { child = null; });
      return true;
    } catch {
      child = null;
      return false;
    }
  };

  const send = (obj) => {
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  };

  const stop = () => {
    stopped = true;
    if (child) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      child = null;
    }
  };

  return {
    available: true,
    start,
    stop,
    send,
    requestMap: () => send({ cmd: 'map' }),
    windowNudge: (dx) => send({ cmd: 'windowNudge', dx: Math.max(-36, Math.min(36, Math.round(Number(dx) || 20))) }),
    mouseTug: ({ targetX, targetY, durationMs = 1600 } = {}) =>
      send({ cmd: 'mouseTug', targetX: Number(targetX) || 600, targetY: Number(targetY) || 600, durationMs: Math.min(2200, Math.max(200, Math.round(Number(durationMs) || 1600))) }),
    abort: () => send({ cmd: 'abort' }),
  };
}

module.exports = {
  BRIDGE_BIN,
  resolveBridgeBinary,
  createMacDesktopMapSource,
  createMacBridgeWatcher,
  projectDesktopMap,
};
