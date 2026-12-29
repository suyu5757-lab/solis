/**
 * Figure packs: the pet's body, as a directory with a `figure.json` manifest. Coo is one, built in
 * (`web/coo/`), and so is the whale maid (`web/whale/`).
 *
 * A pack's code runs only inside the sandboxed figure frame (`web/figure-frame.html`): an opaque
 * origin with no network access, talking to the pet page by `postMessage` alone. The body there is
 * the pack's own (walking, falling, faces, drawing; most packs build it on the kit, `web/kit/body.js`).
 * What the World and the pages need without running it is in the manifest: names, the dress-up axes
 * and presets, what the bot is told the body looks like, the words it does (`vocab`, the whole of the
 * bot's vocabulary while it is on), its own sound files, whether it walks, the targets of its own
 * `pet_move_to` takes (`moves`), and the data about the desktop it asks the window for (`needs`).
 *
 * The embedding app names directories whose subdirectories are more packs (`packRoots`). A built-in
 * id wins over an installed pack with the same id, and `coo` is only ever the built-in one.
 *
 * `skin.figure` is the pack id, `skin.scheme` the picked option of each axis joined by `-` in the
 * manifest's axis order (one axis: the option id), or a preset id. Coo keeps its picks in the skin's
 * own fields, one per axis (`lookOf`, `lookPatch`).
 */
import { digestText } from 'cortico/core/evidence.ts';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ModelLanguage } from './model-text.ts';
import { INLINE_TAG_MAX, type VocabWord } from './script.ts';
import { petText, type PetText } from './i18n/index.ts';

type PackText = PetText['packs'];

export const MANIFEST_FILE = 'figure.json';
/**
 * The manifest version this World reads packs as, and the figure frame's contract (`web/figure-frame.js`).
 * A pack made for an older version keeps loading (README, 形象包兼容承诺): the version that replaces one of
 * these brings the older manifest up to it in `readManifest` and keeps running the older contract in the frame.
 * The oldest ones are where that promise starts; they never go up.
 */
export const MANIFEST_VERSION = 2;
export const FIGURE_API = 2;
export const MANIFEST_OLDEST = 2;
export const FIGURE_API_OLDEST = 2;
/** The built-in body, and the one shown when the skin names a pack that is not there. */
export const COO = 'coo';
/** Kinds a pack's own sounds are filed under, as web/sound.js mutes them (BODY_SOUND_KINDS). */
export const PACK_SOUND_KINDS = ['move', 'touch', 'face', 'snore'] as const;
/** Data about the desktop a pack may ask for: `windows`, the windows on the pet's display and their visible top edges. */
export const PACK_NEEDS = ['windows', 'dock', 'desktopIcons', 'context', 'activity'] as const;
/** Most targets a pack declares, and most numbers one of them takes. */
export const MOVES_MAX = 8;
export const MOVE_PARAMS_MAX = 2;
/** What `pet_move_to` takes as a target of its own; a pack's target cannot be one of these or a number. */
export const DEFAULT_TARGETS = ['left', 'center', 'right', 'cursor'] as const;
/** Audio files every platform's Chromium decodes. */
const AUDIO = new Set(['.ogg', '.mp3', '.wav']);

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Option ids are joined with `-` into `skin.scheme`, so they cannot hold one. */
const OPTION_ID = /^[a-z0-9]{1,24}$/;

export type Names = Record<string, string>;

export interface FigureAxis {
  id: string;
  name: Names;
  options: Array<{ id: string; name: Names; thumb?: string; accent?: string }>;
}

/** The settings window's colours for a preset, see core/console-theme.ts in Coopanion. */
export interface ConsoleHues { a: string; a2: string; on: string; t: string; c3: string; c4: string }

export interface FigurePreset {
  id: string;
  /** The option of each axis. */
  pick: Record<string, string>;
  name?: Names;
  /** Colours the sleep z's and the listening and thinking marks. */
  accent?: string;
  console?: { light: ConsoleHues; dark: ConsoleHues };
}

export type PackSoundChannel = 'sfx' | 'voice';

export interface PackSound {
  /** Relative to the pack. When `files` is set, holds the first valid entry for compatibility. */
  file: string;
  /** Optional variant audio files relative to the pack for non-repeating random playback. */
  files?: string[];
  kind: typeof PACK_SOUND_KINDS[number];
  /** 0–1, times the page's volume. */
  volume: number;
  /** Playback channel: 'sfx' (default, overlays) or 'voice' (exclusive, fades out prior voice). */
  channel?: PackSoundChannel;
}

/** A number a pack's target takes: `pet_move_to` refuses one outside min–max. */
export interface MoveParam {
  id: string;
  /** What it sets, for the bot, by language. */
  about: Names;
  min: number;
  max: number;
}

/** A target of the pack's own for `pet_move_to`; the World checks the call against it and the body does the rest. */
export interface MoveTarget {
  id: string;
  name: Names;
  /** Where it goes and how, for the bot, by language. */
  about: Names;
  params: MoveParam[];
}

export type MotionProfile = 'eco' | 'balanced' | 'vivid';

export interface FigurePropConfig {
  file: string;
  anchorX?: number;
  anchorY?: number;
  scale?: number;
  zIndex?: number;
}

