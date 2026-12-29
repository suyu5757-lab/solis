/**
 * Privacy-safe macOS desktop activity, music playback, and Pomodoro timer tracker.
 *
 * v3.1 upgrades foreground app sensing to event-driven <50ms streaming via the native
 * `solis-macos-bridge --watch` binary (NSWorkspaceDidActivateApplicationNotification),
 * while retaining lightweight 15s HID idle & Music/Spotify track sampling and graceful
 * osascript fallback when the native binary is unavailable.
 *
 * Hard privacy guardrails:
 * - Never captures screenshots or reads window contents.
 * - Explicitly masks private messengers & password managers (WeChat / 微信 / 1Password / Keychain).
 * - Never launches Apple Music or Spotify; only queries track metadata if already running.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type DesktopAppCategory =
  | 'coding'
  | 'browser'
  | 'entertainment'
  | 'creative'
  | 'writing'
  | 'private'
  | 'other'
  | 'unknown';

export interface MusicSnapshot {
  player: 'Music' | 'Spotify';
  track: string;
  artist: string;
}

export interface DesktopSnapshot {
  capturedAt: number;
  /** Public app name (null when private or unavailable). */
  appName: string | null;
  category: DesktopAppCategory;
  /** Consecutive minutes spent in the same app. */
  sameAppMinutes: number;
  /** Consecutive seconds spent in the current foreground app. */
  dwellSeconds: number;
  /** Whether the current foreground app window is fullscreen. */
  frontAppFullscreen: boolean;
  /** Consecutive minutes spent in coding/IDE/terminal apps. */
  continuousCodingMinutes: number;
  nowPlaying: MusicSnapshot | null;
  idleSeconds?: number | null;
}

export interface PomodoroSession {
  active: boolean;
  label: string;
  durationMinutes: number;
  startedAt: number;
  endsAt: number;
  remainingMinutes: number;
}

const PRIVATE_APPS = [
  'wechat', '微信', '1password', 'keychain', 'passwords', 'bitwarden', 'keepass', 'signal', 'telegram',
];

const CODING_APPS = [
  'xcode', 'cursor', 'code', 'visual studio code', 'antigravity', 'terminal', 'iterm', 'iterm2',
  'warp', 'ghostty', 'kitty', 'alacritty', 'webstorm', 'pycharm', 'intellij', 'goland', 'zed', 'windsurf',
];

const ENTERTAINMENT_APPS = [
  'bilibili', 'steam', 'tv', 'quicktime', 'iina', 'vlc', 'neteasemusic', 'qqmusic', 'netflix', 'minecraft',
];

const BROWSER_APPS = [
  'google chrome', 'safari', 'arc', 'firefox', 'brave', 'microsoft edge', 'dia', 'comet',
];

const CREATIVE_APPS = [
  'blender', 'figma', 'photoshop', 'illustrator', 'final cut', 'davinci', 'premiere', 'sketch', 'aseprite',
];

const WRITING_APPS = [
  'obsidian', 'notion', 'notes', '备忘录', 'typora', 'bear', 'craft', 'pages', 'word',
];

export function classifyAppName(rawName: string): { appName: string | null; category: DesktopAppCategory } {
  const cleaned = rawName.trim();
  if (!cleaned) return { appName: null, category: 'unknown' };
  const lower = cleaned.toLowerCase();
  if (PRIVATE_APPS.some((p) => lower.includes(p))) {
    return { appName: null, category: 'private' };
  }
  if (CODING_APPS.some((p) => lower.includes(p))) return { appName: cleaned, category: 'coding' };
  if (ENTERTAINMENT_APPS.some((p) => lower.includes(p))) return { appName: cleaned, category: 'entertainment' };
  if (BROWSER_APPS.some((p) => lower.includes(p))) return { appName: cleaned, category: 'browser' };
  if (CREATIVE_APPS.some((p) => lower.includes(p))) return { appName: cleaned, category: 'creative' };
  if (WRITING_APPS.some((p) => lower.includes(p))) return { appName: cleaned, category: 'writing' };
  return { appName: cleaned, category: 'other' };
}

