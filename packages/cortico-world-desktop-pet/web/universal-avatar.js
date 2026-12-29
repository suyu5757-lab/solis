import { Live2DCubismAdapter } from './live2d-cubism.js';
import {
  MotionTransitionController,
  createFallToDizzyChain,
  createFallToLandChain,
  createJumpCycleChain,
  createLocomotionStopChain,
  createPostureBridgeChain,
} from './motion-transitions.js';
import {
  sampleMotionBoneOverrides,
  sampleSceneBoneOverrides,
  sampleTouchBoneOverrides,
  sampleTransitionBoneOverrides,
} from './motion-curves.js';
import { createTouchController } from './touch-engine.js';
import { language } from './i18n.js';

/**
 * Universal avatar parser & renderer for standard Live2D (v3/v4/v5 `.model3.json`)
 * and Three-VRM / glTF 2.0 binary (`.vrm`) models inside Coopanion's sandboxed figure frame.
 *
 * v3.1 integrates kit/body.js spring dynamics (walk/run acceleration, gait bob, braking skid,
 * crouch-jump & landing squash-stretch, grab pendulum swing, throw parabola & crash dizzy,
 * 3.2s expression auto-reset to bright open eyes, heart/zzz/dust/sparkle particles), per-scheme
 * visible pixel bounds (true Dock grounding, exact bubble head anchor, zero off-screen clipping
 * at any scale), and 200ms soft-glow crossfade pose overlays.
 */

export const AVATAR_PERF_CONSTRAINTS = Object.freeze({
  autoBlink: false,
  gazeTracking: false,
  pcmLipSync: false,
  idleMicroMotion: false,
});

export const DEFAULT_EXPRESSION_MAP = Object.freeze({
  neutral:    { vrm1: 'neutral',   vrm0: 'neutral',   live2d: ['neutral', 'default', 'normal'], accent: null },
  happy:      { vrm1: 'happy',     vrm0: 'joy',       live2d: ['happy', 'smile', 'joy'],        accent: '#FFD166' },
  wink:       { vrm1: 'blinkLeft', vrm0: 'blink_l',   live2d: ['wink', 'blink_l'],              accent: '#FFBE0B' },
  love:       { vrm1: 'happy',     vrm0: 'joy',       live2d: ['love', 'heart', 'happy'],       accent: '#FF5D8F' },
  shy:        { vrm1: 'relaxed',   vrm0: 'fun',       live2d: ['shy', 'blush'],                 accent: '#FF8FA3' },
  surprised:  { vrm1: 'surprised', vrm0: 'surprised', live2d: ['surprised', 'shock'],           accent: '#4CC9F0' },
  angry:      { vrm1: 'angry',     vrm0: 'angry',     live2d: ['angry', 'mad'],                 accent: '#EF476F' },
  sad:        { vrm1: 'sad',       vrm0: 'sorrow',    live2d: ['sad', 'sorrow'],                accent: '#5AAEF0' },
  sleepy:     { vrm1: 'relaxed',   vrm0: 'neutral',   live2d: ['sleepy', 'drowsy'],             accent: '#9B89B3' },
  thinking:   { vrm1: 'neutral',   vrm0: 'neutral',   live2d: ['thinking', 'think'],            accent: '#7B93FF' },
  smug:       { vrm1: 'relaxed',   vrm0: 'fun',       live2d: ['smug', 'confident'],            accent: '#F4A261' },
  pout:       { vrm1: 'angry',     vrm0: 'angry',     live2d: ['pout', 'sulky'],                accent: '#F28482' },
  worried:    { vrm1: 'sad',       vrm0: 'sorrow',    live2d: ['worried', 'anxious'],           accent: '#6C9BD2' },
  determined: { vrm1: 'neutral',   vrm0: 'neutral',   live2d: ['determined', 'serious'],        accent: '#457B9D' },
  flustered:  { vrm1: 'surprised', vrm0: 'surprised', live2d: ['flustered', 'panic'],           accent: '#FF758F' },
  scared:     { vrm1: 'surprised', vrm0: 'surprised', live2d: ['scared', 'fear'],               accent: '#8D99AE' },
  excited:       { vrm1: 'happy',     vrm0: 'joy',       live2d: ['excited', 'sparkle', 'happy'],        accent: '#FFB703' },
  cry:           { vrm1: 'sad',       vrm0: 'sorrow',    live2d: ['cry', 'tears', 'sad'],                accent: '#4895EF' },
  confused:      { vrm1: 'surprised', vrm0: 'neutral',   live2d: ['confused', 'question'],               accent: '#A0C4FF' },
  deadpan:       { vrm1: 'neutral',   vrm0: 'neutral',   live2d: ['deadpan', 'pout', 'sad'],             accent: '#8D99AE' },
  disgust:       { vrm1: 'angry',     vrm0: 'angry',     live2d: ['disgust', 'pout', 'angry'],           accent: '#B56576' },
  furious:       { vrm1: 'angry',     vrm0: 'angry',     live2d: ['furious', 'angry', 'mad'],            accent: '#E63946' },
  speechless:    { vrm1: 'neutral',   vrm0: 'neutral',   live2d: ['speechless', 'confused', 'pout'],     accent: '#7D8597' },
  bored:         { vrm1: 'relaxed',   vrm0: 'neutral',   live2d: ['bored', 'sleepy', 'neutral'],         accent: '#9A8C98' },
  tease:         { vrm1: 'relaxed',   vrm0: 'fun',       live2d: ['tease', 'smug', 'wink'],              accent: '#F77F00' },
  sparkle_eyes:  { vrm1: 'happy',     vrm0: 'joy',       live2d: ['sparkle_eyes', 'excited', 'happy'],   accent: '#FFD166' },
  panic:         { vrm1: 'surprised', vrm0: 'surprised', live2d: ['panic', 'scared', 'flustered'],       accent: '#FF4D6D' },
  blush_intense: { vrm1: 'surprised', vrm0: 'surprised', live2d: ['blush_intense', 'flustered', 'shy'],  accent: '#FF5C8A' },
});

const sin = Math.sin;
const PI = Math.PI;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, k) => a + (b - a) * k;
const ease = (rate, dt) => 1 - Math.exp(-rate * dt);
const smooth = (k) => k * k * (3 - 2 * k);

const bowEnvelope = (k) => {
  if (k < 0.32) return smooth(clamp(k / 0.32, 0, 1));
  if (k < 0.54) return 1;
  return 1 - smooth(clamp((k - 0.54) / 0.46, 0, 1));
};

export const DEFAULT_MOTION_MAP = Object.freeze({
  stand:  { duration: 0.4,  live2dGroups: ['Stand', 'StandIdle', 'Idle'], pose: () => ({ dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 }) },
  jump:   { duration: 0.9,  live2dGroups: ['Jump', 'TapBody'],     pose: (k) => ({ dx: 0, dy: -42 * sin(PI * k), rot: 0, sx: 1 - 0.06 * sin(PI * k), sy: 1 + 0.08 * sin(PI * k) }) },
  hop:    { duration: 0.6,  live2dGroups: ['Hop', 'Jump', 'TapBody'], pose: (k) => ({ dx: 0, dy: -22 * sin(PI * k), rot: 0, sx: 1 - 0.04 * sin(PI * k), sy: 1 + 0.05 * sin(PI * k) }) },
  look:   { duration: 2.0,  live2dGroups: ['Look', 'Flick'],       pose: () => ({ dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 }) },
  turn:   { duration: 0.3,  live2dGroups: ['Turn'],                pose: () => ({ dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 }), flipFacing: true },
  nod:    { duration: 0.95, live2dGroups: ['Nod', 'TapHead'],      pose: () => ({ dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 }) },
  shake:  { duration: 0.95, live2dGroups: ['Shake', 'FlickHead'],  pose: () => ({ dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 }) },
  spin:   {
    duration: 1.05,
    live2dGroups: ['Spin'],
    pose: (k) => {
      const c = Math.cos(2 * PI * k);
      const sx = Math.abs(c) < 0.14 ? (c < 0 ? -0.14 : 0.14) : c;
      return { dx: 0, dy: -14 * sin(PI * k), rot: 0, sx, sy: 1 };
    },
  },
  sit:    { duration: 0.5,  live2dGroups: ['Sit', 'SitIdle'],      pose: () => ({ dx: 0, dy: 14, rot: 0, sx: 1.03, sy: 0.95 }), lasting: true },
  sleep:  { duration: 0.6,  live2dGroups: ['Sleep', 'LieIdle'],    pose: () => ({ dx: 0, dy: 18, rot: 5, sx: 1.04, sy: 0.92 }), lasting: true },
  dizzy:  {
    duration: 9.0,
    live2dGroups: ['Jump'],
    pose: (k) => {
      // Gentle slow-motion 4-stage fall -> soft cushion -> slow dreamy woozy sway -> gentle recovery
      if (k < 0.14) {
        const t = smooth(k / 0.14);
        return { dx: 4 * t, dy: 24 * t, rot: -12 * t, sx: 1 + 0.05 * t, sy: 1 - 0.07 * t };
      }
      if (k < 0.26) {
        const t = (k - 0.14) / 0.12;
        const b = sin(PI * t);
        return { dx: 4, dy: 24 - 4 * b, rot: -12 + 6 * b, sx: 1.05 - 0.03 * b, sy: 0.93 + 0.04 * b };
      }
      if (k < 0.84) {
        const t = (k - 0.26) / 0.58;
        const orbit = t * PI * 3.0;
        return { dx: 4 + Math.cos(orbit) * 3.0, dy: 18 + Math.sin(orbit) * 1.4, rot: Math.sin(orbit) * 3.8, sx: 1.03, sy: 0.95 };
      }
      const t = smooth((k - 0.84) / 0.16);
      const pop = sin(PI * t);
      return {
        dx: 4 * (1 - t),
        dy: 18 * (1 - t) - 4 * pop,
        rot: 0,
        sx: 1.03 - 0.03 * t - 0.02 * pop,
        sy: 0.95 + 0.05 * t + 0.03 * pop,
      };
    },
  },
  walk:   { duration: 1.2,  live2dGroups: ['Walk'],                pose: (k) => ({ dx: 0, dy: -6 * Math.abs(sin(4 * PI * k)), rot: 3 * sin(4 * PI * k), sx: 1, sy: 1 }) },
  run:    { duration: 1.0,  live2dGroups: ['Run'],                 pose: (k) => ({ dx: 0, dy: -10 * Math.abs(sin(6 * PI * k)), rot: 8, sx: 1, sy: 1 }) },
  wave:   { duration: 1.8,  live2dGroups: ['Wave', 'TapBody'],     pose: (k) => ({ dx: 0, dy: -2.5 * sin(PI * k), rot: 0, sx: 1, sy: 1 }) },
  bow:    {
    duration: 1.75,
    live2dGroups: ['Bow'],
    pose: (k) => {
      const b = bowEnvelope(k);
      return { dx: 0, dy: 9 * b, rot: 0, sx: 1 + 0.025 * b, sy: 1 - 0.055 * b };
    },
  },
  shiver: { duration: 1.5,  live2dGroups: ['Shiver'],              pose: (k) => ({ dx: 2.5 * sin(28 * PI * k) * (1 - k * 0.25), dy: 0, rot: 0, sx: 0.985, sy: 1.015 }) },
  flap:   { duration: 1.4,  live2dGroups: ['Flap', 'TapBody'],     pose: (k) => ({ dx: 0, dy: -16 * Math.abs(sin(3 * PI * k)), rot: 2 * sin(6 * PI * k), sx: 1, sy: 1 }) },
  dance:  { duration: 2.6,  live2dGroups: ['Dance'],               pose: (k) => ({ dx: 6 * sin(4 * PI * k), dy: -7 * Math.abs(sin(4 * PI * k)), rot: 2.2 * sin(4 * PI * k), sx: 1, sy: 1 }) },
});

const EXTENDED_MOTIONS = Object.freeze({
  lie:        { duration: 0.55, live2dGroups: ['LieIdle', 'Sleep'], pose: () => ({ dx: 0, dy: 20, rot: 3, sx: 1.06, sy: 0.90 }), lasting: true },
  climb:      { duration: 2.8,  live2dGroups: ['Climb'],            pose: (k) => ({ dx: 2 * sin(6 * PI * k), dy: -4 * Math.abs(sin(4 * PI * k)), rot: -4, sx: 0.98, sy: 1.02 }) },
  point:      { duration: 3.0,  live2dGroups: ['Point'],            pose: (k) => ({ dx: 6 * sin(PI * k), dy: 0, rot: 4 * sin(PI * k), sx: 1, sy: 1 }) },
  land:  {
    duration: 0.75,
    live2dGroups: ['Jump'],
    pose: (k) => {
      if (k < 0.34) {
        const t = sin((k / 0.34) * PI * 0.5);
        return { dx: 0, dy: 14 * t, rot: 0, sx: 1 + 0.11 * t, sy: 1 - 0.13 * t };
      }
      const t = (k - 0.34) / 0.66;
      const pop = sin(PI * t);
      return { dx: 0, dy: 14 * (1 - t) - 5 * pop, rot: 0, sx: 1 + 0.11 * (1 - t) - 0.03 * pop, sy: 1 - 0.13 * (1 - t) + 0.04 * pop };
    },
  },
  // M5 expanded daily & talent bone/accessory actions
  stretch:    { duration: 2.1, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 0, dy: -6 * e, rot: 0, sx: 1 - 0.04 * e, sy: 1 + 0.06 * e }; } },
  yawn:       { duration: 2.2, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 0, dy: -2 * e, rot: -2.5 * e, sx: 1, sy: 1 + 0.02 * e }; } },
  tidy_hair:  { duration: 2.6, live2dGroups: ['StandIdle'], pose: (k) => ({ dx: 0, dy: 0, rot: 2.2 * sin(3 * PI * k), sx: 1, sy: 1 }) },
  cheer:      { duration: 4.4, live2dGroups: ['Jump'],      pose: (k) => ({ dx: 0, dy: -8 * Math.abs(sin(4 * PI * k)), rot: 2.2 * sin(4 * PI * k), sx: 1, sy: 1 }) },
  shy_hide:   { duration: 2.0, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 0, dy: 5 * e, rot: 3 * e, sx: 1 - 0.04 * e, sy: 1 - 0.03 * e }; } },
  music_sway: { duration: 2.8, live2dGroups: ['Dance'],     pose: (k) => ({ dx: 7 * sin(4 * PI * k), dy: -3 * Math.abs(sin(4 * PI * k)), rot: 3.5 * sin(4 * PI * k), sx: 1, sy: 1 }) },
  heart_pose: { duration: 2.4, live2dGroups: ['StandIdle'], pose: (k) => ({ dx: 0, dy: -3 * sin(PI * k), rot: -3 * sin(PI * k), sx: 1, sy: 1 }) },
  hold_star:  { duration: 2.4, live2dGroups: ['StandIdle'], pose: (k) => ({ dx: 0, dy: -3 * sin(PI * k), rot: 2.5 * sin(PI * k), sx: 1, sy: 1 }) },
  play_game:  { duration: 2.8, live2dGroups: ['StandIdle'], pose: (k) => ({ dx: 2 * sin(8 * PI * k), dy: 2 * Math.abs(sin(6 * PI * k)), rot: 2 * sin(6 * PI * k), sx: 1, sy: 1 }) },
  sing_mic:   { duration: 2.8, live2dGroups: ['Dance'],     pose: (k) => ({ dx: 5 * sin(4 * PI * k), dy: -4 * Math.abs(sin(4 * PI * k)), rot: 3 * sin(4 * PI * k), sx: 1, sy: 1 }) },
  // v4.0 Phase 4: 6 high-expressiveness signature actions
  peek:       { duration: 2.2, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 8 * e, dy: 2 * e, rot: 4 * e, sx: 1, sy: 1 }; } },
  applaud:    { duration: 2.4, live2dGroups: ['StandIdle'], pose: (k) => ({ dx: 0, dy: -3 * Math.abs(sin(6 * PI * k)), rot: 1.8 * sin(4 * PI * k), sx: 1, sy: 1 }) },
  salute:     { duration: 2.0, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 0, dy: -2 * e, rot: -1.5 * e, sx: 1, sy: 1 }; } },
  sigh:       { duration: 2.3, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 0, dy: 5 * e, rot: 1.5 * e, sx: 1 - 0.02 * e, sy: 1 - 0.02 * e }; } },
  celebrate:  { duration: 2.2, live2dGroups: ['Jump'],      pose: (k) => ({ dx: 0, dy: -12 * Math.abs(sin(2 * PI * k)), rot: 3 * sin(4 * PI * k), sx: 1, sy: 1 }) },
  curtsy:     { duration: 2.1, live2dGroups: ['StandIdle'], pose: (k) => { const e = sin(PI * k); return { dx: 0, dy: 8 * e, rot: 3.5 * e, sx: 1, sy: 1 - 0.03 * e }; } },
});

/** Automatic Action <-> Expression pairing so Xi always combines expressive faces & overhead comic symbols with body actions. */
const ACTION_EXPRESSION_MAP = Object.freeze({
  wave:       'happy',
  bow:        'happy',
  nod:        'happy',
  shake:      'pout',
  dance:      'excited',
  flap:       'excited',
  shiver:     'scared',
  dizzy:      'dizzy',
  look:       'confused',
  jump:       'excited',
  hop:        'happy',
  spin:       'happy',
  land:       'surprised',
  sleep:      'sleepy',
  stretch:    'happy',
  yawn:       'sleepy',
  tidy_hair:  'shy',
  cheer:      'excited',
  shy_hide:   'shy',
  music_sway: 'tongue',
  heart_pose: 'love',
  hold_star:  'sparkle_eyes',
  play_game:  'determined',
  sing_mic:   'excited',
  peek:       'confused',
  applaud:    'happy',
  salute:     'wink',
  sigh:       'sleepy',
  celebrate:  'excited',
  curtsy:     'happy',
});

/** v4.0 Phase 5: 4-level expression priority (lower number = higher precedence). */
const EXPR_PRIORITY = Object.freeze({
  PHYSICS: 0,  // P0: drag / fall / dizzy_fall
  EXPLICIT: 1, // P1: explicit user / dialog / showcase preview
  ACTION: 2,   // P2: action-coupled auto-expression
  AMBIENT: 3,  // P3: ambient / neutral
});

/** v4.0 Phase 5: Per-action expression trigger timing & emote pairing. */
const ACTION_EXPRESSION_CONFIG = Object.freeze({
  sigh:      { expr: 'sleepy',  triggerAtK: 0.24, holdAfterSec: 0.8, emote: 'sigh' },
  peek:      { expr: 'confused', triggerAtK: 0.22, holdAfterSec: 0.6, emote: 'confused' },
  salute:    { expr: 'wink',    triggerAtK: 0.20, holdAfterSec: 0.6, emote: 'wink' },
  celebrate: { expr: 'excited', triggerAtK: 0.12, holdAfterSec: 0.8, emote: 'excited' },
  applaud:   { expr: 'happy',   triggerAtK: 0.10, holdAfterSec: 0.6, emote: 'happy' },
  curtsy:    { expr: 'happy',   triggerAtK: 0.15, holdAfterSec: 0.6, emote: 'happy' },
  yawn:      { expr: 'sleepy',  triggerAtK: 0.18, holdAfterSec: 0.7, emote: 'sleepy' },
  stretch:   { expr: 'happy',   triggerAtK: 0.20, holdAfterSec: 0.5, emote: 'happy' },
  dizzy:     { expr: 'dizzy',   triggerAtK: 0,    holdAfterSec: 0,   emote: 'dizzy' },
});

/**
 * Verified xi-jellyfish.moc3 procedural bone curves + physics master inputs for all 11 limb actions.
 * Physics inputs (ParamAngleX2/X3/X4/Z4) drive the 58 physics chains; direct bone params
 * (Param171..177 arms, ParamAngleX/Y/Z head, ParamBodyAngle* torso) articulate crisply post-physics.
 */
function motionBoneOverrides(id, k) {
  return sampleMotionBoneOverrides(id, k);
}

function sceneBoneOverrides(scene, t) {
  return sampleSceneBoneOverrides(scene, t);
}

export function detectAvatarFormat(modelUrl) {
  if (typeof modelUrl !== 'string' || !modelUrl.trim()) return null;
  const clean = modelUrl.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.vrm')) return 'vrm';
  if (clean.endsWith('.model3.json')) return 'live2d-v3';
  return null;
}

export function parseVRMBuffer(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) && !ArrayBuffer.isView(arrayBuffer)) {
    throw new Error('VRM payload must be an ArrayBuffer or TypedArray');
  }
  const bytes = arrayBuffer instanceof ArrayBuffer
    ? new Uint8Array(arrayBuffer)
    : new Uint8Array(arrayBuffer.buffer, arrayBuffer.byteOffset, arrayBuffer.byteLength);
  if (bytes.byteLength < 20) throw new Error('Invalid VRM/GLB: file too short');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLength = view.getUint32(8, true);
  if (magic !== 0x46546C67) throw new Error('Invalid VRM/GLB: missing glTF magic header');
  if (version !== 2) throw new Error(`Unsupported GLB version: ${version}`);
  if (totalLength > bytes.byteLength) throw new Error('Invalid VRM/GLB: truncated payload');

  let offset = 12;
  let gltf = null;
  let bin = null;
  while (offset + 8 <= totalLength) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > totalLength) throw new Error('Invalid VRM/GLB: truncated chunk');
    if (chunkType === 0x4E4F534A && !gltf) {
      const jsonText = new TextDecoder('utf-8').decode(bytes.subarray(offset, offset + chunkLen));
      gltf = JSON.parse(jsonText);
    } else if (chunkType === 0x004E4942 && !bin) {
      bin = bytes.subarray(offset, offset + chunkLen);
    }
    offset += chunkLen;
  }
  if (!gltf || typeof gltf !== 'object') throw new Error('Invalid VRM/GLB: missing JSON chunk');

  const vrm1 = gltf.extensions?.VRMC_vrm ?? null;
  const vrm0 = gltf.extensions?.VRM ?? null;
  const vrmSpec = vrm1 ? '1.0' : vrm0 ? '0.x' : 'gltf';

  const expressions = new Set();
  if (vrm1?.expressions?.preset) for (const k of Object.keys(vrm1.expressions.preset)) expressions.add(k.toLowerCase());
  if (vrm1?.expressions?.custom) for (const k of Object.keys(vrm1.expressions.custom)) expressions.add(k.toLowerCase());
  if (Array.isArray(vrm0?.blendShapeMaster?.blendShapeGroups)) {
    for (const g of vrm0.blendShapeMaster.blendShapeGroups) {
      if (typeof g?.presetName === 'string' && g.presetName) expressions.add(g.presetName.toLowerCase());
      if (typeof g?.name === 'string' && g.name) expressions.add(g.name.toLowerCase());
    }
  }

  const bones = [];
  if (vrm1?.humanoid?.humanBones && typeof vrm1.humanoid.humanBones === 'object') {
    bones.push(...Object.keys(vrm1.humanoid.humanBones));
  } else if (Array.isArray(vrm0?.humanoid?.humanBones)) {
    for (const b of vrm0.humanoid.humanBones) if (typeof b?.bone === 'string') bones.push(b.bone);
  }

  const meshes = extractLightweightMeshes(gltf, bin);
  const meta = vrm1?.meta ?? vrm0?.meta ?? {};
  return {
    format: 'vrm',
    vrmSpec,
    title: String(meta.name ?? meta.title ?? 'VRM Avatar'),
    expressions: [...expressions],
    bones,
    meshes,
    bounds: computeMeshBounds(meshes),
    gltf,
    bin,
  };
}

function readAccessorFloats(gltf, bin, accessorIndex) {
  if (!bin || typeof accessorIndex !== 'number') return null;
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc || acc.componentType !== 5126) return null;
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const comps = acc.type === 'VEC3' ? 3 : acc.type === 'VEC2' ? 2 : acc.type === 'VEC4' ? 4 : 1;
  const byteOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride || comps * 4;
  const out = new Float32Array(acc.count * comps);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  for (let i = 0; i < acc.count; i++) {
    const base = byteOffset + i * stride;
    if (base + comps * 4 > bin.byteLength) break;
    for (let c = 0; c < comps; c++) out[i * comps + c] = dv.getFloat32(base + c * 4, true);
  }
  return out;
}

function readAccessorIndices(gltf, bin, accessorIndex) {
  if (!bin || typeof accessorIndex !== 'number') return null;
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc) return null;
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const byteOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = new Uint32Array(acc.count);
  if (acc.componentType === 5123) {
    for (let i = 0; i < acc.count && byteOffset + i * 2 + 2 <= bin.byteLength; i++) out[i] = dv.getUint16(byteOffset + i * 2, true);
  } else if (acc.componentType === 5125) {
    for (let i = 0; i < acc.count && byteOffset + i * 4 + 4 <= bin.byteLength; i++) out[i] = dv.getUint32(byteOffset + i * 4, true);
  } else if (acc.componentType === 5121) {
    for (let i = 0; i < acc.count && byteOffset + i < bin.byteLength; i++) out[i] = dv.getUint8(byteOffset + i);
  } else {
    return null;
  }
  return out;
}

function extractLightweightMeshes(gltf, bin) {
  const out = [];
  if (!Array.isArray(gltf.meshes) || !bin) return out;
  for (const mesh of gltf.meshes) {
    for (const prim of Array.isArray(mesh.primitives) ? mesh.primitives : []) {
      if (prim.mode !== undefined && prim.mode !== 4) continue;
      const positions = readAccessorFloats(gltf, bin, prim.attributes?.POSITION);
      if (!positions || positions.length < 9) continue;
      const normals = readAccessorFloats(gltf, bin, prim.attributes?.NORMAL);
      const indices = readAccessorIndices(gltf, bin, prim.indices);
      const mat = typeof prim.material === 'number' ? gltf.materials?.[prim.material] : null;
      const baseColor = mat?.pbrMetallicRoughness?.baseColorFactor ?? [0.82, 0.87, 0.96, 1];
      out.push({ positions, normals, indices, baseColor });
    }
  }
  return out;
}

function computeMeshBounds(meshes) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const m of meshes) {
    const p = m.positions;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < minX) minX = p[i];
      if (p[i] > maxX) maxX = p[i];
      if (p[i + 1] < minY) minY = p[i + 1];
      if (p[i + 1] > maxY) maxY = p[i + 1];
      if (p[i + 2] < minZ) minZ = p[i + 2];
      if (p[i + 2] > maxZ) maxZ = p[i + 2];
    }
  }
  if (!Number.isFinite(minX)) return { cx: 0, cy: 0.8, cz: 0, radius: 1 };
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  const radius = Math.max(0.01, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2);
  return { cx, cy, cz, radius, minY, maxY };
}