export interface FigureVisibleBounds {
  topRatio?: number;
  bottomRatio?: number;
  halfWidthRatio?: number;
}

export interface FigurePoseFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FigurePoseConfig {
  file: string;
  frame?: FigurePoseFrame;
  topRatio?: number;
  bottomRatio?: number;
  halfWidthRatio?: number;
  offsetY?: number;
  scale?: number;
}

export type TouchSensitivity = 'normal' | 'sensitive' | 'high';

export interface FigureTouchZoneConfig {
  shape?: 'rect' | 'circle';
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  r?: number;
  hitArea?: string;
  sensitivity?: TouchSensitivity;
  sensitive?: boolean;
  pinchable?: boolean;
  grabbable?: boolean;
  pettable?: boolean;
  label?: Names;
}

export type TouchReactionEntry = string | { text: string; sound?: string };

export interface FigureAvatarConfig {
  motionMap?: Record<string, string | number>;
  expressionMap?: Record<string, string>;
  baseParameters?: Record<string, number>;
  schemeParameters?: Record<string, Record<string, number>>;
  schemeLayout?: Record<string, { scale?: number; offsetY?: number }>;
  schemeVisibleBounds?: Record<string, FigureVisibleBounds>;
  schemeProps?: Record<string, Record<string, Partial<FigurePropConfig>>>;
  motionProfile?: MotionProfile;
  idlePools?: Record<string, string[]>;
  props?: Record<string, FigurePropConfig>;
  poses?: Record<string, FigurePoseConfig>;
  /** Custom 2D / HitArea touch zones overriding or extending built-in zones. */
  touchZones?: Record<string, FigureTouchZoneConfig>;
  /** Shorthand list of zone ids marked as sensitive. */
  sensitiveZones?: string[];
  /** Custom 0ms fallback reaction lines (string or paired { text, sound }) grouped by language and reaction key. */
  touchReactions?: Record<string, Record<string, TouchReactionEntry[]>>;
  scale?: number;
  offsetY?: number;
}

export interface FigureManifest {
  manifest: number;
  api: number;
  id: string;
  version: string;
  name: Names;
  /** What the body looks like, for the bot's prompt, by language. */
  about: Names;
  author?: string;
  license?: string;
  credits?: Array<{ role: string; name: string; url?: string }>;
  /** The module the frame imports, relative to the pack (or `/web/universal-avatar.js` for `.vrm`/`.model3.json` packs), and the factory it exports. */
  entry: string;
  export: string;
  /** JSON handed to the factory as `opts.model`, or a `.vrm` / `.model3.json` universal avatar file, relative to the pack. */
  model?: string;
  /** Optional mapping & layout config for universal Live2D v3 / VRM avatar packs. */
  avatar?: FigureAvatarConfig;
  thumb?: string;
  axes: FigureAxis[];
  presets: FigurePreset[];
  /** The words the bot may use while this body is on: every expression and motion it does. */
  vocab: VocabWord[];
  /** Its own sound files by name; the body asks for them, the page plays them. */
  sounds: Record<string, PackSound>;
  /** `walk`: whether it walks to the default targets of `pet_move_to`. */
  can: { walk: boolean };
  moves: MoveTarget[];
  /** What the page passes its body beyond the stage's size (`host.bounds()`); the window reads none of it for a pack that does not ask. */
  needs: Array<typeof PACK_NEEDS[number]>;
}

export interface FigurePack {
  id: string;
  dir: string;
  /** URL path the pages load the pack's files from, ending in `/`. */
  base: string;
  builtin: boolean;
  manifestDigest?: string;
  manifest: FigureManifest;
}