function defaultBridgeBinaryPath(): string | null {
  const candidates = [
    '../../packages/cortico-world-desktop-pet/host/bin/solis-macos-bridge',
    '../../node_modules/cortico-world-desktop-pet/host/bin/solis-macos-bridge',
  ];
  for (const rel of candidates) {
    try {
      const candidate = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  const fallbacks = [
    join(process.cwd(), 'packages/cortico-world-desktop-pet/host/bin/solis-macos-bridge'),
    join(process.cwd(), 'node_modules/cortico-world-desktop-pet/host/bin/solis-macos-bridge'),
  ];
  for (const fb of fallbacks) {
    if (existsSync(fb)) return fb;
  }
  return null;
}

async function runOsascript(script: string, timeoutMs = 1500): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: timeoutMs });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function queryFrontAndPlayers(): Promise<{ frontApp: string; musicRunning: boolean; spotifyRunning: boolean } | null> {
  const script = [
    'tell application "System Events"',
    '  set frontApp to name of first application process whose frontmost is true',
    '  set appNames to name of every application process whose background only is false',
    'end tell',
    'return frontApp & "\n" & (appNames contains "Music") & "\n" & (appNames contains "Spotify")',
  ].join('\n');
  const out = await runOsascript(script, 1500);
  if (!out) return null;
  const lines = out.split(/\r?\n/);
  return {
    frontApp: (lines[0] ?? '').trim(),
    musicRunning: (lines[1] ?? '').trim() === 'true',
    spotifyRunning: (lines[2] ?? '').trim() === 'true',
  };
}

async function queryPlayerTrack(player: 'Music' | 'Spotify'): Promise<MusicSnapshot | null> {
  const script = [
    `tell application "${player}"`,
    '  if player state is playing then',
    '    return (name of current track) & "|||" & (artist of current track)',
    '  end if',
    'end tell',
    'return ""',
  ].join('\n');
  const out = await runOsascript(script, 1200);
  if (!out || !out.includes('|||')) return null;
  const [track, artist] = out.split('|||').map((s) => s.trim());
  if (!track) return null;
  return { player, track, artist: artist || '' };
}

export function parseHidIdleSeconds(output: string): number | null {
  const match = output.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!match) return null;
  const nanos = Number(match[1]);
  return Number.isFinite(nanos) && nanos >= 0 ? nanos / 1_000_000_000 : null;
}

export async function readHidIdleSeconds(): Promise<number | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync('/usr/sbin/ioreg', ['-c', 'IOHIDSystem'], { timeout: 1500, maxBuffer: 1024 * 1024 });
    return parseHidIdleSeconds(stdout);
  } catch { return null; }
}

export function selectOwnerProactiveChannel(snapshot: DesktopSnapshot | null | undefined, now = Date.now()): 'desktop' | 'wechat' {
  if (!snapshot || now - snapshot.capturedAt > 180_000 || snapshot.capturedAt > now || snapshot.idleSeconds == null) return 'desktop';
  return snapshot.idleSeconds >= 1500 ? 'wechat' : 'desktop';
}