export function parseLive2DModel3(manifest, extras = {}) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Invalid Live2D model3.json: expected JSON object');
  const refs = manifest.FileReferences;
  if (!refs || typeof refs !== 'object') throw new Error('Invalid Live2D model3.json: missing FileReferences');

  let mocValid = false;
  if (extras.mocBuffer) {
    const mocBytes = extras.mocBuffer instanceof ArrayBuffer
      ? new Uint8Array(extras.mocBuffer)
      : new Uint8Array(extras.mocBuffer.buffer, extras.mocBuffer.byteOffset, extras.mocBuffer.byteLength);
    mocValid = mocBytes.byteLength >= 4
      && mocBytes[0] === 0x4D && mocBytes[1] === 0x4F && mocBytes[2] === 0x43 && mocBytes[3] === 0x33;
    if (!mocValid) throw new Error('Invalid Live2D .moc3 binary header');
  }

  const expressions = {};
  for (const exp of Array.isArray(refs.Expressions) ? refs.Expressions : []) {
    if (typeof exp?.Name === 'string' && typeof exp?.File === 'string') {
      expressions[exp.Name.toLowerCase()] = {
        name: exp.Name,
        file: exp.File,
        data: extras.expressions?.[exp.File] ?? null,
      };
    }
  }

  const motions = {};
  if (refs.Motions && typeof refs.Motions === 'object') {
    for (const [group, list] of Object.entries(refs.Motions)) {
      if (!Array.isArray(list)) continue;
      motions[group] = list
        .filter((item) => typeof item?.File === 'string')
        .map((item, index) => {
          const data = extras.motions?.[item.File] ?? null;
          return {
            group,
            index,
            file: item.File,
            duration: typeof data?.Meta?.Duration === 'number' && data.Meta.Duration > 0 ? data.Meta.Duration : null,
            data,
          };
        });
    }
  }

  const groups = Array.isArray(manifest.Groups) ? manifest.Groups : [];
  const disabledGroups = groups
    .filter((g) => g?.Name === 'EyeBlink' || g?.Name === 'LipSync')
    .map((g) => g.Name);

  return {
    format: 'live2d-v3',
    version: Number(manifest.Version ?? 3),
    moc: typeof refs.Moc === 'string' ? refs.Moc : null,
    mocValid,
    textures: Array.isArray(refs.Textures) ? refs.Textures.filter((t) => typeof t === 'string') : [],
    expressions,
    motions,
    disabledGroups,
    features: AVATAR_PERF_CONSTRAINTS,
  };
}

export function resolveAvatarAction(word, { motionMap = {}, expressionMap = {}, parsed = null } = {}) {
  if (typeof word !== 'string' || !word.trim()) return null;
  const key = word.trim();

  // Prioritize explicit full-body motions (e.g. 'dizzy' sitting-fall) over same-named expressionMap entries;
  // standalone facial expressions use 'expr:<name>' (handled via forceExpression in onPetAct).
  const isKnownMotion = Object.prototype.hasOwnProperty.call(motionMap, key)
    || Object.prototype.hasOwnProperty.call(DEFAULT_MOTION_MAP, key)
    || Object.prototype.hasOwnProperty.call(EXTENDED_MOTIONS, key);

  if (!isKnownMotion && Object.prototype.hasOwnProperty.call(expressionMap, key)) {
    return { kind: 'expression', id: key, target: expressionMap[key] };
  }
  if (Object.prototype.hasOwnProperty.call(motionMap, key)) {
    const mapped = motionMap[key];
    const fallback = DEFAULT_MOTION_MAP[key] ?? EXTENDED_MOTIONS[key];
    return {
      kind: 'motion',
      id: key,
      target: mapped,
      duration: fallback?.duration ?? 1.0,
      lasting: !!fallback?.lasting,
      flipFacing: !!fallback?.flipFacing,
      pose: fallback?.pose ?? DEFAULT_MOTION_MAP.nod.pose,
    };
  }
  if (Object.prototype.hasOwnProperty.call(DEFAULT_EXPRESSION_MAP, key)) {
    const def = DEFAULT_EXPRESSION_MAP[key];
    let target = def.vrm1;
    if (parsed?.format === 'vrm') {
      target = parsed.vrmSpec === '0.x' ? def.vrm0 : def.vrm1;
    } else if (parsed?.format === 'live2d-v3') {
      target = def.live2d.find((cand) => parsed.expressions?.[cand]) ?? def.live2d[0];
    }
    return { kind: 'expression', id: key, target, accent: def.accent };
  }
  const def = Object.prototype.hasOwnProperty.call(DEFAULT_MOTION_MAP, key)
    ? DEFAULT_MOTION_MAP[key]
    : Object.prototype.hasOwnProperty.call(EXTENDED_MOTIONS, key)
      ? EXTENDED_MOTIONS[key]
      : null;
  if (def) {
    let target = null;
    let duration = def.duration;
    if (parsed?.format === 'live2d-v3' && parsed.motions) {
      const groupNames = Object.keys(parsed.motions);
      const matchedGroup = def.live2dGroups.find((cand) =>
        groupNames.some((g) => g.toLowerCase() === cand.toLowerCase()),
      );
      if (matchedGroup) {
        const realGroup = groupNames.find((g) => g.toLowerCase() === matchedGroup.toLowerCase());
        const first = parsed.motions[realGroup]?.[0];
        if (first) {
          target = { group: realGroup, index: 0, file: first.file };
          if (first.duration) duration = first.duration;
        }
      }
    }
    return {
      kind: 'motion',
      id: key,
      target,
      duration,
      lasting: !!def.lasting,
      flipFacing: !!def.flipFacing,
      pose: def.pose,
    };
  }
  return null;
}

export class UniversalAvatarRenderer {
  constructor(options = {}) {
    this.root = options.root ?? null;
    this.boundsFn = typeof options.bounds === 'function' ? options.bounds : () => ({ W: 800, H: 600, floorY: 590, S: 0.42 });
    this.emit = typeof options.emit === 'function' ? options.emit : () => {};
    this.sound = typeof options.sound === 'function' ? options.sound : () => {};
    this.loadImage = typeof options.loadImage === 'function' ? options.loadImage : null;
    this.motionMap = { ...(options.motionMap ?? {}) };
    this.expressionMap = { ...(options.expressionMap ?? {}) };
    this.baseParameters = { ...(options.baseParameters ?? {}) };
    this.schemeParameters = { ...(options.schemeParameters ?? {}) };
    this.schemeLayout = { ...(options.schemeLayout ?? {}) };
    this.schemeVisibleBounds = { ...(options.schemeVisibleBounds ?? {}) };
    this.schemeProps = { ...(options.schemeProps ?? {}) };
    this.scheme = typeof options.scheme === 'string' ? options.scheme : '';
    this.threeVrmAdapter = options.threeVrmAdapter ?? null;
    this.live2dAdapter = options.live2dAdapter ?? null;
    this.baseScaleFactor = typeof options.scale === 'number' && options.scale > 0 ? options.scale : 1;
    this.baseOffsetY = typeof options.offsetY === 'number' ? options.offsetY : 0;
    this.scaleFactor = this.baseScaleFactor;
    this.offsetY = this.baseOffsetY;

    // Motion profile ('eco' default when unspecified to keep P3 zero-redraw tests passing)
    this.configuredProfile = options.motionProfile === 'vivid' || options.motionProfile === 'balanced' ? options.motionProfile : 'eco';
    this.effectiveProfile = this.configuredProfile;
    this.idlePools = options.idlePools ?? {
      stand: ['StandIdle'],
      sit: ['SitIdle'],
      lie: ['LieIdle'],
    };
    this.propsConfig = options.props ?? null;
    this.propUrls = options.propUrls ?? null;
    this.posesConfig = options.poses ?? null;
    this.poseUrls = options.poseUrls ?? null;
    this.touchZones = options.touchZones ?? null;
    this.sensitiveZones = Array.isArray(options.sensitiveZones) ? options.sensitiveZones : null;
    this.touchReactions = options.touchReactions ?? null;
    this.touchController = createTouchController({
      touchZones: this.touchZones,
      sensitiveZones: this.sensitiveZones,
    });
    this.touchMotion = null;
    this.touchEvade = null;
    this._pressAnchor = null;
    this._touchOverlayActive = false;
    this._lastTouchReactionIdx = new Map();

    this.features = AVATAR_PERF_CONSTRAINTS;
    this.format = null;
    this.model = null;
    this.textures = [];
    this.canvas = null;
    this.ctx2d = null;
    this.gl = null;
    this.glState = null;

    const start = options.start ?? {};
    const b = this.boundsFn();
    this.x = typeof start.x === 'number' ? start.x : b.W * 0.7;
    this.y = b.floorY;
    this.facing = start.facing === -1 ? -1 : 1;
    // Continuous smoothed horizontal facing (-1..+1) for silky 2.5D pivot turns instead of 1-frame mirror snaps
    this.renderFacing = this.facing;
    this.mode = 'idle';
    this.posture = 'stand'; // 'stand' | 'sit' | 'lie'
    // Continuously damped pose transform so stand <-> sit <-> walk transitions never jump in 1 frame
    this.smoothPose = { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 };
    // Smoothly damped visual UI anchor (bubble & side hover buttons) so posture changes glide smoothly
    this.uiAnchor = null;
    this.sitPhase = 0;
    this.liePhase = 0;
    this.climbPhase = 0;
    this.pointPhase = 0;
    this.jellyPhase = 0;
    this.expression = 'neutral';
    this.expressionTarget = 'neutral';
    this.expressionAccent = null;
    this.ambientExpression = 'neutral';
    this.ambientIntensity = 0;
    this.exprUntil = 0; // Auto-reset temporary expressions after 3.2s so eyes stay bright & open
    this.exprPriority = EXPR_PRIORITY.AMBIENT;
    this.exprSource = 'none';
    this.dialogExpressionHold = false;
    this._pendingActionExpr = null;
    this.activeMotion = null;
    this.walkState = null;
    this.navPlan = null;
    this.perch = null;
    this.fallState = null;
    this.crouchState = null;
    this.transition = new MotionTransitionController();
    this._poseFrameDebounce = new Map();
    this.dragState = null;
    this.cursor = '';
    this.lastCursor = null;
    this.dirty = true;
    this.renderCount = 0;
    this.disposed = false;
    this.z = null;

    // kit/body.js spring dynamics state
    this.speed = 0;
    this.vx = 0;
    this.vy = 0;
    this._prevStepX = this.x;
    this._prevStepY = this.y;
    this._prevWorldVx = 0;
    this._prevWorldVy = 0;
    this.phase = 0;
    this.lastHalf = 0;
    this.lean = 0;
    this.sq = 0;
    this.sqv = 0;
    this.swing = 0;
    this.swingV = 0;
    this.skid = false;
    this.surfaceY = b.floorY;
    this.walkElapsed = 0;
    this.emitAt = 0;

    // Runtime state
    this.roamMode = 'calm';
    this.roamHoldUntil = 0;
    this.clock = 0;
    this.lastActionAt = 0;
    this.nextIdlePoolAt = 8;
    this.nextRoamAt = 55;
    this.nextAutoPerchAt = 35;
    this.desktopMap = null;
    this.systemState = { onBattery: false, locked: false, fullscreen: false, memoryPressure: false, batteryAutoBalance: true };
    this.contextSignal = null;
    this.activityScene = 'idle';
    this.pageState = { listening: false, thinking: false, dialogOpen: false };
    this.playfulMode = false;
    this.playfulActive = false;

    this.words = [...new Set([
      ...Object.keys(DEFAULT_EXPRESSION_MAP),
      ...Object.keys(DEFAULT_MOTION_MAP),
      ...Object.keys(EXTENDED_MOTIONS),
      ...Object.keys(this.expressionMap),
      ...Object.keys(this.motionMap),
      'phone_browse',
      'think',
      'inspect',
    ])];
  }

  async loadModel(modelUrl, preloaded = null) {
    const format = preloaded?.format ?? detectAvatarFormat(modelUrl);
    if (!format) throw new Error(`Unsupported universal avatar model: ${modelUrl}`);
    this.format = format;

    if (format === 'vrm') {
      const buffer = preloaded?.buffer ?? await (await fetch(modelUrl)).arrayBuffer();
      this.model = parseVRMBuffer(buffer);
      if (this.threeVrmAdapter?.load) {
        await this.threeVrmAdapter.load(buffer, this.model);
      }
    } else if (format === 'live2d-v3') {
      if (!this.live2dAdapter) throw new Error('Live2D requires a Cubism renderer adapter');
      const manifest = preloaded?.manifest ?? await (await fetch(modelUrl)).json();
      this.model = parseLive2DModel3(manifest, preloaded?.extras ?? {});
      this._mountCanvas();
      this.live2dAdapter.setMotionProfile?.(this.effectiveProfile);
      await this.live2dAdapter.load(this.model, preloaded?.extras ?? {}, [], {
        canvas: this.canvas, bounds: this.boundsFn, manifest, modelUrl,
        textureUrls: preloaded?.textureUrls ?? [],
        props: this.propsConfig,
        propUrls: this.propUrls,
        schemeProps: this.schemeProps,
        poses: this.posesConfig,
        poseUrls: this.poseUrls,
      });
      this.live2dAdapter.setBaseParameters?.(this.baseParameters);
      this._applySchemeLayout(this.scheme);
      this.live2dAdapter.setScheme?.(this.scheme);
      this.live2dAdapter.setSchemeParameters?.(this._resolveSchemeParameters(this.scheme));
    }

    this._mountCanvas();
    this._clampPosition();
    this.dirty = true;
    this._render();
    return this.model;
  }

  _visibleBounds() {
    const def = { topRatio: 0.25, bottomRatio: 0.96, halfWidthRatio: 0.33 };
    if (!this.schemeVisibleBounds || !this.scheme) return def;
    let out = { ...def };
    for (const part of this.scheme.split('-')) {
      const vb = this.schemeVisibleBounds[part];
      if (vb && typeof vb === 'object') out = { ...out, ...vb };
    }
    const exact = this.schemeVisibleBounds[this.scheme];
    if (exact && typeof exact === 'object') out = { ...out, ...exact };
    return out;
  }

  _stageSize() {
    const b = this.boundsFn();
    const raw = 220 * b.S * this.scaleFactor;
    const vb = this._visibleBounds();
    const visHFrac = Math.max(0.25, vb.bottomRatio - vb.topRatio);
    const visWFrac = Math.max(0.25, vb.halfWidthRatio * 2);
    const maxByH = b.H > 40 ? (b.H - 20) / visHFrac : raw;
    const maxByW = b.W > 40 ? (b.W - 20) / visWFrac : raw;
    return Math.max(32, Math.min(raw, maxByH, maxByW));
  }

  _minX() {
    const b = this.boundsFn();
    const vb = this._visibleBounds();
    const halfW = vb.halfWidthRatio * this._stageSize();
    return Math.min(b.W * 0.48, Math.max(16, halfW + 12));
  }

  _maxX() {
    const b = this.boundsFn();
    const min = this._minX();
    return Math.max(min, b.W - min);
  }

  _maxY() {
    const b = this.boundsFn();
    const rawMax = typeof b.maxY === 'number' ? b.maxY : b.H - 4;
    const offsetDown = Math.max(0, this.offsetY * b.S);
    return Math.max(24, rawMax - offsetDown);
  }

  _visibleHeight() {
    const vb = this._visibleBounds();
    return Math.max(80, (vb.bottomRatio - vb.topRatio) * this._stageSize());
  }

  _minLedgeY() {
    return Math.max(88, this._visibleHeight() * 0.28);
  }

  _perchMinY() {
    // When perched in seated pose, 34% of pose height hangs below the ledge and ~56% sits above it;
    // allowing seated perches down to max(88, visibleH * 0.56 + 8) keeps the full head on-screen even at 2.0x+ scale.
    const maxY = this._maxY();
    const seatedTopClear = Math.max(88, Math.round(this._visibleHeight() * 0.56 + 8));
    return Math.min(maxY, Math.min(this._minY(), seatedTopClear));
  }

  _minY() {
    const b = this.boundsFn();
    const visibleH = this._visibleHeight();
    const offsetPx = this.offsetY * b.S;
    const maxY = this._maxY();
    return Math.min(maxY, Math.max(24, visibleH - offsetPx + 10));
  }

  _clampPosition() {
    this.x = clamp(this.x, this._minX(), this._maxX());
    const minY = (this.perch?.kind === 'window_top' || this.perch?.kind === 'folder' || this.posture === 'sit')
      ? this._perchMinY()
      : this._minY();
    this.y = clamp(this.y, minY, this._maxY());
  }

  _mountCanvas() {
    if (!this.root || this.canvas) return;
    const doc = this.root.ownerDocument;
    const canvas = doc.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none;';
    this.root.appendChild(canvas);
    this.canvas = canvas;
    this._syncCanvasSize();
    if (this.format === 'live2d-v3' && this.live2dAdapter) return;

    if (this.format === 'vrm' && !this.threeVrmAdapter) {
      const gl = canvas.getContext?.('webgl', { alpha: true, antialias: true, premultipliedAlpha: true }) ?? null;
      if (gl) {
        this.gl = gl;
        this._initVrmWebGL(gl);
        return;
      }
    }
    this.ctx2d = canvas.getContext?.('2d') ?? null;
  }