const namesOf = (v: unknown): Names | null => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Names = {};
  for (const [k, s] of Object.entries(v)) if (typeof s === 'string' && s.trim()) out[k] = s.trim();
  return Object.keys(out).length ? out : null;
};
/** A path inside the pack: relative, no `..`, none of `<>"` or a control character (no Windows file name holds them). */
const inside = (p: unknown): p is string => typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.split(/[\\/]/).includes('..') && !/^[a-z]+:/i.test(p)
  && !/[<>"\x00-\x1f]/.test(p);
/** Characters that end a word in a script's markers (script.ts): a name holding one could never be written. */
const NAME_BREAK = /[,，、\s【】<>＜＞]/;
const WORD_KINDS = new Set(['expression', 'motion']);
const WORD_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SOUND_NAME = /^[a-z][a-zA-Z0-9_-]{0,47}$/;
const PARAM_ID = /^[a-z][a-zA-Z0-9]{0,23}$/;
const TOUCH_SENSITIVITIES = new Set<TouchSensitivity>(['normal', 'sensitive', 'high']);

/** The vocabulary in `raw`, checked; a string says what is wrong with it. A word of a kind this version does not know is left out and named in `skipped`. */
function readVocab(raw: unknown, skipped: string[], t: PackText): VocabWord[] | string {
  if (!Array.isArray(raw)) return t.vocabNotArray;
  const out: VocabWord[] = [];
  const taken = new Set<string>();
  for (const w of raw as Array<Record<string, unknown>>) {
    const id = w?.id;
    if (typeof id !== 'string' || !WORD_ID.test(id)) return t.badWordId(JSON.stringify(id));
    if (!WORD_KINDS.has(w.kind as string)) { skipped.push(t.unknownKind(id, JSON.stringify(w.kind))); continue; }
    const names: Record<string, string[]> = {};
    for (const [lang, list] of Object.entries((w.names ?? {}) as Record<string, unknown>)) {
      if (!Array.isArray(list)) return t.namesNotArray(id, lang);
      for (const n of list) {
        // longer than an inline marker holds, a name would be read as text there
        if (typeof n !== 'string' || !n.trim() || n.length > INLINE_TAG_MAX || NAME_BREAK.test(n)) return t.badWordName(id, JSON.stringify(n));
      }
      names[lang] = list as string[];
    }
    for (const n of [id, ...Object.values(names).flat()]) {
      if (taken.has(n)) return t.nameTaken(n);
      taken.add(n);
    }
    const about = namesOf(w.about);
    if (!about) return t.noWordAbout(id);
    const when = w.when === undefined ? undefined : namesOf(w.when);
    if (typeof w.seconds !== 'number' || !(w.seconds > 0) || !Number.isFinite(w.seconds)) return t.badSeconds(id);
    out.push({ id, kind: w.kind as VocabWord['kind'], names, about, ...(when ? { when } : {}), seconds: w.seconds, ...(w.lasting === true ? { lasting: true } : {}) });
  }
  return out;
}

/**
 * The sounds in `raw`, checked; a string says what is wrong with them. Supports either a single `file`
 * or an array of variant `files` (or both). A sound whose file is not there, or whose file type or kind
 * this version does not know, is left out and named in `skipped`.
 */
function readSounds(raw: unknown, dir: string, skipped: string[], t: PackText): Record<string, PackSound> | string {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return t.soundsNotObject;
  const out: Record<string, PackSound> = {};
  for (const [name, d] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    if (!SOUND_NAME.test(name)) return t.badSoundName(JSON.stringify(name));
    if (!d || typeof d !== 'object' || Array.isArray(d)) return t.badSoundFile(name);
    const hasFile = d.file !== undefined;
    const hasFiles = d.files !== undefined;
    if (!hasFile && !hasFiles) return t.badSoundFile(name);
    const candidates: string[] = [];
    if (hasFile) {
      if (!inside(d.file)) return t.badSoundFile(name);
      candidates.push(d.file);
    }
    if (hasFiles) {
      if (!Array.isArray(d.files) || d.files.length === 0) return t.badSoundFile(name);
      for (const f of d.files) {
        if (!inside(f)) return t.badSoundFile(name);
        if (!candidates.includes(f)) candidates.push(f);
      }
    }
    if (d.volume !== undefined && (typeof d.volume !== 'number' || !(d.volume >= 0 && d.volume <= 1))) return t.badVolume(name);
    if (!PACK_SOUND_KINDS.includes(d.kind as PackSound['kind'])) { skipped.push(t.soundKind(name, JSON.stringify(d.kind), PACK_SOUND_KINDS)); continue; }
    const validFiles: string[] = [];
    for (const f of candidates) {
      if (!AUDIO.has(extname(f).toLowerCase())) { skipped.push(t.soundType(name, f)); continue; }
      if (!existsSync(join(dir, f))) { skipped.push(t.soundMissing(name, f)); continue; }
      validFiles.push(f);
    }
    if (validFiles.length === 0) continue;
    const volume = (d.volume as number | undefined) ?? 1;
    const channel: PackSoundChannel | undefined = d.channel === 'voice' || d.channel === 'sfx' ? d.channel : undefined;
    out[name] = hasFiles
      ? { file: validFiles[0]!, files: validFiles, kind: d.kind as PackSound['kind'], volume, ...(channel ? { channel } : {}) }
      : { file: validFiles[0]!, kind: d.kind as PackSound['kind'], volume, ...(channel ? { channel } : {}) };
  }
  return out;
}

/** The targets in `raw`, checked; a string says what is wrong with them. */
function readMoves(raw: unknown, t: PackText): MoveTarget[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return t.movesNotArray;
  if (raw.length > MOVES_MAX) return t.tooManyMoves(MOVES_MAX);
  const out: MoveTarget[] = [];
  for (const m of raw as Array<Record<string, unknown>>) {
    const id = m?.id;
    if (typeof id !== 'string' || !ID.test(id) || (DEFAULT_TARGETS as readonly string[]).includes(id) || Number.isFinite(Number(id))) return t.badMoveId(JSON.stringify(id));
    if (out.some((o) => o.id === id)) return t.moveTaken(id);
    const name = namesOf(m.name), about = namesOf(m.about);
    if (!name || !about) return t.noMoveText(id);
    const params: MoveParam[] = [];
    const list = m.params ?? [];
    if (!Array.isArray(list) || list.length > MOVE_PARAMS_MAX) return t.badMoveParams(id, MOVE_PARAMS_MAX);
    for (const p of list as Array<Record<string, unknown>>) {
      const pa = namesOf(p?.about);
      if (typeof p?.id !== 'string' || !PARAM_ID.test(p.id) || params.some((q) => q.id === p.id) || !pa
        || typeof p.min !== 'number' || typeof p.max !== 'number' || !Number.isFinite(p.min) || !Number.isFinite(p.max) || !(p.min < p.max)) return t.badMoveParams(id, MOVE_PARAMS_MAX);
      params.push({ id: p.id, about: pa, min: p.min, max: p.max });
    }
    out.push({ id, name, about, params });
  }
  return out;
}

/** The data asked for in `raw`, checked; what this version does not provide is left out and named in `skipped`. */
function readNeeds(raw: unknown, skipped: string[], t: PackText): FigureManifest['needs'] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return t.needsNotArray;
  const out: FigureManifest['needs'] = [];
  for (const n of raw) {
    if ((PACK_NEEDS as readonly unknown[]).includes(n)) { if (!out.includes(n)) out.push(n); } else skipped.push(t.unknownNeed(JSON.stringify(n)));
  }
  return out;
}

