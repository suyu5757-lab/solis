/** Cubism rendering inside the opaque figure frame, using assets preloaded by its parent. */
let coreLoading;
async function loadCore(doc) {
  if (globalThis.Live2DCubismCore) return;
  if (!coreLoading) coreLoading = new Promise((resolve, reject) => {
    const script = doc.createElement('script');
    script.src = new URL('/live2d-core.js', import.meta.url).href;
    script.onload = () => globalThis.Live2DCubismCore ? resolve() : reject(new Error('Cubism Core did not initialize'));
    script.onerror = () => reject(new Error('Live2D requires the licensed Cubism Core in runtimes/live2d/live2dcubismcore.min.js'));
    doc.head.appendChild(script);
  }).catch((error) => { coreLoading = null; throw error; });
  await coreLoading;
}

export function preloadedLive2DLoader(modelUrl, parsed, extras) {
  const resources = new Map();
  const add = (path, data) => { if (path && data != null) resources.set(new URL(path, modelUrl).href, data); };
  add(parsed.moc, extras.mocBuffer);
  for (const [path, data] of Object.entries(extras.expressions ?? {})) add(path, data);
  for (const [path, data] of Object.entries(extras.motions ?? {})) add(path, data);
  add(extras.poseFile, extras.pose);
  add(extras.physicsFile, extras.physics);
  return async (context) => {
    const url = context.settings ? context.settings.resolveURL(context.url) : new URL(context.url, modelUrl).href;
    if (!resources.has(url)) throw new Error(`Live2D asset was not preloaded: ${new URL(url).pathname}`);
    return resources.get(url);
  };
}

/** Explicit expressions when a pack has no matching exp3 file; unknown parameters are ignored by Cubism. */
const EXPRESSIONS = {
  happy: { ParamMouthForm: 1, ParamEyeLSmile: 1, ParamEyeRSmile: 1 },
  smile: { ParamMouthForm: 1, ParamEyeLSmile: 1, ParamEyeRSmile: 1 },
  joy: { ParamMouthForm: 1, ParamEyeLSmile: 1, ParamEyeRSmile: 1 },
  wink: { ParamEyeLOpen: 0 }, blink_l: { ParamEyeLOpen: 0 },
  love: { ParamCheek: 0.6, ParamMouthForm: 1 }, heart: { ParamCheek: 0.6, ParamMouthForm: 1 },
  shy: { ParamCheek: 0.7 }, blush: { ParamCheek: 0.7 },
  surprised: { ParamEyeLOpen: 1.2, ParamEyeROpen: 1.2, ParamMouthOpenY: 0.5 },
  angry: { ParamBrowLAngle: -0.7, ParamBrowRAngle: -0.7, ParamMouthForm: -0.6 },
  sad: { ParamBrowLAngle: 0.6, ParamBrowRAngle: 0.6, ParamMouthForm: -0.6 },
  sleepy: { ParamEyeLOpen: 0.4, ParamEyeROpen: 0.4 },
  thinking: { ParamAngleZ: 8 }, smug: { ParamMouthForm: 0.6, ParamEyeLOpen: 0.6, ParamEyeROpen: 0.6 },
  pout: { ParamMouthForm: -1, ParamCheek: 0.3 }, worried: { ParamBrowLAngle: 0.6, ParamBrowRAngle: 0.6 },
  determined: { ParamBrowLAngle: -0.4, ParamBrowRAngle: -0.4 },
  flustered: { ParamCheek: 1, ParamMouthOpenY: 0.3 },
  scared: { ParamEyeLOpen: 1.2, ParamEyeROpen: 1.2, ParamMouthOpenY: 0.4 },
  excited: { ParamMouthForm: 1, ParamEyeLOpen: 1.2, ParamEyeROpen: 1.2 },
  cry: { ParamEyeLOpen: 0, ParamEyeROpen: 0, ParamMouthForm: -1 },
  confused: { ParamAngleZ: 12, ParamBrowLAngle: 0.5 },
  // Phase 6/v2.1 procedural fallback expressions (compatible with both standard Cubism & xi-jellyfish params, strictly within SAFE_PARAM_CLAMPS, zero fase* switches)
  deadpan: { ParamEyeLOpen: 0.45, ParamEyeROpen: 0.45, ParamBrowLAngle: 0, ParamBrowRAngle: 0, ParamBrowRAngle3: 0, ParamBrowRY3: -0.25, ParamMouthForm: -0.2, ParamMouthForm2: -0.2 },
  disgust: { ParamEyeLOpen: 0.55, ParamEyeROpen: 0.55, ParamEyeBallX: 0.5, ParamBrowLAngle: -0.45, ParamBrowRAngle: -0.25, ParamBrowRAngle3: -0.35, ParamBrowRY3: -0.3, ParamMouthForm: -0.75, ParamMouthForm2: -0.75 },
  furious: { ParamEyeLOpen: 1.0, ParamEyeROpen: 1.0, ParamBrowLAngle: -0.9, ParamBrowRAngle: -0.9, ParamBrowRAngle3: -0.9, ParamBrowRY3: -0.65, ParamMouthForm: -0.85, ParamMouthForm2: -0.85, ParamMouthOpenY: 0.45, ParamCheek: 0.4 },
  speechless: { ParamEyeLOpen: 0.6, ParamEyeROpen: 0.6, ParamBrowRY3: -0.15, ParamMouthForm: -0.15, ParamMouthForm2: -0.15, ParamAngleZ: -4 },
  bored: { ParamEyeLOpen: 0.38, ParamEyeROpen: 0.38, ParamBrowRY3: -0.2, ParamMouthForm: -0.1, ParamMouthForm2: -0.1, ParamAngleZ: 6 },
  tease: { ParamEyeLOpen: 0.55, ParamEyeROpen: 0.55, ParamEyeLSmile: 0.8, ParamEyeRSmile: 0.8, ParamBrowRAngle3: 0.35, ParamMouthForm: 0.75, ParamMouthForm2: 0.75 },
  sparkle_eyes: { ParamEyeLOpen: 1.0, ParamEyeROpen: 1.0, ParamBrowRY3: 0.4, ParamMouthForm: 0.9, ParamMouthForm2: 0.9, ParamMouthOpenY: 0.25, ParamCheek: 0.4 },
  panic: { ParamEyeLOpen: 1.0, ParamEyeROpen: 1.0, ParamBrowLAngle: 0.65, ParamBrowRAngle: 0.65, ParamBrowRAngle3: 0.6, ParamBrowRY3: 0.55, ParamMouthOpenY: 0.55, ParamMouthForm2: -0.35, ParamCheek: 0.5 },
  blush_intense: { ParamCheek: 1.0, ParamEyeLOpen: 0.75, ParamEyeROpen: 0.75, ParamBrowRY3: 0.25, ParamMouthOpenY: 0.25, ParamMouthForm: -0.2, ParamMouthForm2: -0.2 },
};

/** Expressions that explicitly control eye openness (must not be flattened back to 1.0 by the open-eye baseline). */
const EYE_CONTROLLED_EXPRESSIONS = new Set([
  'happy', 'smile', 'joy', 'wink', 'blink_l', 'sleepy', 'cry',
  'surprised', 'sad', 'smug', 'determined', 'confused', 'dizzy',
  'deadpan', 'disgust', 'furious', 'speechless', 'bored', 'tease',
  'sparkle_eyes', 'panic', 'blush_intense',
]);

/**
 * Parameters that feed xi-jellyfish.physics3.json's 58 pendulum chains.
 * They MUST be written BEFORE physics.evaluate(coreModel, safeDt) runs;
 * direct bone outputs (arms Param171..177, head ParamAngleX/Y/Z, torso ParamBodyAngle*)
 * are applied AFTER physics.evaluate() so they layer cleanly on top of real pendulum lag.
 */
const PHYSICS_INPUT_PARAMS = new Set([
  'ParamAngleX2', 'ParamAngleX3', 'ParamAngleX4', 'ParamAngleZ4',
  'ParamBreath', 'ParamBrowRY2', 'Param79', 'Param139',
  'ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthOpenY', 'ParamMouthForm2',
]);

/** Torso outputs cleared toward neutral when a head-only motion (nod/shake) locks the body. */
const BODY_LOCK_PARAMS = [
  'ParamBodyAngleX', 'ParamBodyAngleX2', 'ParamBodyAngleX6', 'ParamBodyAngleX7',
  'ParamBodyAngleY2', 'ParamBodyAngleY3',
  'ParamBodyAngleZ3', 'ParamBodyAngleZ4', 'ParamBodyAngleZ5',
  'Param65',
];

const ABSOLUTE_POST_PARAMS = new Set([
  'ParamEyeLOpen', 'ParamEyeROpen', 'ParamEyeBallX', 'ParamEyeBallY',
  'ParamMouthOpenY', 'ParamMouthForm2', 'ParamBreath',
]);

/** Conservative anatomical safety bounds intersected with moc3 _paramBounds to prevent limb/neck tearing. */
export const SAFE_PARAM_CLAMPS = Object.freeze({
  ParamAngleX: [-28, 28],
  ParamAngleY: [-28, 28],
  ParamAngleZ: [-26, 26],
  ParamAngleX2: [-26, 26],
  ParamAngleX3: [-26, 26],
  ParamAngleX4: [-26, 26],
  ParamAngleZ3: [-0.92, 0.85],
  ParamAngleZ4: [-0.95, 0.85],
  ParamBodyAngleX: [-10, 10],
  ParamBodyAngleX2: [-10, 10],
  ParamBodyAngleY2: [-10, 10],
  ParamBodyAngleY3: [-10, 10],
  ParamBodyAngleZ5: [-9, 9],
  Param171: [-1.0, 1.0],
  Param172: [-1.0, 1.0],
  Param173: [-1.0, 1.0],
  Param175: [-1.0, 1.0],
  Param176: [-1.0, 1.0],
  Param177: [-1.0, 1.0],
});

/** Mutually exclusive accessory arm fase* groups: activating one clears competing slots to prevent double-arm ghosting. */
const FASE_EXCLUSIVE_GROUPS = Object.freeze([
  ['fase72', 'fase73', 'fase98', 'fase99'],
]);

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * clamp(t, 0, 1);

export class Live2DCubismAdapter {
  constructor({ invalidate = () => {}, runtimeLoader = () => import('/live2d-runtime.js'), motionProfile = 'eco' } = {}) {
    this.invalidate = invalidate;
    this.runtimeLoader = runtimeLoader;
    this.motionProfile = motionProfile === 'vivid' || motionProfile === 'balanced' ? motionProfile : 'eco';
    this.remainingMs = 0;
    this.pending = 0;
    this.disposed = false;
    this.expressionName = 'neutral';
    this.expressionParameters = {};
    this.expressionOps = [];
    this.expressionWeight = 1;
    this.prevExpressionName = 'neutral';
    this.prevExpressionParameters = {};
    this.prevExpressionOps = [];
    this.prevExpressionWeight = 0;
    this.exprFadeInSec = 0.22;
    this.exprFadeOutSec = 0.28;
    this.clearedExpressionIds = new Set();
    this.clearedOverrideFaseIds = new Map();
    this.scheme = '';
    this.schemeParameters = {};
    this.clearedSchemeParameters = {};
    this.schemeProps = {};
    this.baseParameters = {};
    this.overrideParameters = {};
    this.smoothOverrides = {};
    this.touchOverrides = {};
    this.smoothTouchOverrides = {};
    this.revision = 0;

    // Vivid / Balanced organic life state
    this.clock = 0;
    this.gazeTarget = { x: 0, y: 0 };
    this.gazeCurrent = { x: 0, y: 0 };
    this.blinkTimer = 3.2;
    this.blinkPhase = 0; // 0 = open, >0 = blinking (0.18s)
    this.speakingUntil = 0;
    this.speakLevel = 0;
    this.throttled = false;
    this.ttsActive = false;
    this._physicsSkipFlip = false;
    this._physicsAccumDt = 0;
    this._deferredPrewarms = [];
    this._viewport = null;
    this._lastViewportSizeKey = null;
    this._lastStaticRenderKey = null;
    this.skippedRenderCount = 0;

    // Unified-style same-stage Pixi props, pose overlays & micro-particles
    this.propConfigs = {};
    this.propSprites = new Map();
    this.propAlphas = new Map();
    this.activeProp = null;
    this.propContainerBack = null;
    this.propContainerFront = null;

    // 200ms soft-glow crossfade pose overlays (sit / lie / climb / point)
    this.poseConfigs = {};
    this.poseUrls = {};
    this.poseSprites = new Map();
    this.poseAlphas = new Map();
    this._poseAtlasBaseTextures = new Map();
    this._boundBaseTextures = new WeakSet();
    this._prewarmListeningBts = new WeakSet();
    this._loadedPoseGroups = new Map();
    this.activePose = null;
    this.poseContainer = null;
    this.modelAlpha = 1;
    this._xfade = null;

    this.particles = [];
    this.particleGraphics = null;
    this.emoteGraphics = null;
    this.emoteTextSprite = null;
    this._emoteBadgeCache = new Map();
    this.emoteOverlay = null;
    this.emoteClock = 0;
    this._fadingOutEmote = null;
    this._emoteFadeOutClock = 0;
    this._swapPop = 0;
    this.morphFx = null;
    this.miniJellyTex = null;
    this.orbitJellyBack = [];
    this.orbitJellyFront = [];
    this.thinkCharmSprite = null;
    this._physicsInstance = null;
    this._physicsActive = false;
    this._framePhysicsDt = 0;
    this.physicsImpulse = { x: 0, y: 0, z: 0 };
    this.physicsImpulseTarget = { x: 0, y: 0, z: 0 };
    this.motionPhysics = { vx: 0, vy: 0, ax: 0, ay: 0, rot: 0, facing: 1 };
    this.bodyLockWeight = 0;
    this.targetBodyLockWeight = 0;
    this._paramBounds = new Map();
  }

