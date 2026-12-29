/**
 * Browser action permissions (`permissions.browser.*`, with legacy fallback to `companion.selfTime.*`)
 * and runtime limits for the bundled Browser World.
 */
import { getByPath } from 'cortico/core/config-schema.ts';
import { AUTONOMOUS_EXPLORE_PLATFORM_META, AUTONOMOUS_EXPLORE_PLATFORMS } from '../proactive/exploration-config.ts';

export const AUTONOMOUS_INTERACT_ALLOWED_SITES: readonly string[] = AUTONOMOUS_EXPLORE_PLATFORMS.map(
  (id) => AUTONOMOUS_EXPLORE_PLATFORM_META[id].siteDomain,
);

const AUTONOMOUS_INTERACT_SITE_SET = new Set<string>(AUTONOMOUS_INTERACT_ALLOWED_SITES);

/** Normalizes and filters autonomous-interaction site allowlist (accepts arrays or comma/newline strings; strictly rejects QQ or unknown domains). */
export function normalizeAutonomousInteractSites(raw: unknown, fallback: readonly string[] = ['douyin.com']): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\n,;，；\s]+/)
      : null;
  if (!items) return [...fallback];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    let host = item.trim().toLowerCase();
    if (!host) continue;
    if (host.includes('://')) {
      try { host = new URL(host).hostname.toLowerCase(); } catch { continue; }
    }
    host = host.replace(/^www\./, '').replace(/\/.*$/, '');
    if (!AUTONOMOUS_INTERACT_SITE_SET.has(host)) continue;
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

export interface BrowserActionPermissions {
  /** Allow ordinary browser social actions. */
  actions: boolean;
  /** Allow prompt submission to ChatGPT/Gemini web image generation & multi-round editing. */
  imageGeneration: boolean;
  /** Allow saving generated images directly into the task/media folder without redundant popups. */
  imageSaving: boolean;
  /** Allow placing media into Douyin upload controls. */
  mediaUpload: boolean;
  /** Allow downloading visible public images/media. */
  mediaDownload: boolean;
  /** Explicit revocable switch: allow direct publish & comment reply on an authorized own Douyin account without per-item popups. */
  douyinDirectPublish: boolean;
  /** Explicit revocable switch: allow autonomous like, favorite, follow and top-level comment on an authorized Douyin account without per-item popups. */
  douyinAutonomousInteract: boolean;
  /** Allowlisted sites where popup-free autonomous browsing interactions are permitted (strictly excludes QQ). */
  autonomousInteractSites: string[];
  /** Optional account ref binding for `douyinDirectPublish` and `douyinAutonomousInteract` (empty means the currently signed-in authorized Douyin account). */
  douyinDirectPublishAccountRef: string;
  /** Optional denylist of Google emails excluded from Gemini & Flow multi-account quota failover (empty by default). */
  geminiExcludedAccounts: string[];
  /** Shared alias of `geminiExcludedAccounts` used by both Gemini and Google Flow account pools. */
  googleExcludedAccounts: string[];
  /** Google Flow Electron partition mode: `'shared'` reuses `persist:coo-browser`, `'isolated'` uses per-account `persist:google-flow-0..3`. */
  flowPartitionMode: 'shared' | 'isolated';
}

export const BROWSER_PERMISSIONS_DEFAULTS: BrowserActionPermissions = {
  actions: true,
  imageGeneration: true,
  imageSaving: true,
  mediaUpload: true,
  mediaDownload: true,
  douyinDirectPublish: true,
  douyinAutonomousInteract: true,
  autonomousInteractSites: ['douyin.com'],
  douyinDirectPublishAccountRef: '',
  geminiExcludedAccounts: [],
  googleExcludedAccounts: [],
  flowPartitionMode: 'shared',
};

/**
 * Reads the five ActionGate browser permissions plus Douyin/Gemini/Flow account controls.
 * Prioritizes `permissions.browser.*` and falls back to legacy `companion.selfTime.*`
 * so existing `config.json` deployments migrate without losing permission settings.
 */