/**
 * The manifest at `dir`, checked; a string says what is wrong with it. `builtin`: one of the package's own
 * (only those may be `coo`). What a newer version may add, and this one does not know (a word's kind, a sound's
 * kind or file type, a value of `can` or `needs`), is left out and named in `skipped` with the sound files that are not
 * there; the pack loads without it. Unknown fields are not read at all. What is wrong is said in the words of `t`.
 */
export function readManifest(dir: string, builtin = false, skipped: string[] = [], t: PackText = petText().packs): FigureManifest | string {
  return loadManifest(dir, builtin, skipped, t).manifest;
}

function loadManifest(dir: string, builtin: boolean, skipped: string[], t: PackText): { manifest: FigureManifest | string; manifestDigest?: string } {
  const file = join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return { manifest: t.noManifest(MANIFEST_FILE) };
  let text: string;
  let raw: Record<string, unknown>;
  try {
    text = readFileSync(file, 'utf8');
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    return { manifest: t.badJson(MANIFEST_FILE, (err as Error).message) };
  }
  return { manifest: parseManifest(raw, dir, builtin, skipped, t), ...(builtin ? { manifestDigest: digestText(text) } : {}) };
}

function parseManifest(raw: Record<string, unknown>, dir: string, builtin: boolean, skipped: string[], t: PackText): FigureManifest | string {
  for (const [key, oldest, now] of [['manifest', MANIFEST_OLDEST, MANIFEST_VERSION], ['api', FIGURE_API_OLDEST, FIGURE_API]] as const) {
    const v = raw[key];
    if (typeof v !== 'number' || !Number.isInteger(v)) return t.notInteger(key, JSON.stringify(v));
    if (v > now) return t.tooNew(key, v, now);
    if (v < oldest) return t.tooOld(key, v, oldest);
  }
  if (typeof raw.id !== 'string' || !ID.test(raw.id) || (raw.id === COO && !builtin)) return t.badId(JSON.stringify(raw.id));
  const name = namesOf(raw.name), about = namesOf(raw.about);
  if (!name) return t.noName;
  if (!about) return t.noAbout;
  if (raw.model !== undefined && !inside(raw.model)) return t.badModel;
  const isUniversalModel = typeof raw.model === 'string' && (raw.model.toLowerCase().endsWith('.vrm') || raw.model.toLowerCase().endsWith('.model3.json'));
  const entry = raw.entry === undefined && isUniversalModel ? '/web/universal-avatar.js' : raw.entry;
  const exp = raw.export === undefined && isUniversalModel ? 'createUniversalAvatarBody' : raw.export;
  if ((entry !== '/web/universal-avatar.js' && !inside(entry)) || typeof exp !== 'string' || !exp) return t.badEntry;
  if (raw.thumb !== undefined && !inside(raw.thumb)) return t.badThumb;
  let avatar: FigureAvatarConfig | undefined;
  if (raw.avatar && typeof raw.avatar === 'object' && !Array.isArray(raw.avatar)) {
    const a = raw.avatar as Record<string, unknown>;
    const cfg: FigureAvatarConfig = {};
    if (a.motionMap && typeof a.motionMap === 'object' && !Array.isArray(a.motionMap)) {
      const mm: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(a.motionMap as Record<string, unknown>)) {
        if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) mm[k] = v;
      }
      if (Object.keys(mm).length) cfg.motionMap = mm;
    }
    if (a.expressionMap && typeof a.expressionMap === 'object' && !Array.isArray(a.expressionMap)) {
      const em: Record<string, string> = {};
      for (const [k, v] of Object.entries(a.expressionMap as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) em[k] = v.trim();
      }
      if (Object.keys(em).length) cfg.expressionMap = em;
    }
    if (a.baseParameters && typeof a.baseParameters === 'object' && !Array.isArray(a.baseParameters)) {
      const bp: Record<string, number> = {};
      for (const [k, v] of Object.entries(a.baseParameters as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) bp[k] = v;
      }
      if (Object.keys(bp).length) cfg.baseParameters = bp;
    }
    if (a.schemeParameters && typeof a.schemeParameters === 'object' && !Array.isArray(a.schemeParameters)) {
      const sp: Record<string, Record<string, number>> = {};
      for (const [sk, sv] of Object.entries(a.schemeParameters as Record<string, unknown>)) {
        if (!sv || typeof sv !== 'object' || Array.isArray(sv)) continue;
        const inner: Record<string, number> = {};
        for (const [pk, pv] of Object.entries(sv as Record<string, unknown>)) {
          if (typeof pv === 'number' && Number.isFinite(pv)) inner[pk] = pv;
        }
        if (Object.keys(inner).length) sp[sk] = inner;
      }
      if (Object.keys(sp).length) cfg.schemeParameters = sp;
    }
    if (a.schemeLayout && typeof a.schemeLayout === 'object' && !Array.isArray(a.schemeLayout)) {
      const sl: Record<string, { scale?: number; offsetY?: number }> = {};
      for (const [sk, sv] of Object.entries(a.schemeLayout as Record<string, unknown>)) {
        if (!sv || typeof sv !== 'object' || Array.isArray(sv)) continue;
        const rec = sv as Record<string, unknown>;
        const item: { scale?: number; offsetY?: number } = {};
        if (typeof rec.scale === 'number' && Number.isFinite(rec.scale) && rec.scale > 0 && rec.scale <= 4) item.scale = rec.scale;
        if (typeof rec.offsetY === 'number' && Number.isFinite(rec.offsetY)) item.offsetY = rec.offsetY;
        if (Object.keys(item).length) sl[sk] = item;
      }
      if (Object.keys(sl).length) cfg.schemeLayout = sl;
    }
    if (a.schemeVisibleBounds && typeof a.schemeVisibleBounds === 'object' && !Array.isArray(a.schemeVisibleBounds)) {
      const svb: Record<string, FigureVisibleBounds> = {};
      for (const [sk, sv] of Object.entries(a.schemeVisibleBounds as Record<string, unknown>)) {
        if (!sv || typeof sv !== 'object' || Array.isArray(sv)) continue;
        const rec = sv as Record<string, unknown>;
        const item: FigureVisibleBounds = {};
        if (typeof rec.topRatio === 'number' && Number.isFinite(rec.topRatio) && rec.topRatio >= 0 && rec.topRatio <= 1) item.topRatio = rec.topRatio;
        if (typeof rec.bottomRatio === 'number' && Number.isFinite(rec.bottomRatio) && rec.bottomRatio > 0 && rec.bottomRatio <= 1.2) item.bottomRatio = rec.bottomRatio;
        if (typeof rec.halfWidthRatio === 'number' && Number.isFinite(rec.halfWidthRatio) && rec.halfWidthRatio > 0 && rec.halfWidthRatio <= 1) item.halfWidthRatio = rec.halfWidthRatio;
        if (Object.keys(item).length) svb[sk] = item;
      }
      if (Object.keys(svb).length) cfg.schemeVisibleBounds = svb;
    }
    if (a.schemeProps && typeof a.schemeProps === 'object' && !Array.isArray(a.schemeProps)) {
      const sprops: Record<string, Record<string, Partial<FigurePropConfig>>> = {};
      for (const [sk, sv] of Object.entries(a.schemeProps as Record<string, unknown>)) {
        if (!sv || typeof sv !== 'object' || Array.isArray(sv)) continue;
        const perScheme: Record<string, Partial<FigurePropConfig>> = {};
        for (const [pk, pv] of Object.entries(sv as Record<string, unknown>)) {
          if (!pv || typeof pv !== 'object' || Array.isArray(pv)) continue;
          const rec = pv as Record<string, unknown>;
          const item: Partial<FigurePropConfig> = {};
          if (typeof rec.anchorX === 'number' && Number.isFinite(rec.anchorX)) item.anchorX = rec.anchorX;
          if (typeof rec.anchorY === 'number' && Number.isFinite(rec.anchorY)) item.anchorY = rec.anchorY;
          if (typeof rec.scale === 'number' && Number.isFinite(rec.scale) && rec.scale > 0 && rec.scale <= 4) item.scale = rec.scale;
          if (typeof rec.zIndex === 'number' && Number.isFinite(rec.zIndex)) item.zIndex = rec.zIndex;
          if (Object.keys(item).length) perScheme[pk] = item;
        }
        if (Object.keys(perScheme).length) sprops[sk] = perScheme;
      }
      if (Object.keys(sprops).length) cfg.schemeProps = sprops;
    }
    if (a.motionProfile === 'eco' || a.motionProfile === 'balanced' || a.motionProfile === 'vivid') cfg.motionProfile = a.motionProfile;
    if (a.idlePools && typeof a.idlePools === 'object' && !Array.isArray(a.idlePools)) {
      const pools: Record<string, string[]> = {};
      for (const [pk, pv] of Object.entries(a.idlePools as Record<string, unknown>)) {
        if (Array.isArray(pv)) {
          const items = pv.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
          if (items.length) pools[pk] = items;
        }
      }
      if (Object.keys(pools).length) cfg.idlePools = pools;
    }
    if (a.props && typeof a.props === 'object' && !Array.isArray(a.props)) {
      const props: Record<string, FigurePropConfig> = {};
      for (const [pk, pv] of Object.entries(a.props as Record<string, unknown>)) {
        if (!pv || typeof pv !== 'object' || Array.isArray(pv)) continue;
        const rec = pv as Record<string, unknown>;
        if (!inside(rec.file)) continue;
        props[pk] = {
          file: rec.file,
          ...(typeof rec.anchorX === 'number' && Number.isFinite(rec.anchorX) ? { anchorX: rec.anchorX } : {}),
          ...(typeof rec.anchorY === 'number' && Number.isFinite(rec.anchorY) ? { anchorY: rec.anchorY } : {}),
          ...(typeof rec.scale === 'number' && Number.isFinite(rec.scale) && rec.scale > 0 && rec.scale <= 4 ? { scale: rec.scale } : {}),
          ...(typeof rec.zIndex === 'number' && Number.isFinite(rec.zIndex) ? { zIndex: rec.zIndex } : {}),
        };
      }
      if (Object.keys(props).length) cfg.props = props;
    }
    if (a.poses && typeof a.poses === 'object' && !Array.isArray(a.poses)) {
      const poses: Record<string, FigurePoseConfig> = {};
      for (const [pk, pv] of Object.entries(a.poses as Record<string, unknown>)) {
        if (!pv || typeof pv !== 'object' || Array.isArray(pv)) continue;
        const rec = pv as Record<string, unknown>;
        if (!inside(rec.file)) continue;
        let frame: FigurePoseFrame | undefined;
        if (rec.frame && typeof rec.frame === 'object' && !Array.isArray(rec.frame)) {
          const fr = rec.frame as Record<string, unknown>;
          if (
            typeof fr.x === 'number' && Number.isFinite(fr.x) && fr.x >= 0
            && typeof fr.y === 'number' && Number.isFinite(fr.y) && fr.y >= 0
            && typeof fr.w === 'number' && Number.isFinite(fr.w) && fr.w > 0
            && typeof fr.h === 'number' && Number.isFinite(fr.h) && fr.h > 0
          ) {
            frame = { x: fr.x, y: fr.y, w: fr.w, h: fr.h };
          }
        }
        poses[pk] = {
          file: rec.file,
          ...(frame ? { frame } : {}),
          ...(typeof rec.topRatio === 'number' && Number.isFinite(rec.topRatio) ? { topRatio: rec.topRatio } : {}),
          ...(typeof rec.bottomRatio === 'number' && Number.isFinite(rec.bottomRatio) ? { bottomRatio: rec.bottomRatio } : {}),
          ...(typeof rec.halfWidthRatio === 'number' && Number.isFinite(rec.halfWidthRatio) ? { halfWidthRatio: rec.halfWidthRatio } : {}),
          ...(typeof rec.offsetY === 'number' && Number.isFinite(rec.offsetY) ? { offsetY: rec.offsetY } : {}),
          ...(typeof rec.scale === 'number' && Number.isFinite(rec.scale) && rec.scale > 0 && rec.scale <= 4 ? { scale: rec.scale } : {}),
        };
      }
      if (Object.keys(poses).length) cfg.poses = poses;
    }
    if (a.touchZones && typeof a.touchZones === 'object' && !Array.isArray(a.touchZones)) {
      const touchZones: Record<string, FigureTouchZoneConfig> = {};
      for (const [zk, zv] of Object.entries(a.touchZones as Record<string, unknown>)) {
        if (!WORD_ID.test(zk) || !zv || typeof zv !== 'object' || Array.isArray(zv)) continue;
        const rec = zv as Record<string, unknown>;
        const hitArea = typeof rec.hitArea === 'string' && rec.hitArea.trim() ? rec.hitArea.trim().slice(0, 64) : undefined;
        const hasCoords = typeof rec.x === 'number' && Number.isFinite(rec.x) && typeof rec.y === 'number' && Number.isFinite(rec.y);
        const zone: FigureTouchZoneConfig = {};
        if (hasCoords) {
          if (rec.shape === 'rect' || rec.shape === 'circle') zone.shape = rec.shape;
          zone.x = rec.x as number;
          zone.y = rec.y as number;
          if (typeof rec.w === 'number' && Number.isFinite(rec.w) && rec.w > 0) zone.w = rec.w;
          if (typeof rec.h === 'number' && Number.isFinite(rec.h) && rec.h > 0) zone.h = rec.h;
          if (typeof rec.r === 'number' && Number.isFinite(rec.r) && rec.r > 0) zone.r = rec.r;
        }
        if (hitArea) zone.hitArea = hitArea;
        let hasOverride = false;
        if (typeof rec.sensitivity === 'string' && TOUCH_SENSITIVITIES.has(rec.sensitivity as TouchSensitivity)) {
          zone.sensitivity = rec.sensitivity as TouchSensitivity;
          hasOverride = true;
        }
        if (typeof rec.sensitive === 'boolean') { zone.sensitive = rec.sensitive; hasOverride = true; }
        if (typeof rec.pinchable === 'boolean') { zone.pinchable = rec.pinchable; hasOverride = true; }
        if (typeof rec.grabbable === 'boolean') { zone.grabbable = rec.grabbable; hasOverride = true; }
        if (typeof rec.pettable === 'boolean') { zone.pettable = rec.pettable; hasOverride = true; }
        const label = namesOf(rec.label);
        if (label) { zone.label = label; hasOverride = true; }
        if (!hasCoords && !hitArea && !hasOverride) continue;
        touchZones[zk] = zone;
      }
      if (Object.keys(touchZones).length) cfg.touchZones = touchZones;
    }
    if (Array.isArray(a.sensitiveZones)) {
      const seen = new Set<string>();
      const zones: string[] = [];
      for (const z of a.sensitiveZones) {
        if (typeof z === 'string' && WORD_ID.test(z) && !seen.has(z)) {
          seen.add(z);
          zones.push(z);
        }
      }
      if (zones.length) cfg.sensitiveZones = zones;
    }
    if (a.touchReactions && typeof a.touchReactions === 'object' && !Array.isArray(a.touchReactions)) {
      const reactions: Record<string, Record<string, TouchReactionEntry[]>> = {};
      for (const [outerKey, outerVal] of Object.entries(a.touchReactions as Record<string, unknown>)) {
        const ok = outerKey.trim().slice(0, 32);
        if (!ok || !outerVal || typeof outerVal !== 'object' || Array.isArray(outerVal)) continue;
        const group: Record<string, TouchReactionEntry[]> = {};
        for (const [innerKey, innerVal] of Object.entries(outerVal as Record<string, unknown>)) {
          const ik = innerKey.trim().slice(0, 48);
          if (!ik || !Array.isArray(innerVal)) continue;
          const entries: TouchReactionEntry[] = [];
          for (const item of innerVal) {
            if (typeof item === 'string') {
              const clean = item.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64);
              if (clean) entries.push(clean);
            } else if (item && typeof item === 'object' && !Array.isArray(item)) {
              const rec = item as Record<string, unknown>;
              if (typeof rec.text !== 'string') continue;
              const clean = rec.text.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64);
              if (!clean) continue;
              const rawSound = typeof rec.sound === 'string' ? rec.sound.trim() : '';
              if (rawSound && SOUND_NAME.test(rawSound)) {
                entries.push({ text: clean, sound: rawSound });
              } else {
                entries.push(clean);
              }
            }
          }
          if (entries.length) group[ik] = entries;
        }
        if (Object.keys(group).length) reactions[ok] = group;
      }
      if (Object.keys(reactions).length) cfg.touchReactions = reactions;
    }
    if (typeof a.scale === 'number' && Number.isFinite(a.scale) && a.scale > 0 && a.scale <= 4) cfg.scale = a.scale;
    if (typeof a.offsetY === 'number' && Number.isFinite(a.offsetY)) cfg.offsetY = a.offsetY;
    if (Object.keys(cfg).length) avatar = cfg;
  }
  const axes: FigureAxis[] = [];
  for (const a of Array.isArray(raw.axes) ? raw.axes as Array<Record<string, unknown>> : []) {
    const an = namesOf(a?.name);
    if (typeof a?.id !== 'string' || !ID.test(a.id) || !an || !Array.isArray(a.options) || !a.options.length) return t.badAxis(JSON.stringify(a?.id));
    const options: FigureAxis['options'] = [];
    for (const o of a.options as Array<Record<string, unknown>>) {
      const on = namesOf(o?.name);
      if (typeof o?.id !== 'string' || !OPTION_ID.test(o.id) || !on || (o.thumb !== undefined && !inside(o.thumb))) return t.badOption(a.id, JSON.stringify(o?.id));
      options.push({ id: o.id, name: on, ...(o.thumb ? { thumb: o.thumb as string } : {}), ...(typeof o.accent === 'string' ? { accent: o.accent } : {}) });
    }
    axes.push({ id: a.id, name: an, options });
  }
  const presets: FigurePreset[] = [];
  for (const p of Array.isArray(raw.presets) ? raw.presets as Array<Record<string, unknown>> : []) {
    const pick = p?.pick as Record<string, unknown> | undefined;
    if (typeof p?.id !== 'string' || !ID.test(p.id) || !pick || typeof pick !== 'object') return t.badPreset(JSON.stringify(p?.id));
    for (const a of axes) if (!a.options.some((o) => o.id === pick[a.id])) return t.presetMissing(p.id, a.id);
    presets.push({
      id: p.id, pick: Object.fromEntries(axes.map((a) => [a.id, pick[a.id] as string])),
      ...(namesOf(p.name) ? { name: namesOf(p.name)! } : {}),
      ...(typeof p.accent === 'string' ? { accent: p.accent } : {}),
      ...(p.console && typeof p.console === 'object' ? { console: p.console as FigurePreset['console'] } : {}),
    });
  }
  const vocab = readVocab(raw.vocab, skipped, t);
  if (typeof vocab === 'string') return vocab;
  const sounds = readSounds(raw.sounds, dir, skipped, t);
  if (typeof sounds === 'string') return sounds;
  const can = (raw.can ?? {}) as Record<string, unknown>;
  if (can.walk !== undefined && typeof can.walk !== 'boolean') skipped.push(t.badWalk(JSON.stringify(can.walk)));
  const moves = readMoves(raw.moves, t);
  if (typeof moves === 'string') return moves;
  const needs = readNeeds(raw.needs, skipped, t);
  if (typeof needs === 'string') return needs;
  return {
    manifest: MANIFEST_VERSION, api: raw.api as number, id: raw.id, version: typeof raw.version === 'string' ? raw.version : '0.0.0',
    name, about, entry: entry as string, export: exp, axes, presets, vocab, sounds, can: { walk: can.walk !== false }, moves, needs,
    ...(typeof raw.author === 'string' ? { author: raw.author } : {}),
    ...(typeof raw.license === 'string' ? { license: raw.license } : {}),
    ...(Array.isArray(raw.credits) ? { credits: raw.credits as FigureManifest['credits'] } : {}),
    ...(raw.model ? { model: raw.model as string } : {}),
    ...(avatar ? { avatar } : {}),
    ...(raw.thumb ? { thumb: raw.thumb as string } : {}),
  };
}