  _syncCanvasSize() {
    if (!this.canvas) return;
    // Live2DCubismAdapter owns the cropped WebGL viewport size and CSS transform.
    if (this.format === 'live2d-v3' && this.live2dAdapter) {
      this.dirty = true;
      return;
    }
    const b = this.boundsFn();
    const dpr = Math.min(1.5, globalThis.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(b.W * dpr));
    const h = Math.max(1, Math.round(b.H * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.dirty = true;
    }
  }

  _initVrmWebGL(gl) {
    const vsSrc = `
      attribute vec3 aPos;
      attribute vec3 aNorm;
      uniform vec2 uCenter;
      uniform vec2 uScale;
      uniform float uFlip;
      uniform float uRot;
      varying vec3 vNorm;
      void main() {
        float c = cos(uRot), s = sin(uRot);
        vec2 p = vec2(aPos.x * uFlip, aPos.y);
        vec2 r = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
        gl_Position = vec4(uCenter + r * uScale, clamp(-aPos.z * 0.2, -0.95, 0.95), 1.0);
        vNorm = normalize(vec3(aNorm.x * uFlip, aNorm.y, aNorm.z));
      }
    `;
    const fsSrc = `
      precision mediump float;
      uniform vec4 uColor;
      varying vec3 vNorm;
      void main() {
        float diff = max(dot(normalize(vNorm), normalize(vec3(0.35, 0.65, 0.8))), 0.0);
        float lit = 0.45 + 0.55 * diff;
        gl_FragColor = vec4(uColor.rgb * lit, uColor.a);
      }
    `;
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);

    const buffers = [];
    for (const m of this.model?.meshes ?? []) {
      const posBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, m.positions, gl.STATIC_DRAW);

      const normData = m.normals && m.normals.length === m.positions.length
        ? m.normals
        : new Float32Array(m.positions.length).fill(0.577);
      const normBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
      gl.bufferData(gl.ARRAY_BUFFER, normData, gl.STATIC_DRAW);

      let idxBuf = null;
      let count = m.positions.length / 3;
      if (m.indices && m.indices.length > 0) {
        idxBuf = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(m.indices), gl.STATIC_DRAW);
        count = m.indices.length;
      }
      buffers.push({ posBuf, normBuf, idxBuf, count, baseColor: m.baseColor });
    }

    this.glState = {
      prog,
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aNorm: gl.getAttribLocation(prog, 'aNorm'),
      uCenter: gl.getUniformLocation(prog, 'uCenter'),
      uScale: gl.getUniformLocation(prog, 'uScale'),
      uFlip: gl.getUniformLocation(prog, 'uFlip'),
      uRot: gl.getUniformLocation(prog, 'uRot'),
      uColor: gl.getUniformLocation(prog, 'uColor'),
      buffers,
    };
  }

  _transitionContext() {
    return {
      isChibi: this.scheme.includes('chibi'),
      inAir: !!this.fallState,
      hasPoseGroup: (group) => !!(group && this._cyclePoseIds(group)),
      prewarmPoseGroup: (group) => this.live2dAdapter?.prewarmPoseGroup?.(group),
      spawnDust: (count = 4) => this.live2dAdapter?.spawnParticles?.('dust', this.x + this.facing * 10, this.y - 4, count),
      spawnSparkles: (count = 4) => this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 26, count),
      applySquash: (dv = 1.2) => { this.sqv += dv; },
      setExpression: (name, opts = {}) => {
        const key = String(name || 'neutral').toLowerCase();
        this._applyExpression(key, {
          priority: key === 'neutral' ? EXPR_PRIORITY.AMBIENT : EXPR_PRIORITY.PHYSICS,
          source: key === 'neutral' ? 'none' : 'physics',
          duration: opts.lock ? 0 : 2.6,
          force: true,
        });
      },
      onEmote: (emote) => {
        this.live2dAdapter?.setEmoteOverlay?.(emote || null);
      },
      emitCrash: () => {
        this.emit('touch', { kind: 'crash' });
      },
      launchJump: (jumpV, jumpVx) => {
        this.fallState = { vx: jumpVx, vy: -jumpV, targetY: this.surfaceY, airKind: 'jump' };
        this.sqv -= 2.4;
        this.mode = 'air';
      },
    };
  }

  _transitionBoneOverrides(stepId, k) {
    return sampleTransitionBoneOverrides(stepId, k);
  }

  _recomputeEffectiveProfile() {
    const throttled = !!(this.systemState.locked || this.systemState.fullscreen || this.systemState.memoryPressure);
    let eff = this.configuredProfile;
    if (eff === 'vivid' && this.systemState.onBattery && this.systemState.batteryAutoBalance) {
      eff = 'balanced';
    }
    this.effectiveProfile = eff;
    if (eff === 'eco' && this.transition?.isActive()) {
      this.transition.cancel(this._transitionContext());
    }
    this.live2dAdapter?.setMotionProfile?.(eff);
    this.live2dAdapter?.setThrottled?.(throttled);
    this.dirty = true;
  }

  setSystemState(sys) {
    if (!sys || typeof sys !== 'object') return;
    this.systemState = { ...this.systemState, ...sys };
    this._recomputeEffectiveProfile();
  }

  setDesktopMap(map) {
    this.desktopMap = map && typeof map === 'object' ? map : null;
    if (this.perch && this.desktopMap) {
      if (this.perch.kind === 'folder' && this.perch.id) {
        const found = (this.desktopMap.desktopIcons ?? []).find((ic) => ic.name === this.perch.id);
        if (found) {
          this.x = clamp(found.x + found.w / 2, this._minX(), this._maxX());
          this.y = clamp(found.y + 6, this._perchMinY(), this._maxY());
          this.perch.y = this.y;
          this.dirty = true;
        } else {
          this._releasePerchToFloor();
        }
      } else if (this.perch.kind === 'dock' && this.desktopMap.dock) {
        const dy = clamp(this.desktopMap.dock.y - 16, this._minY(), this._maxY());
        if (Math.abs(this.y - dy) > 2) {
          this.y = dy;
          this.perch.y = dy;
          this.dirty = true;
        }
      }
    }
  }

  setContextSignal(ctx) {
    this.contextSignal = ctx && typeof ctx === 'object' ? ctx : null;
    if (this.effectiveProfile === 'eco' || !this.contextSignal) return;
    this._applyActivityDirector();
  }

  setActivityScene(scene) {
    const next = typeof scene === 'string' ? scene : 'idle';
    if (next === 'phone_browse') {
      if (this.activityScene === 'phone_browse') {
        // Clicking '看手机' again smoothly toggles between standing & sitting phone states!
        this.phoneVariant = this.phoneVariant === 'sit' ? 'stand' : 'sit';
        if (this.effectiveProfile !== 'eco') {
          this.sqv += this.phoneVariant === 'sit' ? 1.1 : -1.1;
          this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 28, 3);
        }
        this._applyActivityDirector();
        this.dirty = true;
        return;
      }
      this.phoneVariant = (this.posture === 'sit' || this.mode === 'sit') ? 'sit' : 'stand';
    }
    if (next !== 'idle') {
      // Clear any stale P2/P3 action expression while preserving active P0/P1 dialog expressions.
      if (this.expression !== 'neutral' && (this.exprPriority >= EXPR_PRIORITY.ACTION || this.exprSource === 'preview') && this.exprUntil > 0) {
        this._resetToAmbient();
      }
      if (this.activeMotion && (this.activeMotion.completed || this.activeMotion.id === 'stand' || this.activeMotion.id === 'sit')) {
        this.activeMotion = null;
      }
    }
    if (this.activityScene === next) return;
    this.activityScene = next;
    if (this.effectiveProfile !== 'eco') this._applyActivityDirector();
  }

  setCursor(p) {
    const prev = this.lastCursor;
    this.lastCursor = p && typeof p.x === 'number' && typeof p.y === 'number' ? p : null;
    this._updateGazeFromPoint(this.lastCursor);
    // Point-at safety guardrail: retreat immediately when user cursor approaches within 95px
    if (this.perch?.kind === 'point_at' && this.lastCursor) {
      const dist = Math.hypot(this.lastCursor.x - this.x, this.lastCursor.y - (this.y - 60));
      if (dist < 95) this._retreatFromPoint();
    }
    // Fast mouse flick (>70px jump) aborts active playful interaction immediately
    if (this.playfulActive && prev && this.lastCursor && Math.hypot(this.lastCursor.x - prev.x, this.lastCursor.y - prev.y) > 70) {
      this._cancelPlayful();
    }
  }

  _cancelPlayful() {
    this.playfulActive = false;
    if (this.live2dAdapter?.activeProp === 'toy_star') this.live2dAdapter?.setActiveProp?.(null);
    if (this.walkState && !this.walkState.id) this.walkState = null;
    this.dirty = true;
  }

  triggerPlayfulToy() {
    if (!this.playfulMode || this.systemState.fullscreen || this.systemState.locked || this.pageState.dialogOpen) return false;
    this.playfulActive = true;
    this.live2dAdapter?.setActiveProp?.('toy_star');
    this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 48, 8);
    this.onPetAct('hop');
    this.dirty = true;
    return true;
  }

  _updateGazeFromPoint(p) {
    if (this.effectiveProfile === 'eco' || !this.live2dAdapter?.setGaze) return;
    if (!p) {
      this.live2dAdapter.setGaze(0, 0);
      return;
    }
    const m = this._boxMetrics();
    const headX = m.cx;
    const headY = m.headTopY + (m.bottomY - m.headTopY) * 0.24;
    const range = this.effectiveProfile === 'vivid' ? 420 : 220;
    const dx = clamp((p.x - headX) / range, -1, 1) * this.facing;
    const dy = clamp((headY - p.y) / range, -1, 1);
    this.live2dAdapter.setGaze(dx, dy);
  }

  _walkPoseIds() {
    const cfg = this.posesConfig;
    if (!cfg || typeof cfg !== 'object') return null;
    const ids = Object.keys(cfg)
      .filter((id) => /^walk_\d+$/.test(id) && !!cfg[id])
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
    return ids.length >= 2 ? ids : null;
  }

  _cyclePoseIds(prefix) {
    const cfg = this.posesConfig;
    if (!cfg || typeof cfg !== 'object') return null;
    const re = new RegExp(`^${prefix}_(\\d+)$`);
    const ids = Object.keys(cfg)
      .filter((id) => re.test(id) && !!cfg[id])
      .sort((a, b) => Number(a.slice(prefix.length + 1)) - Number(b.slice(prefix.length + 1)));
    return ids.length >= 2 ? ids : null;
  }

  _sitPoseIds() {
    return this._cyclePoseIds('sit');
  }

  _liePoseIds() {
    return this._cyclePoseIds('lie');
  }

  _climbPoseIds() {
    return this._cyclePoseIds('climb');
  }

  _pointPoseIds() {
    return this._cyclePoseIds('point');
  }

  _wavePoseIds() {
    return this._cyclePoseIds('wave');
  }

  _sleepPoseIds() {
    return this._cyclePoseIds('sleep');
  }

  _stretchPoseIds() {
    return this._cyclePoseIds('stretch');
  }

  _yawnPoseIds() {
    return this._cyclePoseIds('yawn');
  }

  _jellyPoseIds() {
    return this._cyclePoseIds('jelly');
  }

  _dizzyFallPoseIds() {
    return this._cyclePoseIds('dizzy_fall');
  }

  _tidyHairPoseIds() {
    return this._cyclePoseIds('tidy_hair');
  }

  _cheerPoseIds() {
    return this._cyclePoseIds('cheer');
  }

  _thinkPoseIds() {
    return this._cyclePoseIds('think');
  }

  _phoneStandPoseIds() {
    return this._cyclePoseIds('phone_stand');
  }

  _phoneSitPoseIds() {
    return this._cyclePoseIds('phone_sit');
  }

  /** Monotonic eased one-shot 2D pose frame indexer with 16% tail-frame hold (prevents jump-back or rushed end). */
  _selectOneShotPoseFrame(ids, k, tailHold = 0.16) {
    if (!ids?.length) return null;
    const u = clamp(k, 0, 1);
    if (u >= 1 - tailHold) return ids[ids.length - 1];
    const norm = clamp(u / Math.max(0.01, 1 - tailHold), 0, 1);
    const eased = Math.pow(norm, 0.85);
    const idx = Math.min(ids.length - 1, Math.floor(eased * ids.length));
    return ids[idx];
  }

  /** Debounced cyclic 2D pose frame selector with deadband hysteresis to eliminate boundary 1-frame flicker. */
  _selectCyclicPoseFrame(key, ids, normPhase, deadband = 0.08) {
    if (!ids?.length) return null;
    const n = ids.length;
    const wrapped = ((normPhase % 1) + 1) % 1;
    const rawPos = wrapped * n;
    const candidate = Math.floor(rawPos) % n;
    const prev = this._poseFrameDebounce.get(key);
    if (prev === undefined || prev >= n) {
      this._poseFrameDebounce.set(key, candidate);
      return ids[candidate];
    }
    if (candidate === prev) return ids[prev];
    const frac = rawPos - Math.floor(rawPos);
    if ((prev + 1) % n === candidate) {
      if (frac < deadband * 0.5) return ids[prev];
    } else if ((candidate + 1) % n === prev) {
      if (1 - frac < deadband) return ids[prev];
    }
    this._poseFrameDebounce.set(key, candidate);
    return ids[candidate];
  }

  _syncPoseOverlay() {
    if (!this.live2dAdapter?.setPoseOverlay) return;
    if (this.effectiveProfile === 'eco') {
      if (this.live2dAdapter.activePose) this.live2dAdapter.setPoseOverlay(null);
      return;
    }
    const isChibi = this.scheme.includes('chibi');
    const navJellyActive = !!(this.navPlan && (
      this.navPlan.stage === 'jelly_swim'
      || (this.navPlan.stage === 'jelly_morph_out' && this.navPlan.morphSwapped)
      || (this.navPlan.stage === 'jelly_morph_in' && !this.navPlan.morphSwapped)
    ));
    if (navJellyActive && !this.dragState && !this.fallState) {
      const jellyIds = this._jellyPoseIds();
      if (jellyIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('jelly', jellyIds, this.jellyPhase / (2 * PI)));
        return;
      }
    }
    const navWalking = !!(this.navPlan && (this.navPlan.stage === 'horizontal' || this.navPlan.stage === 'approach_edge' || this.navPlan.stage === 'walk_ledge'));
    const walking = !!(this.walkState || navWalking || this.mode === 'walk' || this.mode === 'run');
    const isWaveActive = this.activeMotion?.id === 'wave' && !this.activeMotion.completed;
    const isStretchActive = this.activeMotion?.id === 'stretch' && !this.activeMotion.completed;
    const isYawnActive = this.activeMotion?.id === 'yawn' && !this.activeMotion.completed;
    const isDizzyActive = this.activeMotion?.id === 'dizzy' && !this.activeMotion.completed;
    const isTidyHairActive = this.activeMotion?.id === 'tidy_hair' && !this.activeMotion.completed;
    const isCheerActive = this.activeMotion?.id === 'cheer' && !this.activeMotion.completed;
    const isSleepActive = this.mode === 'sleep' || this.activeMotion?.id === 'sleep';
    const hasExplicitPosture = this.posture === 'sit' || this.posture === 'lie' || this.mode === 'sit' || this.mode === 'lie' || isSleepActive;
    const isThinkActive = (
      this.activityScene === 'think'
      || (this.pageState.thinking && !hasExplicitPosture && !this.activeMotion && this.clock >= this.roamHoldUntil)
    ) && !walking && !this.navPlan;
    // v4.0 Phase 5: Only explicit 'expr:<name>' showcase previews force Live2D face view;
    // regular dialog/action expressions keep the 2D Pose overlay active alongside emoteOverlay.
    const blockingExpr = this.expression !== 'neutral'
      && this.exprSource === 'preview'
      && this.exprUntil > this.clock;
    // 3-tier priority arbitration: only physics drag/fall, live lip-sync/listening, standalone expressions, or chibi yield to Live2D;
    // keeping the chat dialog open (pageState.dialogOpen) no longer kills 2D pose overlays.
    const forceLive2D = isChibi
      || this.dragState
      || this.fallState
      || this.pageState.listening
      || this.activityScene === 'speaking'
      || blockingExpr;
    if (forceLive2D) {
      this.live2dAdapter.setPoseOverlay(null);
      return;
    }
    // Active transition chain pose arbitration (e.g. dizzy_grounded -> dizzy_fall_*, while cushion/tumble/recover stay Live2D)
    if (this.transition?.isActive()) {
      const tSnap = this.transition.snapshot(this._transitionContext());
      if (tSnap) {
        const pureLive2DSteps = new Set([
          'impact_cushion', 'tumble_to_dizzy', 'dizzy_recover',
          'crouch_anticipate', 'air_jump', 'land', 'wake_stretch', 'decel_stop',
        ]);
        if (tSnap.poseGroup === 'dizzy_fall') {
          const dizzyIds = this._dizzyFallPoseIds();
          if (dizzyIds) {
            this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('dizzy_fall', dizzyIds, tSnap.k * 2.0));
            return;
          }
        } else if (pureLive2DSteps.has(tSnap.stepId)) {
          this.live2dAdapter.setPoseOverlay(null);
          return;
        }
      }
    }
    if (isDizzyActive) {
      const dizzyIds = this._dizzyFallPoseIds();
      if (dizzyIds) {
        // Direct entry from any arbitrary prior posture (stand/sit/lie/sleep/phone) with zero forced intermediate standing detour!
        const k = clamp(this.activeMotion.elapsed / Math.max(0.1, this.activeMotion.duration), 0, 1);
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('dizzy_fall', dizzyIds, k * 2.0));
        return;
      }
    }
    if (isTidyHairActive) {
      const tidyIds = this._tidyHairPoseIds();
      if (tidyIds) {
        const k = clamp(this.activeMotion.elapsed / Math.max(0.1, this.activeMotion.duration), 0, 1);
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('tidy_hair', tidyIds, k * 2.5));
        return;
      }
    }
    if (isCheerActive) {
      const cheerIds = this._cheerPoseIds();
      if (cheerIds) {
        const k = clamp(this.activeMotion.elapsed / Math.max(0.1, this.activeMotion.duration), 0, 1);
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('cheer', cheerIds, k * 3.0));
        return;
      }
    }
    if (isWaveActive) {
      const waveIds = this._wavePoseIds();
      if (waveIds) {
        const k = clamp(this.activeMotion.elapsed / Math.max(0.1, this.activeMotion.duration), 0, 1);
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('wave', waveIds, k * 2.5));
        return;
      }
    }
    if (isStretchActive) {
      const stretchIds = this._stretchPoseIds();
      if (stretchIds) {
        const k = clamp(this.activeMotion.elapsed / Math.max(0.1, this.activeMotion.duration), 0, 1);
        this.live2dAdapter.setPoseOverlay(this._selectOneShotPoseFrame(stretchIds, k, 0.16));
        return;
      }
    }
    if (isYawnActive) {
      const yawnIds = this._yawnPoseIds();
      if (yawnIds) {
        const k = clamp(this.activeMotion.elapsed / Math.max(0.1, this.activeMotion.duration), 0, 1);
        this.live2dAdapter.setPoseOverlay(this._selectOneShotPoseFrame(yawnIds, k, 0.16));
        return;
      }
    }
    if (walking) {
      const walkIds = this._walkPoseIds();
      if (walkIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('walk', walkIds, this.phase / (2 * PI)));
      } else {
        this.live2dAdapter.setPoseOverlay(null);
      }
      return;
    }
    if (this.navPlan && this.navPlan.stage !== 'vertical' && this.navPlan.stage !== 'climb_edge') {
      this.live2dAdapter.setPoseOverlay(null);
      return;
    }
    if (this.perch?.kind === 'point_at' || this.activeMotion?.id === 'point') {
      const pointIds = this._pointPoseIds();
      if (pointIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('point', pointIds, this.pointPhase / (2 * PI)));
      } else {
        this.live2dAdapter.setPoseOverlay('point');
      }
    } else if (this.mode === 'climb' || this.activeMotion?.id === 'climb') {
      const climbIds = this._climbPoseIds();
      if (climbIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('climb', climbIds, this.climbPhase / (2 * PI)));
      } else {
        this.live2dAdapter.setPoseOverlay('climb');
      }
    } else if (this.mode === 'sleep') {
      const sleepIds = this._sleepPoseIds();
      if (sleepIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('sleep', sleepIds, this.liePhase / (2 * PI)));
      } else {
        const lieIds = this._liePoseIds();
        this.live2dAdapter.setPoseOverlay(lieIds ? lieIds[0] : 'lie');
      }
    } else if (this.posture === 'lie' || this.mode === 'lie') {
      const lieIds = this._liePoseIds();
      if (lieIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('lie', lieIds, this.liePhase / (2 * PI)));
      } else {
        this.live2dAdapter.setPoseOverlay('lie');
      }
    } else if (this.activityScene === 'phone_browse' && !(this.activeMotion && !this.activeMotion.completed)) {
      const wantSit = this.phoneVariant === 'sit';
      const phoneIds = wantSit
        ? (this._phoneSitPoseIds() ?? this._phoneStandPoseIds())
        : (this._phoneStandPoseIds() ?? this._phoneSitPoseIds());
      if (phoneIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('phone', phoneIds, this.clock * 0.48));
      } else {
        this.live2dAdapter.setPoseOverlay(null);
      }
    } else if (this.posture === 'sit' || this.mode === 'sit') {
      const sitIds = this._sitPoseIds();
      if (sitIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('sit', sitIds, this.sitPhase / (2 * PI)));
      } else {
        this.live2dAdapter.setPoseOverlay('sit');
      }
    } else if (isThinkActive) {
      const thinkIds = this._thinkPoseIds();
      if (thinkIds) {
        this.live2dAdapter.setPoseOverlay(this._selectCyclicPoseFrame('think', thinkIds, this.clock * 0.42));
      } else {
        this.live2dAdapter.setPoseOverlay(null);
      }
    } else {
      this.live2dAdapter.setPoseOverlay(null);
    }
  }

  _applyActivityDirector() {
    if (this.dragState || this.effectiveProfile === 'eco') return;

    if (this.pageState.dialogOpen || this.pageState.listening || this.activityScene === 'speaking') {
      if (this.activityScene === 'speaking') {
        this.posture = 'stand';
        this.mode = 'idle';
      }
      this.live2dAdapter?.setActiveProp?.(this.perch?.kind === 'point_at' ? 'pointer_star' : null);
      this.live2dAdapter?.setOverrideParameters?.(
        this.activityScene === 'speaking' ? sceneBoneOverrides('speaking', this.clock) : this._postureOverrides(),
      );
      this._syncPoseOverlay();
      return;
    }

    if (this.perch?.kind === 'point_at') {
      this.live2dAdapter?.setActiveProp?.('pointer_star');
      this.live2dAdapter?.setOverrideParameters?.({ ParamAngleZ4: -0.45, ParamAngleX: 12, ParamAngleX2: 12 });
      this._syncPoseOverlay();
      return;
    }

    if (this.activityScene === 'phone_browse') {
      const hasDedicatedPhone = !!(this._phoneStandPoseIds() || this._phoneSitPoseIds());
      const wantSit = this.phoneVariant === 'sit' && !!this._phoneSitPoseIds();
      this.posture = wantSit ? 'sit' : 'stand';
      this.mode = wantSit ? 'sit' : 'idle';
      this.live2dAdapter?.setActiveProp?.(hasDedicatedPhone ? null : 'phone');
      this.live2dAdapter?.setEmoteOverlay?.(hasDedicatedPhone ? 'phone' : null);
      this.live2dAdapter?.setOverrideParameters?.(sceneBoneOverrides('phone_browse', this.clock));
      this._syncPoseOverlay();
      return;
    }
    if (this.activityScene === 'desk_work') {
      this.live2dAdapter?.setActiveProp?.('desk_laptop');
      this.posture = 'sit';
      this.mode = 'sit';
      this.live2dAdapter?.setOverrideParameters?.(sceneBoneOverrides('desk_work', this.clock));
      this._syncPoseOverlay();
      return;
    }
    if (this.activityScene === 'inspect') {
      this.posture = 'stand';
      this.mode = 'idle';
      this.live2dAdapter?.setActiveProp?.(null);
      this.live2dAdapter?.setOverrideParameters?.(sceneBoneOverrides('inspect', this.clock));
      this._syncPoseOverlay();
      return;
    }
    if (this.activityScene === 'think' || (this.pageState.thinking && this.posture === 'stand' && !this.activeMotion && this.clock >= this.roamHoldUntil)) {
      this.posture = 'stand';
      this.mode = 'idle';
      this.live2dAdapter?.setActiveProp?.(null);
      this.live2dAdapter?.setEmoteOverlay?.('thinking');
      this.live2dAdapter?.setOverrideParameters?.(sceneBoneOverrides('think', this.clock));
      this._syncPoseOverlay();
      return;
    }

    if (!(this.activeMotion?.id === 'dizzy' && !this.activeMotion.completed)) {
      this.live2dAdapter?.setEmoteOverlay?.(null);
    }
    this.live2dAdapter?.setActiveProp?.(null);
    const ctx = this.contextSignal;
    if (ctx) {
      if (ctx.highLoad) {
        this.onPetAct('worried');
        this.live2dAdapter?.setOverrideParameters?.({ ParamAngleZ: -6, ParamBreath: 0.9 });
        this._syncPoseOverlay();
        return;
      }
      if (ctx.nowPlaying) {
        this.live2dAdapter?.setOverrideParameters?.({ fase98: 1, fase19: 1, ParamBodyAngleX2: 0.4 });
        this._syncPoseOverlay();
        return;
      }
      if (ctx.lateNight && (ctx.idleSeconds ?? 0) > 180) {
        this.posture = 'lie';
        this.mode = 'sleep';
        this.live2dAdapter?.setOverrideParameters?.({ ParamAngleZ4: 0.55, ParamEyeLOpen: 0, ParamEyeROpen: 0 });
        this._syncPoseOverlay();
        return;
      }
      if (
        (ctx.category === 'coding' || ctx.category === 'writing' || ctx.category === 'creative')
        && this.roamMode === 'free'
        && this.posture === 'stand'
        && this.mode === 'idle'
        && !this.perch
        && !this.walkState
        && !this.navPlan
        && !this.activeMotion
        && this.clock >= this.roamHoldUntil
        && this.clock >= this.nextAutoPerchAt
      ) {
        const ledge = this._bestActiveWindowLedge();
        if (ledge) {
          this.nextAutoPerchAt = this.clock + 240;
          this._navigateToLedge(ledge, false, null);
        }
      }
    }

    this.live2dAdapter?.setOverrideParameters?.(this._postureOverrides());
    this._syncPoseOverlay();
  }

  _postureOverrides() {
    if (this.posture === 'sit') return { ParamBodyAngleY3: -5, ParamBodyAngleY2: -5 };
    if (this.posture === 'lie') return { ParamAngleZ3: 0.65, ParamBodyAngleY3: -7 };
    return {};
  }

  /** v4.0 Phase 5: 4-level priority expression scheduler (P0 physics > P1 explicit/dialog/preview > P2 action > P3 ambient). */
  _applyExpression(id, opts = {}) {
    const key = String(id || 'neutral').toLowerCase();
    const priority = typeof opts.priority === 'number' ? opts.priority : EXPR_PRIORITY.EXPLICIT;
    const source = opts.source ?? (key === 'neutral' ? 'none' : 'explicit');
    const force = opts.force === true;
    const activeNonNeutral = this.expression !== 'neutral'
      && (this.exprUntil === 0 || this.exprUntil > this.clock || (this.exprSource === 'dialog' && this.dialogExpressionHold));
    if (!force && key !== 'neutral' && activeNonNeutral && priority > this.exprPriority) {
      return false;
    }
    let resolvedLive2d = null;
    if (!opts.target && !this.expressionMap[key]) {
      const candidates = DEFAULT_EXPRESSION_MAP[key]?.live2d;
      const modelExprKeys = this.model?.expressions && typeof this.model.expressions === 'object'
        ? Object.keys(this.model.expressions)
        : [];
      if (Array.isArray(candidates) && modelExprKeys.length > 0) {
        const lowerMap = new Map(modelExprKeys.map((k) => [k.toLowerCase(), k]));
        for (const cand of candidates) {
          const hit = lowerMap.get(String(cand).toLowerCase());
          if (hit) { resolvedLive2d = hit; break; }
        }
      }
    }
    const target = opts.target ?? (this.expressionMap[key] ?? resolvedLive2d ?? DEFAULT_EXPRESSION_MAP[key]?.live2d?.[0] ?? key);
    const accent = opts.accent ?? (DEFAULT_EXPRESSION_MAP[key]?.accent ?? null);
    const fadeOpts = {
      fadeIn: opts.fadeIn ?? 0.22,
      fadeOut: opts.fadeOut ?? 0.28,
    };
    const nextUntil = key === 'neutral'
      ? 0
      : (opts.holdUntilDialogEnd ? this.clock + 20 : (opts.duration > 0 ? this.clock + opts.duration : 0));
    // Avoid restarting/flickering when the same expression is re-applied at equal or lower priority
    if (!force && key !== 'neutral' && key === this.expression && priority >= this.exprPriority) {
      if (nextUntil === 0 || (this.exprUntil > 0 && nextUntil > this.exprUntil)) {
        this.exprUntil = nextUntil;
      }
      if (opts.emote !== undefined) this.live2dAdapter?.setEmoteOverlay?.(opts.emote);
      return true;
    }
    this.expression = key;
    this.expressionTarget = key === 'neutral' ? 'neutral' : target;
    this.expressionAccent = key === 'neutral' ? null : accent;
    this.exprPriority = key === 'neutral' ? EXPR_PRIORITY.AMBIENT : priority;
    this.exprSource = key === 'neutral' ? 'none' : source;
    this.exprUntil = nextUntil;
    this.threeVrmAdapter?.setExpression?.(this.expressionTarget);
    this.live2dAdapter?.setExpression?.(this.expressionTarget, fadeOpts);
    const emoteVal = opts.emote !== undefined ? opts.emote : (key === 'neutral' ? null : key);
    this.live2dAdapter?.setEmoteOverlay?.(emoteVal);
    return true;
  }

  /** Sets the P3 ambient baseline expression; never overrides active P0/P1/P2 expressions. */
  setAmbientMood(mood) {
    const raw = mood && typeof mood === 'object' ? mood.expression : mood;
    const key = typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'neutral';
    const intensity = mood && typeof mood === 'object' && typeof mood.intensity === 'number' && Number.isFinite(mood.intensity)
      ? Math.max(0, Math.min(1, mood.intensity))
      : (key === 'neutral' ? 0 : 0.5);
    this.ambientExpression = key;
    this.ambientIntensity = intensity;
    const hasHigherPriority = this.exprPriority < EXPR_PRIORITY.AMBIENT
      && this.expression !== 'neutral'
      && (
        (this.exprSource === 'dialog' && this.dialogExpressionHold)
        || this.exprUntil > this.clock
        || (this.exprUntil === 0 && this.exprSource === 'physics')
      );
    if (hasHigherPriority) return false;
    return this._resetToAmbient();
  }

  /** Falls back to the current P3 ambient expression (or neutral when unset). */
  _resetToAmbient(opts = {}) {
    const fallback = this.ambientExpression || 'neutral';
    const applied = this._applyExpression(fallback, {
      force: true,
      priority: EXPR_PRIORITY.AMBIENT,
      source: fallback === 'neutral' ? 'none' : 'ambient',
      duration: 0,
      emote: opts.emote !== undefined ? opts.emote : null,
    });
    this.dirty = true;
    return applied;
  }

  /** v4.0 Phase 5: Hold active dialog expressions until the say bubble ends, then fade out after a 1.2s tail. */
  setDialogActive(active) {
    const next = !!active;
    if (this.dialogExpressionHold === next) return;
    this.dialogExpressionHold = next;
    if (!next && this.expression !== 'neutral' && this.exprSource === 'dialog') {
      this.exprUntil = this.clock + 1.2;
      this.exprSource = 'explicit';
      this.dirty = true;
    }
  }

  onPetAct(actionName) {
    let rawName = String(actionName ?? '').trim();
    let forceExpression = false;
    if (rawName.toLowerCase().startsWith('expr:')) {
      forceExpression = true;
      rawName = rawName.slice(5).trim();
    }
    if (!forceExpression && (rawName === 'phone_browse' || rawName === 'think' || rawName === 'inspect')) {
      this.lastActionAt = this.clock;
      this.roamHoldUntil = Math.max(this.roamHoldUntil, this.clock + 55);
      this.transition?.cancel(this._transitionContext());
      this.walkState = null;
      this.navPlan = null;
      this.activeMotion = null;
      this._pendingActionExpr = null;
      this.live2dAdapter?.setMorphEffect?.(null);
      this.speed = 0;
      this.setActivityScene(rawName);
      this.dirty = true;
      return true;
    }
    let resolved = null;
    if (forceExpression) {
      const k = rawName.toLowerCase();
      const target = this.expressionMap[k] ?? DEFAULT_EXPRESSION_MAP[k]?.live2d?.[0] ?? k;
      if (k) {
        resolved = { kind: 'expression', id: k, target, accent: DEFAULT_EXPRESSION_MAP[k]?.accent ?? null };
      }
    } else {
      resolved = resolveAvatarAction(rawName, {
        motionMap: this.motionMap,
        expressionMap: this.expressionMap,
        parsed: this.model,
      });
    }
    if (!resolved) return false;

    if (resolved.kind === 'expression') {
      if (resolved.id === 'neutral') {
        this._applyExpression('neutral', { force: true });
      } else if (forceExpression) {
        this._applyExpression(resolved.id, {
          target: resolved.target,
          accent: resolved.accent,
          priority: EXPR_PRIORITY.EXPLICIT,
          source: 'preview',
          duration: 6.0,
          force: true,
        });
      } else {
        const holdDialog = this.dialogExpressionHold;
        const dur = resolved.id === 'sleepy' ? 4.4 : 3.2;
        this._applyExpression(resolved.id, {
          target: resolved.target,
          accent: resolved.accent,
          priority: EXPR_PRIORITY.EXPLICIT,
          source: holdDialog ? 'dialog' : 'explicit',
          duration: dur,
          holdUntilDialogEnd: holdDialog,
        });
      }
      if (this.effectiveProfile !== 'eco') {
        this.sqv += resolved.id === 'surprised' ? -2.2 : 0.8;
        if (resolved.id === 'love') {
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnParticles?.('heart', m.cx, m.headTopY + 12, 4);
        }
      }
      this._syncPoseOverlay();
      this.dirty = true;
      return true;
    }

    if (resolved.flipFacing) this.facing *= -1;
    this.lastActionAt = this.clock;
    // User/explicit action grants a roam grace window so autonomous roaming won't immediately override it
    this.roamHoldUntil = Math.max(this.roamHoldUntil, this.clock + 55);
    // Cancel active transition, walk/navPlan, stale P2/P3 expressions (preserving valid P1 dialog/explicit expressions), and lingering scene overlays
    if (resolved.id !== 'turn') {
      this.transition?.cancel(this._transitionContext());
      this.walkState = null;
      this.navPlan = null;
      this._pendingActionExpr = null;
      this.live2dAdapter?.setMorphEffect?.(null);
      this.speed = 0;
      if (this.expression !== 'neutral' && (this.exprPriority >= EXPR_PRIORITY.ACTION || this.exprSource === 'preview') && this.exprUntil > 0) {
        this._resetToAmbient();
      }
      if (this.activityScene === 'phone_browse' || this.activityScene === 'think' || this.activityScene === 'inspect' || this.activityScene === 'desk_work') {
        this.activityScene = 'idle';
        if (!this.playfulActive) this.live2dAdapter?.setActiveProp?.(null);
        if (this.exprPriority >= EXPR_PRIORITY.ACTION) this.live2dAdapter?.setEmoteOverlay?.(null);
      }
    }
    if (resolved.id === 'dizzy' && this.effectiveProfile !== 'eco') {
      this.live2dAdapter?.prewarmPoseGroup?.('dizzy_fall');
      this.sqv += 1.5;
      this.live2dAdapter?.spawnParticles?.('dust', this.x + this.facing * 10, this.y - 4, 5);
      this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 34, 4);
    }
    // Chained jump_cycle (crouch_anticipate -> air_jump held until touchdown -> land) in vivid/balanced modes
    if ((resolved.id === 'jump' || resolved.id === 'hop') && this.effectiveProfile !== 'eco' && !this.dragState && !this.fallState) {
      this.posture = 'stand';
      this.crouchState = null;
      this.transition.start(
        createJumpCycleChain({
          jumpV: resolved.id === 'jump' ? 680 : 440,
          jumpVx: resolved.id === 'jump' ? this.facing * 36 : 0,
        }),
        this._transitionContext(),
      );
    }
    this.activeMotion = {
      id: resolved.id,
      target: resolved.target,
      elapsed: 0,
      duration: Math.max(0.1, resolved.duration),
      lasting: !!resolved.lasting,
      pose: resolved.pose,
    };
    const prevMode = this.mode;
    const prevPosture = this.posture;
    if (resolved.id === 'sit') {
      this.mode = 'sit';
      this.posture = 'sit';
      if (prevPosture !== 'sit' && this.effectiveProfile !== 'eco') {
        this.transition.start(createPostureBridgeChain('posture_crouch_prep', { poseGroup: 'sit' }), this._transitionContext());
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 24, 3);
      }
    }
    else if (resolved.id === 'sleep') {
      this.mode = 'sleep';
      this.posture = 'lie';
      if (prevMode !== 'sleep' && this.effectiveProfile !== 'eco') {
        this.transition.start(createPostureBridgeChain('posture_crouch_prep', { poseGroup: 'sleep' }), this._transitionContext());
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 24, 3);
      }
    }
    else if (resolved.id === 'lie') {
      this.mode = 'lie';
      this.posture = 'lie';
      if (prevMode !== 'lie' && this.effectiveProfile !== 'eco') {
        this.transition.start(createPostureBridgeChain('posture_crouch_prep', { poseGroup: 'lie' }), this._transitionContext());
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 24, 3);
      }
    }
    else if (resolved.id === 'climb') { this.mode = 'climb'; this.posture = 'stand'; }
    else if (resolved.id === 'point') { this.mode = 'point'; this.posture = 'stand'; }
    else if (resolved.id === 'turn') { /* preserve current posture/mode while flipping facing smoothly */ }
    else if (resolved.id === 'stand') {
      this.mode = 'idle';
      this.posture = 'stand';
      if ((prevMode === 'sleep' || prevMode === 'lie' || prevPosture === 'lie') && this.effectiveProfile !== 'eco') {
        this.transition.start(createPostureBridgeChain('wake_stretch'), this._transitionContext());
      } else if (prevPosture !== 'stand' && this.effectiveProfile !== 'eco') {
        this.sqv -= 1.2;
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 24, 3);
      }
    }
    else {
      // Standing body motions (wave/bow/nod/dance/spin/dizzy/etc.) exit sit/lie overlay smoothly
      this.posture = 'stand';
      this.mode = 'idle';
      if (prevPosture !== 'stand' && this.effectiveProfile !== 'eco') {
        this.sqv -= 0.9;
      }
    }

    const hasDedicatedDizzyFall = resolved.id === 'dizzy' && !this.scheme.includes('chibi') && !!this._dizzyFallPoseIds();
    this.threeVrmAdapter?.playMotion?.(resolved.target ?? resolved.id);
    if (!hasDedicatedDizzyFall) {
      this.live2dAdapter?.playMotion?.(resolved.target ?? resolved.id);
    }

    // v4.0 Phase 5 Action <-> Expression Auto-Synergy with triggerAtK scheduling & P2 priority arbitration
    if (this.effectiveProfile !== 'eco' && this.model?.format === 'live2d-v3') {
      const rawPaired = ACTION_EXPRESSION_MAP[resolved.id] ?? null;
      const cfg = ACTION_EXPRESSION_CONFIG[resolved.id] ?? (rawPaired ? { expr: rawPaired, triggerAtK: 0, holdAfterSec: 0.4, emote: rawPaired } : null);
      if (cfg) {
        if (cfg.triggerAtK > 0 && !resolved.lasting) {
          this._pendingActionExpr = { motionId: resolved.id, cfg, duration: resolved.duration, fired: false };
        } else {
          this._applyExpression(cfg.expr, {
            priority: EXPR_PRIORITY.ACTION,
            source: 'action',
            duration: resolved.lasting ? 0 : Math.max(2.6, resolved.duration + (cfg.holdAfterSec ?? 0.4)),
            emote: cfg.emote,
          });
        }
        if (cfg.expr === 'love' || resolved.id === 'heart_pose') {
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnParticles?.('heart', m.cx, m.headTopY + 10, 4);
        } else if (resolved.id === 'wave' || resolved.id === 'cheer' || resolved.id === 'hold_star' || resolved.id === 'celebrate') {
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnSparkles?.(m.cx, m.headTopY + 14, 5);
        }
      } else if (resolved.id === 'stand' && (prevMode === 'sleep' || prevMode === 'lie' || (this.expression !== 'neutral' && this.exprPriority >= EXPR_PRIORITY.ACTION))) {
        this._applyExpression('neutral', { force: true });
      }
    } else if (this.model?.format === 'live2d-v3') {
      if (resolved.id === 'sleep' && this.model.expressions?.sleepy) this.live2dAdapter?.setExpression?.('sleepy');
      else if (resolved.id === 'dizzy' && this.model.expressions?.dizzy) this.live2dAdapter?.setExpression?.('dizzy');
      else if (resolved.id === 'stand' && (prevMode === 'sleep' || prevMode === 'lie') && this.model.expressions?.neutral) {
        this._applyExpression('neutral', { force: true });
      }
    }
    if (this.effectiveProfile !== 'eco') {
      this.live2dAdapter?.setOverrideParameters?.(this._postureOverrides());
      this._syncPoseOverlay();
    }
    this.dirty = true;
    return true;
  }

  do(word) {
    return this.onPetAct(word);
  }

  talk() {
    // Speaking lip-sync is disabled; preserve active 2D pose overlays without waking extra redraws.
  }

  walk(targetX, run, walkId) {
    if (this.dragState) return false;
    const wasSitting = this.posture === 'sit';
    const prevFacing = this.facing;
    this.transition?.cancel(this._transitionContext());
    this.navPlan = null;
    this.activeMotion = null;
    this._pendingActionExpr = null;
    // Preserve valid P1 dialog/explicit expressions across walk(); only clear stale P2/P3 action expressions.
    if (this.expression !== 'neutral' && (this.exprPriority >= EXPR_PRIORITY.ACTION || this.exprSource === 'preview') && this.exprUntil > 0) {
      this._resetToAmbient();
    }
    this.live2dAdapter?.setMorphEffect?.(null);
    if (this.perch?.kind === 'point_at') this.live2dAdapter?.setActiveProp?.(null);
    this.perch = null;
    this.posture = 'stand';
    const b = this.boundsFn();
    this.y = clamp(b.floorY, this._minY(), this._maxY());
    this.surfaceY = this.y;
    const clamped = clamp(targetX, this._minX(), this._maxX());
    const nextDir = clamped >= this.x ? 1 : -1;
    // Smooth momentum handover when reversing direction mid-walk instead of abrupt velocity snap;
    // when starting from stationary, align renderFacing immediately so walk-left never squishes in the first 140ms!
    if (nextDir !== prevFacing && this.speed > 12) {
      this.speed *= 0.25;
    } else if (this.speed <= 12) {
      this.phase = 0;
      this.renderFacing = nextDir;
    }
    if (wasSitting && this.effectiveProfile !== 'eco') this.sqv -= 1.3;
    if (walkId) this.roamHoldUntil = Math.max(this.roamHoldUntil, this.clock + 55);
    this.lastActionAt = this.clock;
    this.walkState = { targetX: clamped, run: !!run, id: walkId, speed: run ? 280 : 128 };
    this.walkElapsed = 0;
    this.skid = false;
    this.facing = nextDir;
    this.mode = run ? 'run' : 'walk';
    if (this.effectiveProfile !== 'eco') {
      if (!this._walkPoseIds()) this.live2dAdapter?.playMotion?.(run ? 'Run' : 'Walk');
      this.live2dAdapter?.setOverrideParameters?.({});
      this._syncPoseOverlay();
    }
    this.dirty = true;
    return true;
  }

  move(args, walkId) {
    if (this.dragState) return false;
    const to = args?.to;
    const run = !!args?.run;
    const params = args?.params ?? {};
    const b = this.boundsFn();

    if (to === 'dock') {
      const dock = this.desktopMap?.dock;
      const icons = this.desktopMap?.dockIcons ?? [];
      let targetX = b.W * 0.5;
      let targetY = b.floorY;
      if (dock) {
        targetY = dock.edge === 'bottom' ? clamp(dock.y - 16, this._minY(), this._maxY()) : b.floorY;
        const slot = typeof params.slot === 'number' ? Math.round(params.slot) : -1;
        if (slot >= 0 && icons[slot]) {
          targetX = icons[slot].x + icons[slot].w / 2;
        } else {
          targetX = clamp(this.x, Math.max(this._minX(), dock.x + 24), Math.min(this._maxX(), dock.x + dock.w - 24));
        }
      }
      const postureCode = typeof params.posture === 'number' ? Math.round(params.posture) : 1;
      const posture = postureCode === 2 ? 'lie' : postureCode === 0 ? 'stand' : 'sit';
      this._startNavPlan({
        id: walkId,
        targetX: clamp(targetX, this._minX(), this._maxX()),
        targetY,
        run,
        climb: false,
        finishPosture: posture,
        perch: { kind: 'dock', y: targetY, x0: dock?.x ?? 0, x1: dock ? dock.x + dock.w : b.W },
      });
      return true;
    }

    if (to === 'jelly-swim' || to === 'jelly_swim') {
      const ledge = this._bestActiveWindowLedge();
      if (typeof params.x === 'number' && typeof params.y === 'number') {
        const tx = clamp(params.x * b.W / 100, this._minX(), this._maxX());
        const ty = clamp(params.y * b.H / 100, this._perchMinY(), this._maxY());
        this._startJellySwimPlan({
          id: walkId,
          targetX: tx,
          targetY: ty,
          finishPosture: params.posture === 'sit' ? 'sit' : 'stand',
          perch: null,
        });
        return true;
      }
      if (ledge && ledge.y >= 24) {
        const mid = clamp((ledge.x0 + ledge.x1) / 2, ledge.x0 + 52, Math.max(ledge.x0 + 52, ledge.x1 - 52));
        const seatX = clamp(mid, this._minX(), this._maxX());
        const safeY = clamp(ledge.y, this._perchMinY(), this._maxY());
        this._startJellySwimPlan({
          id: walkId,
          targetX: seatX,
          targetY: safeY,
          finishPosture: 'sit',
          perch: { kind: 'window_top', id: ledge.winId, y: safeY, x0: ledge.x0, x1: ledge.x1 },
        });
        return true;
      }
      // No open window ledge: gracefully swim as Star-Moon Jellyfish to opposite side of screen & settle cleanly
      const altX = this.x < b.W * 0.5
        ? clamp(b.W * (0.62 + Math.random() * 0.2), this._minX(), this._maxX())
        : clamp(b.W * (0.18 + Math.random() * 0.2), this._minX(), this._maxX());
      this._startJellySwimPlan({
        id: walkId,
        targetX: altX,
        targetY: clamp(b.floorY, this._minY(), this._maxY()),
        finishPosture: 'sit',
        perch: null,
      });
      return true;
    }

    if (to === 'window-top' || to === 'window_top') {
      const ledge = this._bestActiveWindowLedge();
      if (!ledge) {
        this.emit('interrupted', { walkId, x: Math.round(this.x), by: 'no-window' });
        return true;
      }
      if (ledge.y < 24) {
        this.emit('interrupted', { walkId, x: Math.round(this.x), by: 'window-edge-tight' });
        return true;
      }
      const style = (params.style === 'climb' || params.style === 'jump' || params.style === 'float' || params.style === 'jelly')
        ? params.style
        : 'jelly';
      this._navigateToLedge(ledge, run, walkId, style);
      return true;
    }

    if (to === 'folder') {
      const icons = this.desktopMap?.desktopIcons ?? [];
      if (!icons.length) {
        const by = this.desktopMap?.trusted === false ? 'no-folder-permission' : 'no-folder';
        this.emit('interrupted', { walkId, x: Math.round(this.x), by });
        return true;
      }
      const idx = typeof params.index === 'number' ? clamp(Math.round(params.index), 0, icons.length - 1) : 0;
      const folder = icons[idx];
      const safeY = clamp(folder.y + 6, this._perchMinY(), this._maxY());
      this._startJellySwimPlan({
        id: walkId,
        targetX: clamp(folder.x + folder.w / 2, this._minX(), this._maxX()),
        targetY: safeY,
        finishPosture: 'sit',
        perch: { kind: 'folder', id: folder.name, y: safeY, x0: folder.x, x1: folder.x + folder.w },
      });
      return true;
    }

    if (to === 'point-at' || to === 'point_at') {
      const px = typeof params.x === 'number' ? clamp(params.x, 0, 100) * b.W / 100 : b.W * 0.5;
      const py = typeof params.y === 'number' ? clamp(params.y, 0, 100) * b.H / 100 : b.H * 0.5;
      const side = px > b.W * 0.5 ? -1 : 1;
      const standX = clamp(px + side * 96, this._minX(), this._maxX());
      const standY = clamp(py + 48, this._minY(), Math.min(b.floorY, this._maxY()));
      this._startNavPlan({
        id: walkId,
        targetX: standX,
        targetY: standY,
        run: true,
        climb: false,
        finishPosture: 'stand',
        faceTargetX: px,
        perch: { kind: 'point_at', y: standY, x0: standX - 20, x1: standX + 20, pointTarget: { x: px, y: py }, retreatAt: this.clock + 5.0 },
      });
      return true;
    }

    return false;
  }

  _bestActiveWindowLedge() {
    const b = this.boundsFn();
    const ledges = Array.isArray(b.ledges) ? b.ledges : [];
    const wins = Array.isArray(b.windows) ? b.windows : [];
    const activeWin = wins.find((w) => w.active);
    // Relax minLedgeY to max(88, visibleH * 0.28) so 2.0x+ scale never filters out real macOS windows
    const minLedgeY = this._minLedgeY();
    let wide = ledges.filter((l) => (l.x1 - l.x0) >= 120 && l.y >= minLedgeY && l.y < b.floorY - 30);
    if (!wide.length) {
      // Fallback for tall windows hugging the top menu bar (y >= 24px)
      wide = ledges.filter((l) => (l.x1 - l.x0) >= 120 && l.y >= 24 && l.y < b.floorY - 30);
    }
    if (activeWin) {
      const onActive = wide.find((l) => Math.abs(l.y - activeWin.y0) <= 6 && l.x1 > activeWin.x0 && l.x0 < activeWin.x1);
      if (onActive) return { ...onActive, winId: activeWin.id };
    }
    return wide[0] ? { ...wide[0], winId: wins[0]?.id ?? null } : null;
  }

  _startJellySwimPlan(plan) {
    if (this.effectiveProfile === 'eco' || !this._jellyPoseIds()) {
      this._startNavPlan({
        id: plan.id ?? null,
        targetX: plan.targetX,
        targetY: plan.targetY,
        run: false,
        climb: false,
        navStyle: 'float',
        finishPosture: plan.finishPosture ?? 'sit',
        perch: plan.perch ?? null,
      });
      return;
    }
    this.walkState = null;
    this.activeMotion = null;
    this.perch = null;
    this.speed = 0;
    this.lastActionAt = this.clock;
    this.jellyPhase = 0;
    if (plan.id) this.roamHoldUntil = Math.max(this.roamHoldUntil, this.clock + 55);
    const startX = this.x;
    const startY = this.y;
    const destX = clamp(plan.targetX, this._minX(), this._maxX());
    const destY = clamp(plan.targetY, this._perchMinY(), this._maxY());
    const dist = Math.hypot(destX - startX, destY - startY);
    const dur = clamp(0.95 + dist * 0.0022, 1.05, 2.85);
    const archLift = clamp(72 + dist * 0.16, 68, 175);
    const minCtrlY = Math.max(54, Math.min(startY, destY) - archLift);
    const ctrlX = (startX + destX) * 0.5 + (destX >= startX ? -24 : 24);
    this.facing = destX >= startX ? 1 : -1;
    this.renderFacing = this.facing;
    this.mode = 'jelly';
    this.navPlan = {
      id: plan.id ?? null,
      stage: 'jelly_morph_out',
      navStyle: 'jelly',
      morphElapsed: 0,
      morphDur: 0.42,
      morphSwapped: false,
      targetX: destX,
      targetY: destY,
      finishPosture: plan.finishPosture ?? 'sit',
      perch: plan.perch ?? null,
      swim: {
        startX,
        startY,
        ctrlX,
        ctrlY: minCtrlY,
        destX,
        destY,
        u: 0,
        dur,
        nextTrailAt: 0,
      },
    };
    const m = this._boxMetrics();
    const cy = m.visBottomY - m.visibleH * 0.48;
    this.live2dAdapter?.spawnParticles?.('morph_ring', m.cx, cy, 2);
    this.live2dAdapter?.spawnParticles?.('bubble', m.cx, cy, 10);
    this.live2dAdapter?.spawnSparkles?.(m.cx, cy, 8);
    this.live2dAdapter?.setMorphEffect?.({ phase: 'out', progress: 0 });
    this.dirty = true;
  }

  _navigateToLedge(ledge, run, walkId, style = 'jelly') {
    const b = this.boundsFn();
    const mid = clamp((ledge.x0 + ledge.x1) / 2, ledge.x0 + 52, Math.max(ledge.x0 + 52, ledge.x1 - 52));
    const seatX = clamp(mid, this._minX(), this._maxX());
    const safeY = clamp(ledge.y, this._perchMinY(), this._maxY());
    if (style === 'jelly' || style === 'auto') {
      this._startJellySwimPlan({
        id: walkId,
        targetX: seatX,
        targetY: safeY,
        finishPosture: 'sit',
        perch: { kind: 'window_top', id: ledge.winId, y: safeY, x0: ledge.x0, x1: ledge.x1 },
      });
      return;
    }
    const visibleH = this._visibleHeight();
    // Tight top clearance: standing/walking upright on this ledge would clip the head against the screen top / menu bar
    const topTight = safeY < visibleH + 16;
    const minX = this._minX();
    const maxX = this._maxX();
    const halfW = this._visibleBounds().halfWidthRatio * this._stageSize();
    const leftMargin = ledge.x0;
    const rightMargin = b.W - ledge.x1;
    const sideNeed = Math.max(56, halfW + 14);
    const leftClear = leftMargin >= sideNeed;
    const rightClear = rightMargin >= sideNeed;

    const rise = this.y - safeY;
    let chosen = style === 'climb'
      ? 'climb'
      : style === 'jump'
        ? 'jump'
        : style === 'float'
          ? 'float'
          : (rise > 140 ? 'float' : 'jump');
    // If both left and right edges of a wide/maximized window hug the screen borders in 'auto' mode,
    // prefer graceful float-leap from inside the screen instead of squeezing against the border.
    if (style === 'auto' && chosen === 'climb' && !leftClear && !rightClear) {
      chosen = 'float';
    }

    if (chosen === 'float' && rise > 20 && this.effectiveProfile !== 'eco') {
      // Graceful Star-Moon Jellyfish float-leap: approach to comfortable arc distance, bloom starlight, glide softly onto ledge
      const horizDist = Math.abs(seatX - this.x);
      let takeoffX = this.x;
      if (horizDist > 260) {
        takeoffX = clamp(seatX - Math.sign(seatX - this.x) * 165, minX, maxX);
      }
      this._startNavPlan({
        id: walkId,
        targetX: seatX,
        targetY: safeY,
        takeoffX,
        topTight,
        run,
        climb: false,
        navStyle: 'float',
        finishPosture: 'sit',
        perch: { kind: 'window_top', id: ledge.winId, y: safeY, x0: ledge.x0, x1: ledge.x1 },
      });
      return;
    }

    if (chosen === 'climb' && rise > 28 && this.effectiveProfile !== 'eco') {
      const leftEdge = clamp(ledge.x0 - 10, minX, maxX);
      const rightEdge = clamp(ledge.x1 + 10, minX, maxX);
      let edgeX;
      if (leftClear && !rightClear) {
        edgeX = leftEdge;
      } else if (rightClear && !leftClear) {
        edgeX = rightEdge;
      } else if (!leftClear && !rightClear) {
        // Both sides are close to the screen border: pick the wider margin and keep body strictly inside [minX, maxX]
        edgeX = rightMargin > leftMargin ? rightEdge : leftEdge;
      } else {
        edgeX = Math.abs(this.x - leftEdge) <= Math.abs(this.x - rightEdge) ? leftEdge : rightEdge;
      }
      const climbFace = edgeX <= seatX ? 1 : -1;
      // Mantle hop MUST ALWAYS land right beside the climb corner (~45-55px), NEVER teleport 500px across the window!
      const mantleX = climbFace > 0
        ? clamp(ledge.x0 + 44, minX, seatX)
        : clamp(ledge.x1 - 44, seatX, maxX);
      // When top clearance is tight, seat naturally right at the climbed corner (zero teleport, zero headless walking!)
      const finalSeatX = topTight ? mantleX : seatX;
      const climbStopY = topTight ? Math.max(safeY + 14, Math.min(this.y - 24, visibleH + 10)) : (safeY + 14);
      this._startNavPlan({
        id: walkId,
        targetX: finalSeatX,
        targetY: safeY,
        edgeX,
        mantleX,
        climbFace,
        climbStopY,
        topTight,
        run,
        climb: true,
        navStyle: 'climb',
        initialStage: 'approach_edge',
        finishPosture: 'sit',
        perch: { kind: 'window_top', id: ledge.winId, y: safeY, x0: ledge.x0, x1: ledge.x1 },
      });
      return;
    }

    // Natural parabolic jump (Mode B / short hops): walk within diagonal leap range, crouch, then arc onto ledge
    const horizDist = Math.abs(seatX - this.x);
    let takeoffX = this.x;
    if (horizDist > 220) {
      takeoffX = clamp(seatX - Math.sign(seatX - this.x) * 145, this._minX(), this._maxX());
    }
    this._startNavPlan({
      id: walkId,
      targetX: seatX,
      targetY: safeY,
      takeoffX,
      topTight,
      run,
      climb: false,
      navStyle: 'jump',
      finishPosture: 'sit',
      perch: { kind: 'window_top', id: ledge.winId, y: safeY, x0: ledge.x0, x1: ledge.x1 },
    });
  }

  _startNavPlan(plan) {
    this.transition?.cancel(this._transitionContext());
    this.walkState = null;
    this.fallState = null;
    this.crouchState = null;
    if (this.perch?.kind === 'point_at') this.live2dAdapter?.setActiveProp?.(null);
    this.perch = null;
    if (plan.id) this.roamHoldUntil = Math.max(this.roamHoldUntil, this.clock + 55);
    this.lastActionAt = this.clock;
    const initStage = plan.initialStage ?? 'horizontal';
    this.navPlan = { ...plan, stage: initStage, speed: plan.run ? 270 : 120 };
    this.walkElapsed = 0;
    this.skid = false;
    const firstX = initStage === 'approach_edge' ? plan.edgeX : (plan.takeoffX ?? plan.targetX);
    this.facing = firstX >= this.x ? 1 : -1;
    this.mode = plan.run ? 'run' : 'walk';
    this.posture = 'stand';
    if (this.effectiveProfile !== 'eco') {
      if (!this._walkPoseIds()) this.live2dAdapter?.playMotion?.(plan.run ? 'Run' : 'Walk');
      this.live2dAdapter?.setOverrideParameters?.({});
      this._syncPoseOverlay();
    }
    this.dirty = true;
  }

  _retreatFromPoint() {
    if (this.perch?.kind !== 'point_at') return;
    this.perch = null;
    this.live2dAdapter?.setActiveProp?.(null);
    this.live2dAdapter?.setPoseOverlay?.(null);
    const ledge = this._bestActiveWindowLedge();
    if (ledge) {
      this._navigateToLedge(ledge, false, null);
    } else {
      this._releasePerchToFloor();
    }
  }

  _releasePerchToFloor() {
    const b = this.boundsFn();
    this.perch = null;
    this.posture = 'stand';
    this.live2dAdapter?.setPoseOverlay?.(null);
    if (Math.abs(this.y - b.floorY) > 6) {
      this.fallState = { vx: this.facing * 40, vy: -120, targetY: b.floorY, airKind: 'drop' };
      this.mode = 'air';
    } else {
      this.y = b.floorY;
      this.surfaceY = b.floorY;
      this.mode = 'idle';
    }
    this.dirty = true;
  }

  stopWalk(walkId) {
    this.transition?.cancel(this._transitionContext());
    if (this.walkState && (!walkId || this.walkState.id === walkId)) {
      const id = this.walkState.id;
      this.walkState = null;
      this.speed = 0;
      this.mode = 'idle';
      this._syncPoseOverlay();
      this.dirty = true;
      if (id) this.emit('interrupted', { walkId: id, x: Math.round(this.x), by: 'stop' });
    }
    if (this.navPlan && (!walkId || this.navPlan.id === walkId)) {
      const id = this.navPlan.id;
      this.navPlan = null;
      this.speed = 0;
      this.mode = 'idle';
      this._syncPoseOverlay();
      this.dirty = true;
      if (id) this.emit('interrupted', { walkId: id, x: Math.round(this.x), by: 'stop' });
    }
  }

  _dragVelocity() {
    const s = this.dragState?.samples ?? [];
    if (s.length < 2) return { x: 0, y: 0 };
    const a = s[0], b = s[s.length - 1];
    const dt = Math.max(0.016, (b.t - a.t) / 1000);
    return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
  }

  _snapDropSurface(x, y) {
    // Snap onto a nearby Finder folder top or active window ledge within ±24px
    const icons = this.desktopMap?.desktopIcons ?? [];
    for (const ic of icons) {
      const topY = ic.y + 6;
      if (x >= ic.x - 16 && x <= ic.x + ic.w + 16 && Math.abs(y - topY) <= 24) {
        return { y: topY, perch: { kind: 'folder', id: ic.name, y: topY, x0: ic.x, x1: ic.x + ic.w } };
      }
    }
    const b = this.boundsFn();
    const ledges = Array.isArray(b.ledges) ? b.ledges : [];
    for (const l of ledges) {
      if ((l.x1 - l.x0) >= 90 && x >= l.x0 && x <= l.x1 && Math.abs(y - l.y) <= 24) {
        return { y: l.y, perch: { kind: 'window_top', id: null, y: l.y, x0: l.x0, x1: l.x1 } };
      }
    }
    return null;
  }

  _pickCustomTouchReaction(key) {
    if (!key || !this.touchReactions || typeof this.touchReactions !== 'object') return null;
    const lang = (typeof this.lang === 'string' && this.lang) ? this.lang : language();
    const back = lang === 'zh' || lang === 'zh-Hant' ? 'zh' : 'en';
    const byLang = this.touchReactions[lang]?.[key]
      ?? this.touchReactions[back]?.[key]
      ?? this.touchReactions.zh?.[key]
      ?? this.touchReactions.en?.[key];
    const list = Array.isArray(byLang) ? byLang : (Array.isArray(this.touchReactions[key]) ? this.touchReactions[key] : null);
    if (!list || !list.length) return null;
    const prev = this._lastTouchReactionIdx.get(key) ?? -1;
    let idx = Math.floor(Math.random() * list.length);
    if (list.length > 1 && idx === prev) idx = (idx + 1) % list.length;
    this._lastTouchReactionIdx.set(key, idx);
    const entry = list[idx];
    if (typeof entry === 'string') {
      const text = entry.trim();
      return text ? { text, sound: null, index: idx } : null;
    }
    if (entry && typeof entry === 'object' && typeof entry.text === 'string') {
      const text = entry.text.trim();
      const sound = typeof entry.sound === 'string' && entry.sound.trim() ? entry.sound.trim() : null;
      return text ? { text, sound, index: idx } : null;
    }
    return null;
  }

  _beginGrabState(p, nowMs) {
    this.transition?.cancel(this._transitionContext());
    this.perch = null;
    this.navPlan = null;
    this.walkState = null;
    this.fallState = null;
    this.crouchState = null;
    this.touchEvade = null;
    this.posture = 'stand';
    this.mode = 'drag';
    this.sqv -= 1.2;
    const anchor = this._pressAnchor;
    this.dragState = {
      startX: p.x,
      startY: p.y,
      moved: true,
      offsetX: anchor ? anchor.offsetX : (this.x - p.x),
      offsetY: anchor ? anchor.offsetY : (this.y - p.y),
      lastX: p.x,
      wasShaken: false,
      shakeCount: 0,
      samples: anchor ? anchor.samples : [{ t: nowMs, x: p.x, y: p.y }],
    };
    if (this.effectiveProfile !== 'eco') {
      this.live2dAdapter?.setActiveProp?.(null);
      this.live2dAdapter?.setPoseOverlay?.(null);
      this.live2dAdapter?.playMotion?.('Grab');
    }
    this.cursor = 'grabbing';
    this.dirty = true;
  }

  _handleTouchEvents(events, p) {
    if (!Array.isArray(events) || !events.length) return;
    for (const ev of events) {
      if (!ev) continue;
      const reaction = ev.reaction ?? null;
      if (reaction?.soundSlots?.length && !reaction?.reactionKey) {
        const args = ev.kind === 'poke' && typeof ev.combo === 'number' ? [ev.combo] : [];
        this.sound(reaction.soundSlots, 'touch', ...args);
      }

      if (this.effectiveProfile !== 'eco') {
        if (ev.woke && this.mode === 'sleep') {
          this.mode = 'idle';
          this.posture = 'stand';
          this._syncPoseOverlay();
        }
        if (reaction?.impulse) {
          const imp = reaction.impulse;
          this.live2dAdapter?.addPhysicsImpulse?.(
            (imp.x ?? 0) * this.facing,
            imp.y ?? 0,
            (imp.z ?? 0) * this.facing,
          );
        }
        if (typeof reaction?.squashV === 'number' && reaction.squashV !== 0) {
          this.sqv += reaction.squashV * 6;
        }
        if (reaction?.expression) {
          const prio = typeof reaction.exprPriority === 'number' ? reaction.exprPriority : EXPR_PRIORITY.ACTION;
          this._applyExpression(reaction.expression, {
            priority: prio,
            source: prio === EXPR_PRIORITY.PHYSICS ? 'physics' : 'action',
            duration: typeof reaction.exprDuration === 'number' ? reaction.exprDuration : 2.6,
            emote: reaction.emote ?? undefined,
            force: prio === EXPR_PRIORITY.PHYSICS,
          });
        }
        if (Array.isArray(reaction?.particles) && reaction.particles.length) {
          const m = this._boxMetrics();
          const px = p?.x ?? m.cx;
          const py = p?.y ?? (m.headTopY + 24);
          for (const pt of reaction.particles) {
            if (!pt || typeof pt.type !== 'string') continue;
            const count = typeof pt.count === 'number' && pt.count > 0 ? pt.count : 4;
            if (pt.type === 'sparkle') {
              this.live2dAdapter?.spawnSparkles?.(px, py, count);
            } else {
              this.live2dAdapter?.spawnParticles?.(pt.type, px, py, count);
            }
          }
        }
        if (ev.kind === 'poke' || (ev.kind === 'pinch' && ev.phase === 'start')) {
          const dir = (p?.x ?? this.x) >= this.x ? 1 : -1;
          let motionId = 'touch_poke_recoil';
          let duration = 0.24;
          if (reaction?.motion === 'touch_guard_flinch') {
            motionId = 'touch_guard_flinch';
            duration = 0.42;
          } else if (reaction?.motion === 'touch_flinch' || ev.sensitive || ev.sensitivity === 'high' || ev.sensitivity === 'sensitive') {
            motionId = 'touch_flinch';
            duration = 0.34;
          }
          // Clear stale low-priority touch overlay before applying a fresh high-impact touch motion
          this.live2dAdapter?.setTouchOverlayParameters?.({});
          this.touchMotion = { id: motionId, elapsed: 0, duration, dir };
        }
        if (reaction?.evadeHop && !this.dragState && !this.fallState) {
          // Exit static 2D sit/lie/sleep/phone poses cleanly so the live angry/flustered face hops away
          if (this.posture === 'sit' || this.posture === 'lie' || this.mode === 'sit' || this.mode === 'lie' || this.mode === 'sleep' || this.activityScene === 'phone_browse' || this.perch) {
            const b = this.boundsFn();
            this.posture = 'stand';
            this.mode = 'idle';
            this.perch = null;
            if (this.activityScene === 'phone_browse') this.activityScene = 'idle';
            this.y = clamp(b.floorY, this._minY(), this._maxY());
            this.surfaceY = this.y;
            this.live2dAdapter?.setPoseOverlay?.(null);
          }
          const hopDist = reaction.evadeHop === 'strong' ? 72 : 34;
          const awayDir = (p?.x ?? this.x) >= this.x ? -1 : 1;
          const targetX = clamp(this.x + awayDir * hopDist, this._minX(), this._maxX());
          if (Math.abs(targetX - this.x) > 1) {
            this.touchEvade = {
              startX: this.x,
              targetX,
              elapsed: 0,
              duration: reaction.evadeHop === 'strong' ? 0.28 : 0.22,
            };
          }
        }
        this.dirty = true;
      }

      if (ev.kind === 'shake' && this.dragState) {
        this.dragState.wasShaken = true;
        this.dragState.shakeCount = (this.dragState.shakeCount ?? 0) + 1;
      }

      // Continuous gestures (pet / pinch) report once to World on `phase === 'end'` with full durationMs.
      const shouldEmitTouch = (ev.kind === 'pet' || ev.kind === 'pinch')
        ? ev.phase === 'end'
        : ev.phase !== 'tick';
      // Continuous gestures emit their 0ms bubble/voice cue once on start; ticks and pause/release
      // settlement keep physics/particles alive without cutting off the active line mid-sentence.
      const shouldEmitReaction = Boolean(reaction?.reactionKey) && !(
        (ev.kind === 'pet' && (ev.phase === 'tick' || ev.phase === 'end'))
        || (ev.kind === 'pinch' && ev.phase === 'end')
      );
      if (shouldEmitReaction) {
        const custom = this._pickCustomTouchReaction(reaction.reactionKey);
        this.emit('touch-reaction', {
          key: reaction.reactionKey,
          zone: ev.zone,
          sensitivity: ev.sensitivity,
          comboTier: ev.comboTier ?? 0,
          ...(typeof ev.combo === 'number' ? { combo: ev.combo } : {}),
          ...(custom?.text ? { text: custom.text } : {}),
          ...(custom?.sound ? { sound: custom.sound } : {}),
          ...(typeof custom?.index === 'number' ? { soundIndex: custom.index } : {}),
          ...(reaction?.soundSlots?.length ? { fallbackSoundSlots: reaction.soundSlots } : {}),
        });
      }

      if (shouldEmitTouch) {
        const payload = {
          kind: ev.kind,
          ...(ev.zone ? { zone: ev.zone } : {}),
          ...(ev.sensitivity ? { sensitivity: ev.sensitivity } : {}),
          ...(ev.sensitive ? { sensitive: true } : {}),
          ...(typeof ev.durationMs === 'number' ? { durationMs: Math.round(ev.durationMs) } : {}),
          ...(ev.asleep ? { asleep: true } : {}),
          ...(ev.woke ? { woke: true } : {}),
          ...(ev.shaken ? { shaken: true } : {}),
          ...(ev.perch ? { perch: ev.perch } : {}),
          x: Math.round(this.x),
        };
        this.emit('touch', payload);
      }
    }
  }

  _resolveTouchPoseVariant(m = this._boxMetrics()) {
    if (this.scheme && this.scheme.includes('jelly')) return 'jelly';
    if (this.mode === 'sleep' || this.activeMotion?.id === 'sleep') return 'sleep_curled';
    if (this.posture === 'lie' || this.mode === 'lie') return 'lie_prone';
    const isDizzyFall = this.activeMotion?.id === 'dizzy' && !this.activeMotion.completed;
    const isPhoneSit = this.activityScene === 'phone_browse' && this.phoneVariant === 'sit';
    if (isDizzyFall || isPhoneSit) return 'sit_low';
    if (this.posture === 'sit' || this.mode === 'sit') {
      return m.isLedgePerch ? 'sit_ledge' : 'sit_floor';
    }
    if (this.activityScene === 'phone_browse') return 'phone_stand';
    if (this.perch?.kind === 'point_at' || this.activeMotion?.id === 'point') return 'point';
    if (this.activeMotion?.id === 'stretch') return 'stretch';
    const navWalking = !!(this.navPlan && (this.navPlan.stage === 'horizontal' || this.navPlan.stage === 'approach_edge' || this.navPlan.stage === 'walk_ledge'));
    if (this.walkState || navWalking || this.mode === 'walk' || this.mode === 'run') return 'walk';
    return 'stand';
  }

  pointer(type, p) {
    const nowMs = p?.t ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this._touchClockMs = nowMs;
    const m = this._boxMetrics();
    const frame = this.effectiveProfile === 'eco' ? this._poseVisualFrame(m) : (this.uiAnchor ?? this._poseVisualFrame(m));
    const inside = p ? this._hitPoint(p) : false;
    const hitAreaNames = inside && p ? (this.live2dAdapter?.hitTestAreas?.(p.x, p.y) ?? []) : [];
    const isAirborne = !!this.fallState || this.mode === 'air';
    const isAsleep = this.mode === 'sleep';
    const posture = isAsleep ? 'sleep' : this.posture;
    const poseVariant = this._resolveTouchPoseVariant(m);

    if (type === 'down') {
      if (!inside) return;
      this._pressAnchor = {
        offsetX: this.x - p.x,
        offsetY: this.y - p.y,
        samples: [{ t: nowMs, x: p.x, y: p.y }],
      };
      const res = this.touchController.onPointer({
        type: 'down',
        x: p.x,
        y: p.y,
        now: nowMs,
        frame,
        facing: this.facing,
        posture,
        poseVariant,
        hitAreaNames,
        isAirborne,
        isAsleep,
        inside,
      });
      if (res.state.activeGrab) {
        this._beginGrabState(p, nowMs);
      } else {
        this.cursor = 'grabbing';
        this.dirty = true;
      }
      this._handleTouchEvents(res.events, p);
      return;
    }

    if (type === 'move') {
      if (p) this._updateGazeFromPoint(p);
      if (this._pressAnchor && p) {
        this._pressAnchor.samples.push({ t: nowMs, x: p.x, y: p.y });
        while (this._pressAnchor.samples.length > 2 && nowMs - this._pressAnchor.samples[0].t > 110) {
          this._pressAnchor.samples.shift();
        }
      }
      const res = this.touchController.onPointer({
        type: 'move',
        x: p?.x ?? 0,
        y: p?.y ?? 0,
        now: nowMs,
        frame,
        facing: this.facing,
        posture,
        poseVariant,
        hitAreaNames,
        isAirborne,
        isAsleep,
        inside,
      });
      if (res.state.activeGrab && p) {
        if (!this.dragState) this._beginGrabState(p, nowMs);
        this.dragState.lastX = p.x;
        this.x = clamp(p.x + this.dragState.offsetX, this._minX(), this._maxX());
        this.y = clamp(p.y + this.dragState.offsetY, this._minY(), this._maxY());
        const vel = this._dragVelocity();
        this.swingV += clamp(vel.x * 0.035, -35, 35) * 0.25;
        if (this.effectiveProfile !== 'eco') {
          this.live2dAdapter?.setPhysicsImpulse?.(
            clamp(-vel.x * 0.026 * this.facing, -28, 28),
            clamp(-vel.y * 0.024, -26, 26),
            clamp(-vel.x * 0.022 * this.facing, -24, 24),
          );
        }
        this.dirty = true;
      } else if (res.state.activePinch) {
        this.cursor = 'grabbing';
        this.dirty = true;
      } else if (!this._pressAnchor) {
        this.cursor = inside ? 'grab' : '';
      }
      this._handleTouchEvents(res.events, p);
      return;
    }

    if (type === 'up' || type === 'cancel') {
      const wasGrabbed = !!this.dragState?.moved;
      const throwVel = wasGrabbed ? this._dragVelocity() : { x: 0, y: 0 };
      const prevGrab = this.touchController.getState().activeGrab;
      const shakenDizzy = !!this.dragState?.wasShaken || (prevGrab?.shakeAccum ?? 0) >= 4;
      const res = this.touchController.onPointer({
        type,
        x: p?.x ?? this.x,
        y: p?.y ?? this.y,
        now: nowMs,
        frame,
        facing: this.facing,
        posture,
        poseVariant,
        hitAreaNames,
        isAirborne,
        isAsleep,
        inside,
      });
      this.dragState = null;
      this._pressAnchor = null;
      this.cursor = '';

      if (wasGrabbed) {
        const b = this.boundsFn();
        const safeFloorY = clamp(b.floorY, this._minY(), this._maxY());
        const throwSpeed = Math.hypot(throwVel.x, throwVel.y);
        const snapped = throwSpeed < 350 ? this._snapDropSurface(this.x, this.y) : null;
        const snappedPerch = snapped && snapped.y >= this._minLedgeY() - 8 ? snapped : null;
        if (snappedPerch) {
          const sy = clamp(snappedPerch.y, this._perchMinY(), this._maxY());
          this.y = sy;
          this.surfaceY = sy;
          this.perch = { ...snappedPerch.perch, y: sy };
          this.posture = 'sit';
          this.mode = 'sit';
          this.sqv += 1.4;
          this._syncPoseOverlay();
        } else if (this.effectiveProfile !== 'eco' && (Math.abs(this.y - safeFloorY) > 12 || throwSpeed > 320)) {
          this.fallState = {
            vx: clamp(throwVel.x, -1600, 1600),
            vy: clamp(throwVel.y, -1500, 1200),
            targetY: safeFloorY,
            shakenDizzy,
            bounces: 0,
            peakImpact: 0,
            airKind: throwSpeed > 650 ? 'throw' : 'drop',
          };
          this.mode = 'air';
          this._applyExpression('scared', { priority: EXPR_PRIORITY.PHYSICS, source: 'physics', duration: 2.5, force: true });
        } else {
          this.y = safeFloorY;
          this.surfaceY = safeFloorY;
          this.mode = 'idle';
          this.sqv += 1.2;
          if (shakenDizzy) this.onPetAct('dizzy');
        }
        for (const ev of res.events) {
          if (ev.kind === 'drop') {
            if (!snappedPerch && throwSpeed > 700) ev.kind = 'throw';
            if (shakenDizzy) ev.shaken = true;
            if (snappedPerch?.perch?.kind) ev.perch = snappedPerch.perch.kind;
          }
        }
        this.dirty = true;
      }
      this._handleTouchEvents(res.events, p);
      return;
    }

    if (type === 'leave') {
      const res = this.touchController.onPointer({
        type: 'leave',
        x: p?.x ?? 0,
        y: p?.y ?? 0,
        now: nowMs,
        frame,
        facing: this.facing,
        posture,
        poseVariant,
        hitAreaNames: [],
        isAirborne,
        isAsleep,
        inside: false,
      });
      if (!this.dragState) this.cursor = '';
      this._handleTouchEvents(res.events, p);
    }
  }

  drop(p) {
    this.dragState = null;
    this.perch = null;
    this.live2dAdapter?.setMorphEffect?.(null);
    const b = this.boundsFn();
    this.x = clamp(p?.x ?? this.x, this._minX(), this._maxX());
    this.y = b.floorY;
    this.surfaceY = b.floorY;
    this.mode = 'idle';
    this.dirty = true;
    this.emit('touch', { kind: 'drop', x: Math.round(this.x) });
  }

  shift(dx, dy) {
    if (!this.dragState) return;
    this.x += dx;
    this.y += dy;
    this._clampPosition();
    this.dirty = true;
  }

  place(x, facing) {
    if (this.dragState) return;
    const b = this.boundsFn();
    this.x = clamp(x, this._minX(), this._maxX());
    this.y = clamp(this.perch ? this.perch.y : b.floorY, this._minY(), this._maxY());
    if (facing === 1 || facing === -1) this.facing = facing;
    this.dirty = true;
  }

  resize() {
    const b = this.boundsFn();
    if (!this.dragState && !this.perch) {
      this.y = clamp(b.floorY, this._minY(), this._maxY());
      this.surfaceY = this.y;
    } else if (this.perch) {
      this.y = clamp(this.perch.y, this._minY(), this._maxY());
      this.perch.y = this.y;
    }
    this._clampPosition();
    this._syncCanvasSize();
    this.dirty = true;
  }

  set(state) {
    if (!state || typeof state !== 'object') return;
    if (state.bounds) this.resize();
    if (typeof state.roam === 'string') this.roamMode = state.roam;
    if (typeof state.hold === 'number') this.roamHoldUntil = Math.max(this.roamHoldUntil, this.clock + state.hold);
    if (state.motionProfile === 'eco' || state.motionProfile === 'balanced' || state.motionProfile === 'vivid') {
      this.configuredProfile = state.motionProfile;
      this._recomputeEffectiveProfile();
    }
    if (typeof state.listening === 'boolean' || typeof state.thinking === 'boolean' || typeof state.dialogOpen === 'boolean') {
      Object.assign(this.pageState, {
        ...(typeof state.listening === 'boolean' ? { listening: state.listening } : {}),
        ...(typeof state.thinking === 'boolean' ? { thinking: state.thinking } : {}),
        ...(typeof state.dialogOpen === 'boolean' ? { dialogOpen: state.dialogOpen } : {}),
      });
      if (this.effectiveProfile !== 'eco') this._applyActivityDirector();
    }
    if (typeof state.speaking === 'boolean') {
      this.live2dAdapter?.setSpeaking?.(state.speaking);
      this._syncPoseOverlay();
    }
    if (typeof state.ttsActive === 'boolean') {
      this.live2dAdapter?.setTtsActive?.(state.ttsActive);
    }
    if (typeof state.dialogExpressionHold === 'boolean') {
      this.setDialogActive(state.dialogExpressionHold);
    }
    if (typeof state.playfulMode === 'boolean') {
      this.playfulMode = state.playfulMode;
      if (!this.playfulMode) this._cancelPlayful();
    }
    if (state.cancelPlayful === true) {
      this._cancelPlayful();
    }
  }

  cue(kind) {
    if (kind === 'cheer') this.onPetAct('happy');
    else if (kind === 'bounce' || kind === 'heard') this.onPetAct('hop');
    else if (kind === 'perk') this.onPetAct('surprised');
  }

  _resolveSchemeParameters(schemeId) {
    const out = {};
    if (typeof schemeId !== 'string' || !schemeId) return out;
    for (const part of schemeId.split('-')) {
      const p = this.schemeParameters[part];
      if (p && typeof p === 'object') Object.assign(out, p);
    }
    const exact = this.schemeParameters[schemeId];
    if (exact && typeof exact === 'object') Object.assign(out, exact);
    return out;
  }

  _applySchemeLayout(schemeId) {
    let scale = this.baseScaleFactor;
    let offsetY = this.baseOffsetY;
    if (typeof schemeId === 'string' && schemeId) {
      for (const part of schemeId.split('-')) {
        const l = this.schemeLayout[part];
        if (l && typeof l === 'object') {
          if (typeof l.scale === 'number' && l.scale > 0) scale = l.scale;
          if (typeof l.offsetY === 'number') offsetY = l.offsetY;
        }
      }
      const exact = this.schemeLayout[schemeId];
      if (exact && typeof exact === 'object') {
        if (typeof exact.scale === 'number' && exact.scale > 0) scale = exact.scale;
        if (typeof exact.offsetY === 'number') offsetY = exact.offsetY;
      }
    }
    this.scaleFactor = scale;
    this.offsetY = offsetY;
  }

  async setScheme(id) {
    if (typeof id === 'string') {
      this.scheme = id;
      this._applySchemeLayout(id);
      this.live2dAdapter?.setScheme?.(id);
      this.live2dAdapter?.setSchemeParameters?.(this._resolveSchemeParameters(id));
      this._clampPosition();
      this._syncPoseOverlay();
    }
    this.dirty = true;
  }

  _stepHorizontalGait(targetX, run, dt) {
    const clampedTarget = clamp(targetX, this._minX(), this._maxX());
    const d = clampedTarget - this.x;
    const dist = Math.abs(d);
    const dir = Math.sign(d) || this.facing;
    this.facing = dir;
    this.walkElapsed += dt;

    if (this.effectiveProfile === 'eco') {
      const stepDist = (run ? 260 : 105) * dt;
      if (dist <= stepDist + 1) {
        this.x = clampedTarget;
        this.speed = 0;
        return true;
      }
      this.x = clamp(this.x + dir * stepDist, this._minX(), this._maxX());
      return false;
    }

    // kit/body.js acceleration, braking skid, and scale-aware distance-locked gait phase:
    // ground speed scales gently with visible body height so 3x-4x desktop scale walks at a brisk, natural cadence
    // (~1.15-1.25 full 2-step cycles/sec) while every planted footstep matches actual horizontal travel 1:1!
    const vb = this._visibleBounds();
    const visibleH = Math.max(120, (vb.bottomRatio - vb.topRatio) * this._stageSize());
    const vMax = run
      ? clamp(visibleH * 1.15, 280, 460)
      : clamp(visibleH * 0.56, 136, 265);
    const vT = Math.min(vMax, run ? dist * 4 + 24 : dist * 3.4 + 26);
    const ramp = Math.min(1, this.walkElapsed / (run ? 0.28 : 0.20));
    this.speed = lerp(this.speed, vT * smooth(ramp), ease(run ? 6 : 8, dt));
    const prevX = this.x;
    const stepDist = Math.min(dist, this.speed * dt);
    this.x = clamp(this.x + dir * stepDist, this._minX(), this._maxX());
    const actualDist = Math.abs(this.x - prevX);

    const k = clamp(this.speed / vMax, 0, 1);
    // Exact 2-step planted-foot stride span of walk_1..36 (~44% of body height; running ~56%)
    const strideCyclePx = Math.max(92, visibleH * (run ? 0.56 : 0.44));
    this.phase += (actualDist / strideCyclePx) * PI * 2;
    // Smooth locomotion_stop deceleration & gait phase convergence within 48px of target
    if (dist < 48) {
      const decelFactor = clamp(dist / 48, 0.15, 1);
      this.speed = lerp(this.speed, Math.min(this.speed, vMax * decelFactor), ease(10, dt));
      const nearestHalf = Math.round(this.phase / PI) * PI;
      this.phase = lerp(this.phase, nearestHalf, ease(8 * (1 - decelFactor) + 2, dt));
    }
    const leanT = run ? (dist < 56 && this.speed > 120 ? -6 : 9.5) : 3.6;
    if (leanT < 0 && !this.skid) {
      this.skid = true;
      this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 4, 4);
    }
    this.lean = lerp(this.lean, leanT, ease(8, dt));

    const half = Math.floor(this.phase / PI);
    if (half !== this.lastHalf) {
      this.lastHalf = half;
      // Subtle foot-plant squash impulse synced to each real footstep
      this.sqv += run ? 0.65 : 0.28;
      if (run && this.speed > 120) {
        this.live2dAdapter?.spawnParticles?.('dust', this.x - dir * 14, this.y - 4, dist < 56 ? 3 : 1);
      } else if (half % 2 === 0 && this.speed > 45) {
        this.live2dAdapter?.spawnParticles?.('dust', this.x - dir * 10, this.y - 3, 1);
      }
      // Keep walk/run Live2D motion alive only when Live2D itself is visible (no walk-cycle overlay)
      if (half % 2 === 0 && !this._walkPoseIds()) {
        this.live2dAdapter?.playMotion?.(run ? 'Run' : 'Walk');
      }
    }

    // Drive real rigged Live2D lower-body/arm/torso bones (verified non-zero in moc3: hip twist, torso sway, arm swing, head look)
    const strideSin = Math.sin(this.phase) * Math.max(0.42, k);
    const stepBounce = Math.abs(Math.sin(this.phase)) * Math.max(0.42, k);
    this.live2dAdapter?.setOverrideParameters?.({
      ParamBodyAngleX2: strideSin * (run ? 9.0 : 7.2),
      ParamBodyAngleZ5: strideSin * (run ? 8.5 : 6.2),
      ParamBodyAngleX: (run ? 9.5 : 7.5) * k,
      ParamBodyAngleY3: stepBounce * (run ? 8.5 : 6.0) - (run ? 3.0 : 2.0),
      ParamBodyAngleY2: stepBounce * (run ? 7.0 : 5.0) - (run ? 2.5 : 1.5),
      ParamAngleZ3: (run ? 0.55 : 0.35) * k,
      Param171: strideSin * (run ? 0.95 : 0.72),
      Param172: strideSin * (run ? 0.75 : 0.55),
      Param175: -strideSin * (run ? 0.95 : 0.72),
      Param176: -strideSin * (run ? 0.75 : 0.55),
      ParamAngleX: (run ? 16 : 11) * k,
      ParamAngleX2: (run ? 16 : 11) * k,
      ParamAngleZ: -strideSin * (run ? 5.5 : 3.5),
      ParamEyeBallX: 0.6 * k,
    });

    // Advance animated walk-cycle sprite frame (walk_1..walk_4) in lockstep with stride phase when available
    this._syncPoseOverlay();

    if (dist <= 2.5) {
      this.x = clampedTarget;
      this.speed = 0;
      this.skid = false;
      return true;
    }
    return false;
  }

  _initParabolaJump(p, destX, destY, clearancePx) {
    const G = 1950;
    const startX = this.x;
    const startY = this.y;
    const apexY = Math.min(startY, destY) - clearancePx;
    const riseH = Math.max(22, startY - apexY);
    const fallH = Math.max(12, destY - apexY);
    const vy0 = -Math.sqrt(2 * G * riseH);
    const tUp = Math.abs(vy0) / G;
    const tDown = Math.sqrt((2 * fallH) / G);
    const totalT = Math.max(0.22, tUp + tDown);
    const vx0 = (destX - startX) / totalT;
    p.arc = { startX, startY, destX, destY, vx0, vy0, G, elapsed: 0, totalT };
    this.facing = destX >= startX ? 1 : -1;
    this.mode = 'air';
    this.sqv -= 2.1;
    if (this.effectiveProfile !== 'eco') {
      this.live2dAdapter?.spawnParticles?.('dust', startX, startY - 3, 4);
      this.live2dAdapter?.playMotion?.('Jump');
      this.live2dAdapter?.setPoseOverlay?.(null);
    }
  }

  _stepNavPlan(dt) {
    const p = this.navPlan;
    if (!p) return;

    // Signature Star-Moon Jellyfish Morph & Swim Locomotion:
    // 1) jelly_morph_out (0.42s) -> 2) jelly_swim (pulsed bell-contraction Bezier swim) -> 3) jelly_morph_in (0.42s)
    if (p.stage === 'jelly_morph_out') {
      p.morphElapsed = (p.morphElapsed ?? 0) + dt;
      const u = clamp(p.morphElapsed / (p.morphDur ?? 0.42), 0, 1);
      this.mode = 'jelly';
      this.live2dAdapter?.setMorphEffect?.({ phase: 'out', progress: u });
      if (u >= 0.50 && !p.morphSwapped) {
        p.morphSwapped = true;
        const m = this._boxMetrics();
        const cy = m.visBottomY - m.visibleH * 0.48;
        this.live2dAdapter?.spawnParticles?.('bubble', m.cx, cy, 8);
        this.live2dAdapter?.spawnSparkles?.(m.cx, cy, 6);
        this._syncPoseOverlay();
      }
      if (u >= 1) {
        p.stage = 'jelly_swim';
        this.live2dAdapter?.setMorphEffect?.(null);
        this._syncPoseOverlay();
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'jelly_swim') {
      const s = p.swim;
      // Aurelia-inspired pulsed bell propulsion: contract -> surge forward, relax -> fluid glide!
      this.jellyPhase += PI * 2 * 1.18 * dt;
      const bellJet = Math.pow(Math.max(0, Math.sin(this.jellyPhase)), 1.35);
      const uRate = (0.50 + 1.02 * bellJet) / Math.max(0.45, s.dur);
      s.u = clamp((s.u ?? 0) + uRate * dt, 0, 1);
      const u = s.u;
      const inv = 1 - u;
      // Quadratic Bezier trajectory + gentle buoyant drift
      const bx = inv * inv * s.startX + 2 * inv * u * s.ctrlX + u * u * s.destX;
      const by = inv * inv * s.startY + 2 * inv * u * s.ctrlY + u * u * s.destY;
      const swayY = Math.sin(this.jellyPhase - 0.5) * 6.0 * Math.sin(u * PI);
      const tx = 2 * inv * (s.ctrlX - s.startX) + 2 * u * (s.destX - s.ctrlX);
      const ty = 2 * inv * (s.ctrlY - s.startY) + 2 * u * (s.destY - s.ctrlY);
      this.x = clamp(bx, this._minX(), this._maxX());
      this.y = clamp(by + swayY, Math.min(this._minY(), this._perchMinY()) - 28, this._maxY());
      if (Math.abs(tx) > 8) {
        this.facing = tx >= 0 ? 1 : -1;
        this.renderFacing = this.facing;
      }
      // Pitch bell softly along swim tangent so tentacles trail gracefully behind motion
      const tangentTilt = clamp((Math.atan2(ty, Math.abs(tx) + 60) * 180 / PI) * 0.42 + 12 * (0.4 + 0.6 * bellJet), -20, 26);
      this.lean = lerp(this.lean, tangentTilt, ease(7, dt));
      this.mode = 'jelly';
      this._syncPoseOverlay();

      s.nextTrailAt = (s.nextTrailAt ?? 0) - dt;
      if (s.nextTrailAt <= 0) {
        s.nextTrailAt = 0.13;
        const m = this._boxMetrics();
        const trailX = m.cx - this.facing * 16;
        const trailY = m.visBottomY - m.visibleH * 0.34;
        this.live2dAdapter?.spawnParticles?.('bubble', trailX, trailY, 2);
        this.live2dAdapter?.spawnSparkles?.(trailX, trailY, 1);
      }

      if (u >= 1) {
        this.x = clamp(s.destX, this._minX(), this._maxX());
        this.y = s.destY;
        this.surfaceY = s.destY;
        this.lean = 0;
        p.stage = 'jelly_morph_in';
        p.morphElapsed = 0;
        p.morphDur = 0.42;
        p.morphSwapped = false;
        const m = this._boxMetrics();
        const cy = m.visBottomY - m.visibleH * 0.45;
        this.live2dAdapter?.spawnParticles?.('morph_ring', m.cx, cy, 2);
        this.live2dAdapter?.spawnParticles?.('bubble', m.cx, cy, 10);
        this.live2dAdapter?.spawnSparkles?.(m.cx, cy, 8);
        this.live2dAdapter?.setMorphEffect?.({ phase: 'in', progress: 0 });
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'jelly_morph_in') {
      p.morphElapsed = (p.morphElapsed ?? 0) + dt;
      const u = clamp(p.morphElapsed / (p.morphDur ?? 0.42), 0, 1);
      this.live2dAdapter?.setMorphEffect?.({ phase: 'in', progress: u });
      if (u >= 0.48 && !p.morphSwapped) {
        p.morphSwapped = true;
        this.mode = p.finishPosture === 'sit' ? 'sit' : 'idle';
        this.posture = p.finishPosture === 'sit' ? 'sit' : 'stand';
        this._syncPoseOverlay();
      }
      if (u >= 1) {
        this.live2dAdapter?.setMorphEffect?.(null);
        this._finishNavPlan();
      }
      this.dirty = true;
      return;
    }

    // Mode A (Shimeji window-edge climb): 1) walk to side edge -> 2) rhythmic climb -> 3) mantle hop -> 4) walk along top ledge
    if (p.stage === 'approach_edge') {
      const arrived = this._stepHorizontalGait(p.edgeX, p.run, dt);
      if (arrived) {
        this.facing = p.climbFace;
        if (this.y - p.targetY > 14) {
          p.stage = 'climb_edge';
          this.mode = 'climb';
          if (this.effectiveProfile !== 'eco') {
            this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 4, 2);
            this.live2dAdapter?.playMotion?.('Climb');
            this._syncPoseOverlay();
          }
        } else {
          p.stage = 'walk_ledge';
          this.mode = p.run ? 'run' : 'walk';
          this._syncPoseOverlay();
        }
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'climb_edge') {
      this.facing = p.climbFace;
      this.mode = 'climb';
      // Sync vertical ascent to the articulated 16-frame pull-down phase (sin(climbPhase) < 0 = pulling down & pushing off!)
      const pullStroke = Math.max(0, -Math.sin(this.climbPhase));
      const pulse = 0.14 + 1.52 * Math.pow(pullStroke, 1.2);
      const stepY = 185 * pulse * dt;
      const climbGoalY = typeof p.climbStopY === 'number' ? p.climbStopY : (p.targetY + 14);
      this.lean = lerp(this.lean, 2.2 + 2.5 * pullStroke, ease(10, dt));
      if (this.y - climbGoalY <= stepY + 2) {
        this.y = climbGoalY;
        p.stage = 'mantle_hop';
        // Tight-top ledges vault gently straight to the seat without arcing above the menu bar
        const clearance = p.topTight ? 16 : 34;
        this._initParabolaJump(p, p.mantleX, p.targetY, clearance);
      } else {
        this.y -= stepY;
      }
      this._syncPoseOverlay();
      this.dirty = true;
      return;
    }

    if (p.stage === 'mantle_hop') {
      const a = p.arc;
      a.elapsed += dt;
      const t = Math.min(a.elapsed, a.totalT);
      this.x = clamp(a.startX + a.vx0 * t, this._minX(), this._maxX());
      this.y = clamp(a.startY + a.vy0 * t + 0.5 * a.G * t * t, Math.min(this._minY(), this._perchMinY()) - 28, this._maxY());
      this.lean = clamp(a.vx0 * 0.02 * this.facing, -10, 10);
      if (a.elapsed >= a.totalT) {
        this.x = a.destX;
        this.y = a.destY;
        this.surfaceY = a.destY;
        this.sqv += 1.6;
        if (this.effectiveProfile !== 'eco') {
          this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 3, 3);
        }
        // Insert 0.20s mantle_settle bridge before sitting when top headroom is tight or already at seat
        if (p.topTight || Math.abs(p.targetX - this.x) <= 6) {
          if (this.effectiveProfile !== 'eco') {
            p.stage = 'mantle_settle';
            p.settleElapsed = 0;
            this.mode = 'idle';
          } else {
            this._finishNavPlan();
          }
        } else {
          p.stage = 'walk_ledge';
          this.walkElapsed = 0;
          this.speed = 0;
          this.mode = 'walk';
          this.facing = p.targetX >= this.x ? 1 : -1;
          this._syncPoseOverlay();
        }
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'mantle_settle') {
      p.settleElapsed = (p.settleElapsed ?? 0) + dt;
      const u = clamp(p.settleElapsed / 0.20, 0, 1);
      const c = sin(u * PI);
      this.live2dAdapter?.setOverrideParameters?.({
        ParamBodyAngleY2: -6 * c,
        ParamBodyAngleY3: -5.5 * c,
        ParamAngleY: -5 * c,
        ParamAngleX3: -10 * c,
      });
      if (p.settleElapsed >= 0.20) {
        this._finishNavPlan();
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'walk_ledge') {
      const arrived = this._stepHorizontalGait(p.targetX, false, dt);
      if (arrived) {
        this.surfaceY = p.targetY;
        this._finishNavPlan();
      }
      this.dirty = true;
      return;
    }

    // Mode B / float-leap navigation: horizontal walk to takeoff -> crouch/float_prep -> arc_jump/float_arc -> landing cushion
    if (p.stage === 'horizontal') {
      const horizGoal = typeof p.takeoffX === 'number' ? p.takeoffX : p.targetX;
      const arrived = Math.abs(horizGoal - this.x) <= 4 || this._stepHorizontalGait(horizGoal, p.run, dt);
      if (arrived) {
        if (Math.abs(this.y - p.targetY) > 6) {
          if (this.effectiveProfile === 'eco') {
            p.stage = 'vertical';
            this.mode = 'air';
          } else if (p.navStyle === 'float') {
            p.stage = 'float_prep';
            p.prepElapsed = 0;
            this.mode = 'idle';
            this.speed = 0;
            this.facing = p.targetX >= this.x ? 1 : -1;
            this.live2dAdapter?.setPoseOverlay?.(null);
            this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 16, 6);
          } else {
            p.stage = 'crouch';
            p.crouchElapsed = 0;
            this.mode = 'idle';
            this.speed = 0;
            this.facing = p.targetX >= this.x ? 1 : -1;
            this.live2dAdapter?.setPoseOverlay?.(null);
          }
        } else if (Math.abs(p.targetX - this.x) > 4) {
          p.takeoffX = p.targetX;
        } else {
          this._finishNavPlan();
        }
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'float_prep') {
      p.prepElapsed = (p.prepElapsed ?? 0) + dt;
      const u = clamp(p.prepElapsed / 0.22, 0, 1);
      // Graceful tiptoe gather before jellyfish stardust levitation
      this.sq = lerp(this.sq, 0.14 * Math.sin(u * PI), ease(20, dt));
      this.lean = lerp(this.lean, 4.5, ease(14, dt));
      this.live2dAdapter?.setOverrideParameters?.({
        ParamBodyAngleY2: -5.5 * (1 - u) + 6 * u,
        ParamBodyAngleY3: -5 * (1 - u),
        ParamAngleY: 12 * u,
        Param171: -0.65 * u, Param172: -0.7 * u,
        Param175: -0.65 * u, Param176: -0.7 * u,
        ParamAngleX3: 14 * u,
      });
      if (p.prepElapsed >= 0.22) {
        p.stage = 'float_arc';
        const dist = Math.hypot(p.targetX - this.x, p.targetY - this.y);
        const dur = clamp(0.62 + dist * 0.00055, 0.62, 0.96);
        p.floatArc = {
          startX: this.x,
          startY: this.y,
          destX: p.targetX,
          destY: p.targetY,
          lift: clamp(44 + Math.abs(this.y - p.targetY) * 0.14, 40, 110),
          elapsed: 0,
          dur,
          nextSparkleAt: 0,
        };
        this.mode = 'air';
        this.sqv -= 2.2;
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 24, 8);
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'float_arc') {
      const a = p.floatArc;
      a.elapsed += dt;
      const rawU = clamp(a.elapsed / a.dur, 0, 1);
      // Silky cubic-in-out ease for weightless star-moon jellyfish glide
      const u = rawU < 0.5 ? 4 * rawU * rawU * rawU : 1 - Math.pow(-2 * rawU + 2, 3) / 2;
      const arcLift = Math.sin(rawU * PI) * a.lift;
      this.x = clamp(lerp(a.startX, a.destX, u), this._minX(), this._maxX());
      this.y = clamp(lerp(a.startY, a.destY, u) - arcLift, Math.min(this._minY(), this._perchMinY()) - 28, this._maxY());
      const sway = Math.sin(rawU * PI * 2);
      this.lean = clamp((a.destX - a.startX) * 0.015 * this.facing + sway * 3.5, -10, 10);
      this.sq = lerp(this.sq, -0.06 * Math.sin(rawU * PI), ease(12, dt));
      this.live2dAdapter?.setOverrideParameters?.({
        Param171: -0.78 + 0.16 * sway, Param172: -0.82 + 0.18 * sway,
        Param175: -0.78 - 0.16 * sway, Param176: -0.82 - 0.18 * sway,
        ParamBodyAngleY2: 6 * Math.sin(rawU * PI),
        ParamAngleY: 10 * Math.sin(rawU * PI) - 4 * rawU,
        ParamAngleZ: -6 * sway,
        ParamAngleX3: 18 * Math.sin(rawU * PI),
        ParamAngleX4: -10 * sway,
      });
      if (a.elapsed >= a.nextSparkleAt) {
        a.nextSparkleAt = a.elapsed + 0.11;
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 26, 2);
      }
      if (rawU >= 1) {
        this.x = clamp(a.destX, this._minX(), this._maxX());
        this.y = a.destY;
        this.surfaceY = a.destY;
        p.stage = 'land_cushion';
        p.landElapsed = 0;
        p.landDur = 0.18;
        this.sqv += 2.2;
        this.lean = 0;
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 8, 5);
        this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 3, 3);
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'crouch') {
      p.crouchElapsed = (p.crouchElapsed ?? 0) + dt;
      const u = clamp(p.crouchElapsed / 0.28, 0, 1);
      // Distinct deep crouch anticipation before leaping
      this.sq = lerp(this.sq, 0.24 * Math.sin(u * PI * 0.65), ease(22, dt));
      this.lean = lerp(this.lean, 8.5, ease(16, dt));
      this.live2dAdapter?.setOverrideParameters?.({
        ParamBodyAngleY2: -10 * u,
        ParamBodyAngleY3: -10 * u,
        ParamAngleY: 12 * u,
        ParamAngleZ3: -0.6 * u,
        Param171: 0.55 * u, Param175: 0.55 * u,
        ParamAngleX3: -16 * u,
      });
      if (p.crouchElapsed >= 0.28) {
        p.stage = 'arc_jump';
        this.mode = 'air';
        const vertSpan = Math.abs(this.y - p.targetY);
        const clearance = clamp(56 + vertSpan * 0.18, 56, 128);
        this._initParabolaJump(p, p.targetX, p.targetY, clearance);
        this.sqv -= 3.0;
        this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 4, 4);
        this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 16, 4);
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'arc_jump') {
      const a = p.arc;
      a.elapsed += dt;
      const t = Math.min(a.elapsed, a.totalT);
      const u = clamp(t / Math.max(0.05, a.totalT), 0, 1);
      this.x = clamp(a.startX + a.vx0 * t, this._minX(), this._maxX());
      this.y = clamp(a.startY + a.vy0 * t + 0.5 * a.G * t * t, Math.min(this._minY(), this._perchMinY()) - 32, this._maxY());
      const vy = a.vy0 + a.G * t;
      const rising = vy < 0;
      this.lean = clamp(a.vx0 * 0.022 * this.facing, -14, 14);
      this.sq = lerp(this.sq, clamp(vy * 0.00011, -0.14, 0.09), ease(16, dt));
      this.live2dAdapter?.setOverrideParameters?.({
        ParamBodyAngleY2: rising ? 7.5 : -4.5,
        ParamAngleY: clamp(-vy * 0.018, -16, 18),
        ParamAngleZ: clamp(a.vx0 * 0.014, -12, 12),
        Param171: -0.78, Param172: -0.82,
        Param175: -0.78, Param176: -0.82,
        ParamAngleX2: clamp(-a.vx0 * 0.024 * this.facing, -24, 24),
        ParamAngleX3: clamp(vy * 0.024, -24, 24),
      });
      if (a.elapsed >= a.totalT) {
        this.x = clamp(a.destX, this._minX(), this._maxX());
        this.y = a.destY;
        this.surfaceY = a.destY;
        p.stage = 'land_cushion';
        p.landElapsed = 0;
        p.landDur = 0.22;
        this.sqv += 3.2;
        this.lean = 0;
        if (this.effectiveProfile !== 'eco') {
          this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 3, 5);
          this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 10, 4);
        }
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'land_cushion') {
      p.landElapsed = (p.landElapsed ?? 0) + dt;
      const dur = p.landDur ?? 0.22;
      const u = clamp(p.landElapsed / dur, 0, 1);
      const cushion = Math.sin(u * PI);
      this.sq = lerp(this.sq, 0.20 * cushion, ease(24, dt));
      this.live2dAdapter?.setOverrideParameters?.({
        ParamBodyAngleY2: -9 * cushion,
        ParamBodyAngleY3: -8 * cushion,
        ParamAngleY: -8 * cushion,
        ParamAngleX3: -16 * cushion,
      });
      if (p.landElapsed >= dur) {
        this._finishNavPlan();
      }
      this.dirty = true;
      return;
    }

    if (p.stage === 'vertical') {
      const dy = p.targetY - this.y;
      const dist = Math.abs(dy);
      const vSpeed = p.climb ? 110 : 380;
      const stepY = vSpeed * dt;
      if (dist <= stepY + 2) {
        this.y = p.targetY;
        this.surfaceY = p.targetY;
        this.sqv += 1.6;
        this._finishNavPlan();
      } else {
        this.y += Math.sign(dy) * stepY;
      }
      this.dirty = true;
    }
  }

  _finishNavPlan() {
    const p = this.navPlan;
    if (!p) return;
    this.navPlan = null;
    this.activeMotion = null;
    if (this.expression !== 'neutral' && this.exprPriority >= EXPR_PRIORITY.ACTION && this.exprUntil > 0) {
      this._resetToAmbient();
    }
    this.live2dAdapter?.setMorphEffect?.(null);
    this.perch = p.perch ?? null;
    if (typeof p.faceTargetX === 'number') {
      this.facing = p.faceTargetX >= this.x ? 1 : -1;
    }
    if (this.effectiveProfile !== 'eco') {
      this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 8, 6);
    }
    if (this.perch?.kind === 'point_at') {
      this.onPetAct('point');
      this._applyActivityDirector();
    } else if (p.finishPosture === 'sit') {
      this.onPetAct('sit');
    } else if (p.finishPosture === 'lie') {
      this.onPetAct('lie');
    } else {
      this.posture = 'stand';
      this.mode = 'idle';
      this._syncPoseOverlay();
    }
    if (p.id) this.emit('arrived', { walkId: p.id, x: Math.round(this.x) });
    this.dirty = true;
  }

  _stepWindowPerchTracking() {
    if (this.perch?.kind !== 'window_top') return;
    const b = this.boundsFn();
    const ledges = Array.isArray(b.ledges) ? b.ledges : [];
    const wins = Array.isArray(b.windows) ? b.windows : [];
    if (!ledges.length) { this._releasePerchToFloor(); return; }
    const matchingWin = this.perch.id ? wins.find((w) => w.id === this.perch.id) : null;
    const matchLedge = matchingWin
      ? ledges.find((l) => Math.abs(l.y - matchingWin.y0) <= 10 && l.x1 - l.x0 >= 80)
      : ledges.find((l) => Math.abs(l.y - this.perch.y) <= 40 && this.x >= l.x0 - 40 && this.x <= l.x1 + 40);
    if (!matchLedge) {
      this._releasePerchToFloor();
      return;
    }
    const nx = clamp(this.x, Math.max(this._minX(), matchLedge.x0 + 36), Math.min(this._maxX(), matchLedge.x1 - 36));
    const ny = clamp(matchLedge.y, this._perchMinY(), this._maxY());
    if (Math.abs(nx - this.x) > 1 || Math.abs(ny - this.y) > 1) {
      this.x = nx;
      this.y = ny;
      this.surfaceY = ny;
      this.perch.y = ny;
      this.perch.x0 = matchLedge.x0;
      this.perch.x1 = matchLedge.x1;
      this.dirty = true;
    }
  }

  _stepOrganicIdlePools() {
    if (this.effectiveProfile === 'eco' || this.dragState || this.walkState || this.navPlan || this.fallState) return;
    if (this.pageState.dialogOpen || this.pageState.listening || this.activityScene !== 'idle') return;
    if (this.clock < this.nextIdlePoolAt) return;

    const interval = this.effectiveProfile === 'vivid'
      ? (8 + Math.random() * 9)
      : (18 + Math.random() * 14);
    this.nextIdlePoolAt = this.clock + interval;

    const groupName = this.posture === 'sit' ? 'SitIdle' : this.posture === 'lie' ? 'LieIdle' : 'StandIdle';
    const list = this.model?.motions?.[groupName];
    if (Array.isArray(list) && list.length > 0) {
      const idx = Math.floor(Math.random() * list.length);
      this.live2dAdapter?.playMotion?.({ group: groupName, index: idx });
      this.dirty = true;
    }

    const minLedgeY = this._minLedgeY();
    const safeFolders = (this.desktopMap?.desktopIcons ?? []).filter((ic) => (ic.y + 6) >= minLedgeY);
    if (this.roamMode !== 'off' && this.clock >= this.roamHoldUntil && this.clock >= this.nextRoamAt) {
      const roamGap = this.roamMode === 'free' ? (32 + Math.random() * 24) : (65 + Math.random() * 45);
      this.nextRoamAt = this.clock + roamGap;
      // When already comfortably perched or resting, stay put most of the time instead of endlessly cycling dock <-> window
      if ((this.perch || this.posture === 'lie' || this.mode === 'sleep') && Math.random() < 0.72) {
        return;
      }
      const roll = Math.random();
      if (this.playfulMode && !this.systemState.fullscreen && !this.systemState.locked && roll < 0.14) {
        if (Math.random() < 0.6) {
          this.triggerPlayfulToy();
        } else {
          this.playfulActive = true;
          this.emit('playful', { kind: 'window-nudge', dx: Math.random() < 0.5 ? 20 : -20 });
          this.onPetAct('smug');
        }
      } else if (roll < 0.35) {
        const nextPosture = this.posture === 'stand' ? 1 : this.posture === 'sit' ? 2 : 0;
        this.move({ to: 'dock', run: false, params: { posture: nextPosture } }, null);
      } else if (roll < 0.7 && this._bestActiveWindowLedge()) {
        this.move({ to: 'jelly-swim', run: false, params: {} }, null);
      } else {
        const b = this.boundsFn();
        this.walk(b.W * (0.2 + Math.random() * 0.6), false, null);
      }
    }
  }

  step(dt) {
    if (this.disposed || !(dt > 0 && dt < Infinity)) return;
    const safeDt = Math.min(0.05, dt);
    this.clock += safeDt;

    if (typeof this._touchClockMs === 'number') {
      this._touchClockMs += safeDt * 1000;
      const touchTick = this.touchController?.tick?.(this._touchClockMs);
      if (touchTick?.events?.length) {
        this._handleTouchEvents(touchTick.events, null);
      }
    }

    // 1. Auto-reset temporary expressions after their scheduled window (held while dialogExpressionHold is active)
    if (
      this.expression !== 'neutral'
      && !(this.exprSource === 'dialog' && this.dialogExpressionHold)
      && this.exprUntil > 0
      && this.clock >= this.exprUntil
      && this.mode !== 'sleep'
      && this.mode !== 'lie'
    ) {
      this._resetToAmbient({
        emote: this.activityScene === 'think' || this.pageState.thinking ? 'thinking' : null,
      });
      this._syncPoseOverlay();
      this.dirty = true;
    }

    // 2. Spring dynamics update (squash-stretch, pendulum swing, lean decay)
    if (this.effectiveProfile !== 'eco') {
      const sqT = this.crouchState ? 0.22 : (this.fallState ? -Math.min(0.12, Math.abs(this.fallState.vy) / 6000) : 0);
      if (this.live2dAdapter?.ttsActive && !this.crouchState && !this.fallState) {
        this.sqv = 0;
        this.sq = lerp(this.sq, 0, ease(18, safeDt));
      } else {
        this.sqv += ((sqT - this.sq) * 260 - this.sqv * 14) * safeDt;
        this.sq = clamp(this.sq + this.sqv * safeDt, -0.30, 0.38);
      }

      const swingT = this.dragState ? 0 : 0;
      this.swingV += ((swingT - this.swing) * 110 - this.swingV * 7) * safeDt;
      this.swing = clamp(this.swing + this.swingV * safeDt, -34, 34);

      const isNavWalking = !!(this.navPlan && (
        this.navPlan.stage === 'horizontal'
        || this.navPlan.stage === 'approach_edge'
        || this.navPlan.stage === 'walk_ledge'
      ));
      if (!this.walkState && !isNavWalking) {
        this.lean = lerp(this.lean, 0, ease(7, safeDt));
        this.phase = lerp(this.phase, Math.round(this.phase / PI) * PI, ease(6, safeDt));
      }

      // Leisurely swinging-legs phase while sitting on Dock or window edge
      if ((this.posture === 'sit' || this.mode === 'sit') && !this.dragState && !this.fallState && !this.walkState) {
        this.sitPhase += PI * 2 * 0.56 * safeDt;
        this._syncPoseOverlay();
        this.dirty = true;
      }
      // Leisurely up-down alternating leg-kick phase while lying/sleeping (boosted fluid cadence for 28-frame high-range swing)
      if ((this.posture === 'lie' || this.mode === 'lie' || this.mode === 'sleep') && !this.dragState && !this.fallState && !this.walkState) {
        this.liePhase += PI * 2 * (this.mode === 'sleep' ? 0.34 : 0.78) * safeDt;
        this._syncPoseOverlay();
        this.dirty = true;
      }
      // Animated climbing & pointing overlay cycles
      if ((this.mode === 'climb' || this.activeMotion?.id === 'climb') && !this.dragState) {
        this.climbPhase += PI * 2 * 1.35 * safeDt;
        this._syncPoseOverlay();
        this.dirty = true;
      }
      if ((this.perch?.kind === 'point_at' || this.activeMotion?.id === 'point') && !this.dragState) {
        this.pointPhase += PI * 2 * 0.72 * safeDt;
        this._syncPoseOverlay();
        this.dirty = true;
      }

      // Silky 2.5D pivot turn interpolation (renderFacing eases smoothly from +1 <-> -1 over ~140ms)
      // Auto-return to standard front facing (+1) after 3.5s of idle so repeated turns never leave her backwards
      if (
        this.facing !== 1
        && this.clock - this.lastActionAt >= 3.5
        && !this.dragState
        && !this.fallState
        && !this.walkState
        && !this.navPlan
        && !this.crouchState
        && (!this.activeMotion || this.activeMotion.completed)
        && this.mode !== 'walk'
        && this.mode !== 'run'
        && this.mode !== 'climb'
        && this.perch?.kind !== 'point_at'
      ) {
        this.facing = 1;
        this.dirty = true;
      }
      if (Math.abs(this.renderFacing - this.facing) > 0.005) {
        const turnSpeed = 13.5; // ~140ms full flip
        const stepF = Math.min(Math.abs(this.facing - this.renderFacing), turnSpeed * safeDt);
        this.renderFacing += Math.sign(this.facing - this.renderFacing) * stepF;
        if (Math.abs(this.renderFacing - this.facing) <= 0.01) this.renderFacing = this.facing;
        // Subtle volumetric head-turn lead during 2.5D facing pivot when no dedicated motion overrides it
        if (!this.activeMotion && !this.dragState && !this.fallState && !this.walkState) {
          const turnDelta = this.facing - this.renderFacing;
          this.live2dAdapter?.setOverrideParameters?.(
            Math.abs(turnDelta) > 0.02
              ? { ...this._postureOverrides(), ParamAngleX: clamp(turnDelta * 9, -14, 14), ParamAngleX2: clamp(turnDelta * 10, -16, 16) }
              : this._postureOverrides(),
          );
        }
        this.dirty = true;
      }

      // Smoothly damp base pose transform (dx/dy/rot/sx/sy) so stand <-> sit <-> lie never snap in 1 frame
      const rawTarget = this._rawPose();
      const poseBlend = ease(15, safeDt);
      this.smoothPose.dx = lerp(this.smoothPose.dx, rawTarget.dx, poseBlend);
      this.smoothPose.dy = lerp(this.smoothPose.dy, rawTarget.dy, poseBlend);
      this.smoothPose.rot = lerp(this.smoothPose.rot, rawTarget.rot, poseBlend);
      this.smoothPose.sx = lerp(this.smoothPose.sx, rawTarget.sx, poseBlend);
      this.smoothPose.sy = lerp(this.smoothPose.sy, rawTarget.sy, poseBlend);
      if (
        Math.abs(this.smoothPose.dy - rawTarget.dy) > 0.08
        || Math.abs(this.smoothPose.rot - rawTarget.rot) > 0.08
        || Math.abs(this.smoothPose.sx - rawTarget.sx) > 0.002
      ) {
        this.dirty = true;
      }

      if (Math.abs(this.sq) > 0.002 || Math.abs(this.sqv) > 0.01 || Math.abs(this.swing) > 0.05) {
        this.dirty = true;
      }

      // Smoothly damp UI anchors (bubble & side hover buttons) toward the active pose visual frame
      const targetUi = this._poseVisualFrame(this._boxMetrics());
      if (!this.uiAnchor) {
        this.uiAnchor = { ...targetUi };
      } else {
        const uBlend = ease(14, safeDt);
        const yBlend = (this.mode === 'walk' || this.mode === 'run') ? ease(7, safeDt) : uBlend;
        this.uiAnchor.headX = lerp(this.uiAnchor.headX, targetUi.headX, uBlend);
        this.uiAnchor.topY = lerp(this.uiAnchor.topY, targetUi.topY, yBlend);
        this.uiAnchor.bottomY = lerp(this.uiAnchor.bottomY, targetUi.bottomY, yBlend);
        this.uiAnchor.halfW = lerp(this.uiAnchor.halfW, targetUi.halfW, uBlend);
        this.uiAnchor.sideX = lerp(this.uiAnchor.sideX, targetUi.sideX, uBlend);
        this.uiAnchor.sideY = lerp(this.uiAnchor.sideY, targetUi.sideY, yBlend);
        this.uiAnchor.reach = lerp(this.uiAnchor.reach, targetUi.reach, uBlend);
        this.uiAnchor.sidePrefer = targetUi.sidePrefer;
        this.uiAnchor.toolLayout = targetUi.toolLayout;
        this.uiAnchor.bubblePrefer = targetUi.bubblePrefer;
        this.uiAnchor.horizontal = targetUi.horizontal;
        if (
          Math.abs(this.uiAnchor.topY - targetUi.topY) > 0.8
          || Math.abs(this.uiAnchor.sideY - targetUi.sideY) > 0.8
          || Math.abs(this.uiAnchor.headX - targetUi.headX) > 0.8
        ) {
          this.dirty = true;
        }
      }

      // Ambient particles: dreamy Zzz right above Xi's curled sleeping head, hearts while love, sparkles while cheering
      if (this.clock >= this.emitAt) {
        if (this.mode === 'sleep') {
          const m = this._boxMetrics();
          const sleepHeadX = m.cx + this.facing * m.visibleH * 0.22;
          const sleepHeadY = m.visBottomY - m.visibleH * 0.36;
          this.live2dAdapter?.spawnParticles?.('z', sleepHeadX, sleepHeadY, 1);
          this.emitAt = this.clock + 0.90;
        } else if (this.activeMotion?.id === 'cheer' && !this.activeMotion.completed) {
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnSparkles?.(m.cx + (Math.random() - 0.5) * 56, m.headTopY + 24, 3);
          this.emitAt = this.clock + 0.28;
        } else if (this.expression === 'love') {
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnParticles?.('heart', m.cx, m.headTopY + 10, 1);
          this.emitAt = this.clock + 0.55;
        }
      }
      // M2 Drag Pendulum: natural inertia-coupled swing + soft kicking cadence (no robotic jitter!)
      if (this.dragState?.moved) {
        const sway = clamp(this.swing * 0.55, -18, 18);
        const softKick = sin(this.clock * 8.8);
        const breathe = sin(this.clock * 4.2);
        const isShaken = Boolean(this.dragState.wasShaken);
        this.live2dAdapter?.setOverrideParameters?.({
          Param171: -0.58 + 0.34 * softKick - clamp(sway * 0.018, -0.35, 0.35),
          Param172: -0.64 + 0.38 * sin(this.clock * 8.8 - 0.5),
          Param175: -0.58 - 0.34 * softKick - clamp(sway * 0.018, -0.35, 0.35),
          Param176: -0.64 - 0.38 * sin(this.clock * 8.8 - 0.5),
          ParamBodyAngleZ5: clamp(sway * 0.72 + 4 * breathe, -14, 14),
          ParamBodyAngleX2: clamp(sway * 0.65, -14, 14),
          ParamBodyAngleY3: -4 + 2.5 * Math.abs(softKick),
          ParamAngleZ: clamp(-sway * 0.85 - 5 * breathe, -18, 18),
          ParamAngleY: -6 + 4 * sin(this.clock * 6.5),
          ParamMouthOpenY: isShaken ? 0.52 : 0.30,
          ParamAngleX2: clamp(-sway * 1.15, -24, 24),
          ParamAngleX4: clamp(-sway * 1.25, -24, 24),
        });
        this.dirty = true;
      }

      if (this.live2dAdapter?.setMotionPhysics) {
        const curVx = (this.x - this._prevStepX) / Math.max(0.004, safeDt);
        const curVy = (this.y - this._prevStepY) / Math.max(0.004, safeDt);
        const ax = (curVx - this._prevWorldVx) / Math.max(0.008, safeDt);
        const ay = (curVy - this._prevWorldVy) / Math.max(0.008, safeDt);
        this._prevStepX = this.x;
        this._prevStepY = this.y;
        this._prevWorldVx = curVx;
        this._prevWorldVy = curVy;
        const activeRot = this._currentPose().rot;
        this.live2dAdapter.setMotionPhysics({ vx: curVx, vy: curVy, ax, ay, rot: activeRot, facing: this.facing });
      }
    }

    if (this.live2dAdapter?.update(safeDt)) this.dirty = true;

    // 3. Crouch anticipation -> parabolic jump launch
    if (this.crouchState) {
      this.crouchState.elapsed += safeDt;
      if (this.crouchState.elapsed >= this.crouchState.dur) {
        const c = this.crouchState;
        this.crouchState = null;
        this.fallState = { vx: c.jumpVx, vy: -c.jumpV, targetY: this.surfaceY, airKind: 'jump' };
        this.sqv -= 2.4;
        this.mode = 'air';
      }
      this.dirty = true;
    }

    // 4. Parabolic air physics (throw, jump, drop, ceiling + wall + floor bounce, fall-down recovery)
    if (this.fallState) {
      const f = this.fallState;
      f.vy += 2100 * safeDt;
      f.vx *= Math.exp(-safeDt * 0.45);
      this.x += f.vx * safeDt;
      this.y += f.vy * safeDt;
      const minX = this._minX(), maxX = this._maxX();
      const minY = this._minY(), maxY = this._maxY();
      const floorTarget = clamp(f.targetY, minY, maxY);
      if (this.x < minX) {
        this.x = minX;
        const wallImp = Math.abs(f.vx);
        f.vx = Math.abs(f.vx) * 0.58;
        this.sqv += clamp(wallImp * 0.0025, 0.9, 2.8);
        this.swingV += clamp(wallImp * 0.04, 10, 32);
        if (this.effectiveProfile !== 'eco' && wallImp > 140) {
          this.live2dAdapter?.spawnSparkles?.(this.x + 12, this.y - 60, 6);
          this.live2dAdapter?.addPhysicsImpulse?.(22 * this.facing, 0, 18);
        }
      }
      if (this.x > maxX) {
        this.x = maxX;
        const wallImp = Math.abs(f.vx);
        f.vx = -Math.abs(f.vx) * 0.58;
        this.sqv += clamp(wallImp * 0.0025, 0.9, 2.8);
        this.swingV -= clamp(wallImp * 0.04, 10, 32);
        if (this.effectiveProfile !== 'eco' && wallImp > 140) {
          this.live2dAdapter?.spawnSparkles?.(this.x - 12, this.y - 60, 6);
          this.live2dAdapter?.addPhysicsImpulse?.(-22 * this.facing, 0, -18);
        }
      }
      if (this.y < minY) {
        this.y = minY;
        const ceilImp = Math.abs(f.vy);
        f.vy = Math.abs(f.vy) * 0.48;
        this.sqv += clamp(ceilImp * 0.0025, 0.9, 2.8);
        if (this.effectiveProfile !== 'eco' && ceilImp > 140) {
          this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 80, 6);
          this.live2dAdapter?.addPhysicsImpulse?.(0, -24, 0);
        }
      }

      // Mid-air reactive Live2D posture (panicked flailing arms + trajectory-aligned tilt & wide-eyed drop)
      if (this.effectiveProfile !== 'eco' && f.airKind !== 'jump') {
        const fl = sin(this.clock * 20);
        this.live2dAdapter?.setOverrideParameters?.({
          Param171: -0.82 + 0.35 * fl,
          Param172: -0.88 + 0.40 * fl,
          Param175: -0.82 - 0.35 * fl,
          Param176: -0.88 - 0.40 * fl,
          ParamAngleY: clamp(-f.vy * 0.018, -22, 22),
          ParamAngleZ: clamp(f.vx * 0.018, -20, 20),
          ParamAngleX2: clamp(-f.vx * 0.022 * this.facing, -26, 26),
          ParamAngleX3: clamp(f.vy * 0.020, -26, 26),
          ParamAngleX4: clamp(f.vx * 0.020, -24, 24),
          ParamBodyAngleY3: -6,
          ParamBodyAngleZ5: clamp(f.vx * 0.014, -12, 12),
          ParamMouthOpenY: f.vy > 220 ? 0.52 : 0.25,
        });
      }

      if (this.y >= floorTarget && f.vy >= 0) {
        const impact = f.vy;
        const peakImpact = Math.max(f.peakImpact ?? 0, impact);
        const kind = f.airKind;
        const bounces = f.bounces ?? 0;
        this.y = floorTarget;
        this.surfaceY = floorTarget;

        // Elastic rebound bounce when dropped from height or thrown hard (no erroneous Jump motion trigger)
        if (this.effectiveProfile !== 'eco' && kind !== 'jump' && impact > 440 && bounces < 1) {
          f.bounces = bounces + 1;
          f.peakImpact = peakImpact;
          f.vy = -Math.min(340, impact * 0.28);
          f.vx *= 0.45;
          this.sqv += clamp(impact * 0.0028, 1.4, 4.2);
          this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 4, impact > 850 ? 6 : 4);
          this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 10, 4);
          this.live2dAdapter?.addPhysicsImpulse?.(clamp(f.vx * 0.02, -18, 18), 20, 0);
        } else {
          const dizzy = !!f.shakenDizzy || (kind !== 'jump' && peakImpact > 680);
          const hardDrop = kind !== 'jump' && peakImpact > 240;
          this.fallState = null;
          this.sqv += clamp(impact * 0.0024, 0.9, 3.8);
          this.mode = 'idle';
          if (this.effectiveProfile !== 'eco') {
            this.live2dAdapter?.spawnParticles?.('dust', this.x, this.y - 4, peakImpact > 800 ? 6 : 3);
            this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 8, 5);
            if (dizzy) {
              this.activeMotion = null;
              this.transition.start(
                createFallToDizzyChain({ isThrow: kind === 'throw' }),
                this._transitionContext(),
              );
            } else if (hardDrop) {
              this.activeMotion = null;
              this.transition.start(
                createFallToLandChain(),
                this._transitionContext(),
              );
            } else if (!this.transition?.isActive()) {
              this.live2dAdapter?.setOverrideParameters?.(this._postureOverrides());
            }
            this._syncPoseOverlay();
          }
        }
      }
      this.dirty = true;
    }

    // 4.5. Step active action-chaining transition state machine
    if (this.transition?.isActive() && this.effectiveProfile !== 'eco' && !this.dragState) {
      const tSnap = this.transition.step(safeDt, this._transitionContext());
      if (tSnap) {
        const tOv = this._transitionBoneOverrides(tSnap.stepId, tSnap.k);
        if (tOv) this.live2dAdapter?.setOverrideParameters?.(tOv);
      } else if (!this.activeMotion && !this.walkState && !this.navPlan) {
        this.live2dAdapter?.setOverrideParameters?.(this._postureOverrides());
      }
      this._syncPoseOverlay();
      this.dirty = true;
    }

    // 5. Multi-stage spatial navigation
    if (this.navPlan) this._stepNavPlan(safeDt);

    // 6. Horizontal walk / run with spring gait
    if (this.walkState) {
      const arrived = this._stepHorizontalGait(this.walkState.targetX, this.walkState.run, safeDt);
      if (arrived) {
        const id = this.walkState.id;
        this.walkState = null;
        this.mode = 'idle';
        if (this.effectiveProfile !== 'eco') {
          this.transition.start(createLocomotionStopChain(), this._transitionContext());
          this._syncPoseOverlay();
        }
        this.dirty = true;
        if (id) this.emit('arrived', { walkId: id, x: Math.round(this.x) });
      } else {
        this.dirty = true;
      }
    }

    // 7. Track moving windows while perched on a window ledge
    if (this.perch?.kind === 'window_top') this._stepWindowPerchTracking();

    // 8. Auto-retreat after pointing inside a window
    if (this.perch?.kind === 'point_at' && this.clock >= this.perch.retreatAt) {
      this._retreatFromPoint();
    }

    if (this.activeMotion && !this.activeMotion.completed) {
      const poseGroupMap = {
        wave: 'wave',
        stretch: 'stretch',
        yawn: 'yawn',
        tidy_hair: 'tidy_hair',
        cheer: 'cheer',
        dizzy: 'dizzy_fall',
      };
      const mappedGroup = !this.scheme.includes('chibi') && this.effectiveProfile !== 'eco'
        ? poseGroupMap[this.activeMotion.id]
        : null;
      const hasCycleForMotion = !!(mappedGroup && this._cyclePoseIds(mappedGroup));
      const waitingFirstFrame = hasCycleForMotion
        && typeof this.live2dAdapter?.isPoseGroupReady === 'function'
        && !this.live2dAdapter.isPoseGroupReady(mappedGroup)
        && (this.activeMotion.decodeWait ?? 0) < 0.6;
      if (waitingFirstFrame) {
        this.activeMotion.decodeWait = (this.activeMotion.decodeWait ?? 0) + safeDt;
        this._syncPoseOverlay();
      } else {
        this.activeMotion.elapsed += safeDt;
        if (this._pendingActionExpr && !this._pendingActionExpr.fired && this._pendingActionExpr.motionId === this.activeMotion.id) {
          const motionK = clamp(this.activeMotion.elapsed / Math.max(0.05, this.activeMotion.duration), 0, 1);
          if (motionK >= this._pendingActionExpr.cfg.triggerAtK) {
            this._pendingActionExpr.fired = true;
            const cfg = this._pendingActionExpr.cfg;
            const rem = Math.max(0, this.activeMotion.duration - this.activeMotion.elapsed);
            this._applyExpression(cfg.expr, {
              priority: EXPR_PRIORITY.ACTION,
              source: 'action',
              duration: Math.max(1.4, rem + (cfg.holdAfterSec ?? 0.6)),
              emote: cfg.emote,
            });
          }
        }
        if (this.activeMotion.elapsed >= this.activeMotion.duration) {
          const finishedId = this.activeMotion.id;
          if (this._pendingActionExpr?.motionId === finishedId) this._pendingActionExpr = null;
          if (!this.activeMotion.lasting) {
            this.activeMotion = null;
            // Clear paired dizzy expression immediately when dizzy sitting-fall ends so it never splits into a second standing-dizzy action!
            if (finishedId === 'dizzy' && this.expression === 'dizzy') {
              this.sqv -= 1.1;
              this._resetToAmbient();
            }
            if (this.mode !== 'walk' && this.mode !== 'run' && this.mode !== 'drag' && this.mode !== 'air') {
              this.mode = this.posture === 'sit' ? 'sit' : this.posture === 'lie' ? 'lie' : 'idle';
              if (this.effectiveProfile !== 'eco') {
                const sceneOv = this.activityScene !== 'idle' ? sceneBoneOverrides(this.activityScene, this.clock) : null;
                this.live2dAdapter?.setOverrideParameters?.(sceneOv ?? this._postureOverrides());
                this._syncPoseOverlay();
              }
            }
            this.emit('done', { word: finishedId });
          } else {
            this.activeMotion.elapsed = this.activeMotion.duration;
            this.activeMotion.completed = true;
            this.emit('done', { word: finishedId });
          }
        }
      }
      this.dirty = true;
    }

    // Drive continuous procedural bone curves for active limb motions and animated scenes (speaking/think/inspect)
    if (this.effectiveProfile !== 'eco' && !this.dragState && !this.fallState && !this.walkState && !this.navPlan) {
      if (this.activeMotion && !this.activeMotion.completed) {
        if (
          this.activeMotion.id === 'wave'
          || this.activeMotion.id === 'stretch'
          || this.activeMotion.id === 'yawn'
          || this.activeMotion.id === 'dizzy'
          || this.activeMotion.id === 'tidy_hair'
          || this.activeMotion.id === 'cheer'
        ) {
          this._syncPoseOverlay();
        }
        const mk = clamp(this.activeMotion.elapsed / this.activeMotion.duration, 0, 1);
        const boneOv = motionBoneOverrides(this.activeMotion.id, mk);
        if (boneOv) {
          this.live2dAdapter?.setOverrideParameters?.(boneOv);
        }
        // Emit impact dust/sparks right when dizzy Phase 1 lands into Phase 2 grounded sit-fall
        if (this.activeMotion.id === 'dizzy' && mk >= 0.12 && !this.activeMotion._impactFx) {
          this.activeMotion._impactFx = true;
          this.live2dAdapter?.spawnParticles?.('dust', this.x + this.facing * 14, this.y - 4, 6);
          this.live2dAdapter?.spawnSparkles?.(this.x, this.y - 40, 5);
        } else if (this.activeMotion.id === 'hold_star' && this.clock >= (this.activeMotion._nextFxAt ?? 0)) {
          this.activeMotion._nextFxAt = this.clock + 0.32;
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnSparkles?.(m.cx + this.facing * 10, m.visBottomY - m.visibleH * 0.48, 3);
        } else if (this.activeMotion.id === 'music_sway' && this.clock >= (this.activeMotion._nextFxAt ?? 0)) {
          this.activeMotion._nextFxAt = this.clock + 0.42;
          const m = this._boxMetrics();
          this.live2dAdapter?.spawnSparkles?.(m.cx + (Math.random() - 0.5) * 34, m.headTopY + 12, 2);
        }
      } else {
        const activeScene = this.activityScene !== 'idle'
          ? this.activityScene
          : (this.pageState.thinking && this.posture === 'stand' && this.mode === 'idle' && this.clock >= this.roamHoldUntil ? 'think' : null);
        if (activeScene) {
          const sOv = sceneBoneOverrides(activeScene, this.clock);
          if (sOv) {
            this.live2dAdapter?.setOverrideParameters?.(sOv);
            if (activeScene === 'speaking') {
              this.live2dAdapter?.triggerTalkPulse?.(0.24);
            } else if (activeScene === 'think') {
              this._syncPoseOverlay();
            } else if (activeScene === 'phone_browse') {
              this._syncPoseOverlay();
              if (this.clock >= (this._nextPhoneFxAt ?? 0)) {
                this._nextPhoneFxAt = this.clock + 2.6;
                const m = this._boxMetrics();
                const fxType = Math.random() < 0.45 ? 'heart' : 'sparkle';
                this.live2dAdapter?.spawnParticles?.(fxType, m.cx + this.facing * 16, m.visBottomY - m.visibleH * 0.56, 2);
              }
            }
            this.dirty = true;
          }
        } else if (this.expression && this.expression !== 'neutral' && this.posture === 'stand') {
          // Expression-coupled live body language: confused head tilt, dizzy off-balance sway, scared shiver, cry sob, determined posture
          const exprKey = this.expression.toLowerCase();
          const t = this.clock;
          let exprOv = null;
          if (exprKey === 'confused') {
            exprOv = {
              ParamAngleZ: 13.5 + sin(t * 2.2) * 1.8,
              ParamAngleX: -6,
              ParamAngleY: 3.5,
              ParamAngleX4: 13,
            };
          } else if (exprKey === 'dizzy') {
            const w1 = sin(t * 3.1);
            const w2 = sin(t * 1.7 + 0.8);
            exprOv = {
              ParamBodyAngleX: 7.5 * w1,
              ParamBodyAngleX2: 8.5 * w1,
              ParamBodyAngleZ5: 7.0 * w2,
              ParamAngleZ: -15 * w1 + 6 * w2,
              ParamAngleX: 11 * w2,
              ParamAngleY: -5 + 5 * sin(t * 2.4),
              ParamAngleX2: 20 * w1,
              ParamAngleX4: -18 * w1,
            };
          } else if (exprKey === 'scared') {
            const sh = sin(t * 34);
            exprOv = {
              ParamBodyAngleY3: -7,
              ParamBodyAngleY2: -6,
              ParamBodyAngleX: 3.2 * sh,
              ParamAngleX: 4.5 * sh,
              ParamAngleY: -8,
              Param171: 0.72, Param175: 0.72,
              ParamAngleX2: 8 * sh,
            };
          } else if (exprKey === 'cry') {
            const sob = Math.pow(0.5 + 0.5 * sin(t * 5.2), 2);
            exprOv = {
              ParamBodyAngleY2: -5 - 4.5 * sob,
              ParamBodyAngleY3: -5 - 3.5 * sob,
              ParamAngleY: -10 - 5 * sob,
              ParamAngleZ: 6 + 2.5 * sin(t * 2.6),
              ParamBreath: 0.35 + 0.65 * sob,
              ParamAngleX3: -12 * sob,
            };
          } else if (exprKey === 'determined') {
            exprOv = {
              ParamBodyAngleY2: 4.5,
              ParamAngleY: 4.5,
              ParamAngleZ: -4.5,
              ParamAngleX3: 6,
            };
          } else if (exprKey === 'pout') {
            exprOv = {
              ParamAngleX: -10,
              ParamAngleZ: -8 + sin(t * 4.5) * 2.2,
              ParamAngleX4: -9,
            };
          } else if (exprKey === 'tongue') {
            exprOv = {
              ParamAngleZ: 11 + sin(t * 4.2) * 3.0,
              ParamAngleY: 4,
              ParamAngleX4: 11,
            };
          }
          if (exprOv) {
            this.live2dAdapter?.setOverrideParameters?.(exprOv);
            this.dirty = true;
          }
        }
      }
    }

    if (this.touchEvade) {
      this.touchEvade.elapsed += safeDt;
      const ek = clamp(this.touchEvade.elapsed / Math.max(0.01, this.touchEvade.duration), 0, 1);
      const easeOut = 1 - (1 - ek) * (1 - ek);
      this.x = clamp(
        this.touchEvade.startX + (this.touchEvade.targetX - this.touchEvade.startX) * easeOut,
        this._minX(),
        this._maxX(),
      );
      if (ek >= 1) this.touchEvade = null;
      this.dirty = true;
    }

    if (this.touchMotion) {
      this.touchMotion.elapsed += safeDt;
      if (this.touchMotion.elapsed >= this.touchMotion.duration) {
        this.touchMotion = null;
      }
    }

    if (this.effectiveProfile !== 'eco') {
      const tState = this.touchController?.getState?.();
      let touchOv = null;
      if (this.touchMotion) {
        const tk = clamp(this.touchMotion.elapsed / Math.max(0.01, this.touchMotion.duration), 0, 1);
        touchOv = sampleTouchBoneOverrides(this.touchMotion.id, { k: tk, dir: this.touchMotion.dir });
      } else if (tState?.activePinch) {
        touchOv = sampleTouchBoneOverrides('touch_pinch', {
          pullX: tState.activePinch.pullX,
          pullY: tState.activePinch.pullY,
        });
      } else if (tState?.activePet) {
        touchOv = sampleTouchBoneOverrides('touch_nuzzle', {
          t: this.clock,
          vx: clamp(((tState.activePet.vx ?? 0) / 360) * this.facing, -1, 1),
          intensity: tState.activePet.intensity,
        });
      }
      if (touchOv) {
        this.live2dAdapter?.setTouchOverlayParameters?.(touchOv);
        this._touchOverlayActive = true;
        this.dirty = true;
      } else if (this._touchOverlayActive) {
        this.live2dAdapter?.setTouchOverlayParameters?.({});
        this._touchOverlayActive = false;
        this.dirty = true;
      }
    }

    this._stepOrganicIdlePools();

    if (!this.dirty) return;
    this._render();
    this.dirty = false;
  }

  _rawPose() {
    if (!this.activeMotion) {
      if (this.posture === 'sit') return { dx: 0, dy: 6, rot: 0, sx: 1.02, sy: 0.97 };
      if (this.posture === 'lie') return { dx: 0, dy: 14, rot: 2.5, sx: 1.04, sy: 0.93 };
      if (this.effectiveProfile !== 'eco' && this.activityScene === 'inspect') {
        return { dx: 0, dy: 5, rot: 0, sx: 1.07, sy: 1.07 };
      }
      return { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 };
    }
    const k = clamp(this.activeMotion.elapsed / this.activeMotion.duration, 0, 1);
    if (this.activeMotion.id === 'dizzy' && !this.scheme.includes('chibi') && this._dizzyFallPoseIds()) {
      // Direct cushioned sit-fall landing (works seamlessly from ANY prior pose without forced standing detour!)
      if (k < 0.08) {
        const t = smooth(k / 0.08);
        const b = sin(PI * t);
        return { dx: 0, dy: -8 * (1 - t), rot: 0, sx: 1 + 0.05 * b, sy: 1 - 0.05 * b };
      }
      return { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1 };
    }
    return this.activeMotion.pose(k);
  }

  _currentPose() {
    const raw = this._rawPose();
    if (this.effectiveProfile === 'eco') return raw;
    const base = this.smoothPose ?? raw;

    // Layer spring squash-stretch, energetic gait bob + step sway, air tilt, lean, and drag pendulum swing
    const walking = this.mode === 'walk' || this.mode === 'run';
    const hasWalkCycle = walking && !this.scheme.includes('chibi') && !!this._walkPoseIds();
    const gaitBob = walking
      ? -Math.abs(Math.sin(this.phase)) * (hasWalkCycle ? (this.mode === 'run' ? 4 : 2.0) : (this.mode === 'run' ? 14 : 8.5))
      : 0;
    const gaitTilt = walking
      ? Math.sin(this.phase) * (hasWalkCycle ? (this.mode === 'run' ? 1.8 : 0.7) : (this.mode === 'run' ? 5.2 : 3.0)) * this.facing
      : 0;
    const airTilt = this.fallState ? clamp(this.fallState.vx * 0.014, -14, 14) : 0;
    const dizzySway = (!this.activeMotion && this.expression === 'dizzy' && this.posture === 'stand' && !this.dragState && !this.fallState)
      ? (Math.sin(this.clock * 3.1) * 6.5 + Math.sin(this.clock * 1.7 + 0.8) * 3.0)
      : 0;
    const dizzyDx = dizzySway * 1.4;
    const stretch = this.dragState ? 1 : 0;
    const sx = base.sx * (1 + this.sq * 0.65) * (1 - 0.04 * stretch);
    const sy = base.sy * (1 - this.sq) * (1 + 0.07 * stretch);
    const rot = base.rot + (hasWalkCycle ? this.lean * 0.35 * this.facing : this.lean * this.facing) + gaitTilt + airTilt + this.swing + dizzySway;
    return { dx: base.dx + dizzyDx, dy: base.dy + gaitBob, rot, sx, sy };
  }

  _boxMetrics() {
    const b = this.boundsFn();
    const size = this._stageSize();
    const vb = this._visibleBounds();
    const pose = this._currentPose();
    const visibleH = (vb.bottomRatio - vb.topRatio) * size;
    const visibleHalfW = vb.halfWidthRatio * size;
    const rotExtraW = Math.abs(Math.sin((pose.rot * PI) / 180)) * visibleH * 0.35;
    const safeHalfW = Math.min(b.W * 0.48, visibleHalfW * Math.max(1, pose.sx) + rotExtraW + 6);
    const cx = clamp(this.x + pose.dx * b.S, safeHalfW, Math.max(safeHalfW, b.W - safeHalfW));
    // Foot-bottom pixel calibration: keep visible head >= 8px and visible feet <= b.H - 4px.
    // Only allow visBottom above standing visibleH when actually seated (34% legs dangle below the ledge),
    // never while standing/walking/climbing upright (prevents headless top-edge clipping).
    const isLedgePerch = !!(this.perch && (this.perch.kind === 'window_top' || this.perch.kind === 'folder'));
    const footPadY = (1 - vb.bottomRatio) * size;
    const rawVisBottom = this.y + (this.offsetY + pose.dy) * b.S;
    const isActuallySeated = isLedgePerch || this.mode === 'jelly';
    const minVisBottom = isActuallySeated
      ? Math.min(b.H - 4, Math.max(88, Math.round(visibleH * 0.56 + 8)))
      : Math.min(b.H - 4, visibleH + 8);
    const visBottom = clamp(rawVisBottom, minVisBottom, Math.max(minVisBottom, b.H - 4));
    const bottomY = visBottom + footPadY;
    const headTopY = visBottom - visibleH;
    return {
      x: cx - size / 2,
      y: bottomY - size,
      w: size,
      h: size,
      cx,
      bottomY,
      visBottomY: visBottom,
      headTopY,
      visibleHalfW,
      visibleH,
      pose,
      isLedgePerch,
    };
  }

  _poseVisualFrame(m = this._boxMetrics()) {
    const b = this.boundsFn();
    const navWalking = !!(this.navPlan && (this.navPlan.stage === 'horizontal' || this.navPlan.stage === 'approach_edge' || this.navPlan.stage === 'walk_ledge'));
    const walking = !!(this.walkState || navWalking || this.mode === 'walk' || this.mode === 'run');
    const isChibi = this.scheme.includes('chibi');
    const isDizzyActive = this.activeMotion?.id === 'dizzy' && !this.activeMotion.completed;
    const isSleepActive = this.mode === 'sleep' || this.activeMotion?.id === 'sleep';
    const blockingExpr = this.expression !== 'neutral'
      && this.exprSource === 'preview'
      && this.exprUntil > this.clock;
    const isOverlayBlocked = this.effectiveProfile === 'eco'
      || isChibi
      || !!this.dragState
      || !!this.fallState
      || !!this.pageState.listening
      || this.activityScene === 'speaking'
      || blockingExpr;

    const poses = this.posesConfig ?? {};
    const poseSy = clamp(m.pose?.sy ?? 1, 0.72, 1.15);
    let topY = m.visBottomY - m.visibleH * poseSy;
    let bottomY = m.visBottomY;
    let headX = m.cx;
    let halfW = Math.min(m.visibleHalfW, m.visibleH * 0.32);
    let sideX = m.cx;
    let sideY = topY + (bottomY - topY) * 0.44;
    let reach = halfW + 8;
    let sidePrefer = 'auto';
    let toolLayout = 'column';
    let bubblePrefer = 'top';
    let horizontal = false;

    const isLie = this.posture === 'lie' || this.mode === 'lie' || this.mode === 'sleep';
    const isSit = this.posture === 'sit' || this.mode === 'sit';
    const isClimb = this.mode === 'climb' || this.activeMotion?.id === 'climb';
    const isPoint = this.perch?.kind === 'point_at' || this.activeMotion?.id === 'point';
    const isDizzyFall = this.activeMotion?.id === 'dizzy' && !this.activeMotion.completed && !!(poses.dizzy_fall_1);
    const isPhoneSit = this.activityScene === 'phone_browse' && this.phoneVariant === 'sit' && !!(poses.phone_sit_1);

    if (!isOverlayBlocked && !walking) {
      if (isDizzyFall) {
        const sc = poses.dizzy_fall_1.scale ?? 0.66;
        const h = m.visibleH * sc * poseSy;
        topY = m.visBottomY - h;
        halfW = Math.max(halfW, m.visibleH * 0.42);
        sideY = topY + h * 0.45;
        reach = halfW + 10;
      } else if (isPhoneSit) {
        const sc = poses.phone_sit_1.scale ?? 0.66;
        const h = m.visibleH * sc * poseSy;
        topY = m.visBottomY - h;
        halfW = Math.max(halfW, m.visibleH * 0.42);
        sideY = topY + h * 0.45;
        reach = halfW + 10;
      } else if (isPoint && poses.point) {
        const sc = poses.point.scale ?? 1.0;
        const h = m.visibleH * sc * poseSy;
        topY = m.visBottomY - h;
        headX = m.cx + this.facing * m.visibleH * 0.04;
        halfW = Math.max(halfW, m.visibleH * 0.24);
        sideY = topY + h * 0.45;
        reach = halfW + 10;
        // Keep hover buttons on the opposite side of the outstretched pointing hand
        sidePrefer = this.facing > 0 ? 'left' : 'right';
      } else if (isClimb && poses.climb) {
        const sc = poses.climb.scale ?? 0.96;
        const h = m.visibleH * sc * poseSy;
        topY = m.visBottomY - h;
        headX = m.cx + this.facing * m.visibleH * 0.04;
        sideY = topY + h * 0.44;
        reach = halfW + 10;
        const openSide = m.cx < b.W * 0.5 ? 'right' : 'left';
        sidePrefer = openSide;
        bubblePrefer = openSide;
      } else if (isSleepActive && poses.sleep_1) {
        // Curled sideways hugging glowing jellyfish: head rests on the RIGHT (+0.18*visibleH),
        // reserve generous top headroom (0.68*visibleH) so floating starry Zzz never clips against the overlay top!
        const h = m.visibleH * 0.68 * poseSy;
        topY = m.visBottomY - h;
        headX = m.cx + this.facing * m.visibleH * 0.18;
        halfW = Math.max(halfW, m.visibleH * 0.44);
        sideX = m.cx - this.facing * m.visibleH * 0.16;
        sideY = Math.max(24, topY + m.visibleH * 0.14);
        reach = halfW * 0.45;
        toolLayout = 'row';
        horizontal = true;
      } else if (isLie && poses.lie) {
        const sc = poses.lie.scale ?? 0.48;
        const h = m.visibleH * sc * poseSy;
        topY = m.visBottomY - h;
        // In full_lie.png, Xi's head rests on the LEFT (-0.17*visibleH when facing=+1) and her feet kick on the RIGHT!
        headX = m.cx - this.facing * m.visibleH * 0.16;
        halfW = Math.max(halfW, m.visibleH * 0.42);
        // Anchor horizontal hover-button row over her legs/back side (+facing), cleanly separated from head bubble (-facing)!
        sideX = m.cx + this.facing * m.visibleH * 0.22;
        sideY = Math.max(24, topY - 12);
        reach = halfW * 0.45;
        toolLayout = 'row';
        horizontal = true;
      } else if (isSit && (poses.sit || poses.sit_1)) {
        const cfg = poses.sit_1 ?? poses.sit;
        const sc = cfg.scale ?? 0.90;
        const sitHangPx = m.isLedgePerch ? m.visibleH * 0.34 : 0;
        const h = m.visibleH * (m.isLedgePerch ? sc : Math.min(sc, 0.76)) * poseSy;
        bottomY = m.visBottomY + sitHangPx;
        topY = bottomY - h;
        halfW = Math.max(halfW, m.visibleH * 0.25);
        // Anchor buttons to her seated upper torso (well above the Dock edge)
        sideY = topY + h * (m.isLedgePerch ? 0.38 : 0.44);
        reach = halfW + 8;
      }
    } else if (walking) {
      // Trail hover buttons behind walking direction so forward view stays clean
      sidePrefer = this.facing > 0 ? 'left' : 'right';
      headX = m.cx + this.facing * m.visibleH * 0.03;
      sideY = topY + (bottomY - topY) * 0.44;
    } else if (isLie) {
      // Live2D fallback while dialog/expression overrides lie overlay
      const h = m.visibleH * 0.84 * poseSy;
      topY = m.visBottomY - h;
      sideY = topY + h * 0.46;
    }

    return {
      headX: clamp(headX, 16, Math.max(16, b.W - 16)),
      topY: clamp(topY, 8, Math.max(8, b.H - 24)),
      bottomY,
      halfW,
      sideX: clamp(sideX, 16, Math.max(16, b.W - 16)),
      sideY: clamp(sideY, 16, Math.max(16, b.H - 20)),
      reach,
      sidePrefer,
      toolLayout,
      bubblePrefer,
      horizontal,
    };
  }

  _hitCircles(m = this._boxMetrics(), vf = null) {
    const f = vf ?? (this.effectiveProfile === 'eco' ? this._poseVisualFrame(m) : (this.uiAnchor ?? this._poseVisualFrame(m)));
    const visH = Math.max(48, f.bottomY - f.topY);
    if (f.horizontal) {
      // Horizontal 3-circle capsule spanning from headX across torso to kicking/curled feet
      const r = Math.max(24, visH * 0.50);
      const midY = f.topY + visH * 0.54;
      const headToFeet = f.sideX >= f.headX ? 1 : -1;
      const feetX = f.headX + headToFeet * Math.max(36, f.halfW * 1.45);
      const midX = (f.headX + feetX) * 0.5;
      return [
        { x: f.headX, y: midY, r },
        { x: midX, y: midY, r: r * 1.08 },
        { x: feetX, y: midY, r },
      ];
    }
    // 4-circle anatomical capsule (head / chest-abdomen / thighs / feet) covering standing & seated silhouettes
    const isLowSit = (this.activeMotion?.id === 'dizzy' && !this.activeMotion.completed)
      || (this.activityScene === 'phone_browse' && this.phoneVariant === 'sit');
    const hw = Math.min(f.halfW, visH * (isLowSit ? 0.46 : 0.36));
    if (isLowSit) {
      return [
        { x: f.sideX - this.facing * hw * 0.24, y: f.topY + visH * 0.24, r: Math.max(22, hw * 0.66) },
        { x: f.sideX - this.facing * hw * 0.18, y: f.topY + visH * 0.54, r: Math.max(26, hw * 0.78) },
        { x: f.sideX + this.facing * hw * 0.22, y: f.topY + visH * 0.68, r: Math.max(24, hw * 0.74) },
        { x: f.sideX + this.facing * hw * 0.66, y: f.topY + visH * 0.87, r: Math.max(22, hw * 0.68) },
      ];
    }
    return [
      { x: f.headX, y: f.topY + visH * 0.17, r: Math.max(20, hw * 0.78) },
      { x: f.sideX, y: f.topY + visH * 0.42, r: Math.max(26, hw * 0.92) },
      { x: f.sideX, y: f.topY + visH * 0.68, r: Math.max(22, hw * 0.78) },
      { x: f.sideX, y: f.topY + visH * 0.90, r: Math.max(20, hw * 0.70) },
    ];
  }

  _hitPoint(p) {
    if (!p) return false;
    return this._hitCircles().some((c) => Math.hypot(p.x - c.x, p.y - c.y) <= c.r);
  }

  _hitZone(p) {
    const m = this._boxMetrics();
    const f = this.effectiveProfile === 'eco' ? this._poseVisualFrame(m) : (this.uiAnchor ?? this._poseVisualFrame(m));
    const relY = (p.y - f.topY) / Math.max(1, f.bottomY - f.topY);
    if (relY < 0.34) return 'head';
    if (relY < 0.54) return 'cheek';
    return 'body';
  }

  layout() {
    const m = this._boxMetrics();
    const f = this.effectiveProfile === 'eco' ? this._poseVisualFrame(m) : (this.uiAnchor ?? this._poseVisualFrame(m));
    const visH = Math.max(40, f.bottomY - f.topY);
    const visBox = this.effectiveProfile === 'eco'
      ? { x: m.cx - m.visibleHalfW, y: m.headTopY, w: m.visibleHalfW * 2, h: m.visibleH }
      : { x: f.sideX - f.halfW, y: f.topY, w: f.halfW * 2, h: visH };
    return {
      x: this.x,
      facing: this.facing,
      mode: this.mode,
      busy: !!this.dragState,
      moving: !!this.dragState || !!this.walkState || !!this.navPlan || !!this.fallState || !!this.crouchState,
      activeAction: !!(this.activeMotion && !this.activeMotion.completed),
      staticPose: this.posture === 'sit' || this.posture === 'lie' || this.mode === 'sleep'
        || this.activityScene === 'phone_browse',
      pressing: !!this.dragState || !!this._pressAnchor,
      cursor: this.cursor,
      box: visBox,
      hit: this._hitCircles(m, f),
      bubble: { x: f.headX, y: Math.max(8, f.topY - 4), prefer: f.bubblePrefer },
      side: { x: f.sideX, y: f.sideY, reach: f.reach, prefer: f.sidePrefer, layout: f.toolLayout },
    };
  }

  _render() {
    this.renderCount++;
    // Use continuous pivot facing (clamped to >= 0.28 min width so character never flattens into a thin sliver)
    const rawF = this.effectiveProfile === 'eco' ? this.facing : this.renderFacing;
    const drawFacing = Math.abs(rawF) < 0.28 ? (rawF < 0 ? -0.28 : 0.28) : rawF;
    if (this.threeVrmAdapter?.render) {
      this.threeVrmAdapter.render(this._boxMetrics(), drawFacing, this.expressionTarget);
      return;
    }
    if (this.live2dAdapter?.render) {
      this.live2dAdapter.render(this._boxMetrics(), drawFacing, this.expressionTarget);
      return;
    }
    if (this.gl && this.glState) {
      this._renderVrmWebGL();
      return;
    }
    if (this.ctx2d) {
      this._renderCanvas2D();
    }
  }

  _renderVrmWebGL() {
    const gl = this.gl;
    const st = this.glState;
    const b = this.boundsFn();
    const m = this._boxMetrics();
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(st.prog);

    const ndcX = (m.cx / Math.max(1, b.W)) * 2 - 1;
    const ndcY = 1 - ((m.y + m.h * 0.5) / Math.max(1, b.H)) * 2;
    const radius = this.model?.bounds?.radius || 1;
    const sx = ((m.w / Math.max(1, b.W)) / radius) * m.pose.sx;
    const sy = ((m.h / Math.max(1, b.H)) / radius) * m.pose.sy;

    gl.uniform2f(st.uCenter, ndcX, ndcY);
    gl.uniform2f(st.uScale, sx, sy);
    gl.uniform1f(st.uFlip, this.facing);
    gl.uniform1f(st.uRot, (m.pose.rot * PI) / 180);

    for (const buf of st.buffers) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf.posBuf);
      gl.enableVertexAttribArray(st.aPos);
      gl.vertexAttribPointer(st.aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, buf.normBuf);
      gl.enableVertexAttribArray(st.aNorm);
      gl.vertexAttribPointer(st.aNorm, 3, gl.FLOAT, false, 0, 0);

      const c = buf.baseColor;
      gl.uniform4f(st.uColor, c[0] ?? 0.85, c[1] ?? 0.88, c[2] ?? 0.95, c[3] ?? 1);
      if (buf.idxBuf) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf.idxBuf);
        gl.drawElements(gl.TRIANGLES, buf.count, gl.UNSIGNED_SHORT, 0);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, buf.count);
      }
    }
  }

  _renderCanvas2D() {
    const ctx = this.ctx2d;
    const dpr = Math.min(1.5, globalThis.devicePixelRatio || 1);
    const m = this._boxMetrics();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width / dpr, this.canvas.height / dpr);

    ctx.save();
    ctx.translate(m.cx, m.bottomY);
    ctx.rotate((m.pose.rot * PI) / 180);
    ctx.scale(this.facing * m.pose.sx, m.pose.sy);

    ctx.fillStyle = 'rgba(20, 24, 38, 0.16)';
    ctx.beginPath();
    ctx.ellipse(0, -4, m.w * 0.28, Math.max(4, m.h * 0.04), 0, 0, PI * 2);
    ctx.fill();

    if (this.textures.length > 0 && this.textures[0]) {
      const img = this.textures[0];
      const aspect = (img.naturalWidth || img.width || 1) / Math.max(1, img.naturalHeight || img.height || 1);
      const drawH = m.h * 0.92;
      const drawW = drawH * aspect;
      ctx.drawImage(img, -drawW / 2, -drawH - 4, drawW, drawH);
    } else {
      ctx.fillStyle = this.expressionAccent ?? '#6E8EFB';
      ctx.beginPath();
      ctx.arc(0, -m.h * 0.62, m.w * 0.24, 0, PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.roundRect?.(-m.w * 0.22, -m.h * 0.38, m.w * 0.44, m.h * 0.34, 14);
      ctx.fill();
    }

    ctx.restore();
  }

  dispose() {
    this.disposed = true;
    this.threeVrmAdapter?.dispose?.();
    this.live2dAdapter?.dispose?.();
    if (this.gl && this.glState) {
      for (const b of this.glState.buffers) {
        this.gl.deleteBuffer(b.posBuf);
        this.gl.deleteBuffer(b.normBuf);
        if (b.idxBuf) this.gl.deleteBuffer(b.idxBuf);
      }
      this.gl.deleteProgram(this.glState.prog);
      this.gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    }
    this.canvas?.remove?.();
    this.canvas = null;
    this.gl = null;
    this.glState = null;
    this.ctx2d = null;
  }
}