export class DesktopContextMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private bridgeProc: ChildProcess | null = null;
  private bridgeBuf = '';
  private sampling = false;
  private lastAppKey: string | null = null;
  private sameAppSince = Date.now();
  private codingSince: number | null = null;
  private readonly listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  private readonly sampleListeners = new Set<(snapshot: DesktopSnapshot) => void>();
  private lastBroadcastKey = '';
  private latest: DesktopSnapshot = {
    capturedAt: 0,
    appName: null,
    category: 'unknown',
    sameAppMinutes: 0,
    dwellSeconds: 0,
    frontAppFullscreen: false,
    continuousCodingMinutes: 0,
    nowPlaying: null,
    idleSeconds: null,
  };

  onSnapshotChange(listener: (snapshot: DesktopSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Fires on every fresh sample tick (including same-app dwell & HID idle updates) as well as app switches. */
  onSample(listener: (snapshot: DesktopSnapshot) => void): () => void {
    this.sampleListeners.add(listener);
    return () => { this.sampleListeners.delete(listener); };
  }

  constructor(
    private readonly opts: {
      desktopAwareness: () => boolean;
      musicAwareness: () => boolean;
      intervalMs?: number;
      bridgeBinaryPath?: string | null;
    },
  ) {}

  private startNativeBridge(): void {
    if (this.bridgeProc || process.platform !== 'darwin') return;
    const bin = this.opts.bridgeBinaryPath !== undefined ? this.opts.bridgeBinaryPath : defaultBridgeBinaryPath();
    if (!bin || !existsSync(bin)) return;
    try {
      const proc = spawn(bin, ['--watch'], { stdio: ['ignore', 'pipe', 'ignore'] });
      this.bridgeProc = proc;
      proc.stdout?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk: string) => {
        this.bridgeBuf += chunk;
        let idx: number;
        while ((idx = this.bridgeBuf.indexOf('\n')) >= 0) {
          const line = this.bridgeBuf.slice(0, idx).trim();
          this.bridgeBuf = this.bridgeBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { t?: string; name?: string | null; private?: boolean; fullscreen?: boolean };
            if (msg.t === 'frontApp') this.applyFrontAppEvent(msg);
          } catch { /* ignore malformed NDJSON */ }
        }
      });
      proc.on('exit', () => { if (this.bridgeProc === proc) this.bridgeProc = null; });
      proc.on('error', () => { if (this.bridgeProc === proc) this.bridgeProc = null; });
    } catch {
      this.bridgeProc = null;
    }
  }

  /** Applies an event-driven <5ms foreground app switch pushed by the native bridge. */
  applyFrontAppEvent(ev: { name?: string | null; private?: boolean; fullscreen?: boolean }, now = Date.now()): DesktopSnapshot {
    if (!this.opts.desktopAwareness()) return this.snapshot();
    let appName: string | null = null;
    let category: DesktopAppCategory = 'unknown';
    if (ev.private) {
      appName = null;
      category = 'private';
    } else if (typeof ev.name === 'string' && ev.name.trim()) {
      const classified = classifyAppName(ev.name);
      appName = classified.appName;
      category = classified.category;
    }

    const appKey = category === 'private' ? '__private__' : (appName ?? '__unknown__');
    if (appKey !== this.lastAppKey) {
      this.lastAppKey = appKey;
      this.sameAppSince = now;
    }
    const dwellSeconds = Math.max(0, Math.floor((now - this.sameAppSince) / 1000));
    const sameAppMinutes = Math.floor(dwellSeconds / 60);

    if (category === 'coding') {
      if (this.codingSince === null) this.codingSince = now;
    } else if (category !== 'unknown') {
      this.codingSince = null;
    }
    const continuousCodingMinutes = this.codingSince !== null
      ? Math.max(0, Math.floor((now - this.codingSince) / 60_000))
      : 0;

    this.latest = {
      ...this.latest,
      capturedAt: now,
      appName,
      category,
      sameAppMinutes,
      dwellSeconds,
      frontAppFullscreen: Boolean(ev.fullscreen),
      continuousCodingMinutes,
    };
    this.broadcastIfChanged(now);
    return this.snapshot(now);
  }

  /** Updates HID idle & dwell timing on the current foreground app (used by sampleOnce and unit tests). */
  applyIdleSample(idleSeconds: number | null, now = Date.now()): DesktopSnapshot {
    const dwellSeconds = this.lastAppKey ? Math.max(0, Math.floor((now - this.sameAppSince) / 1000)) : 0;
    this.latest = {
      ...this.latest,
      capturedAt: now,
      idleSeconds,
      dwellSeconds,
      sameAppMinutes: Math.floor(dwellSeconds / 60),
    };
    this.broadcastIfChanged(now);
    return this.snapshot(now);
  }

  private broadcastIfChanged(now = Date.now()): void {
    const s = this.latest;
    const snap = this.snapshot(now);
    const key = `${s.category}|${s.appName ?? ''}|${s.frontAppFullscreen ? 1 : 0}|${s.nowPlaying?.track ?? ''}|${(s.idleSeconds ?? 0) >= 180 ? 1 : 0}`;
    if (key !== this.lastBroadcastKey) {
      this.lastBroadcastKey = key;
      for (const fn of this.listeners) { try { fn(snap); } catch { /* ignore listener errors */ } }
    }
    for (const fn of this.sampleListeners) { try { fn(snap); } catch { /* ignore listener errors */ } }
  }

  start(): void {
    if (this.timer || process.platform !== 'darwin') return;
    this.startNativeBridge();
    void this.sampleOnce();
    // Lightweight 15s interval for HID idle & Music/Spotify sampling (frontApp itself is <5ms event-pushed)
    const interval = this.opts.intervalMs ?? (this.bridgeProc ? 15_000 : 60_000);
    this.timer = setInterval(() => {
      void this.sampleOnce();
    }, interval);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.bridgeProc) {
      try { this.bridgeProc.kill('SIGTERM'); } catch { /* ignore */ }
      this.bridgeProc = null;
    }
  }

  snapshot(now = Date.now()): DesktopSnapshot {
    const dwellSeconds = this.lastAppKey ? Math.max(0, Math.floor((now - this.sameAppSince) / 1000)) : this.latest.dwellSeconds;
    return {
      ...this.latest,
      dwellSeconds,
      sameAppMinutes: Math.floor(dwellSeconds / 60),
    };
  }

  async sampleOnce(): Promise<DesktopSnapshot> {
    if (this.sampling || process.platform !== 'darwin') return this.snapshot();
    const wantDesktop = this.opts.desktopAwareness();
    const wantMusic = this.opts.musicAwareness();
    if (!wantDesktop && !wantMusic) return this.snapshot();

    this.sampling = true;
    try {
      const idleSeconds = wantDesktop ? await readHidIdleSeconds() : null;
      const info = await queryFrontAndPlayers();
      const now = Date.now();
      if (!info) {
        const dwellSeconds = this.lastAppKey ? Math.max(0, Math.floor((now - this.sameAppSince) / 1000)) : 0;
        this.latest = { ...this.latest, capturedAt: now, idleSeconds, dwellSeconds, sameAppMinutes: Math.floor(dwellSeconds / 60) };
        this.broadcastIfChanged();
        return this.snapshot();
      }

      let appName: string | null = this.latest.appName;
      let category: DesktopAppCategory = this.latest.category;
      if (wantDesktop) {
        const classified = classifyAppName(info.frontApp);
        appName = classified.appName;
        category = classified.category;
      }

      const appKey = category === 'private' ? '__private__' : (appName ?? '__unknown__');
      if (appKey !== this.lastAppKey) {
        this.lastAppKey = appKey;
        this.sameAppSince = now;
      }
      const dwellSeconds = Math.max(0, Math.floor((now - this.sameAppSince) / 1000));
      const sameAppMinutes = Math.floor(dwellSeconds / 60);

      if (category === 'coding') {
        if (this.codingSince === null) this.codingSince = now;
      } else if (category !== 'unknown') {
        this.codingSince = null;
      }
      const continuousCodingMinutes = this.codingSince !== null
        ? Math.max(0, Math.floor((now - this.codingSince) / 60_000))
        : 0;

      let nowPlaying: MusicSnapshot | null = null;
      if (wantMusic) {
        if (info.musicRunning) nowPlaying = await queryPlayerTrack('Music');
        if (!nowPlaying && info.spotifyRunning) nowPlaying = await queryPlayerTrack('Spotify');
      }

      this.latest = {
        ...this.latest,
        capturedAt: now,
        appName,
        category,
        sameAppMinutes,
        dwellSeconds,
        continuousCodingMinutes,
        nowPlaying,
        idleSeconds,
      };
      this.broadcastIfChanged();
      return this.snapshot();
    } finally {
      this.sampling = false;
    }
  }
}