/** What a scan found wrong in a pack directory: `loaded` false when the pack was left out, true for a part of it left out. */
export interface PackProblem { dir: string; reason: string; loaded: boolean }
export interface PackScan { packs: FigurePack[]; problems: PackProblem[] }

/** The packs that ship with the World: directory and the URL path the pages load it from. */
export const BUILTIN_PACKS: ReadonlyArray<{ dir: string; base: string }> = [
  { dir: fileURLToPath(new URL('../web/coo/', import.meta.url)), base: '/web/coo/' },
  { dir: fileURLToPath(new URL('../web/opencode/', import.meta.url)), base: '/web/opencode/' },
];

/** The built-in packs and those installed under `roots` (each subdirectory one pack); problems are worded in `language`. */
export function figurePacks(roots: readonly string[], language: Language = 'zh'): PackScan {
  return scanPacks(BUILTIN_PACKS, roots, petText(language).packs);
}

/**
 * The built-in packs (`builtin`: directory → URL path), then each pack directory under `roots`. An app may
 * ship the World without a built-in pack's directory (the whale's): that pack is not there, and one
 * installed with its id loads in its place.
 */
export function scanPacks(builtin: ReadonlyArray<{ dir: string; base: string }>, roots: readonly string[], t: PackText = petText().packs): PackScan {
  const packs: FigurePack[] = [];
  const problems: PackProblem[] = [];
  const add = (dir: string, base: (id: string) => string, isBuiltin: boolean) => {
    const skipped: string[] = [];
    const { manifest: m, manifestDigest } = loadManifest(dir, isBuiltin, skipped, t);
    if (typeof m === 'string') { problems.push({ dir, reason: m, loaded: false }); return; }
    const taken = packs.find((p) => p.id === m.id);
    if (taken) { problems.push({ dir, reason: t.idTaken(m.id, taken.builtin), loaded: false }); return; }
    for (const reason of skipped) problems.push({ dir, reason, loaded: true });
    packs.push({ id: m.id, dir, base: base(m.id), builtin: isBuiltin, manifestDigest, manifest: m });
  };
  for (const b of builtin) if (existsSync(b.dir)) add(b.dir, () => b.base, true);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory()) add(join(root, e.name), (id) => `/packs/${id}/`, false);
    }
  }
  return { packs, problems };
}

