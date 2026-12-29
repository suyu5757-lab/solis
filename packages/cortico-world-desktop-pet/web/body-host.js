/**
 * The page's side of a figure pack's body (Coo's too): the pack's code runs inside a sandboxed frame
 * (`/figure-frame`, figure-frame.js) that fills `layer`, laid over the page's stage under its bubbles
 * and buttons. The page drives it once a frame (`tick`), forwards the pointer, asks it to do things,
 * and reads back where it is (`layout`), what happened to it (`onEvent`) and what it wants heard
 * (`onSound`).
 *
 * The pack's code is not trusted, so the page holds the line here:
 * - the body's box is kept inside the stage and to the most the kit itself ever stretches a body
 *   (BOX_MAX), and only its hit circles inside that box take the pointer: a pack cannot spread
 *   its clickable area over the screen and swallow clicks meant for the windows underneath;
 * - a touch (poke, pat, pick-up, throw) counts only right after the page passed it pointer input
 *   (TOUCH_MS), and a crash only after a throw: a pack cannot make up touches that wake the bot;
 * - the bubble's spot and the hover buttons' point stay on the stage;
 * - the windows on the desktop go only to a pack whose manifest `needs` them.
 *
 * `onError(err)` is called when the pack's code fails after it was ready; before that the returned
 * promise rejects. Either way the frame is gone.
 */
import { language, t } from './i18n.js';
import {
  AVATAR_PERF_CONSTRAINTS,
  DEFAULT_EXPRESSION_MAP,
  DEFAULT_MOTION_MAP,
  UniversalAvatarRenderer,
  detectAvatarFormat,
  parseLive2DModel3,
  parseVRMBuffer,
  resolveAvatarAction,
} from './universal-avatar.js';

export {
  AVATAR_PERF_CONSTRAINTS,
  DEFAULT_EXPRESSION_MAP,
  DEFAULT_MOTION_MAP,
  UniversalAvatarRenderer,
  detectAvatarFormat,
  parseLive2DModel3,
  parseVRMBuffer,
  resolveAvatarAction,
};

/** A pack that has not drawn its first frame by then is taken as broken: its scripts or textures did not load. */
const READY_MS = 20_000;
/**
 * The longest side of a body's box, in 256-unit squares at the body's scale: the kit squashes a body up to 1.33
 * wide and stretches it to 1.5 tall (squash, drag stretch and breath together), and a box turned any way grows by √2.
 */
const BOX_MAX = 1.5 * Math.SQRT2;
/**
 * How long after the page passed pointer input a body may report a touch. The body answers in the frame after the
 * input, a few tens of milliseconds at the resting frame rate; a second covers a frame held up by a stalled page.
 */
const TOUCH_MS = 1000;
const TOUCHES = new Set(['poke', 'pet', 'grab', 'drop', 'throw', 'crash', 'pinch', 'shake']);
const REACTION_TEXT_MAX = 48;
const SOUND_CANDIDATES_MAX = 8;
/**
 * How far around the body's box the halo reaches, as a share of the box's width and height each side (the SVG filter
 * region the halo had before bodies moved into their frame), and at least HALO_REACH pixels, the drop shadows' spread.
 * Drawn with a CSS filter over the whole stage, the halo blurs the full window on every frame the body redraws: on a
 * Mac, where it is always on, that kept the GPU busy at 60 to 90 percent behind the whale.
 */
const HALO_PAD = .4, HALO_REACH = 24;