export class PomodoroManager {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeSession: { label: string; durationMinutes: number; startedAt: number; endsAt: number } | null = null;

  constructor(private readonly onComplete: (completed: { label: string; durationMinutes: number }) => void) {}

  start(durationMinutes: number, label = '专注时间'): PomodoroSession {
    this.stop();
    const mins = Math.max(1, Math.min(180, Math.round(durationMinutes)));
    const now = Date.now();
    const endsAt = now + mins * 60_000;
    const cleanLabel = label.trim() || '专注时间';
    this.activeSession = { label: cleanLabel, durationMinutes: mins, startedAt: now, endsAt };
    this.timer = setTimeout(() => {
      const done = this.activeSession;
      this.activeSession = null;
      this.timer = null;
      if (done) {
        this.onComplete({ label: done.label, durationMinutes: done.durationMinutes });
      }
    }, mins * 60_000);
    this.timer.unref?.();
    return this.status()!;
  }

  stop(): boolean {
    const had = this.activeSession !== null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.activeSession = null;
    return had;
  }

  status(): PomodoroSession | null {
    if (!this.activeSession) return null;
    const remMs = Math.max(0, this.activeSession.endsAt - Date.now());
    return {
      active: true,
      label: this.activeSession.label,
      durationMinutes: this.activeSession.durationMinutes,
      startedAt: this.activeSession.startedAt,
      endsAt: this.activeSession.endsAt,
      remainingMinutes: Math.ceil(remMs / 60_000),
    };
  }
}