/** A file of `pack` by its path inside it, or null when the path leaves the pack. */
export function packFile(pack: FigurePack, path: string): string | null {
  const root = normalize(pack.dir).replace(/[\\/]+$/, '') + sep;
  const full = normalize(join(root, path));
  if (!full.startsWith(root) || !existsSync(full)) return null;
  const resolvedRoot = realpathSync(pack.dir).replace(/[\\/]+$/, '') + sep;
  const resolvedFile = realpathSync(full);
  return resolvedFile.startsWith(resolvedRoot) ? resolvedFile : null;
}

/** The name in `language`, else Chinese, else the first one given. */
export function nameIn(n: Names, language = 'zh'): string {
  return n[language] ?? n.zh ?? Object.values(n)[0] ?? '';
}

/**
 * A name of a figure, axis, option or preset as the bot reads it: in Chinese as `nameIn` gives it,
 * in English the English name, else `id` (what the tools take).
 */
export function modelName(n: Names | undefined, id: string, language: ModelLanguage): string {
  if (language === 'en') return n?.en ?? id;
  return n ? nameIn(n) : id;
}

/** The pack the skin asks for: the one with `figure`'s id, else Coo (a pack that went away shows as Coo). */
export function packFor(packs: readonly FigurePack[], figure: string | undefined): FigurePack | null {
  return packs.find((p) => p.id === (figure ?? COO)) ?? packs.find((p) => p.id === COO) ?? null;
}

/** Coo's picks are the skin's own fields named by its axes; another pack's are `skin.scheme`. */
type SkinLook = { scheme?: string } & object;

/** The scheme the skin picks for `pack` (see the top of this file). */
export function lookOf(pack: FigurePack, skin: SkinLook): string {
  if (pack.id !== COO) return skin.scheme ?? '';
  const fields = skin as Record<string, unknown>;
  return pack.manifest.axes.map((a) => String(fields[a.id] ?? a.options[0]!.id)).join('-');
}

/** The skin fields that pick `scheme` for `pack` (a scheme `pickWords` accepted). */
export function lookPatch(pack: FigurePack, scheme: string): Record<string, string> {
  if (pack.id !== COO) return { scheme };
  const preset = pack.manifest.presets.find((p) => p.id === scheme);
  const parts = scheme.split('-');
  return Object.fromEntries(pack.manifest.axes.map((a, i) => [a.id, preset ? preset.pick[a.id]! : parts[i]!]));
}