const num = (v, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clampTo = (v, a, b) => Math.max(a, Math.min(b, v));

/** A body's layout report as the page takes it (`size`: the stage, { W, H, S }): numbers where numbers belong, and the limits above. */
export function readLayout(l, size) {
  if (!l || typeof l !== 'object') return null;
  const { W, H, S } = size, side = 256 * S * BOX_MAX;
  const b = l.box ?? {};
  const w = clampTo(num(b.w), 0, side), h = clampTo(num(b.h), 0, side);
  const x0 = clampTo(num(b.x), -w, W), y0 = clampTo(num(b.y), -h, H);
  const box = { x: Math.max(0, x0), y: Math.max(0, y0), w: Math.min(W, x0 + w) - Math.max(0, x0), h: Math.min(H, y0 + h) - Math.max(0, y0) };
  const pt = (p) => ({ x: clampTo(num(p?.x), 0, W), y: clampTo(num(p?.y), 0, H) });
  return {
    x: clampTo(num(l.x, W / 2), 0, W), facing: l.facing === -1 ? -1 : 1, mode: typeof l.mode === 'string' ? l.mode.slice(0, 32) : 'idle',
    busy: !!l.busy, moving: !!l.moving, pressing: !!l.pressing,
    activeAction: !!l.activeAction, staticPose: !!l.staticPose,
    cursor: l.cursor === 'grab' || l.cursor === 'grabbing' ? l.cursor : '',
    box,
    hit: (Array.isArray(l.hit) ? l.hit : []).map((c) => ({ x: num(c?.x), y: num(c?.y), r: Math.max(0, num(c?.r)) })),
    bubble: {
      ...pt(l.bubble),
      prefer: l.bubble?.prefer === 'left' || l.bubble?.prefer === 'right' ? l.bubble.prefer : 'top',
    },
    side: {
      ...pt(l.side),
      reach: clampTo(num(l.side?.reach), 0, side / 2),
      prefer: l.side?.prefer === 'left' || l.side?.prefer === 'right' ? l.side.prefer : 'auto',
      layout: l.side?.layout === 'row' ? 'row' : 'column',
    },
  };
}

/** Whether stage point `p` is on a body with `layout` (readLayout's): in its box and in one of its hit circles. */
export function onBody(layout, p) {
  const b = layout?.box;
  if (!b || p.x < b.x || p.y < b.y || p.x > b.x + b.w || p.y > b.y + b.h) return false;
  return layout.hit.some((c) => Math.hypot(p.x - c.x, p.y - c.y) < c.r);
}

/**
 * The window the halo is drawn in for a body with `layout` (readLayout's) on a `size` stage: its box with HALO_PAD
 * around it, and at least HALO_REACH or three times the halo's `reach`, in whole pixels inside the stage; null when
 * there is no box to draw around.
 */
export function haloRect(layout, size, reach = 7) {
  const b = layout?.box;
  if (!b || !(b.w > 0) || !(b.h > 0)) return null;
  // the drop shadows spread about three times their blur: a wider halo needs a wider window
  const room = Math.max(HALO_REACH, reach * 3);
  const px = Math.max(room, b.w * HALO_PAD), py = Math.max(room, b.h * HALO_PAD);
  const x = Math.max(0, Math.floor(b.x - px)), y = Math.max(0, Math.floor(b.y - py));
  const w = Math.min(Math.ceil(size.W), Math.ceil(b.x + b.w + px)) - x, h = Math.min(Math.ceil(size.H), Math.ceil(b.y + b.h + py)) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/**
 * Which touches a body reports are taken: `input(now)` when the page passes it pointer input, `take(kind, now)`
 * for each touch it reports, and `takeReaction(now)` for 0ms fallback touch-reaction bubbles (ms clock).
 */
export function touchGate() {
  let inputAt = -Infinity, thrown = false;
  return {
    input(now) { inputAt = now; },
    take(kind, now) {
      if (!TOUCHES.has(kind)) return false;
      if (kind === 'crash' ? !thrown : now - inputAt > TOUCH_MS) return false;
      thrown = kind === 'throw';
      return true;
    },
    takeReaction(now) {
      return now - inputAt <= TOUCH_MS;
    },
  };
}

/** Sanitizes a sandboxed body's `touch-reaction` payload to plain truncated text and safe metadata. */
export function sanitizeTouchReaction(d) {
  if (!d || typeof d !== 'object') return null;
  const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max) : '');
  const key = clean(d.key, 64);
  const text = clean(d.text, REACTION_TEXT_MAX);
  if (!key && !text) return null;
  const zone = clean(d.zone, 32);
  const sensitivity = d.sensitivity === 'high' || d.sensitivity === 'sensitive' || d.sensitivity === 'normal' ? d.sensitivity : 'normal';
  const comboTier = typeof d.comboTier === 'number' && Number.isFinite(d.comboTier) ? Math.max(1, Math.min(3, Math.round(d.comboTier))) : 1;
  const combo = typeof d.combo === 'number' && Number.isFinite(d.combo) ? Math.max(1, Math.min(6, Math.round(d.combo))) : undefined;
  const rawSound = clean(d.sound, 64);
  const sound = /^[a-zA-Z0-9_-]{1,64}$/.test(rawSound) ? rawSound : '';
  const soundIndex = Number.isInteger(d.soundIndex) && d.soundIndex >= 0 && d.soundIndex <= 99 ? d.soundIndex : undefined;
  const fallbackSoundSlots = Array.isArray(d.fallbackSoundSlots)
    ? d.fallbackSoundSlots
      .map((s) => clean(s, 64))
      .filter((s) => /^[a-zA-Z0-9_-]{1,64}$/.test(s))
      .slice(0, SOUND_CANDIDATES_MAX)
    : [];
  return {
    ...(key ? { key } : {}),
    ...(text ? { text } : {}),
    ...(zone ? { zone } : {}),
    sensitivity,
    comboTier,
    ...(combo !== undefined ? { combo } : {}),
    ...(sound ? { sound } : {}),
    ...(soundIndex !== undefined ? { soundIndex } : {}),
    ...(fallbackSoundSlots.length ? { fallbackSoundSlots } : {}),
  };
}