export async function createUniversalAvatarBody(base, { model, universal, scheme, loadImage, host }) {
  let renderer;
  const format = universal?.format ?? detectAvatarFormat(model);
  const motionProfile = universal?.motionProfile ?? 'eco';
  const live2dAdapter = format === 'live2d-v3'
    ? new Live2DCubismAdapter({
        motionProfile,
        invalidate: () => { if (renderer) renderer.dirty = true; },
      })
    : null;
  renderer = new UniversalAvatarRenderer({
    root: host.root,
    bounds: host.bounds,
    emit: host.emit,
    sound: host.sound,
    loadImage,
    start: host.start,
    scheme: typeof scheme === 'string' ? scheme : '',
    motionMap: universal?.motionMap ?? {},
    expressionMap: universal?.expressionMap ?? {},
    baseParameters: universal?.baseParameters ?? {},
    schemeParameters: universal?.schemeParameters ?? {},
    schemeLayout: universal?.schemeLayout ?? {},
    schemeVisibleBounds: universal?.schemeVisibleBounds ?? {},
    schemeProps: universal?.schemeProps ?? {},
    motionProfile,
    idlePools: universal?.idlePools ?? undefined,
    props: universal?.props ?? null,
    propUrls: universal?.propUrls ?? null,
    poses: universal?.poses ?? null,
    poseUrls: universal?.poseUrls ?? null,
    touchZones: universal?.touchZones ?? null,
    sensitiveZones: universal?.sensitiveZones ?? null,
    touchReactions: universal?.touchReactions ?? null,
    scale: universal?.scale,
    offsetY: universal?.offsetY,
    live2dAdapter,
  });
  const modelUrl = universal?.modelUrl ?? (typeof model === 'string' ? new URL(model, base).href : '');
  try { await renderer.loadModel(modelUrl, universal?.payload ?? null); }
  catch (error) { renderer.dispose(); throw error; }
  return renderer;
}