export function readBrowserPermissions(config: unknown): BrowserActionPermissions {
  const root = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  const next = getByPath(root, 'permissions.browser') as Partial<BrowserActionPermissions> | undefined;
  const legacy = getByPath(root, 'companion.selfTime') as Partial<BrowserActionPermissions> | undefined;
  const bool = (primary: unknown, fallbackLegacy: unknown, def: boolean): boolean =>
    typeof primary === 'boolean' ? primary : typeof fallbackLegacy === 'boolean' ? fallbackLegacy : def;

  const rawExcluded =
    next?.geminiExcludedAccounts
    ?? legacy?.geminiExcludedAccounts
    ?? getByPath(root, 'worlds.browser.geminiExcludedAccounts');
  const geminiExcludedAccounts = Array.isArray(rawExcluded)
    ? Array.from(new Set(rawExcluded
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0 && entry.length <= 160)))
      .slice(0, 20)
    : [...BROWSER_PERMISSIONS_DEFAULTS.geminiExcludedAccounts];

  const rawAccountRef =
    typeof next?.douyinDirectPublishAccountRef === 'string'
      ? next.douyinDirectPublishAccountRef
      : typeof legacy?.douyinDirectPublishAccountRef === 'string'
        ? legacy.douyinDirectPublishAccountRef
        : BROWSER_PERMISSIONS_DEFAULTS.douyinDirectPublishAccountRef;

  const rawFlowPartitionMode =
    next?.flowPartitionMode
    ?? getByPath(root, 'worlds.browser.flowPartitionMode');
  const flowPartitionMode: 'shared' | 'isolated' =
    rawFlowPartitionMode === 'isolated' ? 'isolated' : BROWSER_PERMISSIONS_DEFAULTS.flowPartitionMode;

  const douyinDirectPublish = bool(next?.douyinDirectPublish, legacy?.douyinDirectPublish, BROWSER_PERMISSIONS_DEFAULTS.douyinDirectPublish);
  const douyinAutonomousInteract = typeof next?.douyinAutonomousInteract === 'boolean'
    ? next.douyinAutonomousInteract
    : typeof legacy?.douyinAutonomousInteract === 'boolean'
      ? legacy.douyinAutonomousInteract
      : douyinDirectPublish;
  const autonomousInteractSites = next?.autonomousInteractSites !== undefined
    ? normalizeAutonomousInteractSites(next.autonomousInteractSites, [])
    : (douyinAutonomousInteract ? ['douyin.com'] : []);

  return {
    actions: bool(next?.actions, legacy?.actions, BROWSER_PERMISSIONS_DEFAULTS.actions),
    imageGeneration: bool(next?.imageGeneration, legacy?.imageGeneration, BROWSER_PERMISSIONS_DEFAULTS.imageGeneration),
    imageSaving: bool(next?.imageSaving, legacy?.imageSaving, BROWSER_PERMISSIONS_DEFAULTS.imageSaving),
    mediaUpload: bool(next?.mediaUpload, legacy?.mediaUpload, BROWSER_PERMISSIONS_DEFAULTS.mediaUpload),
    mediaDownload: bool(next?.mediaDownload, legacy?.mediaDownload, BROWSER_PERMISSIONS_DEFAULTS.mediaDownload),
    douyinDirectPublish,
    douyinAutonomousInteract,
    autonomousInteractSites,
    douyinDirectPublishAccountRef: rawAccountRef.trim().slice(0, 120),
    geminiExcludedAccounts,
    googleExcludedAccounts: [...geminiExcludedAccounts],
    flowPartitionMode,
  };
}

/**
 * Legacy-compatible Browser World runtime configuration view.
 * Scheduling (`selfTime`) has been removed; `enabled` is retained only for BrowserWorld's
 * internal session-cap fields while all action permissions come from `readBrowserPermissions`.
 */
export interface SelfTimeConfig extends BrowserActionPermissions {
  enabled: boolean;
  afterMinutes: number;
  sessionMinutes: number;
  sessionUnlimited: boolean;
  sound: boolean;
  topics: string;
}

export const SELF_TIME_DEFAULTS: SelfTimeConfig = {
  enabled: false,
  afterMinutes: 20,
  sessionMinutes: 90,
  sessionUnlimited: false,
  sound: false,
  topics: '',
  ...BROWSER_PERMISSIONS_DEFAULTS,
};

/** Reads Browser World config with `permissions.browser.*` taking precedence over legacy `companion.selfTime.*`. */
export function readSelfTime(config: unknown): SelfTimeConfig {
  const perms = readBrowserPermissions(config);
  const raw = getByPath(config as Record<string, unknown>, 'companion.selfTime') as Partial<SelfTimeConfig> | undefined;
  const number = (value: unknown, fallback: number, min: number, max: number) =>
    (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);
  const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);
  const world = getByPath(config as Record<string, unknown>, 'worlds.browser.enabled');
  return {
    ...perms,
    enabled: bool(raw?.enabled, SELF_TIME_DEFAULTS.enabled) && world !== false,
    afterMinutes: number(raw?.afterMinutes, SELF_TIME_DEFAULTS.afterMinutes, 1, 240),
    sessionMinutes: number(raw?.sessionMinutes, SELF_TIME_DEFAULTS.sessionMinutes, 5, 360),
    sessionUnlimited: bool(raw?.sessionUnlimited, SELF_TIME_DEFAULTS.sessionUnlimited),
    sound: bool(raw?.sound, SELF_TIME_DEFAULTS.sound),
    topics: typeof raw?.topics === 'string'
      ? raw.topics.split(/\r?\n/).map((topic) => topic.trim().slice(0, 80)).filter(Boolean).slice(0, 8).join('\n')
      : SELF_TIME_DEFAULTS.topics,
  };
}

/** The most tool calls one browser session may make, reads included. */
export const SESSION_MAX_CALLS = 600;
/** The simplified element tree returned by a read; kept under Core's 8000-char tool output limit. */
export const CONTENT_MAX = 5_800;
/** The visible page text returned by `browser_text`; kept under Core's 8000-char tool output limit. */
export const TEXT_MAX = 6_500;
/** The longest `browser_watch`, in seconds; the tool's own schema repeats it. */
export const WATCH_MAX = 30;
/** The most frames one `browser_watch` may take; the tool's own schema repeats it. */
export const WATCH_FRAMES_MAX = 10;
/** The frames `browser_watch` takes when the call names none. */
export const WATCH_FRAMES_DEFAULT = 5;