/**
 * `scheme` as `pack` knows it: one of its presets, else each axis's option in it, the axis's first where it names
 * one the pack does not have (an update of the pack took it away). The pack's own code only ever gets these.
 */
export function knownScheme(pack, scheme) {
  if (pack.presets.some((p) => p.id === scheme)) return scheme;
  const parts = String(scheme ?? '').split('-');
  return pack.axes.map((a, i) => (a.options.some((o) => o.id === parts[i]) ? parts[i] : a.options[0].id)).join('-');
}

/**
 * `pack`: the entry of `/api/figures`; `start`: { x, facing, enter, skin }; `bounds`: { W, H, floorY, S };
 * `theme`: 'dark' | 'light'. Resolves to the body once it is ready.
 */
export function loadBody({ layer, pack, start, theme, bounds, onEvent, onSound, onError }) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.className = 'figure-frame';
    frame.src = '/figure-frame';
    // the frame's window onto the stage: all of it, or with the halo on, the halo's rect around the body (haloRect)
    const clip = document.createElement('div');
    clip.className = 'figure-clip';
    clip.appendChild(frame);
    let haloAt = '';
    let ready = false, gone = false, seq = 0, size = bounds;
    let layout = null, z = null, words = null;
    const touches = touchGate();
    const waits = new Map();
    const post = (m, transfer = []) => { if (!gone) frame.contentWindow?.postMessage(m, '*', transfer); };
    const timer = setTimeout(() => fail(new Error(t('figure.notReady', { seconds: READY_MS / 1000 }))), READY_MS);

    /**
     * Resolves a relative asset path strictly inside `baseUrl` (rejects traversal or cross-origin URLs).
     */
    function safePackAssetUrl(baseUrl, relPath, fromDir = baseUrl) {
      if (typeof relPath !== 'string' || !relPath.trim() || relPath.startsWith('/') || /^[a-z]+:/i.test(relPath)) return null;
      if (relPath.split(/[\\/]/).includes('..')) return null;
      const resolved = new URL(relPath, fromDir);
      return resolved.origin === baseUrl.origin && resolved.pathname.startsWith(baseUrl.pathname) ? resolved : null;
    }

    /**
     * Fetches `.vrm` or `.model3.json` assets on the pet page (where same-origin fetch is permitted)
     * so the sandboxed figure frame (`connect-src 'none'`) can render them with zero network access.
     */
    async function loadUniversalModelPayload(baseUrl) {
      const format = detectAvatarFormat(pack.model);
      if (!format) return null;
      const modelUrl = new URL(pack.model, baseUrl);
      const transfer = [];
      let avatarCfg = pack.avatar && typeof pack.avatar === 'object' ? { ...pack.avatar } : {};
      if (!avatarCfg.baseParameters && !avatarCfg.schemeParameters) {
        const mfRes = await fetch(new URL('figure.json', baseUrl)).catch(() => null);
        if (mfRes?.ok) {
          const mf = await mfRes.json().catch(() => null);
          if (mf?.avatar && typeof mf.avatar === 'object') avatarCfg = { ...mf.avatar, ...avatarCfg };
        }
      }

      if (format === 'vrm') {
        const res = await fetch(modelUrl);
        if (!res.ok) throw new Error(`Failed to fetch VRM model (${res.status}): ${pack.model}`);
        const buffer = await res.arrayBuffer();
        transfer.push(buffer);
        return {
          universal: {
            format: 'vrm',
            modelUrl: modelUrl.href,
            motionMap: avatarCfg.motionMap ?? {},
            expressionMap: avatarCfg.expressionMap ?? {},
            touchZones: avatarCfg.touchZones ?? null,
            sensitiveZones: Array.isArray(avatarCfg.sensitiveZones) ? avatarCfg.sensitiveZones : null,
            touchReactions: avatarCfg.touchReactions ?? null,
            scale: avatarCfg.scale,
            offsetY: avatarCfg.offsetY,
            features: AVATAR_PERF_CONSTRAINTS,
            payload: { format: 'vrm', buffer },
          },
          transfer,
        };
      }

      // Live2D Cubism v3/v4/v5 (.model3.json)
      const res = await fetch(modelUrl);
      if (!res.ok) throw new Error(`Failed to fetch Live2D model3.json (${res.status}): ${pack.model}`);
      const manifest = await res.json();
      const modelDir = new URL('./', modelUrl);
      const refs = manifest?.FileReferences && typeof manifest.FileReferences === 'object' ? manifest.FileReferences : {};
      const extras = { expressions: {}, motions: {} };

      const mocUrl = safePackAssetUrl(baseUrl, refs.Moc, modelDir);
      if (mocUrl) {
        const mocRes = await fetch(mocUrl);
        if (!mocRes.ok) throw new Error(`Live2D moc3 failed to load (${mocRes.status})`);
        extras.mocBuffer = await mocRes.arrayBuffer();
        transfer.push(extras.mocBuffer);
      }
      if (!extras.mocBuffer) throw new Error('Live2D model is missing a safe moc3 reference');

      const textureUrls = [];
      for (const tex of Array.isArray(refs.Textures) ? refs.Textures : []) {
        const resolved = safePackAssetUrl(baseUrl, tex, modelDir);
        if (!resolved) throw new Error('Live2D texture reference escapes its pack');
        textureUrls.push(resolved.href);
      }
      if (!textureUrls.length) throw new Error('Live2D model has no textures');

      if (refs.Pose) {
        const resolved = safePackAssetUrl(baseUrl, refs.Pose, modelDir);
        if (!resolved) throw new Error('Live2D pose reference escapes its pack');
        const poseRes = await fetch(resolved);
        if (!poseRes.ok) throw new Error(`Live2D pose failed to load (${poseRes.status})`);
        extras.pose = await poseRes.json();
        extras.poseFile = refs.Pose;
      }

      if (refs.Physics) {
        const resolved = safePackAssetUrl(baseUrl, refs.Physics, modelDir);
        if (resolved) {
          const physRes = await fetch(resolved).catch(() => null);
          if (physRes?.ok) {
            extras.physics = await physRes.json().catch(() => null);
            extras.physicsFile = refs.Physics;
          }
        }
      }

      const propUrls = {};
      if (avatarCfg.props && typeof avatarCfg.props === 'object') {
        for (const [propId, propCfg] of Object.entries(avatarCfg.props)) {
          const resolved = safePackAssetUrl(baseUrl, propCfg?.file, baseUrl);
          if (resolved) propUrls[propId] = resolved.href;
        }
      }

      const poseUrls = {};
      if (avatarCfg.poses && typeof avatarCfg.poses === 'object') {
        for (const [poseId, poseCfg] of Object.entries(avatarCfg.poses)) {
          const resolved = safePackAssetUrl(baseUrl, poseCfg?.file, baseUrl);
          if (resolved) poseUrls[poseId] = resolved.href;
        }
      }

      for (const exp of Array.isArray(refs.Expressions) ? refs.Expressions : []) {
        const resolved = safePackAssetUrl(baseUrl, exp?.File, modelDir);
        if (resolved) {
          const expRes = await fetch(resolved).catch(() => null);
          if (expRes?.ok) extras.expressions[exp.File] = await expRes.json().catch(() => null);
        }
      }

      if (refs.Motions && typeof refs.Motions === 'object') {
        for (const list of Object.values(refs.Motions)) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (typeof item?.File !== 'string' || extras.motions[item.File]) continue;
            const resolved = safePackAssetUrl(baseUrl, item.File, modelDir);
            if (resolved) {
              const motRes = await fetch(resolved).catch(() => null);
              if (motRes?.ok) extras.motions[item.File] = await motRes.json().catch(() => null);
            }
          }
        }
      }

      return {
        universal: {
          format: 'live2d-v3',
          modelUrl: modelUrl.href,
          motionMap: avatarCfg.motionMap ?? {},
          expressionMap: avatarCfg.expressionMap ?? {},
          baseParameters: avatarCfg.baseParameters ?? {},
          schemeParameters: avatarCfg.schemeParameters ?? {},
          schemeLayout: avatarCfg.schemeLayout ?? {},
          schemeVisibleBounds: avatarCfg.schemeVisibleBounds ?? {},
          schemeProps: avatarCfg.schemeProps ?? {},
          motionProfile: avatarCfg.motionProfile ?? 'eco',
          idlePools: avatarCfg.idlePools ?? null,
          props: avatarCfg.props ?? null,
          propUrls,
          poses: avatarCfg.poses ?? null,
          poseUrls,
          touchZones: avatarCfg.touchZones ?? null,
          sensitiveZones: Array.isArray(avatarCfg.sensitiveZones) ? avatarCfg.sensitiveZones : null,
          touchReactions: avatarCfg.touchReactions ?? null,
          scale: avatarCfg.scale,
          offsetY: avatarCfg.offsetY,
          features: AVATAR_PERF_CONSTRAINTS,
          payload: { format: 'live2d-v3', manifest, extras, textureUrls },
        },
        transfer,
      };
    }

    function close() {
      if (gone) return;
      post({ t: 'dispose' });
      gone = true;
      clearTimeout(timer);
      removeEventListener('message', onMessage);
      clip.remove();
      for (const done of waits.values()) done();
      waits.clear();
    }
    function fail(err) {
      if (gone) return;
      close();
      if (ready) onError?.(err); else reject(err);
    }

    const body = {
      pack: pack.id,
      get layout() { return layout; },
      get z() { return z; },
      /** The words of the pack's vocabulary its body said it knows, or null when it did not say. */
      get words() { return words; },
      /** Whether stage point `p` is on the body. */
      hit: (p) => onBody(layout, p),
      tick(dt) { if (ready) post({ t: 'tick', dt }); },
      do: (word) => post({ t: 'do', word }),
      walk: (x, run, id) => post({ t: 'walk', x, run, id }),
      /** One of the pack's own targets, `{ to, run, params }` as the World checked it. */
      move: (args, id) => post({ t: 'move', args, id }),
      /** Whether the pack asked for the windows (`setWindows`). */
      needsWindows: Array.isArray(pack.needs) && pack.needs.includes('windows'),
      needsDesktopMap: Array.isArray(pack.needs) && (pack.needs.includes('dock') || pack.needs.includes('desktopIcons')),
      /** The windows (`{ ledges, windows }` in stage pixels, or null), passed on only when the pack asked for them. */
      setWindows(desk) { if (body.needsWindows) post({ t: 'windows', ledges: desk?.ledges ?? null, windows: desk?.windows ?? null }); },
      setDesktopMap(map) { if (body.needsDesktopMap) post({ t: 'desktop-map', map: map ?? null }); },
      setSystemState(sys) { post({ t: 'system-state', sys: sys ?? null }); },
      setContextSignal(ctx) { post({ t: 'context-signal', ctx: ctx ?? null }); },
      setAmbientMood(mood) { post({ t: 'ambient-mood', mood: mood ?? null }); },
      setActivityScene(scene) { post({ t: 'activity-scene', scene: scene ?? null }); },
      setCursor(p) { post({ t: 'cursor', p: p ?? null }); },
      stopWalk: (id) => post({ t: 'stop-walk', id }),
      /** `type`: down, move, up, cancel, leave; `p` in stage pixels with `t` (ms). */
      pointer(type, p) { if (type !== 'leave') touches.input(performance.now()); post({ t: 'pointer', type, p }); },
      drop(p) { touches.input(performance.now()); post({ t: 'drop', p }); },
      shift: (dx, dy) => post({ t: 'shift', dx, dy }),
      place: (x, facing) => post({ t: 'place', x, facing }),
      /** The page's states (see the kit's `set`), and `bounds` when the stage changed size. */
      set(state) { if (state.bounds) size = state.bounds; post({ t: 'set', state }); },
      cue: (kind) => post({ t: 'cue', kind }),
      talk: () => post({ t: 'talk' }),
      setScheme(id, o = {}) {
        if (gone) return Promise.resolve();
        const s = ++seq;
        post({ t: 'scheme', id: knownScheme(pack, id), fade: o.fade ?? 0, seq: s });
        return new Promise((done) => waits.set(s, done));
      },
      /**
       * The light halo behind the body (pet-app's backdrop), as a CSS filter on the frame's window cut down to
       * the body's surroundings (haloRect), so it blurs only those; a `k` or `reach` of 0 removes it. Called once a frame: it follows the body.
       */
      setHalo(k, reach) {
        const r = k && reach > 0 ? haloRect(layout, size, reach) : null;
        const c = r ? `rgba(184,184,184,${k.toFixed(2)})` : '';
        // two blurs, the inner one 3/7 of the outer (the halo's look at the default reach of 7)
        const inner = Math.max(1, Math.round(reach * 3 / 7));
        const at = r ? `${r.x},${r.y},${r.w},${r.h},${c},${reach}` : '';
        if (at === haloAt) return;
        haloAt = at;
        if (!r) { clip.removeAttribute('style'); frame.removeAttribute('style'); return; }
        Object.assign(clip.style, { inset: 'auto', left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`, overflow: 'hidden', filter: `drop-shadow(0 0 ${inner}px ${c}) drop-shadow(0 0 ${reach}px ${c})` });
        // the frame keeps the stage's size and place, so the body inside it neither moves nor resizes
        Object.assign(frame.style, { inset: 'auto', left: `${-r.x}px`, top: `${-r.y}px`, width: `${size.W}px`, height: `${size.H}px` });
      },
      dispose: close,
    };

    async function onMessage(e) {
      if (e.source !== frame.contentWindow) return;
      const m = e.data || {};
      if (m.t === 'loaded' && !ready) {
        try {
          const baseUrl = new URL(pack.base, location.href);
          const universalLoaded = pack.model ? await loadUniversalModelPayload(baseUrl) : null;
          const model = universalLoaded
            ? pack.model
            : (pack.model ? await (await fetch(new URL(pack.base + pack.model, location.href))).json() : null);
          const entryUrl = pack.entry.startsWith('/web/')
            ? new URL(pack.entry, location.href).href
            : new URL(pack.base + pack.entry, location.href).href;
          post({
            t: 'init',
            entry: entryUrl,
            export: pack.export,
            base: baseUrl.href,
            model,
            universal: universalLoaded?.universal ?? null,
            scheme: knownScheme(pack, start.scheme),
            start: { x: start.x, facing: start.facing, enter: start.enter, skin: start.skin },
            theme,
            bounds: size,
            language: language(),
          }, universalLoaded?.transfer ?? []);
        } catch (err) { fail(err); }
      } else if (m.t === 'ready' && !ready) {
        ready = true;
        clearTimeout(timer);
        z = typeof m.z === 'string' ? m.z : null;
        // only the manifest's words matter, and the list goes on to the World
        if (Array.isArray(m.words)) words = pack.vocab.map((w) => w.id).filter((id) => m.words.includes(id));
        resolve(body);
      } else if (m.t === 'frame' && ready) {
        layout = readLayout(m.layout, size);
        z = typeof m.z === 'string' ? m.z : null;
        for (const s of Array.isArray(m.sounds) ? m.sounds : []) {
          const name = typeof s?.name === 'string'
            ? s.name.slice(0, 64)
            : Array.isArray(s?.name)
              ? s.name.filter((n) => typeof n === 'string' && n.trim()).slice(0, SOUND_CANDIDATES_MAX).map((n) => n.slice(0, 64))
              : null;
          if (!name || (Array.isArray(name) && name.length === 0)) continue;
          onSound?.(name, typeof s.kind === 'string' ? s.kind : '', ...(Array.isArray(s.args) ? s.args.filter((a) => typeof a === 'number' || typeof a === 'boolean') : []));
        }
        for (const ev of Array.isArray(m.events) ? m.events : []) {
          if (!ev || typeof ev.kind !== 'string') continue;
          const d = ev.detail && typeof ev.detail === 'object' ? ev.detail : {};
          // a touch or touch-reaction only right after real pointer input, a crash only after a throw
          if (ev.kind === 'touch' && !touches.take(d.kind, performance.now())) continue;
          if (ev.kind === 'touch-reaction') {
            if (!touches.takeReaction(performance.now())) continue;
            const clean = sanitizeTouchReaction(d);
            if (!clean) continue;
            onEvent?.(ev.kind, clean);
            continue;
          }
          onEvent?.(ev.kind, d);
        }
      } else if (m.t === 'scheme') {
        z = typeof m.z === 'string' ? m.z : null;
        waits.get(m.seq)?.();
        waits.delete(m.seq);
      } else if (m.t === 'error') {
        fail(new Error(m.message));
      }
    }
    addEventListener('message', onMessage);
    layer.appendChild(clip);
  });
}