  async load(parsed, extras, _textures, context) {
    if (!extras.mocBuffer || !parsed.mocValid) throw new Error('Live2D model requires a valid preloaded moc3 file');
    await loadCore(context.canvas.ownerDocument);
    const runtime = await this.runtimeLoader();
    if (this.disposed) throw new Error('Live2D load cancelled');
    this.runtime = runtime;
    this.parsed = parsed;
    this.canvas = context.canvas;
    this.bounds = context.bounds;
    this.schemeProps = context.schemeProps && typeof context.schemeProps === 'object' ? context.schemeProps : {};
    runtime.config.sound = false;
    runtime.Live2DLoader.load = preloadedLive2DLoader(context.modelUrl, parsed, extras);
    const refs = context.manifest.FileReferences;
    const motions = Object.fromEntries(Object.entries(refs.Motions ?? {}).map(([group, list]) => [group,
      Array.isArray(list) ? list.map(({ Sound: _sound, ...motion }) => motion) : [],
    ]));
    const { Physics: rawPhysics, UserData: _userData, ...localRefs } = refs;
    const source = { ...context.manifest, url: context.modelUrl,
      FileReferences: {
        ...localRefs,
        ...(extras.physics && rawPhysics ? { Physics: rawPhysics } : {}),
        Motions: motions,
        Textures: context.textureUrls,
      },
    };
    const model = new runtime.Live2DModel({ autoUpdate: false, autoInteract: false });
    this.model = model;
    try {
      await runtime.Live2DFactory.setupLive2DModel(model, source, { autoUpdate: false, autoInteract: false, motionPreload: 'NONE' });
      if (this.disposed) throw new Error('Live2D load cancelled');
      const internal = model.internalModel;
      // Cubism Core 6.x (SDK 5-r.5+) moved drawable render orders from drawables.renderOrders to model.getRenderOrders().
      const rawModel = internal.coreModel?._model;
      if (rawModel?.drawables && !rawModel.drawables.renderOrders && typeof rawModel.getRenderOrders === 'function') {
        Object.defineProperty(rawModel.drawables, 'renderOrders', {
          configurable: true,
          get() {
            const raw = rawModel.getRenderOrders();
            const count = rawModel.drawables.count;
            if (!rawModel.offscreens?.count) return raw;
            const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => raw[a] - raw[b]);
            const dense = new Int32Array(count);
            for (let rank = 0; rank < count; rank++) dense[order[rank]] = rank;
            return dense;
          },
        });
      }
      model.autoUpdate = false;
      model.autoInteract = false;
      this._physicsInstance = internal.physics ?? null;
      // Disable pixi-live2d-display's premature L5432 physics.evaluate() so we evaluate
      // all 58 physics chains ONCE inside beforeModelUpdate AFTER live parameters & impulses are written.
      internal.physics = undefined;
      this._cacheParamBounds(internal.coreModel);
      internal.eyeBlink = undefined;
      internal.lipSync = false;
      internal.updateFocus = () => {};
      internal.updateNaturalMovements = () => {};
      this._syncPhysicsBinding();
      internal.motionManager.groups.idle = '__coopanion_no_idle__';
      internal.motionManager.stopAllMotions();
      internal.motionManager.on('motionLoaded', (_group, _index, motion) => motion.setIsLoop?.(false));
      internal.on('beforeModelUpdate', () => {
        this._applyLiveParameters(internal.coreModel);
      });
      this.naturalWidth = internal.width;
      this.naturalHeight = internal.height;
      if (![this.naturalWidth, this.naturalHeight].every((n) => Number.isFinite(n) && n > 0)) throw new Error('Live2D model has invalid dimensions');
      model.anchor.set(0.5, 1);
      this.renderer = new runtime.Renderer({ view: this.canvas, width: 1, height: 1,
        backgroundAlpha: 0, antialias: true, resolution: Math.min(1.5, globalThis.devicePixelRatio || 1),
      });
      this.stage = new runtime.Container();
      this.propContainerBack = new runtime.Container();
      this.poseContainer = new runtime.Container();
      this.propContainerFront = new runtime.Container();
      this.stage.addChild(this.propContainerBack);
      this.stage.addChild(model);
      this.stage.addChild(this.poseContainer);
      this.stage.addChild(this.propContainerFront);
      if (typeof runtime.Graphics === 'function') {
        this.particleGraphics = new runtime.Graphics();
        this.stage.addChild(this.particleGraphics);
        this.emoteGraphics = new runtime.Graphics();
        this.stage.addChild(this.emoteGraphics);
      }
      if (typeof runtime.Sprite === 'function' && runtime.Texture) {
        this.emoteTextSprite = new runtime.Sprite(runtime.Texture.EMPTY);
        this.emoteTextSprite.anchor?.set?.(0.5, 0.5);
        this.emoteTextSprite.visible = false;
        this.stage.addChild(this.emoteTextSprite);
      }
      if (context.props && context.propUrls) {
        this.loadProps(context.props, context.propUrls);
      }
      if (context.poses && context.poseUrls) {
        this.loadPoses(context.poses, context.poseUrls);
      }
      model.update(1);
    } catch (error) {
      if (!this.disposed) this.dispose();
      else if (model.internalModel) model.destroy({ children: true, texture: true, baseTexture: true });
      throw error;
    }
  }

  _cacheParamBounds(coreModel) {
    this._paramBounds.clear();
    const raw = coreModel?._model?.parameters;
    if (!raw || !raw.ids || !raw.minimumValues || !raw.maximumValues) return;
    for (let i = 0; i < raw.count; i++) {
      this._paramBounds.set(raw.ids[i], {
        min: raw.minimumValues[i],
        max: raw.maximumValues[i],
        def: raw.defaultValues?.[i] ?? 0,
      });
    }
  }

  _syncPhysicsBinding() {
    const internal = this.model?.internalModel;
    if (!internal) return;
    // Always keep internal.physics undefined so cubism4.es.js:5432 never runs ahead of beforeModelUpdate.
    internal.physics = undefined;
    if (!this._physicsInstance || this.throttled || this.motionProfile === 'eco') {
      this._physicsActive = false;
    } else if (this.motionProfile === 'vivid') {
      this._physicsActive = true;
    } else {
      const hasImpulse = Math.abs(this.physicsImpulse.x) > 0.05 || Math.abs(this.physicsImpulse.y) > 0.05 || Math.abs(this.physicsImpulse.z) > 0.05;
      const hasOverride = Object.keys(this.smoothOverrides).length > 0 || Object.keys(this.smoothTouchOverrides).length > 0;
      this._physicsActive = this.remainingMs > 0 || this.clock < this.speakingUntil || hasImpulse || hasOverride;
    }
  }

  setMotionPhysics(phys) {
    if (!phys || typeof phys !== 'object') return;
    this.motionPhysics.vx = clamp(Number(phys.vx) || 0, -1800, 1800);
    this.motionPhysics.vy = clamp(Number(phys.vy) || 0, -1800, 1800);
    this.motionPhysics.ax = clamp(Number(phys.ax) || 0, -4500, 4500);
    this.motionPhysics.ay = clamp(Number(phys.ay) || 0, -4500, 4500);
    this.motionPhysics.rot = clamp(Number(phys.rot) || 0, -65, 65);
    this.motionPhysics.facing = phys.facing < 0 ? -1 : 1;
  }

  setEmoteOverlay(name) {
    const next = typeof name === 'string' && name.trim() && name !== 'neutral' ? name.trim().toLowerCase() : null;
    if (this.emoteOverlay === next) return;
    if (!next && this.emoteOverlay && this.motionProfile !== 'eco') {
      this._fadingOutEmote = this.emoteOverlay;
      this._emoteFadeOutClock = 0;
    } else if (next) {
      this._fadingOutEmote = null;
      this._emoteFadeOutClock = 0;
    }
    this.emoteOverlay = next;
    this.emoteClock = 0;
    this.invalidate();
  }

  setPhysicsImpulse(ix = 0, iy = 0, iz = 0) {
    this.physicsImpulseTarget.x = clamp(Number(ix) || 0, -28, 28);
    this.physicsImpulseTarget.y = clamp(Number(iy) || 0, -28, 28);
    this.physicsImpulseTarget.z = clamp(Number(iz) || 0, -28, 28);
  }

  addPhysicsImpulse(ix = 0, iy = 0, iz = 0) {
    this.physicsImpulse.x = clamp(this.physicsImpulse.x + (Number(ix) || 0), -30, 30);
    this.physicsImpulse.y = clamp(this.physicsImpulse.y + (Number(iy) || 0), -30, 30);
    this.physicsImpulse.z = clamp(this.physicsImpulse.z + (Number(iz) || 0), -30, 30);
    this.invalidate();
  }

  _applyLiveParameters(coreModel) {
    const clampParam = (id, val) => {
      const b = this._paramBounds.get(id);
      const safe = SAFE_PARAM_CLAMPS[id];
      let lo = b ? b.min : -Infinity;
      let hi = b ? b.max : Infinity;
      if (safe) {
        lo = Math.max(lo, safe[0]);
        hi = Math.min(hi, safe[1]);
      }
      if (lo > hi) return b ? clamp(val, b.min, b.max) : val;
      return clamp(val, lo, hi);
    };
    const get = (id) => {
      try {
        return typeof coreModel.getParameterValueById === 'function' ? coreModel.getParameterValueById(id) : 0;
      } catch {
        return 0;
      }
    };
    const set = (id, val) => {
      try { coreModel.setParameterValueById(id, clampParam(id, val)); } catch { /* unknown param ignored */ }
    };
    const add = (id, delta) => {
      try {
        if ((this._paramBounds.has(id) || SAFE_PARAM_CLAMPS[id]) && typeof coreModel.getParameterValueById === 'function') {
          coreModel.setParameterValueById(id, clampParam(id, get(id) + delta));
        } else if (typeof coreModel.addParameterValueById === 'function') {
          coreModel.addParameterValueById(id, delta);
        } else {
          coreModel.setParameterValueById(id, delta);
        }
      } catch { /* ignore */ }
    };

    const so = this.smoothOverrides;
    const to = this.smoothTouchOverrides;
    const hasExplicitPhysX = Math.abs(so.ParamAngleX2 ?? 0) > 0.001 || Math.abs(to.ParamAngleX2 ?? 0) > 0.001;
    const hasExplicitPhysY = Math.abs(so.ParamAngleX3 ?? 0) > 0.001 || Math.abs(to.ParamAngleX3 ?? 0) > 0.001;
    const hasExplicitPhysZ = Math.abs(so.ParamAngleX4 ?? 0) > 0.001 || Math.abs(to.ParamAngleX4 ?? 0) > 0.001;

    // ===== PHASE 1: Pre-physics master inputs (gaze, blink, impulses, physics inputs; breathing & lip-sync disabled) =====
    if (this.motionProfile !== 'eco' && !this.throttled) {
      const t = this.clock;

      if (this.motionProfile === 'vivid') {
        set('Param', ((t * 0.25) % 2) - 1);
        set('Param63', Math.sin(t * 2.1));
        // Gentle ambient organic sway into physics inputs so hair, ribbons & floating jellyfish stay alive
        add('ParamAngleX2', Math.sin(t * 0.85) * 2.4 + Math.sin(t * 1.7) * 0.9);
        add('ParamAngleX3', Math.sin(t * 1.55) * 1.8);
        add('ParamAngleX4', Math.sin(t * 0.72 + 0.6) * 1.8);
      }

      // Gaze tracking: drive eyes directly and feed head follow into master physics inputs
      const gx = this.gazeCurrent.x;
      const gy = this.gazeCurrent.y;
      set('ParamEyeBallX', gx * 0.85);
      set('ParamEyeBallY', gy * 0.75);
      if (this.motionProfile === 'vivid') {
        add('ParamAngleX2', gx * 11.5);
        add('ParamAngleX3', gy * 8.5);
        add('ParamAngleX4', gx * -4.8);
      }

      // Open-eye baseline + natural 0.18s blinks BEFORE physics so eye-highlight chains react.
      // v4.0 Phase 5: completely suppress natural blink whenever an eye-controlled expression has weight > 0.35.
      const sleepEyeClosed = (this.overrideParameters.ParamEyeLOpen === 0 || this.overrideParameters.ParamEyeROpen === 0);
      const curExprKey = String(this.expressionName || '').toLowerCase();
      const prevExprKey = String(this.prevExpressionName || '').toLowerCase();
      const curEyeOp = this.expressionWeight > 0.35 && (
        EYE_CONTROLLED_EXPRESSIONS.has(curExprKey)
        || this.expressionOps.some((o) => o.id === 'ParamEyeLOpen' || o.id === 'ParamEyeROpen')
      );
      const prevEyeOp = this.prevExpressionWeight > 0.35 && (
        EYE_CONTROLLED_EXPRESSIONS.has(prevExprKey)
        || this.prevExpressionOps.some((o) => o.id === 'ParamEyeLOpen' || o.id === 'ParamEyeROpen')
      );
      const exprControlsEyes = curEyeOp || prevEyeOp;
      const touchControlsEyes = ('ParamEyeLOpen' in to && to.ParamEyeLOpen < 0.98) || ('ParamEyeROpen' in to && to.ParamEyeROpen < 0.98);
      if (!sleepEyeClosed && !exprControlsEyes && !touchControlsEyes) {
        const openness = this.blinkPhase > 0
          ? Math.max(0, 1 - Math.sin(clamp(this.blinkPhase, 0, 1) * Math.PI))
          : 1;
        set('ParamEyeLOpen', openness);
        set('ParamEyeROpen', openness);
      }

      // Locomotion / action / drag acceleration impulses into the 58 physics chains
      const mp = this.motionPhysics;
      const accelX = clamp((-mp.ax * 0.0055 - mp.vx * 0.012) * mp.facing, -24, 24);
      const accelY = clamp((mp.ay * 0.0045 + mp.vy * 0.010), -22, 22);
      const tiltZ = clamp(-mp.rot * 0.55 * mp.facing, -24, 24);
      if (Math.abs(this.physicsImpulse.x + accelX) > 0.01) add('ParamAngleX2', this.physicsImpulse.x + accelX);
      if (Math.abs(this.physicsImpulse.y + accelY) > 0.01) add('ParamAngleX3', this.physicsImpulse.y + accelY);
      if (Math.abs(this.physicsImpulse.z + tiltZ) > 0.01) add('ParamAngleX4', this.physicsImpulse.z + tiltZ);
    }

    // Apply physics-input overrides BEFORE physics.evaluate()
    for (const [id, value] of Object.entries(so)) {
      if (!PHYSICS_INPUT_PARAMS.has(id)) continue;
      if (id === 'ParamEyeLOpen' || id === 'ParamEyeROpen' || id === 'ParamBreath' || id === 'ParamMouthOpenY' || id === 'ParamMouthForm2') {
        set(id, value);
      } else if (Math.abs(value) > 0.001) {
        add(id, value);
      }
    }
    for (const [id, value] of Object.entries(to)) {
      if (!PHYSICS_INPUT_PARAMS.has(id) || id.startsWith('_') || id.startsWith('fase')) continue;
      if (id === 'ParamEyeLOpen' || id === 'ParamEyeROpen' || id === 'ParamBreath' || id === 'ParamMouthOpenY' || id === 'ParamMouthForm2') {
        set(id, value);
      } else if (Math.abs(value) > 0.001) {
        add(id, value);
      }
    }
    // Bridge direct head overrides into master physics inputs if caller did not explicitly drive ParamAngleX2/X3/X4
    const headX = (so.ParamAngleX ?? 0) + (to.ParamAngleX ?? 0);
    const headY = (so.ParamAngleY ?? 0) + (to.ParamAngleY ?? 0);
    const headZ = (so.ParamAngleZ ?? 0) + (to.ParamAngleZ ?? 0);
    if (!hasExplicitPhysX && Math.abs(headX) > 0.01) add('ParamAngleX2', headX * 0.72);
    if (!hasExplicitPhysY && Math.abs(headY) > 0.01) add('ParamAngleX3', headY * 0.72);
    if (!hasExplicitPhysZ && Math.abs(headZ) > 0.01) add('ParamAngleX4', headZ * 0.72);

    // ===== PHASE 2: Single authoritative evaluation of all 58 Live2D physics chains with real gravity & wind =====
    if (this._physicsActive && this._physicsInstance && this._framePhysicsDt > 0) {
      let evalDt = this._framePhysicsDt;
      if (this.ttsActive) {
        this._physicsAccumDt += evalDt;
        this._physicsSkipFlip = !this._physicsSkipFlip;
        if (this._physicsSkipFlip) {
          evalDt = 0;
        } else {
          evalDt = Math.min(0.08, this._physicsAccumDt);
          this._physicsAccumDt = 0;
        }
      } else if (this._physicsAccumDt > 0) {
        evalDt = Math.min(0.08, evalDt + this._physicsAccumDt);
        this._physicsAccumDt = 0;
      }
      if (evalDt > 0) {
        try {
          // Drive CubismPhysics gravity & trajectory wind so hair, ribbons, arms, sleeves & skirt react naturally
          const opts = this._physicsInstance._options ?? this._physicsInstance.getOption?.();
          if (opts?.gravity && opts?.wind) {
            const mp = this.motionPhysics;
            const t = this.clock;
            const rotRad = (mp.rot * Math.PI) / 180;
            opts.gravity.x = clamp(Math.sin(rotRad) * 1.35 * mp.facing, -1.25, 1.25);
            opts.gravity.y = clamp(-Math.cos(rotRad), -1.2, 0.55);
            const breezeX = (this.motionProfile === 'vivid' && !this.ttsActive) ? (Math.sin(t * 0.92) * 0.36 + Math.sin(t * 2.15) * 0.16) : 0;
            const breezeY = (this.motionProfile === 'vivid' && !this.ttsActive) ? (Math.sin(t * 1.45) * 0.12) : 0;
            opts.wind.x = clamp((-mp.vx * 0.0065) * mp.facing + breezeX, -3.4, 3.4);
            opts.wind.y = clamp((mp.vy * 0.0045) + breezeY, -2.4, 2.4);
          }
          this._physicsInstance.evaluate(coreModel, evalDt);
        } catch { /* ignore physics errors on mock/minimal core models */ }
      }
    }

    // ===== PHASE 3: Post-physics direct bone articulation, body-lock, expressions & outfit switches =====
    // Gentle autonomous arm/sleeve breathing sway in vivid mode when no explicit arm override is active
    if (this.motionProfile === 'vivid' && !this.throttled) {
      const t = this.clock;
      const hasArmL = Math.abs(so.Param171 ?? 0) > 0.01 || Math.abs(so.Param172 ?? 0) > 0.01 || Math.abs(to.Param171 ?? 0) > 0.01 || Math.abs(to.Param172 ?? 0) > 0.01;
      const hasArmR = Math.abs(so.Param175 ?? 0) > 0.01 || Math.abs(so.Param176 ?? 0) > 0.01 || Math.abs(to.Param175 ?? 0) > 0.01 || Math.abs(to.Param176 ?? 0) > 0.01;
      if (!hasArmL) {
        add('Param171', Math.sin(t * 1.35) * 0.16);
        add('Param172', Math.sin(t * 1.35 - 0.45) * 0.18);
      }
      if (!hasArmR) {
        add('Param175', Math.sin(t * 1.35 + 0.7) * 0.16);
        add('Param176', Math.sin(t * 1.35 + 0.25) * 0.18);
      }
    }
    // When a head-only motion (nod/shake) requests bodyLock, smoothly damp physics-coupled torso sway toward 0
    // while keeping hair, ribbons, sleeves, skirt & jellyfish physics chains completely free.
    if (this.bodyLockWeight > 0.01) {
      const keep = 1 - clamp(this.bodyLockWeight, 0, 1);
      for (const bid of BODY_LOCK_PARAMS) {
        set(bid, get(bid) * keep);
      }
    }

    // Explicitly zero dropped override fase* keys for 2 frames so accessory/face layers never stick
    for (const id of this.clearedOverrideFaseIds.keys()) {
      if (!(id in so) || so[id] === 0) set(id, 0);
    }

    // Track active fase* keys across motion overrides & expressions to enforce mutual exclusion
    const activeOverrideFases = new Set();
    for (const [id, value] of Object.entries(so)) {
      if (PHYSICS_INPUT_PARAMS.has(id) || id.startsWith('_')) continue;
      if (id.startsWith('fase')) {
        set(id, value);
        if (value > 0.5) activeOverrideFases.add(id);
      } else if (ABSOLUTE_POST_PARAMS.has(id)) {
        set(id, value);
      } else if (Math.abs(value) > 0.001) {
        add(id, value);
      }
    }
    // Touch bone overlay layer (strictly excludes fase* so it never conflicts with FASE_EXCLUSIVE_GROUPS)
    const touchFacialOwned = new Set();
    for (const [id, value] of Object.entries(to)) {
      if (id.startsWith('_') || id.startsWith('fase')) continue;
      if (PHYSICS_INPUT_PARAMS.has(id)) {
        if (id.startsWith('ParamEye') || id.startsWith('ParamMouth')) touchFacialOwned.add(id);
        continue;
      }
      if (ABSOLUTE_POST_PARAMS.has(id)) {
        set(id, value);
        if (id.startsWith('ParamEye') || id.startsWith('ParamMouth')) touchFacialOwned.add(id);
      } else if (Math.abs(value) > 0.001) {
        add(id, value);
        if (id.startsWith('ParamEye') || id.startsWith('ParamMouth')) touchFacialOwned.add(id);
      }
    }

    // Arbitrate mutually exclusive fase* accessory groups so two arm props never overlap
    for (const group of FASE_EXCLUSIVE_GROUPS) {
      const winner = group.find((id) => activeOverrideFases.has(id));
      if (winner) {
        for (const id of group) {
          if (id !== winner) set(id, 0);
        }
      }
    }

    // v4.0 Phase 5: Dual-channel weighted expression fading (prevExpressionOps fadeOut + expressionOps fadeIn).
    // Binary fase* toggles switch cleanly at weight 0.35 so old/new layers never double-overlap or flash blank.
    const curW = clamp(this.expressionWeight ?? 1, 0, 1);
    const prevW = clamp(this.prevExpressionWeight ?? 0, 0, 1);
    const switchedToCurrentFase = curW >= 0.35;
    for (const id of this.clearedExpressionIds) {
      if (!activeOverrideFases.has(id) && (switchedToCurrentFase || prevW < 0.35)) set(id, 0);
    }
    const applyWeightedOps = (ops, w, allowFase) => {
      if (!ops.length || w <= 0.001) return;
      for (const op of ops) {
        if (op.id.startsWith('fase')) {
          if (!allowFase) continue;
          const blockedByMotionArm = FASE_EXCLUSIVE_GROUPS.some((g) => g.includes(op.id) && g.some((m) => m !== op.id && activeOverrideFases.has(m)));
          if (!blockedByMotionArm) set(op.id, op.value);
        } else if (touchFacialOwned.has(op.id)) {
          // Active touch facial override (e.g. touch_nuzzle eyes / touch_pinch mouth) takes priority without double-stacking
          continue;
        } else if (op.blend === 'Multiply') {
          set(op.id, get(op.id) * (1 + (op.value - 1) * w));
        } else if (op.blend === 'Overwrite') {
          set(op.id, lerp(get(op.id), op.value, w));
        } else {
          add(op.id, op.value * w);
        }
      }
    };
    applyWeightedOps(this.prevExpressionOps, prevW, !switchedToCurrentFase && prevW >= 0.35);
    applyWeightedOps(this.expressionOps, curW, switchedToCurrentFase);
    if (prevW > 0.001) {
      for (const [id, value] of Object.entries(this.prevExpressionParameters)) {
        if (!touchFacialOwned.has(id)) set(id, lerp(get(id), value, prevW));
      }
    }
    if (curW > 0.001) {
      for (const [id, value] of Object.entries(this.expressionParameters)) {
        if (!touchFacialOwned.has(id)) set(id, lerp(get(id), value, curW));
      }
    }
    for (const [id, value] of Object.entries(this.clearedSchemeParameters)) set(id, value);
    for (const [id, value] of Object.entries(this.schemeParameters)) set(id, value);
    for (const [id, value] of Object.entries(this.baseParameters)) set(id, value);
  }

  setMotionProfile(profile) {
    if (profile !== 'eco' && profile !== 'balanced' && profile !== 'vivid') return;
    if (this.motionProfile === profile) return;
    this.motionProfile = profile;
    this._syncPhysicsBinding();
    this.invalidate();
  }

  setThrottled(throttled) {
    const next = !!throttled;
    if (this.throttled === next) return;
    this.throttled = next;
    this._syncPhysicsBinding();
    this.invalidate();
  }

  _prewarmBt(entry) {
    return entry && typeof entry === 'object' && 'bt' in entry ? entry.bt : entry;
  }

  _drainDeferredPrewarms(budget = 2) {
    if (this.ttsActive || this.disposed || !this._deferredPrewarms.length || !this.renderer?.texture?.bind) return 0;
    const activeGroup = this._poseGroupOf(this.activePose);
    const pendingGroup = this._poseGroupOf(this._pendingPose);
    let bound = 0;
    while (this._deferredPrewarms.length > 0 && bound < budget) {
      const entry = this._deferredPrewarms.shift();
      const bt = this._prewarmBt(entry);
      const group = entry && typeof entry === 'object' && 'group' in entry ? entry.group : null;
      if (!bt || bt.destroyed || !bt.valid) continue;
      // Drop deferred prewarms for cold/inactive pose groups so post-speech frames never burst-upload stale textures
      if (group && group !== activeGroup && group !== pendingGroup && !this._loadedPoseGroups.has(group)) continue;
      try {
        this.renderer.texture.bind(bt);
        bound++;
      } catch { /* ignore deferred bind error */ }
    }
    return bound;
  }

  setTtsActive(active) {
    const next = !!active;
    if (this.ttsActive === next) return;
    this.ttsActive = next;
    if (!next) {
      this._physicsSkipFlip = false;
      this._physicsAccumDt = 0;
      this._drainDeferredPrewarms(2);
    }
  }

  setScheme(schemeId) {
    this.scheme = typeof schemeId === 'string' ? schemeId : '';
    this.invalidate();
  }

  setGaze(nx, ny) {
    this.gazeTarget.x = clamp(Number(nx) || 0, -1, 1);
    this.gazeTarget.y = clamp(Number(ny) || 0, -1, 1);
  }

  triggerTalkPulse(_durationSec = 0.24) {
    // Speaking lip-sync is disabled; keep method as a safe no-op for callers.
    this.speakingUntil = 0;
    this.speakLevel = 0;
  }

  setSpeaking(_active) {
    // Speaking lip-sync is disabled; keep method as a safe no-op for callers.
    this.speakingUntil = 0;
    this.speakLevel = 0;
  }

  setOverrideParameters(params) {
    const prevFaseKeys = new Set([
      ...Object.keys(this.overrideParameters),
      ...Object.keys(this.smoothOverrides),
    ].filter((k) => k.startsWith('fase') && ((this.overrideParameters[k] ?? 0) !== 0 || (this.smoothOverrides[k] ?? 0) !== 0)));
    if (params && typeof params === 'object') {
      const { _bodyLock, ...rest } = params;
      this.targetBodyLockWeight = clamp(Number(_bodyLock) || 0, 0, 1);
      this.overrideParameters = rest;
    } else {
      this.targetBodyLockWeight = 0;
      this.overrideParameters = {};
    }
    for (const k of prevFaseKeys) {
      if (!(k in this.overrideParameters) || this.overrideParameters[k] === 0) {
        this.clearedOverrideFaseIds.set(k, 2);
      }
    }
    for (const [k, v] of Object.entries(this.overrideParameters)) {
      if (k.startsWith('fase') && v !== 0) {
        this.clearedOverrideFaseIds.delete(k);
      }
    }
    this.invalidate();
  }

  setTouchOverlayParameters(params) {
    const next = {};
    if (params && typeof params === 'object') {
      for (const [k, raw] of Object.entries(params)) {
        if (k.startsWith('_') || k.startsWith('fase')) continue;
        if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
        const safe = SAFE_PARAM_CLAMPS[k];
        next[k] = safe ? clamp(raw, safe[0], safe[1]) : raw;
      }
    }
    this.touchOverrides = next;
    this.invalidate();
  }

  hitTestAreas(stageX, stageY) {
    if (this.disposed || !this.model || !this.model.visible || this.modelAlpha <= 0.01) return [];
    if (!Number.isFinite(stageX) || !Number.isFinite(stageY)) return [];
    try {
      const raw = typeof this.model.hitTest === 'function'
        ? this.model.hitTest(stageX, stageY)
        : (typeof this.model.internalModel?.hitTest === 'function'
          ? this.model.internalModel.hitTest(stageX, stageY)
          : null);
      if (!Array.isArray(raw)) return [];
      return raw.filter((name) => typeof name === 'string' && name.trim().length > 0);
    } catch {
      return [];
    }
  }

  _prewarmTexture(tex, poseId = null) {
    if (!tex) return;
    const bt = tex.baseTexture;
    const group = poseId ? this._poseGroupOf(poseId) : null;
    const upload = () => {
      try {
        if (!this.disposed && bt?.valid) {
          if (this.ttsActive) {
            if (!this._deferredPrewarms.some((item) => this._prewarmBt(item) === bt)) {
              this._deferredPrewarms.push({ bt, group });
            }
          } else if (this.renderer?.texture?.bind && !this._boundBaseTextures.has(bt)) {
            this._boundBaseTextures.add(bt);
            this.renderer.texture.bind(bt);
          }
        }
        if (!this.disposed) {
          const pending = this._pendingPose;
          const samePendingGroup = !!(pending && poseId && this._poseGroupOf(poseId) === this._poseGroupOf(pending));
          if (pending && (this._isPoseReady(pending) || samePendingGroup)) {
            this.setPoseOverlay(pending);
          } else {
            this.invalidate();
          }
        }
      } catch { /* ignore prewarm errors */ }
    };
    if (bt?.valid) {
      upload();
    } else if (bt && typeof bt.once === 'function') {
      if (!this._prewarmListeningBts.has(bt)) {
        this._prewarmListeningBts.add(bt);
        bt.once('loaded', upload);
      }
    }
  }

  loadProps(propConfigs, propUrls) {
    if (!this.runtime?.Sprite || !this.runtime?.Texture || !this.propContainerFront) return;
    this.propConfigs = { ...(propConfigs ?? {}) };
    for (const [id, cfg] of Object.entries(this.propConfigs)) {
      const url = propUrls?.[id];
      if (!url) continue;
      try {
        let tex = this.runtime.Texture.from(url);
        if (tex?.baseTexture?.destroyed) {
          try {
            this.runtime.Texture?.removeFromCache?.(url);
            this.runtime.BaseTexture?.removeFromCache?.(url);
            if (this.runtime.utils?.TextureCache) delete this.runtime.utils.TextureCache[url];
            if (this.runtime.utils?.BaseTextureCache) delete this.runtime.utils.BaseTextureCache[url];
          } catch { /* ignore */ }
          tex = this.runtime.Texture.from(url);
        }
        this._prewarmTexture(tex);
        const sprite = new this.runtime.Sprite(tex);
        sprite.anchor?.set?.(0.5, 1);
        sprite.alpha = 0;
        sprite.visible = false;
        const container = (cfg.zIndex ?? 1) < 0 ? this.propContainerBack : this.propContainerFront;
        container.addChild(sprite);
        this.propSprites.set(id, sprite);
        this.propAlphas.set(id, 0);
      } catch (err) {
        console.warn('Failed to load Live2D prop sprite', id, err?.message ?? err);
      }
    }
  }

  _poseGroupOf(id) {
    if (!id) return null;
    const m = /^(walk|run|sit|lie|sleep|climb|point|wave|stretch|yawn|jelly|dizzy_fall|tidy_hair|cheer|think|phone_stand|phone_sit)(?:_\d+)?$/.exec(String(id));
    return m ? m[1] : String(id);
  }

  prewarmPoseGroup(group) {
    if (!group) return;
    if (!this._loadedPoseGroups.has(group)) {
      this._loadPoseGroup(group);
    } else {
      this._loadedPoseGroups.set(group, this.clock || 0);
    }
  }

  _hasAtlasFrame(cfg) {
    const fr = cfg?.frame;
    return !!(fr && typeof fr.w === 'number' && fr.w > 0 && typeof fr.h === 'number' && fr.h > 0);
  }

  _getOrCreateAtlasBaseTexture(url) {
    const cached = this._poseAtlasBaseTextures.get(url);
    if (cached && !cached.destroyed) return cached;
    let bt = this.runtime.BaseTexture.from(url);
    if (bt?.destroyed) {
      try {
        this.runtime.Texture?.removeFromCache?.(url);
        this.runtime.BaseTexture?.removeFromCache?.(url);
        if (this.runtime.utils?.TextureCache) delete this.runtime.utils.TextureCache[url];
        if (this.runtime.utils?.BaseTextureCache) delete this.runtime.utils.BaseTextureCache[url];
      } catch { /* ignore */ }
      bt = this.runtime.BaseTexture.from(url);
    }
    this._poseAtlasBaseTextures.set(url, bt);
    return bt;
  }

  _loadPoseGroup(group) {
    if (!group || !this.runtime?.Sprite || !this.runtime?.Texture || !this.poseContainer) return;
    this._loadedPoseGroups.set(group, this.clock || 0);
    for (const [id, cfg] of Object.entries(this.poseConfigs)) {
      if (this._poseGroupOf(id) !== group) continue;
      if (this.poseSprites.has(id)) continue;
      const url = this.poseUrls?.[id];
      if (!url) continue;
      try {
        let tex;
        if (this._hasAtlasFrame(cfg) && this.runtime.BaseTexture?.from && this.runtime.Rectangle) {
          const baseTex = this._getOrCreateAtlasBaseTexture(url);
          const rect = new this.runtime.Rectangle(cfg.frame.x || 0, cfg.frame.y || 0, cfg.frame.w, cfg.frame.h);
          tex = new this.runtime.Texture(baseTex, rect);
        } else {
          tex = this.runtime.Texture.from(url);
          if (tex?.baseTexture?.destroyed) {
            try {
              this.runtime.Texture?.removeFromCache?.(url);
              this.runtime.BaseTexture?.removeFromCache?.(url);
              if (this.runtime.utils?.TextureCache) delete this.runtime.utils.TextureCache[url];
              if (this.runtime.utils?.BaseTextureCache) delete this.runtime.utils.BaseTextureCache[url];
            } catch { /* ignore */ }
            tex = this.runtime.Texture.from(url);
          }
        }
        const sprite = new this.runtime.Sprite(tex);
        sprite.anchor?.set?.(0.5, 1);
        sprite.alpha = 0;
        sprite.visible = false;
        this.poseContainer.addChild(sprite);
        this.poseSprites.set(id, sprite);
        this.poseAlphas.set(id, 0);
        this._prewarmTexture(tex, id);
      } catch (err) {
        console.warn('Failed to load Live2D pose overlay', id, err?.message ?? err);
      }
    }
    this._evictColdPoseGroups(group);
  }

  _evictColdPoseGroups(keepGroup) {
    // Keep 'walk' + at most 6 recently used pose groups resident in GPU VRAM (cap = 7) and protect pendingGroup
    const activeGroup = this._poseGroupOf(this.activePose);
    const fadeFromGroup = this._poseGroupOf(this._xfade?.fromId);
    const pendingGroup = this._poseGroupOf(this._pendingPose);
    const evictable = [...this._loadedPoseGroups.entries()]
      .filter(([g]) => g !== 'walk' && g !== keepGroup && g !== activeGroup && g !== fadeFromGroup && g !== pendingGroup)
      .sort((a, b) => a[1] - b[1]);
    while (this._loadedPoseGroups.size > 7 && evictable.length > 0) {
      const [victim] = evictable.shift();
      this._loadedPoseGroups.delete(victim);
      const sharedToDestroy = new Map();
      for (const [id, sprite] of [...this.poseSprites.entries()]) {
        if (this._poseGroupOf(id) !== victim) continue;
        const url = this.poseUrls?.[id];
        const isAtlas = this._hasAtlasFrame(this.poseConfigs[id]);
        try {
          this.poseContainer?.removeChild?.(sprite);
          const bt = sprite.texture?.baseTexture;
          if (bt && this._deferredPrewarms?.length) {
            this._deferredPrewarms = this._deferredPrewarms.filter((item) => {
              const curBt = this._prewarmBt(item);
              const curGroup = item && typeof item === 'object' && 'group' in item ? item.group : null;
              return curBt && curBt !== bt && !curBt.destroyed && curGroup !== victim;
            });
          }
          if (isAtlas) {
            sprite.destroy?.({ texture: true, baseTexture: false });
            if (bt) sharedToDestroy.set(bt, url);
          } else {
            sprite.destroy?.({ texture: true, baseTexture: true });
            if (url) {
              this.runtime?.Texture?.removeFromCache?.(url);
              this.runtime?.BaseTexture?.removeFromCache?.(url);
              if (this.runtime?.utils?.TextureCache) delete this.runtime.utils.TextureCache[url];
              if (this.runtime?.utils?.BaseTextureCache) delete this.runtime.utils.BaseTextureCache[url];
            }
          }
        } catch { /* ignore */ }
        this.poseSprites.delete(id);
        this.poseAlphas.delete(id);
      }
      for (const [bt, url] of sharedToDestroy.entries()) {
        let stillInUse = false;
        for (const sp of this.poseSprites.values()) {
          if (sp.texture?.baseTexture === bt) { stillInUse = true; break; }
        }
        if (stillInUse) continue;
        try {
          bt.destroy?.();
          if (url) {
            if (this._poseAtlasBaseTextures.get(url) === bt) this._poseAtlasBaseTextures.delete(url);
            this.runtime?.Texture?.removeFromCache?.(url);
            this.runtime?.BaseTexture?.removeFromCache?.(url);
            if (this.runtime?.utils?.TextureCache) delete this.runtime.utils.TextureCache[url];
            if (this.runtime?.utils?.BaseTextureCache) delete this.runtime.utils.BaseTextureCache[url];
          }
        } catch { /* ignore */ }
      }
    }
  }

  _initMiniJellyPool() {
    if (!this.runtime?.Sprite || !this.runtime?.Texture || !this.propContainerBack || !this.propContainerFront) return;
    const url = this.poseUrls?.mini_jelly;
    if (!url || this.miniJellyTex) return;
    try {
      this.miniJellyTex = this.runtime.Texture.from(url);
      this._prewarmTexture(this.miniJellyTex);
      this.orbitJellyBack = [];
      this.orbitJellyFront = [];
      for (let i = 0; i < 4; i++) {
        const sb = new this.runtime.Sprite(this.miniJellyTex);
        sb.anchor?.set?.(0.5, 0.5);
        sb.visible = false;
        this.propContainerBack.addChild(sb);
        this.orbitJellyBack.push(sb);

        const sf = new this.runtime.Sprite(this.miniJellyTex);
        sf.anchor?.set?.(0.5, 0.5);
        sf.visible = false;
        this.propContainerFront.addChild(sf);
        this.orbitJellyFront.push(sf);
      }
      this.thinkCharmSprite = new this.runtime.Sprite(this.miniJellyTex);
      this.thinkCharmSprite.anchor?.set?.(0.5, 0.5);
      this.thinkCharmSprite.visible = false;
      this.propContainerFront.addChild(this.thinkCharmSprite);
    } catch (err) {
      console.warn('Failed to init mini_jelly sprite pool', err?.message ?? err);
    }
  }

  setMorphEffect(fx) {
    this.morphFx = fx && typeof fx === 'object' ? { ...fx } : null;
    this.invalidate();
  }

  loadPoses(poseConfigs, poseUrls) {
    if (!this.runtime?.Sprite || !this.runtime?.Texture || !this.poseContainer) return;
    this.poseConfigs = { ...(poseConfigs ?? {}) };
    this.poseUrls = { ...(poseUrls ?? {}) };
    this._initMiniJellyPool();
    // M7 VRAM optimization: preload only the frequent 'walk' group on startup; lazy-load all other groups on demand!
    const hasWalk = Object.keys(this.poseConfigs).some((id) => this._poseGroupOf(id) === 'walk');
    if (hasWalk) {
      this._loadPoseGroup('walk');
    } else {
      // Fallback for tiny test packs with custom non-grouped pose names
      for (const id of Object.keys(this.poseConfigs)) {
        if (id === 'mini_jelly') continue;
        this._loadPoseGroup(this._poseGroupOf(id));
      }
    }
  }

  setActiveProp(propId) {
    const next = propId && this.propSprites.has(propId) ? propId : null;
    if (this.activeProp === next) return;
    this.activeProp = next;
    this.invalidate();
  }

  _isPoseReady(id) {
    if (!id) return false;
    const sp = this.poseSprites.get(id);
    if (!sp) return false;
    const bt = sp.texture?.baseTexture;
    if (bt && (bt.destroyed || bt.valid === false)) return false;
    return true;
  }

  isPoseGroupReady(group) {
    if (!group) return false;
    const candidates = [`${group}_1`, group];
    for (const c of candidates) {
      if (this.poseSprites.has(c) && this._isPoseReady(c)) return true;
    }
    for (const id of this.poseSprites.keys()) {
      if (this._poseGroupOf(id) === group && this._isPoseReady(id)) return true;
    }
    return false;
  }

  _findNearestReadyInGroup(poseId) {
    const group = this._poseGroupOf(poseId);
    if (!group) return null;
    const candidates = [`${group}_1`, group];
    for (const c of candidates) {
      if (this.poseSprites.has(c) && this._isPoseReady(c)) return c;
    }
    for (const id of this.poseSprites.keys()) {
      if (this._poseGroupOf(id) === group && this._isPoseReady(id)) return id;
    }
    return null;
  }

  _anyPoseVisible() {
    for (const sp of this.poseSprites.values()) {
      if (sp?.visible) return true;
    }
    return false;
  }

  setPoseOverlay(poseId) {
    const prev = this.activePose;
    if (poseId && !this.poseSprites.has(poseId) && (poseId in this.poseConfigs) && this.poseUrls?.[poseId]) {
      this._loadPoseGroup(this._poseGroupOf(poseId));
    }
    let next = poseId && this.poseSprites.has(poseId) ? poseId : null;
    if (next) {
      const g = this._poseGroupOf(next);
      if (g) this._loadedPoseGroups.set(g, this.clock || 0);
    }
    let ready = !next || this._isPoseReady(next);
    let usedFallback = false;
    if (next && !ready) {
      this._pendingPose = next;
      const fallback = this._findNearestReadyInGroup(next);
      if (!fallback) {
        this.invalidate();
        return;
      }
      next = fallback;
      ready = true;
      usedFallback = true;
    }
    if (!usedFallback) this._pendingPose = null;

    const nextSp = next ? this.poseSprites.get(next) : null;
    const isDisplayed = !next
      ? (this.modelAlpha >= 0.99 && !this._anyPoseVisible())
      : !!(nextSp?.visible && (this.poseAlphas.get(next) ?? 0) >= 0.99);
    if (prev === next && ready && isDisplayed) return;
    const cyclePrefix = (s) => {
      if (!s) return null;
      const m = /^(walk|sit|lie|sleep|climb|point|wave|stretch|yawn|run|jelly|dizzy_fall|tidy_hair|cheer|think|phone_stand|phone_sit)_\d+$/.exec(s);
      return m ? m[1] : null;
    };
    const pPrev = cyclePrefix(prev);
    const pNext = cyclePrefix(next);
    const sameCycle = !!(pPrev && pPrev === pNext);

    const showOverlay = !!(next && ready);

    const prevReady = !!(prev && this._isPoseReady(prev));

    // Atomic single-layer swap (ZERO double-body / 4-leg ghosting across arbitrary prior poses!)
    // Pre-converge smoothOverrides & warm up physics/mesh with 2 small dt steps before revealing Live2D.
    this._xfade = null;
    if (!showOverlay && prev && this.model && !this.disposed) {
      const seeded = {};
      for (const [k, v] of Object.entries(this.overrideParameters)) {
        if (v !== 0) seeded[k] = v;
      }
      this.smoothOverrides = seeded;
      this.bodyLockWeight = this.targetBodyLockWeight;
      const prevDt = this._framePhysicsDt;
      try {
        for (let stepIdx = 0; stepIdx < 2; stepIdx++) {
          this._framePhysicsDt = 1 / 120;
          this.model.update(1000 / 120);
        }
      } catch { /* ignore */ } finally {
        this._framePhysicsDt = prevDt;
      }
    }
    for (const [id, sp] of this.poseSprites.entries()) {
      const on = showOverlay && id === next;
      this.poseAlphas.set(id, on ? 1 : 0);
      sp.alpha = on ? 1 : 0;
      sp.visible = on;
    }
    this.modelAlpha = showOverlay ? 0 : 1;
    if (this.model) {
      this.model.alpha = this.modelAlpha;
      this.model.visible = !showOverlay;
    }
    if (!sameCycle && (showOverlay || prevReady) && !this.ttsActive) {
      this._swapPop = 0.85;
    }
    this.activePose = next;
    this.invalidate();
  }

  _resolvePropConfig(id) {
    const base = this.propConfigs[id] ?? {};
    if (!this.scheme || !this.schemeProps) return base;
    let merged = { ...base };
    for (const part of this.scheme.split('-')) {
      const ov = this.schemeProps[part]?.[id];
      if (ov && typeof ov === 'object') merged = { ...merged, ...ov };
    }
    const exact = this.schemeProps[this.scheme]?.[id];
    if (exact && typeof exact === 'object') merged = { ...merged, ...exact };
    return merged;
  }

  spawnParticles(type, x, y, count = 5) {
    if (this.motionProfile === 'eco' || this.throttled || !this.particleGraphics) return;
    if (this.ttsActive && (type === 'sparkle' || type === 'dust')) return;
    for (let i = 0; i < count; i++) {
      if (type === 'dust') {
        this.particles.push({
          type: 'dust', x, y,
          vx: (Math.random() - 0.5) * 65,
          vy: -12 - Math.random() * 24,
          life: 0, maxLife: 0.42 + Math.random() * 0.25,
          size: 3 + Math.random() * 3.5,
        });
      } else if (type === 'heart') {
        this.particles.push({
          type: 'heart', x: x + (Math.random() - 0.5) * 32, y,
          vx: (Math.random() - 0.5) * 24,
          vy: -42 - Math.random() * 26,
          life: 0, maxLife: 1.1 + Math.random() * 0.4,
          size: 4.5 + Math.random() * 2,
        });
      } else if (type === 'z') {
        this.particles.push({
          type: 'z', x: x + (Math.random() - 0.5) * 14, y,
          vx: 10 + Math.random() * 8,
          vy: -22 - Math.random() * 10,
          life: 0, maxLife: 2.1 + Math.random() * 0.4,
          size: 5.5 + Math.random() * 2.5,
          phase: Math.random() * Math.PI * 2,
        });
      } else if (type === 'bubble') {
        const angle = (Math.PI * 2 * i) / Math.max(1, count) + (Math.random() - 0.5) * 0.7;
        const speed = 18 + Math.random() * 48;
        this.particles.push({
          type: 'bubble',
          x: x + (Math.random() - 0.5) * 18,
          y: y + (Math.random() - 0.5) * 18,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 18,
          life: 0, maxLife: 0.65 + Math.random() * 0.45,
          size: 3.0 + Math.random() * 4.2,
          phase: Math.random() * Math.PI * 2,
        });
      } else if (type === 'morph_ring') {
        this.particles.push({
          type: 'morph_ring', x, y,
          vx: 0, vy: 0,
          life: 0, maxLife: 0.48,
          size: 16 + i * 8,
        });
      } else if (type === 'anger_puff') {
        const side = i % 2 === 0 ? 1 : -1;
        this.particles.push({
          type: 'anger_puff',
          x: x + side * (10 + Math.random() * 14),
          y: y - 4 + (Math.random() - 0.5) * 10,
          vx: side * (28 + Math.random() * 24),
          vy: -36 - Math.random() * 26,
          life: 0, maxLife: 0.55 + Math.random() * 0.25,
          size: 5.5 + Math.random() * 3.5,
        });
      } else if (type === 'sweat_burst') {
        const angle = -Math.PI * 0.85 + (Math.PI * 0.7 * i) / Math.max(1, count - 1) + (Math.random() - 0.5) * 0.25;
        const speed = 55 + Math.random() * 42;
        this.particles.push({
          type: 'sweat_burst',
          x: x + (Math.random() - 0.5) * 16,
          y: y - 6,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 18,
          life: 0, maxLife: 0.52 + Math.random() * 0.24,
          size: 3.2 + Math.random() * 2.0,
        });
      } else if (type === 'gloom_line') {
        this.particles.push({
          type: 'gloom_line',
          x: x + (i - (count - 1) / 2) * 10 + (Math.random() - 0.5) * 4,
          y: y - 16 - Math.random() * 8,
          vx: 0,
          vy: 14 + Math.random() * 10,
          life: 0, maxLife: 0.85 + Math.random() * 0.3,
          size: 14 + Math.random() * 8,
        });
      } else if (type === 'note') {
        this.particles.push({
          type: 'note',
          x: x + (Math.random() - 0.5) * 28,
          y: y - 4,
          vx: (Math.random() - 0.5) * 18,
          vy: -34 - Math.random() * 20,
          life: 0, maxLife: 1.05 + Math.random() * 0.35,
          size: 7.5 + Math.random() * 2.5,
          phase: Math.random() * Math.PI * 2,
        });
      } else {
        const angle = (Math.PI * 2 * i) / Math.max(1, count) + (Math.random() - 0.5) * 0.5;
        const speed = 26 + Math.random() * 44;
        this.particles.push({
          type: 'sparkle', x, y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 22,
          life: 0, maxLife: 0.45 + Math.random() * 0.35,
          size: 2.2 + Math.random() * 2.4,
        });
      }
    }
    this.invalidate();
  }

  spawnSparkles(x, y, count = 6) {
    this.spawnParticles('sparkle', x, y, count);
  }

  get needsUpdate() {
    if (this.disposed) return false;
    if (this.motionProfile === 'vivid' && !this.throttled) return true;
    if (this.motionProfile === 'balanced' && !this.throttled && (this.remainingMs > 0 || this.clock < this.speakingUntil || this.blinkPhase > 0)) return true;
    if (this.particles.length > 0) return true;
    if (this._xfade) return true;
    for (const [id, alpha] of this.propAlphas.entries()) {
      const target = id === this.activeProp ? 1 : 0;
      if (Math.abs(alpha - target) > 0.01) return true;
    }
    for (const [id, alpha] of this.poseAlphas.entries()) {
      const target = id === this.activePose ? 1 : 0;
      if (Math.abs(alpha - target) > 0.01) return true;
    }
    const targetModelAlpha = this.activePose ? 0 : 1;
    if (Math.abs(this.modelAlpha - targetModelAlpha) > 0.01) return true;
    if (this.clearedOverrideFaseIds.size > 0) return true;
    if (Object.keys(this.smoothTouchOverrides).length > 0 || Object.keys(this.touchOverrides).length > 0) return true;
    if (this.motionProfile !== 'eco' && (this._fadingOutEmote || this.expressionWeight < 0.999 || this.prevExpressionWeight > 0.001)) return true;
    return this.pending > 0 || this.remainingMs > 0;
  }

  queue(task, ms) {
    const revision = ++this.revision;
    this.pending++;
    Promise.resolve().then(task).then(() => {
      if (!this.disposed && revision === this.revision) this.remainingMs = Math.max(this.remainingMs, ms);
    }).catch((error) => {
      if (!this.disposed) console.warn('Live2D action failed', error.message);
    }).finally(() => {
      this.pending--;
      if (!this.disposed) this.invalidate();
    });
    this.invalidate();
  }

  setBaseParameters(params) {
    this.baseParameters = params && typeof params === 'object' ? { ...params } : {};
    if (!this.disposed && this.model) {
      this.remainingMs = Math.max(this.remainingMs, 100);
      this.model.update(1);
      this.invalidate();
    }
  }

  setSchemeParameters(params) {
    const next = params && typeof params === 'object' ? { ...params } : {};
    const cleared = {};
    for (const prevKey of Object.keys(this.schemeParameters)) {
      if (!(prevKey in next)) cleared[prevKey] = 0;
    }
    this.clearedSchemeParameters = cleared;
    this.schemeParameters = next;
    if (!this.disposed && this.model) {
      this.remainingMs = Math.max(this.remainingMs, 100);
      this.model.update(1);
      this.invalidate();
    }
  }

  setExpression(target, opts = {}) {
    const nextName = String(target || 'neutral');
    if (
      nextName.toLowerCase() === String(this.expressionName || 'neutral').toLowerCase()
      && this.expressionWeight >= 0.99
      && this.prevExpressionWeight <= 0.01
    ) {
      return;
    }
    const prevIds = new Set([
      ...this.expressionOps.map((o) => o.id),
      ...this.prevExpressionOps.map((o) => o.id),
      ...this.clearedExpressionIds,
    ]);
    const instant = this.motionProfile === 'eco' || opts.instant === true;
    if (!instant && (this.expressionOps.length > 0 || Object.keys(this.expressionParameters).length > 0)) {
      this.prevExpressionName = this.expressionName;
      this.prevExpressionOps = this.expressionOps.slice();
      this.prevExpressionParameters = { ...this.expressionParameters };
      this.prevExpressionWeight = clamp(this.expressionWeight, 0, 1);
    } else {
      this.prevExpressionName = 'neutral';
      this.prevExpressionOps = [];
      this.prevExpressionParameters = {};
      this.prevExpressionWeight = 0;
    }
    this.expressionName = nextName;
    this.exprFadeInSec = Math.max(0.01, Number(opts.fadeIn) || 0.22);
    this.exprFadeOutSec = Math.max(0.01, Number(opts.fadeOut) || 0.28);
    this.expressionWeight = instant ? 1 : 0;
    this.emoteClock = 0;
    const entry = this.parsed.expressions[this.expressionName.toLowerCase()];
    const fadeSeconds = Number.isFinite(entry?.data?.FadeInTime) ? entry.data.FadeInTime : Math.max(this.exprFadeInSec, this.exprFadeOutSec);
    const rawParams = Array.isArray(entry?.data?.Parameters) ? entry.data.Parameters : null;
    if (rawParams) {
      this.expressionOps = rawParams
        .filter((p) => typeof p?.Id === 'string' && typeof p?.Value === 'number')
        .map((p) => ({ id: p.Id, value: p.Value, blend: p.Blend || 'Add' }));
      this.expressionParameters = {};
    } else {
      this.expressionOps = [];
      this.expressionParameters = entry ? {} : (EXPRESSIONS[this.expressionName] ?? EXPRESSIONS[this.expressionName.toLowerCase()] ?? {});
    }
    const nextIds = new Set(this.expressionOps.map((o) => o.id));
    this.clearedExpressionIds = new Set([...prevIds].filter((id) => !nextIds.has(id) && id.startsWith('fase')));
    this.queue(() => {
      const manager = this.model.internalModel.motionManager.expressionManager;
      if (entry) return this.model.expression(entry.name);
      manager?.resetExpression();
    }, Math.min(5000, Math.max(100, fadeSeconds * 1000 + 100)));
  }

  playMotion(target) {
    let group = typeof target === 'string' ? target : target?.group;
    if (!this.parsed.motions[group]) group = Object.keys(this.parsed.motions).find((g) => g.toLowerCase() === String(group).toLowerCase());
    const index = Number.isInteger(target?.index) ? target.index : 0;
    const entry = this.parsed.motions[group]?.[index];
    if (!entry) return;
    // Use smooth NORMAL priority instead of abrupt FORCE snapping when available
    const prio = this.runtime.MotionPriority?.NORMAL ?? this.runtime.MotionPriority?.FORCE;
    this.queue(() => this.model.motion(group, index, prio), Math.min(30_000, (entry.duration || 2) * 1000 + 100));
  }

  update(dt) {
    if (this.disposed) return false;
    const safeDt = Math.min(0.05, Math.max(0, dt));
    const ms = safeDt * 1000;
    this.clock += safeDt;

    // Update prop alpha easing (250ms fade)
    let propMoved = false;
    for (const [id, sprite] of this.propSprites.entries()) {
      const cur = this.propAlphas.get(id) ?? 0;
      const target = id === this.activeProp ? 1 : 0;
      if (Math.abs(cur - target) > 0.005) {
        const next = cur + Math.sign(target - cur) * Math.min(Math.abs(target - cur), safeDt / 0.25);
        this.propAlphas.set(id, next);
        sprite.alpha = next;
        sprite.visible = next > 0.01;
        propMoved = true;
      } else if (cur !== target) {
        this.propAlphas.set(id, target);
        sprite.alpha = target;
        sprite.visible = target > 0.01;
      }
    }

    // Smooth crossfade transition bridge + gentle elastic swap-pop decay
    let poseMoved = false;
    if (this._swapPop > 0.005) {
      this._swapPop = Math.max(0, this._swapPop - safeDt / 0.13);
      poseMoved = true;
    } else {
      this._swapPop = 0;
    }
    this.emoteClock += safeDt;
    const activeReady = !!(this.activePose && this._isPoseReady(this.activePose));

    if (this._xfade) {
      this._xfade.elapsed += safeDt;
      const u = clamp(this._xfade.elapsed / Math.max(0.02, this._xfade.dur), 0, 1);
      const e = u * u * (3 - 2 * u);
      const inA = u >= 1 ? 1 : clamp(0.18 + 0.82 * Math.pow(e, 0.82), 0, 1);
      const outA = u >= 1 ? 0 : clamp(Math.pow(1 - e, 1.55), 0, 1);
      const { fromId, toId } = this._xfade;
      this.modelAlpha = toId === null ? inA : (fromId === null ? outA : 0);
      if (this.model) {
        this.model.alpha = this.modelAlpha;
        this.model.visible = this.modelAlpha > 0.01;
      }
      for (const [id, sprite] of this.poseSprites.entries()) {
        const a = id === toId ? inA : (id === fromId ? outA : 0);
        this.poseAlphas.set(id, a);
        sprite.alpha = a;
        sprite.visible = a > 0.01;
      }
      if (u >= 1) this._xfade = null;
      poseMoved = true;
    } else {
      const targetModelAlpha = activeReady ? 0 : 1;
      if (this.modelAlpha !== targetModelAlpha) {
        this.modelAlpha = targetModelAlpha;
        poseMoved = true;
      }
      if (this.model) {
        this.model.alpha = this.modelAlpha;
        this.model.visible = this.modelAlpha > 0.01;
      }
      for (const [id, sprite] of this.poseSprites.entries()) {
        const on = activeReady && id === this.activePose;
        const targetA = on ? 1 : 0;
        if (sprite.visible !== on || sprite.alpha !== targetA) {
          sprite.visible = on;
          sprite.alpha = targetA;
          this.poseAlphas.set(id, targetA);
          poseMoved = true;
        }
      }
    }
    if (this.activePose && !activeReady) {
      poseMoved = true;
    }

    // Update micro-particles
    let particleMoved = false;
    if (this.particles.length > 0) {
      particleMoved = true;
      for (let i = this.particles.length - 1; i >= 0; i--) {
        const pt = this.particles[i];
        pt.life += safeDt;
        pt.x += pt.vx * safeDt;
        pt.y += pt.vy * safeDt;
        if (pt.type === 'dust') pt.vx *= Math.exp(-safeDt * 4);
        else if (pt.type === 'sparkle') pt.vy += 65 * safeDt;
        else if (pt.type === 'anger_puff') {
          pt.vx *= Math.exp(-safeDt * 4.5);
          pt.vy *= Math.exp(-safeDt * 2.8);
        } else if (pt.type === 'sweat_burst') {
          pt.vy += 175 * safeDt;
        } else if (pt.type === 'gloom_line') {
          pt.vy *= Math.exp(-safeDt * 1.4);
        } else if (pt.type === 'note') {
          pt.x += Math.sin(pt.life * 5.2 + (pt.phase ?? 0)) * 14 * safeDt;
        } else if (pt.type === 'bubble') {
          pt.vx *= Math.exp(-safeDt * 2.8);
          pt.vy -= 14 * safeDt;
          pt.x += Math.sin(pt.life * 7 + (pt.phase ?? 0)) * 12 * safeDt;
        } else if (pt.type === 'z') {
          pt.x += Math.sin(pt.life * 3.4 + (pt.phase ?? 0)) * 9 * safeDt;
        } else if (pt.type === 'heart') pt.x += Math.sin(pt.life * 6) * 10 * safeDt;
        if (pt.life >= pt.maxLife) this.particles.splice(i, 1);
      }
    }

    // Smoothly interpolate override parameters (snappy exponential damping so gestures & strides stay crisp)
    const allKeys = new Set([...Object.keys(this.smoothOverrides), ...Object.keys(this.overrideParameters)]);
    let overrideMoved = false;
    const blendRate = 1 - Math.exp(-20 * safeDt);
    for (const k of allKeys) {
      const cur = this.smoothOverrides[k] ?? 0;
      const tgt = this.overrideParameters[k] ?? 0;
      // Binary accessory/outfit switches (fase*) must snap immediately so default & accessory arms never ghost-overlap!
      if (k.startsWith('fase')) {
        if (cur !== tgt) {
          if (tgt === 0) delete this.smoothOverrides[k];
          else this.smoothOverrides[k] = tgt;
          overrideMoved = true;
        }
        continue;
      }
      if (Math.abs(cur - tgt) > 0.002) {
        this.smoothOverrides[k] = lerp(cur, tgt, blendRate);
        overrideMoved = true;
      } else if (tgt === 0) {
        delete this.smoothOverrides[k];
      } else {
        this.smoothOverrides[k] = tgt;
      }
    }
    if (Math.abs(this.bodyLockWeight - this.targetBodyLockWeight) > 0.005) {
      this.bodyLockWeight = lerp(this.bodyLockWeight, this.targetBodyLockWeight, 1 - Math.exp(-18 * safeDt));
      overrideMoved = true;
    } else {
      this.bodyLockWeight = this.targetBodyLockWeight;
    }

    // Smoothly interpolate touch bone overlay parameters; decay to neutral within 0.25s with zero residue
    const touchKeys = new Set([...Object.keys(this.smoothTouchOverrides), ...Object.keys(this.touchOverrides)]);
    let touchOverlayMoved = false;
    const touchBlendRate = 1 - Math.exp(-36 * safeDt);
    for (const k of touchKeys) {
      const neutral = (k === 'ParamEyeLOpen' || k === 'ParamEyeROpen') ? 1 : 0;
      const hasTarget = k in this.touchOverrides;
      const cur = k in this.smoothTouchOverrides ? this.smoothTouchOverrides[k] : neutral;
      const tgt = hasTarget ? this.touchOverrides[k] : neutral;
      if (Math.abs(cur - tgt) > 0.005) {
        const next = lerp(cur, tgt, touchBlendRate);
        if (!hasTarget && Math.abs(next - neutral) <= 0.005) {
          delete this.smoothTouchOverrides[k];
        } else {
          this.smoothTouchOverrides[k] = next;
        }
        touchOverlayMoved = true;
      } else if (!hasTarget) {
        if (k in this.smoothTouchOverrides) {
          delete this.smoothTouchOverrides[k];
          touchOverlayMoved = true;
        }
      } else {
        this.smoothTouchOverrides[k] = tgt;
      }
    }

    // Damped acceleration impulse channel for physics chains
    let impulseMoved = false;
    const impRate = 1 - Math.exp(-10 * safeDt);
    for (const axis of ['x', 'y', 'z']) {
      const cur = this.physicsImpulse[axis];
      const tgt = this.physicsImpulseTarget[axis];
      if (Math.abs(cur - tgt) > 0.04) {
        this.physicsImpulse[axis] = lerp(cur, tgt, impRate);
        impulseMoved = true;
      } else {
        this.physicsImpulse[axis] = tgt;
      }
      // Decay one-shot targets smoothly back toward 0 if not continuously refreshed
      if (Math.abs(this.physicsImpulseTarget[axis]) > 0.04) {
        this.physicsImpulseTarget[axis] *= Math.exp(-6 * safeDt);
        impulseMoved = true;
      } else {
        this.physicsImpulseTarget[axis] = 0;
      }
    }

    const organicActive = this.motionProfile !== 'eco' && !this.throttled;
    if (organicActive) {
      this.gazeCurrent.x = lerp(this.gazeCurrent.x, this.gazeTarget.x, 1 - Math.exp(-7 * safeDt));
      this.gazeCurrent.y = lerp(this.gazeCurrent.y, this.gazeTarget.y, 1 - Math.exp(-7 * safeDt));

      // Natural 0.18s short blinking timer
      if (this.blinkPhase > 0) {
        this.blinkPhase += safeDt / 0.18;
        if (this.blinkPhase >= 1) {
          this.blinkPhase = 0;
          this.blinkTimer = 3.0 + Math.random() * 3.4;
        }
      } else {
        this.blinkTimer -= safeDt;
        if (this.blinkTimer <= 0) this.blinkPhase = 0.01;
      }

      this.speakLevel = 0;
    } else {
      this.speakLevel = 0;
      this.blinkPhase = 0;
    }

    if (!this.ttsActive && this._deferredPrewarms.length > 0) {
      this._drainDeferredPrewarms(2);
    }

    this._syncPhysicsBinding();

    // v4.0 Phase 5: advance dual-channel expression fade weights & emote fade-out
    let exprFadeMoved = false;
    if (this.motionProfile !== 'eco') {
      if (this.expressionWeight < 1) {
        this.expressionWeight = Math.min(1, this.expressionWeight + safeDt / Math.max(0.01, this.exprFadeInSec));
        exprFadeMoved = true;
      }
      if (this.prevExpressionWeight > 0) {
        this.prevExpressionWeight = Math.max(0, this.prevExpressionWeight - safeDt / Math.max(0.01, this.exprFadeOutSec));
        if (this.prevExpressionWeight <= 0) {
          this.prevExpressionOps = [];
          this.prevExpressionParameters = {};
          this.prevExpressionName = 'neutral';
        }
        exprFadeMoved = true;
      }
      if (this._fadingOutEmote) {
        this._emoteFadeOutClock += safeDt;
        if (this._emoteFadeOutClock >= 0.22) {
          this._fadingOutEmote = null;
          this._emoteFadeOutClock = 0;
        }
        exprFadeMoved = true;
      }
    }

    const hasClearedOverrideFase = this.clearedOverrideFaseIds.size > 0;
    const shouldAdvance = this.remainingMs > 0 || organicActive || propMoved || poseMoved || particleMoved || overrideMoved || touchOverlayMoved || impulseMoved || hasClearedOverrideFase || exprFadeMoved;
    if (!shouldAdvance) return false;
    if (this.remainingMs > 0) this.remainingMs = Math.max(0, this.remainingMs - ms);
    // Skip expensive Cubism mesh + physics evaluation while fully covered by a walk/sit pose overlay to lock 60fps
    if (this.modelAlpha > 0.005 || !this.activePose) {
      this._framePhysicsDt = safeDt;
      try {
        this.model.update(ms);
      } finally {
        this._framePhysicsDt = 0;
      }
      if (hasClearedOverrideFase) {
        for (const [id, frames] of [...this.clearedOverrideFaseIds.entries()]) {
          if (frames <= 1) this.clearedOverrideFaseIds.delete(id);
          else this.clearedOverrideFaseIds.set(id, frames - 1);
        }
      }
    }
    return true;
  }

  _syncViewport(box, b) {
    const stageW = Math.max(1, Math.round(b?.W || 1));
    const stageH = Math.max(1, Math.round(b?.H || 1));
    const boxW = Math.max(64, Number(box?.w) || 260);
    const boxH = Math.max(64, Number(box?.h) || 260);
    const cx = Number.isFinite(box?.cx) ? box.cx : stageW / 2;
    const bottomY = Number.isFinite(box?.bottomY) ? box.bottomY : stageH;

    // Generous margins protect waving arms, hair physics, overhead emotes, Zzz, and orbiting jellyfish
    const padX = Math.max(160, Math.round(boxW * 0.72));
    const padTop = Math.max(160, Math.round(boxH * 0.50));
    const padBottom = Math.max(72, Math.round(boxH * 0.22));
    let reqL = cx - boxW * 0.5 - padX;
    let reqR = cx + boxW * 0.5 + padX;
    let reqT = bottomY - boxH - padTop;
    let reqB = bottomY + padBottom;

    // Expand smoothly to include any active micro-particles/morph rings
    for (const pt of this.particles) {
      const pr = (pt.size || 8) + (pt.type === 'morph_ring' ? 76 : 24);
      if (pt.x - pr < reqL) reqL = pt.x - pr;
      if (pt.x + pr > reqR) reqR = pt.x + pr;
      if (pt.y - pr < reqT) reqT = pt.y - pr;
      if (pt.y + pr > reqB) reqB = pt.y + pr;
    }

    reqL = clamp(Math.floor(reqL), 0, stageW);
    reqR = clamp(Math.ceil(reqR), 0, stageW);
    reqT = clamp(Math.floor(reqT), 0, stageH);
    reqB = clamp(Math.ceil(reqB), 0, stageH);

    const reqW = Math.max(1, reqR - reqL);
    const reqH = Math.max(1, reqB - reqT);
    const quantW = Math.min(stageW, Math.max(256, Math.ceil(reqW / 64) * 64));
    const quantH = Math.min(stageH, Math.max(256, Math.ceil(reqH / 64) * 64));

    let vp = this._viewport;
    const fitsExisting = !!(
      vp
      && vp.stageW === stageW
      && vp.stageH === stageH
      && reqL >= vp.x + (vp.x > 0 ? 16 : 0)
      && reqR <= vp.x + vp.w - (vp.x + vp.w < stageW ? 16 : 0)
      && reqT >= vp.y + (vp.y > 0 ? 16 : 0)
      && reqB <= vp.y + vp.h - (vp.y + vp.h < stageH ? 16 : 0)
      && vp.w - quantW <= 192
      && vp.h - quantH <= 192
    );

    let resized = false;
    if (!fitsExisting) {
      const vpW = quantW;
      const vpH = quantH;
      const centerX = (reqL + reqR) * 0.5;
      const centerY = (reqT + reqB) * 0.5;
      const vpX = Math.round(clamp(centerX - vpW * 0.5, 0, Math.max(0, stageW - vpW)));
      const vpY = Math.round(clamp(centerY - vpH * 0.5, 0, Math.max(0, stageH - vpH)));
      const prev = vp;
      vp = { x: vpX, y: vpY, w: vpW, h: vpH, stageW, stageH };
      this._viewport = vp;

      if (this.canvas?.style) {
        this.canvas.style.left = '0px';
        this.canvas.style.top = '0px';
        this.canvas.style.right = 'auto';
        this.canvas.style.bottom = 'auto';
        this.canvas.style.width = `${vpW}px`;
        this.canvas.style.height = `${vpH}px`;
        this.canvas.style.transform = `translate3d(${vpX}px, ${vpY}px, 0)`;
      }
      if (!prev || prev.x !== vpX || prev.y !== vpY || prev.w !== vpW || prev.h !== vpH) {
        resized = true;
      }
    }

    const sizeKey = `${vp.w}x${vp.h}`;
    if (this._lastViewportSizeKey !== sizeKey && (this.renderer.screen.width !== vp.w || this.renderer.screen.height !== vp.h)) {
      this.renderer.resize(vp.w, vp.h);
      resized = true;
    }
    this._lastViewportSizeKey = sizeKey;
    this.stage?.position?.set?.(-vp.x, -vp.y);
    return { vp, resized };
  }

  render(box, facing) {
    if (this.disposed) return;
    const b = this.bounds();
    const { vp, resized } = this._syncViewport(box, b);
    // Dirty-flag render skip: when displaying a static 2D pose overlay with no particles/emotes/morphs
    // and identical transform state, return early before sprite/graphics work and WebGL draw calls.
    const isStaticOverlay = !!(
      this.activePose
      && this.modelAlpha <= 0.005
      && !this._xfade
      && this._swapPop === 0
      && !this.morphFx
      && this.particles.length === 0
      && !this.emoteOverlay
      && (!this.expressionName || this.expressionName === 'neutral')
    );
    if (isStaticOverlay) {
      const staticKey = `${this.activePose}|${vp.x},${vp.y},${vp.w}x${vp.h}|${Math.round(box.cx * 2)}|${Math.round(box.bottomY * 2)}|${Math.round(facing * 100)}|${Math.round((box.pose?.sx ?? 1) * 1000)}|${Math.round((box.pose?.sy ?? 1) * 1000)}|${Math.round((box.pose?.rot ?? 0) * 100)}|${this.activeProp || ''}`;
      if (!resized && staticKey === this._lastStaticRenderKey) {
        this.skippedRenderCount++;
        return;
      }
      this._lastStaticRenderKey = staticKey;
    } else {
      this._lastStaticRenderKey = null;
    }
    const scale = Math.min(box.w / this.naturalWidth, box.h / this.naturalHeight);
    // Crisp elastic squash-pop during atomic Live2D <-> Pose swap for buttery visual continuity
    const popWave = this._swapPop > 0 ? Math.sin(this._swapPop * Math.PI) : 0;
    const popSx = 1 + popWave * 0.035;
    const popSy = 1 - popWave * 0.035;
    // Smooth ethereal morph pulse during human <-> Star-Moon Jellyfish transformation
    let morphScale = 1;
    let morphAlpha = 1;
    if (this.morphFx?.phase) {
      const u = clamp(this.morphFx.progress ?? 0, 0, 1);
      // Pinches smoothly toward glowing starlight core at u = 0.55 then blooms out into the new form
      const dip = Math.sin(u * Math.PI);
      morphScale = 1 - 0.36 * dip;
      morphAlpha = clamp(1 - 0.62 * dip, 0.28, 1);
    }
    this.model.position.set(box.cx, box.bottomY);
    this.model.scale.set(scale * facing * box.pose.sx * popSx * morphScale, scale * box.pose.sy * popSy * morphScale);
    this.model.rotation = box.pose.rot * Math.PI / 180;
    if (this.model.visible) this.model.alpha = this.modelAlpha * morphAlpha;

    // Render active Pose Overlay sprites (sit/lie/jelly/point/wave/walk/etc.) matched to Live2D visible height & foot line
    const t = this.clock;
    const fSign = facing < 0 ? -1 : 1;
    const footLineY = typeof box.visBottomY === 'number' ? box.visBottomY : box.bottomY;
    const targetVisH = typeof box.visibleH === 'number' && box.visibleH > 0 ? box.visibleH : box.h * 0.82;
    for (const [id, sprite] of this.poseSprites.entries()) {
      if (!sprite.visible) continue;
      const cfg = this.poseConfigs[id] ?? {};
      const texH = Math.max(1, sprite.texture?.height || 1024);
      const isWalk = id.startsWith('walk_') || id.startsWith('run_');
      const isSit = id === 'sit' || id.startsWith('sit_');
      const isLie = id === 'lie' || id.startsWith('lie_');
      const isSleep = id === 'sleep' || id.startsWith('sleep_');
      const isClimb = id === 'climb' || id.startsWith('climb_');
      const isPoint = id === 'point' || id.startsWith('point_');
      const isWave = id.startsWith('wave_');
      const isStretch = id.startsWith('stretch_');
      const isYawn = id.startsWith('yawn_');
      const isJelly = id.startsWith('jelly_');
      const isDizzyFall = id.startsWith('dizzy_fall_');
      const isTidyHair = id.startsWith('tidy_hair_');
      const isCheer = id.startsWith('cheer_');
      const isThink = id.startsWith('think_');
      const isPhoneStand = id.startsWith('phone_stand_');
      const isPhoneSit = id.startsWith('phone_sit_');
      const hasCycle = isWalk || isWave || isStretch || isYawn || isSleep || isJelly || isDizzyFall || isTidyHair || isCheer || isThink || isPhoneStand || isPhoneSit
        || id.startsWith('sit_') || id.startsWith('lie_') || id.startsWith('climb_') || id.startsWith('point_');
      // Subtle gait-coupled shear on 2D walk overlays without excessive double elastic squash
      const walkWave = isWalk ? Math.sin(t * 7.2) : 0;
      const walkBounce = isWalk ? Math.abs(Math.sin(t * 7.2)) : 0;
      const breathSy = hasCycle ? 1 : (1 + 0.012 * Math.sin(t * 2.1));
      const breathSx = hasCycle ? 1 : (1 - 0.006 * Math.sin(t * 2.1));
      let extraRot = 0;
      let extraY = 0;
      let extraSkewX = 0;
      if (isWalk) {
        // Tightened mirror-symmetric velocity-coupled shear (capped at ±0.022 to avoid limb skew distortion)
        const velLag = clamp(-this.motionPhysics.vx * 0.00008, -0.016, 0.016) * fSign;
        extraSkewX = clamp(velLag + walkWave * 0.006, -0.022, 0.022);
        extraRot = walkWave * 0.45 * fSign * Math.PI / 180;
        extraY = -walkBounce * 1.0;
      } else if (isJelly) {
        extraY = Math.sin(t * 3.4) * 5.0;
        extraRot = Math.sin(t * 2.1) * 3.2 * Math.PI / 180;
      } else if (isSit) extraRot = Math.sin(t * 2.0) * 1.1 * Math.PI / 180;
      else if (isLie) extraRot = Math.sin(t * 1.8) * (id.startsWith('lie_') ? 0.55 : 1.4) * Math.PI / 180;
      else if (isClimb) extraY = id.startsWith('climb_') ? 0 : -Math.abs(Math.sin(t * 7.0)) * 5;
      else if (isPoint) extraY = id.startsWith('point_') ? 0 : Math.sin(t * 3.0) * 2;
      const visSpan = Math.max(0.35, (cfg.bottomRatio ?? 0.95) - (cfg.topRatio ?? 0.05));
      const pScale = (targetVisH / (texH * visSpan)) * (cfg.scale ?? 1.0);
      const spriteBottomPad = (1 - (cfg.bottomRatio ?? 0.95)) * texH * pScale;
      const sitHangPx = (isSit && box.isLedgePerch) ? targetVisH * 0.34 : 0;
      const desiredY = footLineY + spriteBottomPad + sitHangPx + (cfg.offsetY ?? 0) * (box.h / 256) + extraY;
      const xfadeA = this.poseAlphas.get(id) ?? 1;
      const xfadeScale = 0.975 + 0.025 * xfadeA;
      sprite.position.set(box.cx, desiredY);
      sprite.scale.set(
        pScale * facing * box.pose.sx * breathSx * popSx * morphScale * xfadeScale,
        pScale * box.pose.sy * breathSy * popSy * morphScale * xfadeScale,
      );
      sprite.alpha = xfadeA * morphAlpha;
      // Keep dedicated sitting-fall dizzy_fall_* squarely planted on the floor (its head-orbit is baked in!)
      sprite.rotation = isDizzyFall
        ? (Math.sin(t * 0.75) * 0.55 * Math.PI / 180)
        : ((box.pose.rot * Math.PI / 180) + extraRot);
      if (sprite.skew?.set) sprite.skew.set(extraSkewX, 0);
    }

    // Sync unified-style props with per-scheme anchors, facing, and breathing bob
    const breathBob = this.motionProfile !== 'eco' ? Math.sin(t * 1.55) * 1.8 : 0;
    for (const [id, sprite] of this.propSprites.entries()) {
      if (!sprite.visible) continue;
      const cfg = this._resolvePropConfig(id);
      const px = box.cx + (cfg.anchorX ?? 0) * box.w * facing;
      const py = box.bottomY + (cfg.anchorY ?? 0) * box.h + breathBob;
      const pScale = (box.w / 512) * (cfg.scale ?? 0.55);
      sprite.position.set(px, py);
      sprite.scale.set(pScale * facing, pScale);
    }

    // Draw micro-particles (sparkle, dust, heart, z)
    if (this.particleGraphics) {
      this.particleGraphics.clear();
      for (const pt of this.particles) {
        const a = Math.max(0, 1 - pt.life / pt.maxLife);
        if (pt.type === 'dust') {
          this.particleGraphics.beginFill(0xC8D4E6, a * 0.55);
          this.particleGraphics.drawCircle(pt.x, pt.y, pt.size * (0.6 + 0.6 * (1 - a)));
          this.particleGraphics.endFill();
        } else if (pt.type === 'heart') {
          this.particleGraphics.beginFill(0xFF7597, a * 0.9);
          this.particleGraphics.drawCircle(pt.x - pt.size * 0.4, pt.y, pt.size * 0.55);
          this.particleGraphics.drawCircle(pt.x + pt.size * 0.4, pt.y, pt.size * 0.55);
          this.particleGraphics.drawPolygon([
            pt.x - pt.size * 0.9, pt.y + pt.size * 0.1,
            pt.x + pt.size * 0.9, pt.y + pt.size * 0.1,
            pt.x, pt.y + pt.size * 1.15,
          ]);
          this.particleGraphics.endFill();
        } else if (pt.type === 'z') {
          const s = pt.size * (0.65 + 0.65 * (1 - a));
          const fade = Math.sin((1 - a) * Math.PI);
          // Dreamy starry-glow Zzz: soft pale cyan outer halo + crisp white outline + periwinkle fill + star glint
          for (const [lw, col, al] of [[4.4, 0xA8DCFF, fade * 0.42], [2.8, 0xFFFFFF, fade * 0.92], [1.6, 0x6A9EFF, fade * 0.96]]) {
            this.particleGraphics.lineStyle(lw, col, al);
            this.particleGraphics.moveTo(pt.x - s, pt.y - s);
            this.particleGraphics.lineTo(pt.x + s, pt.y - s);
            this.particleGraphics.lineTo(pt.x - s, pt.y + s);
            this.particleGraphics.lineTo(pt.x + s, pt.y + s);
          }
          this.particleGraphics.lineStyle(0);
          this._drawStar4(this.particleGraphics, pt.x + s * 1.15, pt.y - s * 1.05, s * 0.38, 0xFFF4B8, fade * 0.9, t * 2.5);
        } else if (pt.type === 'bubble') {
          const r = pt.size * (0.75 + 0.45 * (1 - a));
          this.particleGraphics.beginFill(0xC8EAFF, a * 0.32);
          this.particleGraphics.lineStyle(1.3, 0xE6F6FF, a * 0.85);
          this.particleGraphics.drawCircle(pt.x, pt.y, r);
          this.particleGraphics.endFill();
          this.particleGraphics.lineStyle(0);
          this.particleGraphics.beginFill(0xFFFFFF, a * 0.9);
          this.particleGraphics.drawCircle(pt.x - r * 0.32, pt.y - r * 0.32, Math.max(1, r * 0.28));
          this.particleGraphics.endFill();
        } else if (pt.type === 'morph_ring') {
          const prog = 1 - a;
          const r = pt.size + prog * 68;
          this.particleGraphics.lineStyle(Math.max(1.2, 4.2 * a), 0xBEE8FF, a * 0.82);
          this.particleGraphics.drawCircle(pt.x, pt.y, r);
          this.particleGraphics.lineStyle(Math.max(0.8, 2.0 * a), 0xFFF3B8, a * 0.65);
          this.particleGraphics.drawCircle(pt.x, pt.y, r * 0.78);
          this.particleGraphics.lineStyle(0);
          for (let si = 0; si < 4; si++) {
            const ang = prog * 2.4 + (si * Math.PI) / 2;
            this._drawStar4(this.particleGraphics, pt.x + Math.cos(ang) * r, pt.y + Math.sin(ang) * r, 5.5 * a + 1.5, 0xFFF2AA, a * 0.92, ang);
          }
        } else if (pt.type === 'anger_puff') {
          const r = pt.size * (0.7 + 0.65 * (1 - a));
          this.particleGraphics.beginFill(0xFFF2F2, a * 0.88);
          this.particleGraphics.lineStyle(1.4, 0xFF6B7A, a * 0.85);
          this.particleGraphics.drawCircle(pt.x, pt.y, r);
          this.particleGraphics.drawCircle(pt.x + r * 0.55, pt.y + r * 0.15, r * 0.65);
          this.particleGraphics.endFill();
          this.particleGraphics.lineStyle(0);
        } else if (pt.type === 'sweat_burst') {
          const r = pt.size * (0.75 + 0.35 * a);
          this.particleGraphics.beginFill(0x88D4FF, a * 0.92);
          this.particleGraphics.lineStyle(1.1, 0xFFFFFF, a * 0.9);
          this.particleGraphics.drawCircle(pt.x, pt.y + r * 0.35, r * 0.72);
          this.particleGraphics.drawPolygon([
            pt.x - r * 0.65, pt.y + r * 0.15,
            pt.x + r * 0.65, pt.y + r * 0.15,
            pt.x, pt.y - r * 1.1,
          ]);
          this.particleGraphics.endFill();
          this.particleGraphics.lineStyle(0);
        } else if (pt.type === 'gloom_line') {
          this.particleGraphics.lineStyle(2.0, 0x4E5F82, a * 0.78);
          this.particleGraphics.moveTo(pt.x, pt.y);
          this.particleGraphics.lineTo(pt.x, pt.y + pt.size);
          this.particleGraphics.lineStyle(0);
        } else if (pt.type === 'note') {
          this._drawNote(this.particleGraphics, pt.x, pt.y, pt.size, 0xFF94C2, a * 0.94);
        } else {
          this._drawStar4(this.particleGraphics, pt.x, pt.y, pt.size * (0.65 + 0.55 * a), 0xBCE4FF, a * 0.95, t * 3);
        }
      }
    }

    // Render unified starry-anime overhead comic emote symbols for all 21 expressions (legible at any scale!)
    if (this.emoteGraphics) {
      this._renderEmoteOverlay(box, facing, targetVisH);
    }

    this.renderer.render(this.stage);
  }

  _drawStar4(g, cx, cy, r, color, alpha, rot = 0) {
    const ir = r * 0.34;
    const pts = [];
    for (let i = 0; i < 8; i++) {
      const a = rot + (i * Math.PI) / 4;
      const rad = i % 2 === 0 ? r : ir;
      pts.push(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad);
    }
    g.beginFill(color, alpha);
    g.drawPolygon(pts);
    g.endFill();
  }

  _drawHeart(g, cx, cy, s, color, alpha) {
    g.beginFill(color, alpha);
    g.drawCircle(cx - s * 0.42, cy - s * 0.15, s * 0.5);
    g.drawCircle(cx + s * 0.42, cy - s * 0.15, s * 0.5);
    g.drawPolygon([
      cx - s * 0.88, cy + s * 0.02,
      cx + s * 0.88, cy + s * 0.02,
      cx, cy + s * 1.05,
    ]);
    g.endFill();
  }

  _drawDrop(g, cx, cy, s, color, alpha) {
    g.beginFill(color, alpha);
    g.drawCircle(cx, cy + s * 0.35, s * 0.56);
    g.drawPolygon([cx, cy - s * 0.9, cx - s * 0.54, cy + s * 0.25, cx + s * 0.54, cy + s * 0.25]);
    g.endFill();
    g.beginFill(0xFFFFFF, alpha * 0.65);
    g.drawCircle(cx - s * 0.16, cy + s * 0.24, s * 0.16);
    g.endFill();
  }

  _drawNote(g, cx, cy, s, color, alpha) {
    g.beginFill(color, alpha);
    g.drawEllipse(cx - s * 0.25, cy + s * 0.45, s * 0.38, s * 0.27);
    g.endFill();
    g.lineStyle(Math.max(2, s * 0.22), color, alpha);
    g.moveTo(cx + s * 0.08, cy + s * 0.4);
    g.lineTo(cx + s * 0.08, cy - s * 0.72);
    g.lineTo(cx + s * 0.62, cy - s * 0.45);
    g.lineStyle(0);
  }

  _getEmoteBadgeTexture(key, text, fgColor = '#4F84E8', pillBg = 'rgba(246, 251, 255, 0.92)', pillBorder = 'rgba(130, 178, 255, 0.85)') {
    if (this._emoteBadgeCache.has(key)) return this._emoteBadgeCache.get(key);
    const doc = this.canvas?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof this.runtime?.Texture?.from !== 'function') return null;
    try {
      const c = doc.createElement('canvas');
      const dpr = 2;
      const ctx = c.getContext?.('2d');
      if (!ctx) return null;
      const font = '700 15px "PingFang SC", "Hiragino Sans GB", "SF Pro Rounded", system-ui, sans-serif';
      ctx.font = font;
      const tw = Math.ceil(ctx.measureText(text).width);
      const w = Math.max(46, tw + 22);
      const h = 30;
      c.width = w * dpr;
      c.height = h * dpr;
      ctx.scale(dpr, dpr);
      // Soft starry-jellyfish pill badge with pastel glow
      const r = h * 0.46;
      ctx.save();
      ctx.shadowColor = 'rgba(92, 146, 245, 0.28)';
      ctx.shadowBlur = 5;
      ctx.beginPath();
      ctx.moveTo(r, 2);
      ctx.lineTo(w - r, 2);
      ctx.quadraticCurveTo(w - 2, 2, w - 2, r);
      ctx.lineTo(w - 2, h - r);
      ctx.quadraticCurveTo(w - 2, h - 2, w - r, h - 2);
      ctx.lineTo(r, h - 2);
      ctx.quadraticCurveTo(2, h - 2, 2, h - r);
      ctx.lineTo(2, r);
      ctx.quadraticCurveTo(2, 2, r, 2);
      ctx.closePath();
      ctx.fillStyle = pillBg;
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = pillBorder;
      ctx.stroke();
      ctx.restore();
      ctx.font = font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = '#FFFFFF';
      ctx.strokeText(text, w / 2, h / 2 + 0.5);
      ctx.fillStyle = fgColor;
      ctx.fillText(text, w / 2, h / 2 + 0.5);
      const tex = this.runtime.Texture.from(c);
      this._emoteBadgeCache.set(key, { tex, w, h });
      return { tex, w, h };
    } catch {
      return null;
    }
  }

  _showEmoteBadge(key, text, x, y, scaleFactor, fgColor, pillBg, pillBorder, rot = 0) {
    if (!this.emoteTextSprite) return;
    const item = this._getEmoteBadgeTexture(key, text, fgColor, pillBg, pillBorder);
    if (!item?.tex) {
      this.emoteTextSprite.visible = false;
      return;
    }
    this.emoteTextSprite.texture = item.tex;
    this.emoteTextSprite.visible = true;
    this.emoteTextSprite.position.set(x, y);
    const sc = clamp(scaleFactor, 0.65, 1.2) * 0.5; // 2x DPR canvas
    this.emoteTextSprite.scale.set(sc, sc);
    this.emoteTextSprite.rotation = rot;
  }

  _drawVectorMiniJelly(g, cx, cy, r, alpha, phase = 0) {
    // Clean Star-Moon mini jellyfish vector fallback when mini_jelly.png is unavailable
    const pulse = 1 + 0.08 * Math.sin(phase);
    const rx = r * 0.72 / pulse;
    const ry = r * 0.52 * pulse;
    g.beginFill(0xD8F0FF, alpha * 0.9);
    g.lineStyle(Math.max(1.2, r * 0.08), 0x6A9CE8, alpha * 0.95);
    g.drawEllipse(cx, cy - r * 0.14, rx, ry);
    g.endFill();
    g.beginFill(0xFFFFFF, alpha * 0.75);
    g.lineStyle(0);
    g.drawCircle(cx - rx * 0.32, cy - r * 0.24, r * 0.14);
    g.endFill();
    g.lineStyle(Math.max(1.2, r * 0.09), 0x7EB4FF, alpha * 0.88);
    for (const dx of [-0.36, 0, 0.36]) {
      const sway = Math.sin(phase + dx * 4) * r * 0.18;
      g.moveTo(cx + dx * rx, cy + r * 0.18);
      g.lineTo(cx + dx * rx + sway, cy + r * 0.78);
    }
    g.lineStyle(0);
  }

  _hideMiniJellySprites() {
    for (const sp of this.orbitJellyBack) sp.visible = false;
    for (const sp of this.orbitJellyFront) sp.visible = false;
    if (this.thinkCharmSprite) this.thinkCharmSprite.visible = false;
  }

  _renderEmoteOverlay(box, facing, targetVisH) {
    const g = this.emoteGraphics;
    g.clear();
    g.alpha = 1;
    if (this.emoteTextSprite) {
      this.emoteTextSprite.visible = false;
      this.emoteTextSprite.alpha = 1;
    }
    this._hideMiniJellySprites();
    if (this.motionProfile === 'eco' || this.throttled) return;
    const isDizzyPose = !!(this.activePose && this.activePose.startsWith('dizzy_fall_'));
    const activeRaw = isDizzyPose
      ? 'dizzy'
      : (this.emoteOverlay || (this.expressionName && this.expressionName !== 'neutral' ? this.expressionName.toLowerCase() : null));
    const isFadingOut = !activeRaw && !!this._fadingOutEmote;
    const raw = activeRaw || this._fadingOutEmote;
    if (!raw) return;

    const t = this.clock;
    const et = this.emoteClock;
    // v4.0 Phase 5: Pop-in (0.16s: 0 -> 1.12 -> 1.0) & Fade-out (0.22s)
    let bounce = 1;
    if (isFadingOut) {
      const fadeAlpha = clamp(1 - this._emoteFadeOutClock / 0.22, 0, 1);
      g.alpha = fadeAlpha;
      if (this.emoteTextSprite) this.emoteTextSprite.alpha = fadeAlpha;
      bounce = 0.92 + 0.08 * fadeAlpha;
    } else if (et < 0.16) {
      const u = clamp(et / 0.16, 0, 1);
      bounce = u < 0.68 ? lerp(0.05, 1.12, u / 0.68) : lerp(1.12, 1.0, (u - 0.68) / 0.32);
    }
    const s = clamp(targetVisH * 0.064, 10, 24) * bounce;
    const badgeScale = clamp(targetVisH / 260, 0.72, 1.15) * bounce;
    const fDir = facing < 0 ? -1 : 1;
    const headY = (typeof box.headTopY === 'number' ? box.headTopY : box.bottomY - targetVisH);
    const ox = box.cx + fDir * Math.min(targetVisH * 0.19, 46);
    const oy = Math.max(20, headY + targetVisH * 0.05);

    if (raw === 'thinking' || raw === 'think') {
      // Compact clockwise starry loading ring + dangling Star-Moon mini-jellyfish charm ("小挂件") + cute kaomoji!
      const cx = box.cx + Math.min(targetVisH * 0.16, 36);
      const cy = Math.max(18, headY + targetVisH * 0.02);
      const r = s * 0.44;
      const startA = t * 4.4;
      const span = Math.PI * 1.42;
      const segs = 14;
      g.lineStyle(Math.max(1.6, s * 0.13), 0xDCEAFF, 0.34);
      g.drawCircle(cx, cy, r);
      for (let i = 0; i < segs; i++) {
        const u0 = i / segs;
        const u1 = (i + 1) / segs;
        const a0 = startA + u0 * span;
        const a1 = startA + u1 * span;
        g.lineStyle(Math.max(1.8, s * (0.09 + 0.11 * u1)), u1 > 0.72 ? 0xA8D8FF : 0x5B8CFF, 0.25 + 0.75 * u1);
        g.moveTo(cx + Math.cos(a0) * r, cy + Math.sin(a0) * r);
        g.lineTo(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r);
      }
      g.lineStyle(0);
      const tipA = startA + span;
      this._drawStar4(g, cx + Math.cos(tipA) * r, cy + Math.sin(tipA) * r, s * 0.24, 0xFFF4B8, 0.96, t * 3);

      // Dangling Star-Moon mini-jellyfish charm floating on opposite side of head
      const charmX = box.cx - Math.min(targetVisH * 0.22, 50) + Math.sin(t * 2.1) * 3.5;
      const charmY = Math.max(26, headY + targetVisH * 0.08) + Math.sin(t * 2.8) * 4.5;
      // Subtle starry dotted tether string above charm
      for (let di = 0; di < 3; di++) {
        g.beginFill(0xC6E4FF, 0.72 - di * 0.16);
        g.drawCircle(charmX + Math.sin(t * 2.1) * (2 - di) * 0.6, charmY - s * (0.78 + di * 0.28), Math.max(1.2, s * 0.08));
        g.endFill();
      }
      this._drawStar4(g, charmX, charmY - s * 1.48, s * 0.24, 0xFFE68A, 0.92, t * 1.8);
      if (this.thinkCharmSprite && this.miniJellyTex) {
        const cScale = clamp((targetVisH * 0.072) / 160, 0.08, 0.20);
        this.thinkCharmSprite.visible = true;
        this.thinkCharmSprite.position.set(charmX, charmY);
        this.thinkCharmSprite.scale.set(cScale * (1 + 0.05 * Math.sin(t * 4)), cScale * (1 - 0.05 * Math.sin(t * 4)));
        this.thinkCharmSprite.rotation = Math.sin(t * 2.1) * 0.14;
        this.thinkCharmSprite.alpha = 0.96;
      } else {
        this._drawVectorMiniJelly(g, charmX, charmY, s * 0.36, 0.95, t * 3.8);
      }

      // Unified starry-anime kaomoji badge for thinking
      this._showEmoteBadge(
        'think_kao',
        '(・_・?)',
        box.cx + Math.min(targetVisH * 0.24, 58),
        Math.max(22, headY + targetVisH * 0.15) + Math.sin(t * 2.6) * 2.0,
        badgeScale * 0.92,
        '#4C7CE0',
        'rgba(243, 249, 255, 0.93)',
        'rgba(128, 178, 255, 0.88)',
      );
      return;
    }

    if (raw === 'confused' || raw === 'question') {
      // Spring-popping glowing question mark (？) tucked beside tilted head
      const cx = box.cx + Math.min(targetVisH * 0.17, 40);
      const cy = Math.max(20, headY + targetVisH * 0.02) + Math.sin(t * 4.2) * 2.5;
      const sway = Math.sin(t * 3.6) * 0.12;
      const r = s * 0.38;
      for (const [lw, col, alp] of [[Math.max(4.4, s * 0.32), 0xFFFFFF, 0.88], [Math.max(2.4, s * 0.18), 0x4E8BFF, 0.98]]) {
        g.lineStyle(lw, col, alp);
        const pts = [];
        for (let i = 0; i <= 14; i++) {
          const a = -Math.PI * 0.95 + (i / 14) * Math.PI * 1.48;
          const lx = Math.cos(a) * r;
          const ly = Math.sin(a) * r - s * 0.22;
          pts.push([cx + lx * Math.cos(sway) - ly * Math.sin(sway), cy + lx * Math.sin(sway) + ly * Math.cos(sway)]);
        }
        g.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
        g.lineTo(cx, cy + s * 0.32);
      }
      g.lineStyle(0);
      g.beginFill(0xFFFFFF, 0.92);
      g.drawCircle(cx, cy + s * 0.62, s * 0.19);
      g.endFill();
      g.beginFill(0x4E8BFF, 0.98);
      g.drawCircle(cx, cy + s * 0.62, s * 0.13);
      g.endFill();
      return;
    }

    if (raw === 'phone') {
      // Soft icy-blue Star-Moon phone screen ambient glow + drifting mini-symbols (star / note / pastel heart)
      const isSitPhone = !!(this.activePose && this.activePose.startsWith('phone_sit_'));
      const glowX = box.cx + fDir * targetVisH * (isSitPhone ? 0.03 : 0.14);
      const glowY = box.bottomY - targetVisH * (isSitPhone ? 0.44 : 0.62);
      const pulse = 0.68 + 0.32 * Math.sin(t * 3.1);
      g.beginFill(0xBCE6FF, 0.15 * pulse);
      g.drawCircle(glowX, glowY, s * 1.15);
      g.endFill();
      g.beginFill(0xE8F7FF, 0.22 * pulse);
      g.drawCircle(glowX, glowY, s * 0.58);
      g.endFill();
      for (let i = 0; i < 2; i++) {
        const cyc = (t * 0.42 + i * 0.5) % 1;
        const fade = Math.sin(cyc * Math.PI);
        const fx = glowX + fDir * s * (0.25 + i * 0.35) + Math.sin(t * 2.8 + i * 3.1) * s * 0.22;
        const fy = glowY - s * 0.55 - cyc * s * 1.65;
        if (i === 0) {
          this._drawStar4(g, fx, fy, s * 0.28, 0xFFF2AA, fade * 0.88, t * 2.4);
        } else {
          this._drawNote(g, fx, fy, s * 0.34, 0x86BAFF, fade * 0.86);
        }
      }
      return;
    }

    if (raw === 'dizzy') {
      // Compact 3D perspective orbiting Star-Moon Mini-Jellyfish ring (delicate half-size!) centered cleanly over Xi's actual head
      const isSitDizzy = !!(this.activePose && this.activePose.startsWith('dizzy_fall_'));
      const headXOff = isSitDizzy ? (-fDir * targetVisH * 0.14) : 0;
      const footY = typeof box.visBottomY === 'number' ? box.visBottomY : box.bottomY;
      const sitScale = isSitDizzy ? (this.poseConfigs[this.activePose]?.scale ?? 0.66) : 1.0;
      const dizzyHeadY = isSitDizzy ? (footY - targetVisH * sitScale + targetVisH * 0.04) : (headY - s * 0.06);
      const cx = box.cx + headXOff;
      const cy = Math.max(18, dizzyHeadY);
      const rx = s * 1.18;
      const ry = s * 0.30;
      // Soft glowing stardust orbit halo
      g.lineStyle(Math.max(1.2, s * 0.07), 0xBCE4FF, 0.42);
      g.drawEllipse(cx, cy, rx, ry);
      g.lineStyle(0);
      const count = 4;
      const baseScale = clamp((targetVisH * 0.068) / 160, 0.075, 0.19);
      for (let i = 0; i < count; i++) {
        const a = t * 1.25 + (i * Math.PI * 2) / count;
        const jx = cx + Math.cos(a) * rx;
        const jy = cy + Math.sin(a) * ry + Math.sin(t * 1.8 + i * 1.7) * 1.6;
        const inFront = Math.sin(a) >= 0;
        const depth = 0.68 + 0.36 * (0.5 + 0.5 * Math.sin(a));
        const alpha = inFront ? 0.98 : 0.68;
        const pulse = 1 + 0.06 * Math.sin(t * 2.2 + i * 1.6);
        if (this.miniJellyTex && this.orbitJellyFront[i] && this.orbitJellyBack[i]) {
          const sp = inFront ? this.orbitJellyFront[i] : this.orbitJellyBack[i];
          sp.visible = true;
          sp.position.set(jx, jy);
          sp.scale.set((baseScale * depth) / pulse, baseScale * depth * pulse);
          sp.rotation = Math.cos(a) * 0.22;
          sp.alpha = alpha;
        } else {
          this._drawVectorMiniJelly(g, jx, jy, s * 0.32 * depth, alpha, t * 6.5 + i * 1.6);
        }
        // Subtle trailing starlight sparkle behind each orbiting mini-jellyfish
        const ta = a - 0.32;
        this._drawStar4(g, cx + Math.cos(ta) * rx, cy + Math.sin(ta) * ry, s * 0.16 * depth, i % 2 === 0 ? 0xFFF2AA : 0xB8E4FF, alpha * 0.85, t * 3 + i);
      }
      return;
    }

    if (raw === 'sigh') {
      // v4.0 Phase 5: Soft translucent white-blue breath puff drifting gently out
      const u = (et * 0.72) % 1;
      const alpha = Math.sin(u * Math.PI) * 0.82;
      const px = ox + fDir * (s * 0.25 + u * s * 1.15);
      const py = oy + s * 0.62 - u * s * 0.32;
      const r = s * (0.28 + 0.32 * u);
      g.beginFill(0xE8F4FF, alpha);
      g.drawCircle(px, py, r);
      g.drawCircle(px - fDir * r * 0.58, py + r * 0.22, r * 0.72);
      g.drawCircle(px + fDir * r * 0.52, py - r * 0.18, r * 0.65);
      g.endFill();
      g.lineStyle(Math.max(1.2, s * 0.07), 0xB8D8F8, alpha * 0.75);
      g.moveTo(px - fDir * r * 1.2, py + r * 0.32);
      g.lineTo(px - fDir * r * 0.65, py + r * 0.16);
      g.lineStyle(0);
      return;
    }

    if (raw === 'wink' || raw === 'blink_l') {
      const pulse = 0.82 + 0.28 * Math.sin(t * 7);
      this._drawStar4(g, ox, oy + s * 0.25, s * 0.62 * pulse, 0xFFE066, 0.96, t * 2.2);
      this._drawStar4(g, ox + fDir * s * 0.55, oy - s * 0.22, s * 0.32 * pulse, 0xB8E2FF, 0.92, -t * 3);
      return;
    }

    if (raw === 'love' || raw === 'heart') {
      const b1 = Math.sin(t * 5.2) * 3.5;
      const b2 = Math.sin(t * 5.2 + 1.4) * 3.5;
      this._drawHeart(g, ox, oy + b1, s * 0.54, 0xFF6B9D, 0.95);
      this._drawHeart(g, ox + fDir * s * 0.72, oy - s * 0.48 + b2, s * 0.36, 0xFFA3C4, 0.9);
      return;
    }

    if (raw === 'happy' || raw === 'smile' || raw === 'joy' || raw === 'excited') {
      const p1 = 0.8 + 0.25 * Math.sin(t * 6.5);
      const p2 = 0.8 + 0.25 * Math.sin(t * 6.5 + 1.8);
      this._drawStar4(g, ox, oy - Math.abs(Math.sin(t * 4)) * 4, s * 0.54 * p1, 0xFFD95A, 0.95, t * 1.8);
      this._drawStar4(g, ox - fDir * s * 0.75, oy - s * 0.55, s * 0.36 * p2, 0x9AD2FF, 0.92, -t * 2.4);
      if (raw === 'excited') {
        this._drawNote(g, ox + fDir * s * 0.55, oy - s * 0.35 + Math.sin(t * 6) * 3.5, s * 0.55, 0xFF8FB8, 0.95);
      }
      return;
    }

    if (raw === 'angry' || raw === 'mad') {
      const pulse = 0.9 + 0.16 * Math.sin(t * 10);
      const r = s * 0.46 * pulse;
      const cx = box.cx + fDir * Math.min(targetVisH * 0.15, 34);
      const cy = Math.max(20, headY + targetVisH * 0.08);
      g.lineStyle(Math.max(2.5, s * 0.18), 0xFF4769, 0.96);
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        g.moveTo(cx + sx * r * 0.22, cy + sy * r * 0.85);
        g.lineTo(cx + sx * r * 0.22, cy + sy * r * 0.22);
        g.lineTo(cx + sx * r * 0.85, cy + sy * r * 0.22);
      }
      g.lineStyle(0);
      return;
    }

    if (raw === 'surprised' || raw === 'shock') {
      const bob = Math.sin(t * 8) * 2.2;
      for (const idx of [0, 1]) {
        const cx = ox + idx * fDir * s * 0.44;
        const cy = oy - s * 0.25 + bob;
        g.lineStyle(Math.max(4, s * 0.26), 0xFFFFFF, 0.88);
        g.moveTo(cx, cy - s * 0.46); g.lineTo(cx, cy + s * 0.24);
        g.lineStyle(Math.max(2.2, s * 0.16), 0xFF8C42, 0.98);
        g.moveTo(cx, cy - s * 0.46); g.lineTo(cx, cy + s * 0.24);
        g.lineStyle(0);
        g.beginFill(0xFF8C42, 0.98);
        g.drawCircle(cx, cy + s * 0.52, s * 0.15);
        g.endFill();
      }
      return;
    }

    if (raw === 'sad' || raw === 'sorrow') {
      // Misty blue-gray raincloud with SLANTED THIN RAIN STREAKS (visually distinct from sweat drops!) + gentle kaomoji
      const cx = box.cx + fDir * s * 0.55;
      const cy = Math.max(20, headY - s * 0.15);
      g.beginFill(0x8FA9CC, 0.82);
      g.drawCircle(cx - s * 0.36, cy, s * 0.30);
      g.drawCircle(cx, cy - s * 0.12, s * 0.38);
      g.drawCircle(cx + s * 0.38, cy, s * 0.28);
      g.endFill();
      for (let i = 0; i < 4; i++) {
        const u = (t * 1.6 + i * 0.26) % 1;
        const rx = cx + (i - 1.5) * s * 0.28 - u * s * 0.16;
        const ry = cy + s * 0.24 + u * s * 0.85;
        g.lineStyle(Math.max(1.3, s * 0.08), 0x7EB8F0, (1 - u) * 0.88);
        g.moveTo(rx, ry);
        g.lineTo(rx - s * 0.08, ry + s * 0.26);
      }
      g.lineStyle(0);
      this._showEmoteBadge('sad', '(｡•́︿•̀｡)', box.cx + fDir * Math.min(targetVisH * 0.22, 52), oy + s * 0.15 + Math.sin(t * 2.5) * 1.5, badgeScale, '#5A7DB8', 'rgba(240, 246, 255, 0.92)', 'rgba(138, 170, 218, 0.85)');
      return;
    }

    if (raw === 'cry') {
      // Twin parabolic crystal teardrops springing from BOTH cheeks (totally distinct from forehead sweat drop!) + (T_T)
      const cheekY = headY + targetVisH * 0.20;
      const cheekSpan = Math.min(targetVisH * 0.085, 22);
      for (const side of [-1, 1]) {
        for (let i = 0; i < 2; i++) {
          const u = (t * 2.0 + i * 0.5 + (side > 0 ? 0.22 : 0)) % 1;
          const tx = box.cx + side * (cheekSpan + u * s * 1.35);
          const ty = cheekY - Math.sin(u * Math.PI) * s * 0.55 + u * u * s * 0.85;
          const a = Math.sin(u * Math.PI) * 0.95;
          g.beginFill(0x78D0FF, a);
          g.drawEllipse(tx, ty, s * 0.20, s * 0.14);
          g.endFill();
          g.beginFill(0xFFFFFF, a * 0.8);
          g.drawCircle(tx - side * s * 0.05, ty - s * 0.03, s * 0.06);
          g.endFill();
        }
      }
      this._showEmoteBadge('cry', '(T_T)', box.cx + fDir * Math.min(targetVisH * 0.22, 52), oy + Math.sin(t * 8) * 1.8, badgeScale, '#4A96EE', 'rgba(238, 249, 255, 0.94)', 'rgba(116, 194, 255, 0.9)');
      return;
    }

    if (raw === 'flustered') {
      // Half-size crisp sweat drop hugging her temple/forehead closely + tiny subtle !
      const fall = (t * 0.95) % 1;
      const jitter = Math.sin(t * 22) * 1.2;
      const sx = box.cx + fDir * Math.min(targetVisH * 0.13, 30) + jitter;
      const sy = headY + targetVisH * 0.11 + fall * s * 0.22;
      this._drawDrop(g, sx, sy, s * 0.30, 0x73C2FF, 0.94);
      const ex = sx + fDir * s * 0.42;
      const ey = sy - s * 0.22;
      g.lineStyle(Math.max(1.8, s * 0.11), 0xFF7B9C, 0.9);
      g.moveTo(ex, ey - s * 0.28);
      g.lineTo(ex, ey + s * 0.06);
      g.lineStyle(0);
      g.beginFill(0xFF7B9C, 0.9);
      g.drawCircle(ex, ey + s * 0.22, s * 0.08);
      g.endFill();
      return;
    }

    if (raw === 'worried') {
      // Distinct gentle worry kaomoji + tiny soft forehead drop (clearly calmer than scared!)
      const sx = box.cx + fDir * Math.min(targetVisH * 0.13, 30);
      const sy = headY + targetVisH * 0.12 + ((t * 0.7) % 1) * s * 0.18;
      this._drawDrop(g, sx, sy, s * 0.24, 0x8EC8FF, 0.85);
      this._showEmoteBadge('worried', '(´･_･`)', box.cx + fDir * Math.min(targetVisH * 0.23, 54), oy + Math.sin(t * 2.6) * 1.6, badgeScale, '#5A7EC8', 'rgba(244, 248, 255, 0.92)', 'rgba(148, 178, 235, 0.85)');
      return;
    }

    if (raw === 'scared') {
      // Distinct trembling jagged shock lines + Σ(°△°|||) kaomoji badge
      const jit = Math.sin(t * 32) * 1.8;
      const lx = box.cx - Math.min(targetVisH * 0.15, 36) + jit;
      const rx = box.cx + Math.min(targetVisH * 0.15, 36) - jit;
      const zy = headY + targetVisH * 0.14;
      g.lineStyle(Math.max(1.8, s * 0.11), 0x7A8BFF, 0.88);
      for (const [bx, dir] of [[lx, -1], [rx, 1]]) {
        g.moveTo(bx, zy - s * 0.42);
        g.lineTo(bx + dir * s * 0.18, zy - s * 0.14);
        g.lineTo(bx, zy + s * 0.14);
        g.lineTo(bx + dir * s * 0.18, zy + s * 0.42);
      }
      g.lineStyle(0);
      this._showEmoteBadge('scared', 'Σ(°△°|||)', box.cx + fDir * Math.min(targetVisH * 0.24, 58) + jit, oy - s * 0.05, badgeScale, '#6B66D6', 'rgba(244, 243, 255, 0.94)', 'rgba(138, 134, 232, 0.9)');
      return;
    }

    if (raw === 'shy') {
      this._drawHeart(g, ox, oy + Math.sin(t * 4) * 3, s * 0.40, 0xFF9EB5, 0.88);
      this._drawStar4(g, ox - fDir * s * 0.58, oy - s * 0.30, s * 0.30, 0xFFD6E5, 0.9, t * 2);
      return;
    }

    if (raw === 'sleepy' || raw === 'drowsy' || raw === 'sleep') {
      const isCurledSleep = !!(this.activePose && this.activePose.startsWith('sleep_'));
      if (isCurledSleep || raw === 'sleep') {
        // Multi-layered dreamy Star-Moon glowing Zzz stream anchored directly above Xi's curled sleeping head!
        const footY = typeof box.visBottomY === 'number' ? box.visBottomY : box.bottomY;
        const baseX = isCurledSleep ? (box.cx + fDir * targetVisH * 0.22) : ox;
        const baseY = isCurledSleep ? Math.max(28, footY - targetVisH * 0.36) : oy;
        for (let i = 0; i < 3; i++) {
          const u = (t * 0.46 + i * 0.333) % 1;
          const driftX = Math.sin(u * Math.PI * 2 + i) * s * 0.24;
          const zx = baseX + fDir * u * s * 0.95 + driftX;
          const zy = baseY - u * s * 1.95;
          const zs = s * (0.26 + 0.30 * u);
          const a = Math.sin(u * Math.PI) * 0.96;
          for (const [lw, col, al] of [
            [Math.max(4.4, zs * 0.56), 0xB8E4FF, a * 0.44],
            [Math.max(3.0, zs * 0.38), 0xFFFFFF, a * 0.95],
            [Math.max(1.8, zs * 0.22), 0x5E94F5, a * 0.98],
          ]) {
            g.lineStyle(lw, col, al);
            g.moveTo(zx - zs, zy - zs);
            g.lineTo(zx + zs, zy - zs);
            g.lineTo(zx - zs, zy + zs);
            g.lineTo(zx + zs, zy + zs);
          }
          g.lineStyle(0);
          this._drawStar4(g, zx + zs * 1.25, zy - zs * 0.95, zs * 0.42, i % 2 === 0 ? 0xFFF3B2 : 0xC8ECFF, a * 0.9, t * 2.2 + i);
        }
      } else {
        // Standalone '困倦' facial expression: gentle drowsy kaomoji badge (distinct from the curled sleeping pose!)
        this._showEmoteBadge(
          'sleepy_kao',
          '(-_-)…',
          box.cx + fDir * Math.min(targetVisH * 0.22, 52),
          oy + Math.sin(t * 2.2) * 2.0,
          badgeScale * 0.92,
          '#6488D8',
          'rgba(242, 247, 255, 0.93)',
          'rgba(146, 182, 245, 0.88)',
        );
      }
      return;
    }

    if (raw === 'pout') {
      // Unified cute pout kaomoji badge replacing ambiguous orange dots
      this._showEmoteBadge('pout', '(｀ε´)', box.cx + fDir * Math.min(targetVisH * 0.21, 50), oy + Math.sin(t * 6.5) * 2.2, badgeScale, '#E8688C', 'rgba(255, 245, 249, 0.94)', 'rgba(255, 152, 182, 0.9)', Math.sin(t * 6.5) * 0.06);
      return;
    }

    if (raw === 'tongue') {
      // Playful starry-outlined comic text "略略略~" + bouncy music note
      const bob = Math.sin(t * 6.2) * 2.6;
      this._showEmoteBadge('tongue', '略略略~', box.cx + fDir * Math.min(targetVisH * 0.22, 52), oy + bob, badgeScale, '#EC6590', 'rgba(255, 247, 251, 0.94)', 'rgba(255, 160, 192, 0.9)', Math.sin(t * 5.2) * 0.07);
      this._drawStar4(g, ox - fDir * s * 0.55, oy - s * 0.45, s * 0.28, 0xFFE066, 0.92, t * 3);
      return;
    }

    if (raw === 'determined') {
      // Crisp starry spark flare + energetic "✧ 冲鸭!" badge
      const p = 0.85 + 0.22 * Math.sin(t * 7);
      this._drawStar4(g, box.cx + fDir * Math.min(targetVisH * 0.14, 34), oy - s * 0.25, s * 0.52 * p, 0x5EA8FF, 0.96, 0);
      this._drawStar4(g, box.cx + fDir * Math.min(targetVisH * 0.14, 34), oy - s * 0.25, s * 0.28 * p, 0xFFFFFF, 0.98, Math.PI / 4);
      this._showEmoteBadge('determined', '✧ 冲鸭!', box.cx + fDir * Math.min(targetVisH * 0.25, 62), oy + s * 0.35 + Math.sin(t * 7) * 1.8, badgeScale, '#3D78E8', 'rgba(240, 248, 255, 0.94)', 'rgba(104, 168, 255, 0.92)');
      return;
    }

    if (raw === 'smug' || raw === 'music') {
      const p = 0.85 + 0.22 * Math.sin(t * 6);
      if (raw === 'music') {
        this._drawNote(g, ox, oy + Math.sin(t * 5) * 4, s * 0.62, 0xFF8FB8, 0.95);
        this._drawNote(g, ox + fDir * s * 0.72, oy - s * 0.45 + Math.sin(t * 5 + 1.5) * 4, s * 0.46, 0x7AB8FF, 0.92);
      } else {
        this._drawStar4(g, ox, oy, s * 0.58 * p, 0xFFE17D, 0.95, t * 1.5);
      }
      return;
    }

    // Phase 6: 9 native Pixi vector overhead comic VFX (zero external textures)
    if (raw === 'deadpan') {
      const baseX = box.cx - fDir * Math.min(targetVisH * 0.14, 34);
      const drop = (t * 6) % 5;
      for (let i = 0; i < 4; i++) {
        const lx = baseX + (i - 1.5) * s * 0.28;
        const ly = oy - s * 0.35 + drop * 0.5;
        g.lineStyle(Math.max(1.6, s * 0.11), 0x4E6184, 0.78 - i * 0.08);
        g.moveTo(lx, ly);
        g.lineTo(lx, ly + s * (0.72 + (i % 2) * 0.22));
      }
      g.lineStyle(0);
      this._showEmoteBadge('deadpan', '(￣_￣)', box.cx + fDir * Math.min(targetVisH * 0.22, 54), oy + Math.sin(t * 2.2) * 1.2, badgeScale, '#5A6782', 'rgba(241, 244, 250, 0.94)', 'rgba(141, 153, 174, 0.88)');
      return;
    }

    if (raw === 'disgust') {
      const cx = ox;
      const cy = oy - s * 0.15;
      const arm = s * 0.34;
      g.lineStyle(Math.max(2.2, s * 0.15), 0xB56576, 0.92);
      g.moveTo(cx - arm, cy - arm * 0.7);
      g.lineTo(cx + arm, cy + arm * 0.7);
      g.moveTo(cx + arm, cy - arm * 0.7);
      g.lineTo(cx - arm, cy + arm * 0.7);
      g.lineStyle(0);
      this._showEmoteBadge('disgust', '(¬_¬)', box.cx + fDir * Math.min(targetVisH * 0.22, 54), oy + s * 0.35 + Math.sin(t * 4) * 1.4, badgeScale, '#9E4B5E', 'rgba(255, 244, 247, 0.94)', 'rgba(181, 101, 118, 0.9)');
      return;
    }

    if (raw === 'furious') {
      const pulse = 0.88 + 0.18 * Math.sin(t * 16);
      const drawVein = (vx, vy, vr) => {
        g.lineStyle(Math.max(2.2, vr * 0.26), 0xE63946, 0.96);
        for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
          g.moveTo(vx + sx * vr * 0.18, vy + sy * vr * 0.72);
          g.lineTo(vx + sx * vr * 0.18, vy + sy * vr * 0.18);
          g.lineTo(vx + sx * vr * 0.72, vy + sy * vr * 0.18);
        }
        g.lineStyle(0);
      };
      drawVein(ox, oy - s * 0.1, s * 0.56 * pulse);
      drawVein(box.cx - fDir * Math.min(targetVisH * 0.2, 48), oy + s * 0.05, s * 0.42 * (1.85 - pulse));
      // Pulsing steam puffs on both sides of head
      for (const side of [-1, 1]) {
        const puffPhase = (t * 2.2 + (side > 0 ? 0 : 0.5)) % 1;
        const px = box.cx + side * (Math.min(targetVisH * 0.24, 56) + puffPhase * s * 0.7);
        const py = oy + s * 0.25 - puffPhase * s * 0.6;
        const pr = s * (0.26 + puffPhase * 0.22);
        g.beginFill(0xFFF4F4, (1 - puffPhase) * 0.9);
        g.lineStyle(1.4, 0xE63946, (1 - puffPhase) * 0.85);
        g.drawCircle(px, py, pr);
        g.endFill();
        g.lineStyle(0);
      }
      return;
    }

    if (raw === 'speechless') {
      const prog = (t * 0.45) % 1;
      const crowX = box.cx - Math.min(targetVisH * 0.28, 66) + prog * Math.min(targetVisH * 0.56, 132);
      const crowY = oy - s * 0.35 + Math.sin(t * 7) * 2.4;
      const wing = Math.sin(t * 14) * s * 0.22;
      // Minimalist vector crow silhouette
      g.beginFill(0x3D4659, 0.92);
      g.drawEllipse(crowX, crowY, s * 0.34, s * 0.18);
      g.drawCircle(crowX + s * 0.28, crowY - s * 0.08, s * 0.14);
      g.drawPolygon([crowX + s * 0.38, crowY - s * 0.12, crowX + s * 0.56, crowY - s * 0.06, crowX + s * 0.38, crowY - s * 0.01]);
      g.endFill();
      g.lineStyle(Math.max(1.8, s * 0.12), 0x3D4659, 0.92);
      g.moveTo(crowX - s * 0.05, crowY - s * 0.06);
      g.lineTo(crowX - s * 0.32, crowY - s * 0.28 + wing);
      g.lineStyle(0);
      // Trailing dots
      for (let i = 1; i <= 4; i++) {
        const dx = crowX - i * s * 0.42;
        const da = Math.max(0.15, 0.85 - i * 0.16);
        g.beginFill(0x6D788D, da);
        g.drawCircle(dx, crowY + s * 0.04, Math.max(1.4, s * 0.08));
        g.endFill();
      }
      return;
    }

    if (raw === 'bored') {
      for (let i = 0; i < 3; i++) {
        const bp = (t * 0.55 + i * 0.33) % 1;
        const bx = box.cx - fDir * Math.min(targetVisH * 0.16, 38) + Math.sin(t * 2 + i) * 3;
        const by = oy + s * 0.45 - bp * s * 1.4;
        const br = s * (0.14 + i * 0.06);
        g.lineStyle(1.4, 0x9A8C98, (1 - bp) * 0.82);
        g.drawCircle(bx, by, br);
      }
      g.lineStyle(0);
      this._showEmoteBadge('bored', '(-_-)', box.cx + fDir * Math.min(targetVisH * 0.21, 50), oy + Math.sin(t * 1.8) * 1.8, badgeScale * 0.95, '#7A6E7A', 'rgba(247, 245, 249, 0.93)', 'rgba(154, 140, 152, 0.85)');
      return;
    }

    if (raw === 'tease') {
      const p = 0.86 + 0.2 * Math.sin(t * 7.5);
      this._drawStar4(g, ox - fDir * s * 0.4, oy - s * 0.35, s * 0.44 * p, 0xF77F00, 0.94, t * 2.2);
      this._drawStar4(g, ox - fDir * s * 0.4, oy - s * 0.35, s * 0.22 * p, 0xFFF3B8, 0.96, -t * 2.2);
      this._showEmoteBadge('tease', '✧(￣∀￣)', box.cx + fDir * Math.min(targetVisH * 0.24, 58), oy + Math.sin(t * 5.2) * 2.0, badgeScale, '#D96B00', 'rgba(255, 248, 238, 0.94)', 'rgba(247, 127, 0, 0.9)', Math.sin(t * 4.5) * 0.05);
      return;
    }

    if (raw === 'sparkle_eyes') {
      const p1 = 0.85 + 0.22 * Math.sin(t * 8);
      const p2 = 0.85 + 0.22 * Math.cos(t * 8);
      this._drawStar4(g, ox, oy - s * 0.15, s * 0.62 * p1, 0xFFD166, 0.96, t * 1.6);
      this._drawStar4(g, ox, oy - s * 0.15, s * 0.34 * p1, 0xFFFFFF, 0.98, -t * 1.6);
      this._drawStar4(g, box.cx - fDir * Math.min(targetVisH * 0.18, 42), oy - s * 0.32, s * 0.42 * p2, 0xFFE680, 0.92, -t * 2.2);
      this._drawStar4(g, ox + fDir * s * 0.58, oy + s * 0.22, s * 0.28 * p2, 0xFFF5C0, 0.9, t * 2.6);
      return;
    }

    if (raw === 'panic') {
      const jit = Math.sin(t * 36) * 2.2;
      for (let i = 0; i < 2; i++) {
        const sp = (t * 2.4 + i * 0.5) % 1;
        const sx = box.cx - fDir * (Math.min(targetVisH * 0.16, 38) + sp * s * 0.65);
        const sy = oy - s * 0.2 + sp * s * 0.75;
        const sr = s * 0.18;
        g.beginFill(0x74C8FF, (1 - sp) * 0.92);
        g.drawCircle(sx, sy, sr);
        g.drawPolygon([sx - sr * 0.7, sy - sr * 0.2, sx + sr * 0.7, sy - sr * 0.2, sx, sy - sr * 2.0]);
        g.endFill();
      }
      this._showEmoteBadge('panic', '！？', box.cx + fDir * Math.min(targetVisH * 0.22, 52) + jit, oy - s * 0.05 + Math.cos(t * 28) * 1.4, badgeScale * 1.05, '#E63956', 'rgba(255, 242, 246, 0.95)', 'rgba(255, 77, 109, 0.92)', Math.sin(t * 22) * 0.08);
      return;
    }

    if (raw === 'blush_intense') {
      const pulse = 0.78 + 0.22 * Math.sin(t * 9);
      // Cheek slash blush marks near head sides
      for (const side of [-1, 1]) {
        const bx = box.cx + side * Math.min(targetVisH * 0.12, 28);
        const by = oy + s * 0.85;
        g.lineStyle(Math.max(1.6, s * 0.1), 0xFF5C8A, 0.85 * pulse);
        for (let i = -1; i <= 1; i++) {
          g.moveTo(bx + i * s * 0.16 - s * 0.07, by + s * 0.12);
          g.lineTo(bx + i * s * 0.16 + s * 0.07, by - s * 0.12);
        }
      }
      g.lineStyle(0);
      // Overhead rising steam puff
      const steamP = (t * 1.4) % 1;
      const sy = oy - s * 0.25 - steamP * s * 0.75;
      g.beginFill(0xFFF0F5, (1 - steamP) * 0.88);
      g.lineStyle(1.2, 0xFF85A6, (1 - steamP) * 0.8);
      g.drawCircle(box.cx, sy, s * (0.24 + steamP * 0.18));
      g.endFill();
      g.lineStyle(0);
      this._showEmoteBadge('blush_intense', '！', box.cx + fDir * Math.min(targetVisH * 0.21, 50), oy - s * 0.05 + Math.sin(t * 10) * 1.6, badgeScale, '#E83E6F', 'rgba(255, 240, 246, 0.95)', 'rgba(255, 92, 138, 0.92)');
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.revision++;
    this.remainingMs = 0;
    for (const sprite of this.propSprites.values()) sprite.destroy?.({ texture: true, baseTexture: true });
    this.propSprites.clear();
    this.propAlphas.clear();
    for (const sp of this.orbitJellyBack) sp.destroy?.({ texture: false, baseTexture: false });
    for (const sp of this.orbitJellyFront) sp.destroy?.({ texture: false, baseTexture: false });
    this.orbitJellyBack = [];
    this.orbitJellyFront = [];
    this.thinkCharmSprite?.destroy?.({ texture: false, baseTexture: false });
    this.thinkCharmSprite = null;
    this.miniJellyTex?.destroy?.(true);
    this.miniJellyTex = null;
    for (const [id, sprite] of this.poseSprites.entries()) {
      sprite.destroy?.({ texture: true, baseTexture: !this._hasAtlasFrame(this.poseConfigs[id]) });
    }
    this.poseSprites.clear();
    this.poseAlphas.clear();
    for (const bt of this._poseAtlasBaseTextures.values()) bt?.destroy?.();
    this._poseAtlasBaseTextures.clear();
    for (const item of this._emoteBadgeCache.values()) item?.tex?.destroy?.(true);
    this._emoteBadgeCache.clear();
    this.particles.length = 0;
    this._deferredPrewarms.length = 0;
    this.particleGraphics?.destroy?.();
    this.emoteGraphics?.destroy?.();
    this.emoteTextSprite?.destroy?.();
    if (this.model?.internalModel) this.model.destroy({ children: true, texture: true, baseTexture: true });
    else for (const texture of this.model?.textures ?? []) texture.destroy(true);
    this.stage?.destroy();
    this.renderer?.destroy(false);
    this.model = this.stage = this.renderer = this.propContainerBack = this.propContainerFront = this.poseContainer = this.particleGraphics = this.emoteGraphics = this.emoteTextSprite = null;
  }
}
