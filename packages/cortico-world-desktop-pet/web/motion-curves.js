/**
 * Pure ESM spline-curve & procedural bone animation library for Solis Xi (xi-jellyfish.moc3).
 * Zero DOM / zero Pixi dependencies so it can be unit-tested directly under Vitest.
 *
 * All bone parameter IDs are strictly verified against `xi-jellyfish.moc3`:
 * - Head & gaze: ParamAngleX, ParamAngleY, ParamAngleZ, ParamEyeBallX, ParamEyeBallY,
 *                ParamEyeLOpen, ParamEyeROpen, ParamMouthOpenY, ParamMouthForm2, ParamBreath
 * - Body & torso: ParamBodyAngleX, ParamBodyAngleX2, ParamBodyAngleY2, ParamBodyAngleY3,
 *                 ParamBodyAngleZ5, ParamAngleZ3
 * - Arms & hands: Param171..173 (left arm), Param175..177 (right arm), Param188 (hand wave)
 * - Physics drivers (58 chains): ParamAngleX2 (hair sway), ParamAngleX3 (hair pitch/bounce),
 *                                ParamAngleX4 (ribbon/sleeve roll), ParamAngleZ4 (depth)
 * - Accessory switches: fase19, fase21, fase72 (heart), fase73 (star), fase86 (dizzy),
 *                       fase98 (mic), fase99 (gamepad)
 */

const sin = Math.sin;
const cos = Math.cos;
const PI = Math.PI;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smoothstep = (u) => {
  const t = clamp(u, 0, 1);
  return t * t * (3 - 2 * t);
};

/** Ease-out-back overshoot curve (c1 = 1.70158). */
export function easeOutBack(u) {
  const t = clamp(u, 0, 1);
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

/**
 * Sample a 1D keyframe track at normalized time `k` in `[0, 1]`.
 * Each keyframe is `{ t, v, ease?, m? }` sorted ascending by `t`.
 * Supported `ease` modes on the starting keyframe of a segment:
 * - `'linear'`
 * - `'smooth'` (cubic smoothstep, default)
 * - `'easeOutBack'`
 * - `'cubicHermite'` (Catmull-Rom auto-tangents or explicit `m` slope)
 */
export function sampleKeyframeTrack(track, k) {
  if (!Array.isArray(track) || track.length === 0) return 0;
  if (track.length === 1) return Number.isFinite(track[0].v) ? track[0].v : 0;

  const t = clamp(Number.isFinite(k) ? k : 0, 0, 1);
  if (t <= track[0].t) return track[0].v;
  const lastIdx = track.length - 1;
  if (t >= track[lastIdx].t) return track[lastIdx].v;

  let i = 0;
  while (i < lastIdx - 1 && t > track[i + 1].t) i++;

  const k0 = track[i];
  const k1 = track[i + 1];
  const span = Math.max(1e-6, k1.t - k0.t);
  const u = clamp((t - k0.t) / span, 0, 1);
  const mode = k0.ease ?? 'smooth';

  let out;
  if (mode === 'linear') {
    out = k0.v + (k1.v - k0.v) * u;
  } else if (mode === 'easeOutBack') {
    out = k0.v + (k1.v - k0.v) * easeOutBack(u);
  } else if (mode === 'cubicHermite') {
    const prev = track[Math.max(0, i - 1)];
    const next = track[Math.min(lastIdx, i + 2)];
    const m0 = typeof k0.m === 'number'
      ? k0.m * span
      : (i === 0 ? (k1.v - k0.v) : ((k1.v - prev.v) / Math.max(1e-6, k1.t - prev.t)) * span);
    const m1 = typeof k1.m === 'number'
      ? k1.m * span
      : (i + 1 === lastIdx ? (k1.v - k0.v) : ((next.v - k0.v) / Math.max(1e-6, next.t - k0.t)) * span);
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    out = h00 * k0.v + h10 * m0 + h01 * k1.v + h11 * m1;
  } else {
    const s = smoothstep(u);
    out = k0.v + (k1.v - k0.v) * s;
  }
  return Number.isFinite(out) ? out : 0;
}

/**
 * Four-beat animation envelope:
 * 1) Anticipation `[0, anti]`: subtle counter-dip (-0.14)
 * 2) Action + overshoot `[anti, peak]`: brisk rise to 1.08 peak
 * 3) Settle `[peak, settle]`: gentle settle to 1.0 hold
 * 4) Follow-through `[settle, 1]`: smooth return to 0.0
 */
export function fourBeatEnvelope(k, opts = {}) {
  const anti = clamp(opts.anti ?? 0.14, 0.04, 0.35);
  const peak = clamp(opts.peak ?? 0.44, anti + 0.08, 0.72);
  const settle = clamp(opts.settle ?? 0.80, peak + 0.08, 0.95);
  const dip = typeof opts.dip === 'number' ? opts.dip : -0.14;
  const overshoot = typeof opts.overshoot === 'number' ? opts.overshoot : 1.08;
  const t = clamp(Number.isFinite(k) ? k : 0, 0, 1);

  if (t <= 0 || t >= 1) return 0;
  if (t < anti) {
    const u = t / anti;
    return dip * sin(u * PI);
  }
  if (t < peak) {
    const u = (t - anti) / (peak - anti);
    return overshoot * smoothstep(u);
  }
  if (t < settle) {
    const u = (t - peak) / (settle - peak);
    return overshoot + (1.0 - overshoot) * smoothstep(u);
  }
  const u = (t - settle) / (1 - settle);
  return 1.0 - smoothstep(u);
}

/** Helper to sample a phase-lagged value for secondary hair/ribbon follow-through. */
function lagK(k, lag = 0.06) {
  return clamp(k - lag, 0, 1);
}

const BOW_PITCH_TRACK = [
  { t: 0.00, v: 0.00, ease: 'smooth' },
  { t: 0.10, v: -0.10, ease: 'smooth' }, // subtle inhale anticipation
  { t: 0.34, v: 1.06, ease: 'cubicHermite' }, // deep bow with slight overshoot
  { t: 0.56, v: 1.00, ease: 'smooth' }, // polite hold
  { t: 0.84, v: -0.14, ease: 'cubicHermite' }, // graceful rise overshoot
  { t: 1.00, v: 0.00, ease: 'smooth' },
];

const LOOK_YAW_TRACK = [
  { t: 0.00, v: 0.00, ease: 'smooth' },
  { t: 0.18, v: -1.04, ease: 'cubicHermite' },
  { t: 0.34, v: -0.96, ease: 'smooth' },
  { t: 0.56, v: 1.05, ease: 'cubicHermite' },
  { t: 0.76, v: 0.96, ease: 'smooth' },
  { t: 1.00, v: 0.00, ease: 'smooth' },
];

const PEEK_LEAN_TRACK = [
  { t: 0.00, v: 0.00, ease: 'smooth' },
  { t: 0.12, v: -0.18, ease: 'smooth' }, // recoil anticipation
  { t: 0.32, v: 1.08, ease: 'easeOutBack' }, // lean out curiously
  { t: 0.72, v: 0.98, ease: 'smooth' }, // hold & scan
  { t: 0.88, v: -0.06, ease: 'smooth' }, // gentle recoil
  { t: 1.00, v: 0.00, ease: 'smooth' },
];

const SALUTE_ARM_TRACK = [
  { t: 0.00, v: 0.00, ease: 'smooth' },
  { t: 0.10, v: 0.12, ease: 'smooth' }, // crisp arm gather
  { t: 0.28, v: -1.04, ease: 'easeOutBack' }, // brisk snap up to brow
  { t: 0.74, v: -0.96, ease: 'smooth' }, // crisp hold
  { t: 0.90, v: 0.06, ease: 'smooth' }, // snappy drop settle
  { t: 1.00, v: 0.00, ease: 'smooth' },
];

const SIGH_BREATH_TRACK = [
  { t: 0.00, v: 0.00, ease: 'smooth' },
  { t: 0.24, v: 1.00, ease: 'smooth' }, // deep inhale chest lift
  { t: 0.34, v: 0.94, ease: 'smooth' }, // brief pause at top
  { t: 0.78, v: -0.35, ease: 'cubicHermite' }, // long soft exhale & shoulder drop
  { t: 1.00, v: 0.00, ease: 'smooth' },
];

const CURTSY_DIP_TRACK = [
  { t: 0.00, v: 0.00, ease: 'smooth' },
  { t: 0.12, v: -0.10, ease: 'smooth' }, // graceful poise lift
  { t: 0.38, v: 1.05, ease: 'cubicHermite' }, // elegant knee dip
  { t: 0.62, v: 0.98, ease: 'smooth' }, // courtly hold
  { t: 0.86, v: -0.08, ease: 'cubicHermite' }, // light rise follow-through
  { t: 1.00, v: 0.00, ease: 'smooth' },
];

/**
 * Sample procedural bone overrides for all legacy + Phase 4 actions.
 * Returns a plain parameter map or `null` if `id` is unknown.
 */
export function sampleMotionBoneOverrides(id, rawK) {
  const k = clamp(Number.isFinite(rawK) ? rawK : 0, 0, 1);
  const raw = _sampleMotionBoneOverridesRaw(id, k);
  if (!raw) return null;
  const edgeFade = smoothstep(k / 0.04) * smoothstep((1 - k) / 0.04);
  if (edgeFade >= 0.9999) return raw;
  const out = {};
  for (const [paramId, val] of Object.entries(raw)) {
    if (paramId.startsWith('fase') || paramId.startsWith('_')) {
      out[paramId] = val;
    } else if (paramId === 'ParamEyeLOpen' || paramId === 'ParamEyeROpen') {
      out[paramId] = 1 + (val - 1) * edgeFade;
    } else {
      out[paramId] = val * edgeFade;
    }
  }
  return out;
}

function _sampleMotionBoneOverridesRaw(id, k) {
  const env = smoothstep(k / 0.16) * smoothstep((1 - k) / 0.20);
  const lagEnv = smoothstep(lagK(k, 0.05) / 0.16) * smoothstep((1 - lagK(k, 0.05)) / 0.20);

  switch (id) {
    case 'wave': {
      const lift = fourBeatEnvelope(k, { anti: 0.12, peak: 0.28, settle: 0.80, dip: -0.10, overshoot: 1.06 });
      const lagLift = fourBeatEnvelope(lagK(k, 0.05), { anti: 0.12, peak: 0.28, settle: 0.80, dip: -0.08, overshoot: 1.05 });
      const w = sin(7 * PI * k);
      const wLag = sin(7 * PI * lagK(k, 0.04));
      return {
        Param175: clamp((-0.82 + 0.38 * w) * lift, -1, 1),
        Param176: clamp((-0.94 + 0.56 * w) * lift, -1, 1),
        Param177: clamp((-0.74 + 0.72 * wLag) * lift, -1, 1),
        Param188: clamp(0.85 * wLag * lift, -1, 1),
        Param171: clamp(-0.22 * lift, -1, 1),
        ParamAngleZ: -11 * lift + 2.2 * wLag * env,
        ParamAngleX: (8 + 3.2 * w) * lift,
        ParamAngleY: 6 * lift,
        ParamBodyAngleX: 4.2 * lift,
        ParamMouthForm2: clamp(0.65 * env, 0, 1),
        ParamAngleX2: (10 + 9.5 * wLag) * lagLift,
        ParamAngleX3: 4.5 * lagLift,
        ParamAngleX4: (-10 + 4.5 * wLag) * lagLift,
      };
    }
    case 'bow': {
      const b = sampleKeyframeTrack(BOW_PITCH_TRACK, k);
      const bLag = sampleKeyframeTrack(BOW_PITCH_TRACK, lagK(k, 0.06));
      const out = {
        ParamAngleY: -27 * b,
        ParamBodyAngleY3: -9.5 * b,
        ParamBodyAngleY2: -9.2 * b,
        ParamAngleZ3: clamp(-0.90 * b, -1, 1),
        Param171: clamp(0.45 * b, -1, 1),
        Param172: clamp(0.35 * b, -1, 1),
        Param175: clamp(0.45 * b, -1, 1),
        Param176: clamp(0.35 * b, -1, 1),
        ParamAngleX3: -25 * bLag,
        ParamAngleZ4: clamp(-0.90 * bLag, -1, 1),
      };
      if (b > 0.72) {
        out.ParamEyeLOpen = 0.25;
        out.ParamEyeROpen = 0.25;
      }
      return out;
    }
    case 'nod': {
      // Crisp 2-beat head-only nod with subtle upward anticipation & rebound
      const nodTrack = [
        { t: 0.00, v: 0.00, ease: 'smooth' },
        { t: 0.10, v: 0.16, ease: 'smooth' },
        { t: 0.28, v: -1.04, ease: 'cubicHermite' },
        { t: 0.46, v: 0.14, ease: 'cubicHermite' },
        { t: 0.66, v: -0.96, ease: 'cubicHermite' },
        { t: 0.86, v: 0.12, ease: 'smooth' },
        { t: 1.00, v: 0.00, ease: 'smooth' },
      ];
      const n = sampleKeyframeTrack(nodTrack, k);
      const nLag = sampleKeyframeTrack(nodTrack, lagK(k, 0.06));
      return {
        _bodyLock: 0.95,
        ParamAngleY: 25 * n,
        ParamEyeBallY: clamp(0.35 * n, -1, 1),
        ParamAngleX3: 22 * nLag,
      };
    }
    case 'shake': {
      // Damped head-only left-right shake with hair lag
      const decay = 1 - 0.34 * k;
      const sw = sin(5 * PI * k) * decay * env;
      const swLag = sin(5 * PI * lagK(k, 0.045)) * decay * lagEnv;
      return {
        _bodyLock: 0.95,
        ParamAngleX: 28 * sw,
        ParamAngleZ: -7.5 * sw,
        ParamEyeBallX: clamp(-0.5 * sw, -1, 1),
        ParamAngleX2: 24 * swLag,
        ParamAngleX4: -9 * swLag,
      };
    }
    case 'spin': {
      const swirl = sin(2 * PI * k);
      const swirlLag = sin(2 * PI * lagK(k, 0.05));
      const swirlCos = cos(2 * PI * lagK(k, 0.05));
      return {
        Param171: -0.92 * env,
        Param172: -0.88 * env,
        Param175: -0.92 * env,
        Param176: -0.88 * env,
        ParamAngleX: 24 * swirl,
        ParamBodyAngleX: 9.5 * swirl,
        ParamBodyAngleX2: 9.5 * swirl,
        ParamAngleZ: -10 * swirl,
        ParamAngleX2: 28 * swirlLag,
        ParamAngleX4: 20 * swirlCos * lagEnv,
        ParamAngleX3: 10 * sin(PI * k),
      };
    }
    case 'dance': {
      // Multi-joint staggered groove: torso leads, arms follow, head/hair lag
      const torsoBeat = sin(4 * PI * k) * env;
      const armBeat = sin(4 * PI * lagK(k, 0.03)) * env;
      const headBeat = sin(4 * PI * lagK(k, 0.06)) * lagEnv;
      const bounce = Math.abs(sin(4 * PI * k)) * env;
      const dbl = sin(8 * PI * lagK(k, 0.04)) * env;
      return {
        Param171: clamp((-0.52 + 0.48 * armBeat) * env, -1, 1),
        Param172: clamp((-0.58 + 0.52 * armBeat) * env, -1, 1),
        Param175: clamp((-0.52 - 0.48 * armBeat) * env, -1, 1),
        Param176: clamp((-0.58 - 0.52 * armBeat) * env, -1, 1),
        ParamBodyAngleX: 8.2 * torsoBeat,
        ParamBodyAngleX2: 9.5 * torsoBeat,
        ParamBodyAngleZ5: 7.5 * torsoBeat,
        ParamBodyAngleY2: 6.5 * bounce - 2.6 * env,
        ParamBodyAngleY3: 5.5 * bounce - 2.0 * env,
        ParamAngleX: 15 * headBeat,
        ParamAngleZ: -16 * headBeat,
        ParamAngleY: 8.5 * dbl + 3 * env,
        ParamMouthForm2: 0.7 * env,
        ParamAngleX2: 24 * headBeat,
        ParamAngleX3: 15 * dbl,
        ParamAngleX4: -20 * headBeat,
      };
    }
    case 'flap': {
      const f = sin(10 * PI * k);
      const fLag = sin(10 * PI * lagK(k, 0.03));
      const hop = Math.abs(sin(3 * PI * k));
      return {
        Param171: (-0.55 + 0.55 * f) * env,
        Param172: (-0.65 + 0.65 * f) * env,
        Param173: (-0.50 + 0.50 * fLag) * env,
        Param175: (-0.55 + 0.55 * f) * env,
        Param176: (-0.65 + 0.65 * f) * env,
        Param177: (-0.50 + 0.50 * fLag) * env,
        ParamBodyAngleY2: (8 * hop - 2) * env,
        ParamBodyAngleY3: (6 * hop - 2) * env,
        ParamAngleY: (12 * sin(6 * PI * k) + 4) * env,
        ParamAngleZ: 8 * sin(6 * PI * lagK(k, 0.04)) * env,
        ParamAngleX3: 24 * sin(6 * PI * lagK(k, 0.05)) * lagEnv,
        ParamAngleX4: 12 * sin(6 * PI * lagK(k, 0.05)) * lagEnv,
      };
    }
    case 'look': {
      // Eyes lead slightly ahead of head yaw, hair lags behind
      const eyeYaw = sampleKeyframeTrack(LOOK_YAW_TRACK, clamp(k + 0.03, 0, 1));
      const yaw = sampleKeyframeTrack(LOOK_YAW_TRACK, k);
      const hairYaw = sampleKeyframeTrack(LOOK_YAW_TRACK, lagK(k, 0.06));
      return {
        ParamAngleX: 24 * yaw,
        ParamEyeBallX: clamp(0.9 * eyeYaw, -1, 1),
        ParamAngleZ: -8.5 * yaw,
        ParamAngleY: 7.5 * sin(3 * PI * k) * env,
        ParamBodyAngleX: 5.5 * yaw,
        ParamAngleX2: 22 * hairYaw,
        ParamAngleX3: 7 * sin(3 * PI * lagK(k, 0.05)) * lagEnv,
        ParamAngleX4: -9 * hairYaw,
      };
    }
    case 'shiver': {
      const tr = sin(30 * PI * k) * (1 - 0.25 * k);
      const tr2 = cos(24 * PI * k) * (1 - 0.25 * k);
      return {
        Param171: 0.88 * env,
        Param172: 0.80 * env,
        Param175: 0.88 * env,
        Param176: 0.80 * env,
        ParamBodyAngleY3: -6 * env,
        ParamBodyAngleY2: -5.5 * env,
        ParamAngleZ3: -0.45 * env,
        ParamAngleY: (-10 + 3 * tr2) * env,
        ParamAngleX: 8 * tr,
        ParamAngleZ: 6 * tr2,
        ParamBodyAngleX: 3.5 * tr,
        ParamAngleX2: 14 * tr,
        ParamAngleX4: 12 * tr2,
        ParamAngleX3: -10 * env,
      };
    }
    case 'land': {
      const compress = sampleKeyframeTrack([
        { t: 0.00, v: 0.00, ease: 'smooth' },
        { t: 0.30, v: 1.00, ease: 'cubicHermite' },
        { t: 0.68, v: -0.18, ease: 'cubicHermite' },
        { t: 1.00, v: 0.00, ease: 'smooth' },
      ], k);
      const cLag = sampleKeyframeTrack([
        { t: 0.00, v: 0.00, ease: 'smooth' },
        { t: 0.34, v: 1.00, ease: 'cubicHermite' },
        { t: 0.72, v: -0.22, ease: 'cubicHermite' },
        { t: 1.00, v: 0.00, ease: 'smooth' },
      ], k);
      return {
        ParamBodyAngleY2: -9.5 * compress,
        ParamBodyAngleY3: -8.5 * compress,
        ParamAngleZ3: clamp(-0.78 * Math.max(0, compress), -1, 1),
        ParamAngleY: -15 * compress,
        Param171: clamp(-0.82 * Math.max(0, compress), -1, 1),
        Param172: clamp(-0.72 * Math.max(0, compress), -1, 1),
        Param175: clamp(-0.82 * Math.max(0, compress), -1, 1),
        Param176: clamp(-0.72 * Math.max(0, compress), -1, 1),
        ParamAngleX3: -24 * cLag,
        ParamAngleZ4: clamp(-0.82 * Math.max(0, cLag), -1, 1),
      };
    }
    case 'dizzy': {
      const orbit = k * PI * 6;
      const slump = k < 0.16 ? smoothstep(k / 0.16) : (k < 0.78 ? 1 : 1 - smoothstep((k - 0.78) / 0.22));
      const shakeRecover = k > 0.78 ? sin(((k - 0.78) / 0.22) * PI * 4) * (1 - (k - 0.78) / 0.22) : 0;
      return {
        ParamBodyAngleY3: -10 * slump,
        ParamBodyAngleY2: -9.5 * slump,
        ParamAngleZ3: -0.82 * slump,
        ParamAngleY: (-14 + 10 * sin(orbit)) * slump,
        ParamAngleX: 22 * cos(orbit) * slump + 24 * shakeRecover,
        ParamAngleZ: 20 * sin(orbit) * slump,
        ParamBodyAngleZ5: 7 * sin(orbit) * slump,
        Param171: (k < 0.24 ? -0.92 : 0.45 + 0.25 * sin(orbit)) * slump,
        Param175: (k < 0.24 ? -0.92 : 0.45 - 0.25 * sin(orbit)) * slump,
        ParamAngleX2: 26 * cos(orbit - 0.3) * slump + 22 * shakeRecover,
        ParamAngleX3: (-14 + 14 * sin(orbit - 0.3)) * slump,
        ParamAngleX4: 24 * sin(orbit - 0.3) * slump,
        fase86: slump > 0.18 ? 1 : 0,
      };
    }
    case 'jump':
    case 'hop': {
      const lift = fourBeatEnvelope(k, { anti: 0.16, peak: 0.50, settle: 0.76, dip: -0.22, overshoot: 1.05 });
      const amp = id === 'jump' ? 1.0 : 0.65;
      return {
        Param171: clamp(-0.85 * lift * amp, -1, 1),
        Param172: clamp(-0.80 * lift * amp, -1, 1),
        Param175: clamp(-0.85 * lift * amp, -1, 1),
        Param176: clamp(-0.80 * lift * amp, -1, 1),
        ParamAngleY: 14 * lift * amp,
        ParamBodyAngleY2: 8 * lift * amp,
        ParamAngleX3: 24 * lift * amp,
      };
    }
    case 'stretch': {
      const e = fourBeatEnvelope(k, { anti: 0.14, peak: 0.48, settle: 0.78, dip: -0.10, overshoot: 1.06 });
      const eLag = fourBeatEnvelope(lagK(k, 0.05), { anti: 0.14, peak: 0.48, settle: 0.78, dip: -0.08, overshoot: 1.04 });
      return {
        Param171: clamp(-0.96 * e, -1, 1),
        Param172: clamp(-0.92 * e, -1, 1),
        Param175: clamp(-0.96 * e, -1, 1),
        Param176: clamp(-0.92 * e, -1, 1),
        ParamBodyAngleY2: 9.2 * e,
        ParamBodyAngleY3: 7.8 * e,
        ParamAngleY: 17 * e,
        ParamAngleZ: -8 * e,
        ParamBreath: clamp(0.95 * Math.max(0, e), 0, 1),
        ParamAngleX3: 22 * eLag,
        ParamAngleX4: -10 * eLag,
      };
    }
    case 'yawn': {
      const e = fourBeatEnvelope(k, { anti: 0.14, peak: 0.46, settle: 0.76, dip: -0.08, overshoot: 1.04 });
      const open = Math.max(0, e);
      return {
        Param175: clamp(0.90 * open, -1, 1),
        Param176: clamp(0.86 * open, -1, 1),
        ParamMouthOpenY: clamp(0.85 * open, 0, 1),
        ParamMouthForm2: clamp(-0.35 * open, -1, 1),
        ParamEyeLOpen: clamp(1 - 0.82 * open, 0, 1),
        ParamEyeROpen: clamp(1 - 0.82 * open, 0, 1),
        ParamAngleY: 14 * e,
        ParamAngleZ: 9 * e,
        ParamBreath: clamp(0.95 * open, 0, 1),
        ParamAngleX3: 14 * e,
        ParamAngleX4: 9 * e,
      };
    }
    case 'tidy_hair': {
      const stroke = sin(6 * PI * k) * env;
      const strokeLag = sin(6 * PI * lagK(k, 0.04)) * lagEnv;
      return {
        Param175: (-0.58 + 0.42 * stroke) * env,
        Param176: (-0.65 + 0.48 * stroke) * env,
        Param177: (-0.45 + 0.55 * strokeLag) * env,
        Param171: (0.35 + 0.18 * stroke) * env,
        ParamAngleZ: -12 * env + 5.5 * stroke,
        ParamAngleX: 12 * env + 4 * stroke,
        ParamAngleY: -4 * env + 3 * Math.abs(stroke),
        ParamAngleX2: 18 * lagEnv + 14 * strokeLag,
        ParamAngleX4: -14 * lagEnv + 10 * strokeLag,
      };
    }
    case 'cheer': {
      const p = sin(10 * PI * k) * env;
      const pLag = sin(10 * PI * lagK(k, 0.035)) * lagEnv;
      const bounce = Math.abs(sin(5 * PI * k)) * env;
      return {
        Param171: (-0.86 + 0.42 * p) * env,
        Param172: (-0.95 + 0.52 * p) * env,
        Param173: (-0.70 + 0.45 * pLag) * env,
        Param175: (-0.86 - 0.42 * p) * env,
        Param176: (-0.95 - 0.52 * p) * env,
        Param177: (-0.70 - 0.45 * pLag) * env,
        ParamBodyAngleY2: 9 * bounce,
        ParamBodyAngleY3: 7 * bounce,
        ParamAngleY: 14 * bounce,
        ParamAngleZ: 12 * p,
        ParamMouthForm2: 0.95 * env,
        ParamMouthOpenY: 0.52 * bounce,
        ParamAngleX2: 22 * pLag,
        ParamAngleX3: 24 * bounce,
        ParamAngleX4: 18 * pLag,
      };
    }
    case 'shy_hide': {
      const e = fourBeatEnvelope(k, { anti: 0.12, peak: 0.42, settle: 0.78, dip: -0.08, overshoot: 1.05 });
      const pos = Math.max(0, e);
      const fid = sin(16 * PI * k) * pos;
      return {
        Param171: clamp(0.94 * pos, -1, 1),
        Param172: clamp(0.90 * pos, -1, 1),
        Param175: clamp(0.94 * pos, -1, 1),
        Param176: clamp(0.90 * pos, -1, 1),
        ParamBodyAngleY3: -10.5 * pos,
        ParamBodyAngleY2: -8.8 * pos,
        ParamBodyAngleX: 5 * fid,
        ParamAngleY: -19 * pos,
        ParamAngleZ: 15.5 * pos + 3 * fid,
        ParamAngleX: -13.5 * pos + 6 * fid,
        ParamEyeBallX: 0.65 * pos,
        ParamEyeBallY: -0.45 * pos,
        ParamAngleX2: -18 * pos + 10 * fid,
        ParamAngleX3: -16 * pos,
        ParamAngleX4: 18 * pos,
      };
    }
    case 'music_sway': {
      const sw = sin(4 * PI * k) * env;
      const swLag = sin(4 * PI * lagK(k, 0.05)) * lagEnv;
      const bob = sin(8 * PI * k) * env;
      const armGroove = sin(8 * PI * lagK(k, 0.03) + 0.4) * env;
      return {
        ParamBodyAngleX: 8.5 * sw,
        ParamBodyAngleX2: 10.5 * sw,
        ParamBodyAngleZ5: 8 * sw,
        ParamBodyAngleY2: 4.5 * Math.abs(bob),
        ParamAngleZ: -17 * swLag,
        ParamAngleX: 13 * swLag,
        ParamAngleY: 9.5 * bob,
        Param171: clamp(-0.2 + 0.92 * armGroove, -1, 1),
        Param172: clamp(-0.25 + 0.92 * armGroove, -1, 1),
        Param175: clamp(-0.2 - 0.92 * armGroove, -1, 1),
        Param176: clamp(-0.25 - 0.92 * armGroove, -1, 1),
        ParamAngleX2: 24 * swLag,
        ParamAngleX3: 15 * bob,
        ParamAngleX4: -22 * swLag,
      };
    }
    case 'heart_pose': {
      const sw = sin(2 * PI * k) * env;
      return {
        fase72: env > 0.08 ? 1 : 0,
        fase19: env > 0.08 ? 1 : 0,
        fase21: env > 0.08 ? 1 : 0,
        ParamAngleZ: -11 * env + 3 * sw,
        ParamAngleY: 7 * env,
        ParamMouthForm2: 0.95 * env,
        ParamBodyAngleY2: 4 * env,
        ParamAngleX2: 10 * sw,
        ParamAngleX4: -12 * lagEnv,
      };
    }
    case 'hold_star': {
      const lift = fourBeatEnvelope(k, { anti: 0.12, peak: 0.46, settle: 0.78, dip: -0.08, overshoot: 1.05 });
      const sway = sin(3 * PI * k) * env;
      return {
        fase73: env > 0.08 ? 1 : 0,
        fase19: env > 0.08 ? 1 : 0,
        fase21: env > 0.08 ? 1 : 0,
        ParamAngleZ: 9 * env + 5 * sway,
        ParamAngleY: 10 * lift,
        ParamAngleX: 6 * sway,
        ParamBodyAngleY2: 6.5 * lift,
        ParamBodyAngleX2: 5.5 * sway,
        ParamEyeBallY: clamp(0.35 * lift, -1, 1),
        ParamMouthForm2: 0.85 * env,
        ParamBreath: clamp(0.75 * Math.max(0, lift), 0, 1),
        ParamAngleX2: 14 * sway,
        ParamAngleX3: 16 * lift,
        ParamAngleX4: 12 * lagEnv + 6 * sway,
      };
    }
    case 'play_game': {
      const j = sin(10 * PI * k) * env;
      return {
        fase99: env > 0.1 ? 1 : 0,
        fase19: env > 0.1 ? 1 : 0,
        fase21: env > 0.1 ? 1 : 0,
        ParamAngleY: -8 * env + 4 * j,
        ParamAngleX: 9 * sin(4 * PI * k) * env,
        ParamBodyAngleZ5: 5 * sin(4 * PI * k) * env,
        ParamAngleX2: 12 * sin(4 * PI * lagK(k, 0.04)) * lagEnv,
        ParamAngleX3: -8 * env + 8 * j,
      };
    }
    case 'sing_mic': {
      const sw = sin(4 * PI * k) * env;
      const swLag = sin(4 * PI * lagK(k, 0.05)) * lagEnv;
      const sing = Math.abs(sin(10 * PI * k)) * env;
      return {
        fase98: env > 0.1 ? 1 : 0,
        fase19: env > 0.1 ? 1 : 0,
        ParamMouthOpenY: 0.25 + 0.65 * sing,
        ParamMouthForm2: 0.6 * env,
        ParamAngleZ: -12 * sw,
        ParamAngleY: 7 * sin(6 * PI * k) * env,
        ParamBodyAngleX: 6 * sw,
        ParamBodyAngleX2: 7 * sw,
        ParamAngleX2: 16 * swLag,
        ParamAngleX3: 10 * sin(6 * PI * lagK(k, 0.04)) * lagEnv,
        ParamAngleX4: -14 * swLag,
      };
    }

    // ==================== Phase 4: 6 New High-Expressiveness Actions ====================
    case 'peek': {
      // Curious side-lean peek forward with eye scan ahead of head & hair follow-through
      const lean = sampleKeyframeTrack(PEEK_LEAN_TRACK, k);
      const leanLag = sampleKeyframeTrack(PEEK_LEAN_TRACK, lagK(k, 0.06));
      const scan = sin(3 * PI * clamp((k - 0.24) / 0.56, 0, 1)) * env;
      return {
        ParamBodyAngleX: 7.5 * lean,
        ParamBodyAngleZ5: 6.5 * lean,
        ParamAngleZ3: clamp(-0.52 * Math.max(0, lean), -1, 1),
        ParamAngleZ4: clamp(-0.56 * Math.max(0, leanLag), -1, 1),
        ParamAngleX: 16 * lean + 6 * scan,
        ParamAngleZ: -14 * lean,
        ParamAngleY: -4 * lean + 3 * scan,
        ParamEyeBallX: clamp(0.72 * lean + 0.25 * scan, -1, 1),
        ParamEyeBallY: 0.18 * env,
        Param171: clamp(0.42 * Math.max(0, lean), -1, 1),
        Param175: clamp(0.42 * Math.max(0, lean), -1, 1),
        ParamAngleX2: 19 * leanLag + 6 * scan,
        ParamAngleX3: -6 * leanLag,
        ParamAngleX4: -16 * leanLag,
      };
    }
    case 'applaud': {
      // Joyful rhythmic chest-level clapping with happy head bobs
      const lift = fourBeatEnvelope(k, { anti: 0.10, peak: 0.24, settle: 0.82, dip: -0.08, overshoot: 1.04 });
      const clap = Math.pow(0.5 + 0.5 * sin(12 * PI * k), 1.6) * env;
      const bob = sin(6 * PI * k) * env;
      const bobLag = sin(6 * PI * lagK(k, 0.05)) * lagEnv;
      return {
        Param171: clamp((0.36 + 0.52 * clap) * lift, -1, 1),
        Param172: clamp((0.32 + 0.54 * clap) * lift, -1, 1),
        Param173: clamp((0.25 + 0.45 * clap) * lift, -1, 1),
        Param175: clamp((0.36 + 0.52 * clap) * lift, -1, 1),
        Param176: clamp((0.32 + 0.54 * clap) * lift, -1, 1),
        Param177: clamp((0.25 + 0.45 * clap) * lift, -1, 1),
        ParamBodyAngleY2: 4.5 * clap,
        ParamBodyAngleY3: 3.5 * clap,
        ParamAngleY: 6 * bob + 3 * env,
        ParamAngleZ: 7 * sin(4 * PI * k) * env,
        ParamMouthForm2: 0.85 * env,
        ParamAngleX2: 11 * sin(4 * PI * lagK(k, 0.05)) * lagEnv,
        ParamAngleX3: 10 * bobLag,
        ParamAngleX4: 9 * sin(4 * PI * lagK(k, 0.05)) * lagEnv,
      };
    }
    case 'salute': {
      // Crisp, playful brow salute with upright posture & wink
      const arm = sampleKeyframeTrack(SALUTE_ARM_TRACK, k);
      const armLag = sampleKeyframeTrack(SALUTE_ARM_TRACK, lagK(k, 0.05));
      const hold = fourBeatEnvelope(k, { anti: 0.10, peak: 0.30, settle: 0.76, dip: -0.06, overshoot: 1.05 });
      return {
        Param175: clamp(arm * 0.92, -1, 1),
        Param176: clamp(arm * 0.96, -1, 1),
        Param177: clamp(arm * 0.76, -1, 1),
        Param171: clamp(0.28 * Math.max(0, hold), -1, 1),
        ParamBodyAngleY2: 5.5 * hold,
        ParamBodyAngleY3: 4.5 * hold,
        ParamAngleY: 6.5 * hold,
        ParamAngleX: -6 * hold,
        ParamAngleZ: 8.5 * hold,
        ParamMouthForm2: 0.78 * env,
        ParamAngleX2: -9 * Math.abs(armLag),
        ParamAngleX3: 8 * hold,
        ParamAngleX4: 11 * hold,
      };
    }
    case 'sigh': {
      // Soft inhale chest lift -> slow gentle exhale shoulder drop & head dip
      const br = sampleKeyframeTrack(SIGH_BREATH_TRACK, k);
      const drop = clamp(-br / 0.35, 0, 1);
      const lift = clamp(br, 0, 1);
      const dropLag = clamp(-sampleKeyframeTrack(SIGH_BREATH_TRACK, lagK(k, 0.06)) / 0.35, 0, 1);
      return {
        ParamBreath: clamp(0.95 * lift, 0, 1),
        ParamBodyAngleY2: 4.5 * lift - 6.5 * drop,
        ParamBodyAngleY3: 3.5 * lift - 6.0 * drop,
        ParamAngleY: 8 * lift - 14 * drop,
        ParamAngleZ: 6 * drop,
        Param171: clamp(0.32 * drop, -1, 1),
        Param175: clamp(0.32 * drop, -1, 1),
        ParamMouthOpenY: clamp(0.34 * drop, 0, 1),
        ParamMouthForm2: clamp(-0.28 * drop, -1, 1),
        ParamEyeLOpen: clamp(1 - 0.65 * drop, 0, 1),
        ParamEyeROpen: clamp(1 - 0.65 * drop, 0, 1),
        ParamAngleX3: 9 * lift - 14 * dropLag,
        ParamAngleX4: 7 * dropLag,
      };
    }
    case 'celebrate': {
      // Crouch anticipation -> explosive dual-arm V-raise hooray & joyful bounce
      const burst = fourBeatEnvelope(k, { anti: 0.16, peak: 0.40, settle: 0.78, dip: -0.24, overshoot: 1.12 });
      const burstLag = fourBeatEnvelope(lagK(k, 0.05), { anti: 0.16, peak: 0.40, settle: 0.78, dip: -0.18, overshoot: 1.08 });
      const pump = sin(8 * PI * k) * Math.max(0, burst);
      return {
        Param171: clamp(-0.92 * burst + 0.18 * pump, -1, 1),
        Param172: clamp(-0.96 * burst + 0.22 * pump, -1, 1),
        Param173: clamp(-0.82 * burst + 0.20 * pump, -1, 1),
        Param175: clamp(-0.92 * burst - 0.18 * pump, -1, 1),
        Param176: clamp(-0.96 * burst - 0.22 * pump, -1, 1),
        Param177: clamp(-0.82 * burst - 0.20 * pump, -1, 1),
        ParamBodyAngleY2: 9.2 * burst,
        ParamBodyAngleY3: 7.5 * burst,
        ParamAngleY: 16 * burst,
        ParamAngleZ: 9 * pump,
        ParamMouthForm2: clamp(0.95 * env, 0, 1),
        ParamMouthOpenY: clamp(0.62 * Math.max(0, burst), 0, 1),
        ParamAngleX2: 18 * pump,
        ParamAngleX3: 24 * burstLag,
        ParamAngleX4: 15 * pump,
      };
    }
    case 'curtsy': {
      // Graceful skirt-lift curtsy with elegant knee dip, head tilt & light rise
      const dip = sampleKeyframeTrack(CURTSY_DIP_TRACK, k);
      const dipLag = sampleKeyframeTrack(CURTSY_DIP_TRACK, lagK(k, 0.06));
      return {
        Param171: clamp(-0.48 * Math.max(0, dip), -1, 1),
        Param172: clamp(-0.36 * Math.max(0, dip), -1, 1),
        Param175: clamp(-0.48 * Math.max(0, dip), -1, 1),
        Param176: clamp(-0.36 * Math.max(0, dip), -1, 1),
        ParamBodyAngleY2: -8.2 * dip,
        ParamBodyAngleY3: -8.8 * dip,
        ParamBodyAngleX: 5.0 * dip,
        ParamAngleZ3: clamp(-0.58 * Math.max(0, dip), -1, 1),
        ParamAngleZ4: clamp(-0.56 * Math.max(0, dipLag), -1, 1),
        ParamAngleY: -12 * dip,
        ParamAngleZ: -11 * dip,
        ParamAngleX: 7 * dip,
        ParamMouthForm2: clamp(0.82 * env, 0, 1),
        ParamAngleX2: 12 * dipLag,
        ParamAngleX3: -15 * dipLag,
        ParamAngleX4: -14 * dipLag,
      };
    }
    case 'touch_poke_recoil': {
      // Crisp directional head/body recoil + hair physics follow-through on poke
      const burst = fourBeatEnvelope(k, { anti: 0.08, peak: 0.34, settle: 0.68, dip: -0.06, overshoot: 1.08 });
      const burstLag = fourBeatEnvelope(lagK(k, 0.05), { anti: 0.08, peak: 0.34, settle: 0.68, dip: -0.04, overshoot: 1.05 });
      return {
        ParamAngleX: -12 * burst,
        ParamAngleY: 7 * burst,
        ParamAngleZ: -8.5 * burst,
        ParamBodyAngleX: -4.2 * burst,
        ParamAngleX2: -14 * burstLag,
        ParamAngleX3: 9 * burstLag,
        ParamAngleX4: -10 * burstLag,
      };
    }
    case 'touch_flinch': {
      // Sensitive-zone shoulder shrink, head tilt away & micro-shiver
      const pos = Math.max(0, fourBeatEnvelope(k, { anti: 0.08, peak: 0.32, settle: 0.72, dip: -0.04, overshoot: 1.05 }));
      const posLag = Math.max(0, fourBeatEnvelope(lagK(k, 0.05), { anti: 0.08, peak: 0.32, settle: 0.72, dip: -0.03, overshoot: 1.03 }));
      const shiver = sin(18 * PI * k) * pos;
      return {
        Param171: clamp(0.62 * pos, -1, 1),
        Param172: clamp(0.56 * pos, -1, 1),
        Param175: clamp(0.62 * pos, -1, 1),
        Param176: clamp(0.56 * pos, -1, 1),
        ParamBodyAngleY2: -4.8 * pos,
        ParamBodyAngleY3: -5.2 * pos,
        ParamAngleY: -9.5 * pos,
        ParamAngleZ: 9.5 * pos + 2.5 * shiver,
        ParamAngleX: -10.5 * pos + 3.5 * shiver,
        ParamAngleX2: -13 * posLag + 4 * shiver,
        ParamAngleX3: -10 * posLag,
        ParamAngleX4: 11 * posLag,
      };
    }
    case 'touch_guard_flinch': {
      // High-sensitivity chest/abdomen dual-arm inward guard + torso pullback + hair whip
      const pos = Math.max(0, fourBeatEnvelope(k, { anti: 0.07, peak: 0.28, settle: 0.74, dip: -0.04, overshoot: 1.06 }));
      const posLag = Math.max(0, fourBeatEnvelope(lagK(k, 0.05), { anti: 0.07, peak: 0.28, settle: 0.74, dip: -0.03, overshoot: 1.04 }));
      const shiver = sin(22 * PI * k) * pos;
      return {
        Param171: clamp(0.92 * pos, -1, 1),
        Param172: clamp(0.88 * pos, -1, 1),
        Param173: clamp(0.74 * pos, -1, 1),
        Param175: clamp(0.92 * pos, -1, 1),
        Param176: clamp(0.88 * pos, -1, 1),
        Param177: clamp(0.74 * pos, -1, 1),
        ParamBodyAngleY2: -7.5 * pos,
        ParamBodyAngleY3: -8.2 * pos,
        ParamBodyAngleX: clamp(-5.5 * pos + 2.5 * shiver, -10, 10),
        ParamAngleZ3: clamp(-0.55 * pos, -0.92, 0.85),
        ParamAngleZ4: clamp(-0.60 * posLag, -0.95, 0.85),
        ParamAngleY: -13 * pos,
        ParamAngleZ: 12 * pos + 3 * shiver,
        ParamAngleX: -14 * pos + 4 * shiver,
        ParamAngleX2: -18 * posLag + 4 * shiver,
        ParamAngleX3: -15 * posLag,
        ParamAngleX4: 16 * posLag,
      };
    }
    default:
      return null;
  }
}

/**
 * Sample procedural bone overrides for touch interactions (both one-shot impulses and continuous gestures).
 * All emitted parameters strictly stay within SAFE_PARAM_CLAMPS and never emit fase* accessory switches.
 */
export function sampleTouchBoneOverrides(id, state = {}) {
  switch (id) {
    case 'touch_poke_recoil':
    case 'touch_flinch':
    case 'touch_guard_flinch': {
      const k = clamp(Number.isFinite(state.k) ? state.k : 0, 0, 1);
      const base = sampleMotionBoneOverrides(id, k);
      if (!base) return null;
      const dir = (Number(state.dir) || 1) < 0 ? -1 : 1;
      if (dir === 1) return base;
      const flipped = { ...base };
      for (const key of ['ParamAngleX', 'ParamAngleZ', 'ParamBodyAngleX', 'ParamAngleX2', 'ParamAngleX4']) {
        if (typeof flipped[key] === 'number') flipped[key] = -flipped[key];
      }
      return flipped;
    }
    case 'touch_nuzzle': {
      // Continuous head-rub nuzzle: lean gently toward cursor, half-closed happy eyes, smile & soft hair sway
      const t = Number.isFinite(state.t) ? state.t : 0;
      const vx = clamp(Number(state.vx) || 0, -1, 1);
      const intensity = clamp(Number.isFinite(state.intensity) ? state.intensity : 1, 0, 1);
      if (intensity <= 0.001) return null;
      return {
        ParamAngleX: clamp((vx * 9.5 + sin(t * 2.8) * 3.5) * intensity, -24, 24),
        ParamAngleY: clamp((5.5 + sin(t * 3.4) * 2.2) * intensity, -24, 24),
        ParamAngleZ: clamp((-vx * 7.5 + sin(t * 2.4) * 4.5) * intensity, -22, 22),
        ParamBodyAngleX: clamp((vx * 3.5 + sin(t * 2.0) * 1.4) * intensity, -9, 9),
        ParamEyeLOpen: clamp(1 - 0.58 * intensity, 0.35, 1),
        ParamEyeROpen: clamp(1 - 0.58 * intensity, 0.35, 1),
        ParamMouthForm2: clamp(0.72 * intensity, -1, 1),
        ParamAngleX2: clamp((vx * 11 + sin(t * 2.8 - 0.3) * 5) * intensity, -24, 24),
        ParamAngleX3: clamp((4.5 + sin(t * 3.4 - 0.3) * 2.5) * intensity, -24, 24),
        ParamAngleX4: clamp((-vx * 8 + sin(t * 2.4 - 0.3) * 5) * intensity, -24, 24),
      };
    }
    case 'touch_pinch': {
      // Continuous cheek / ear / ahoge pinch-pull deformation without moving the body position
      const pullX = clamp(Number(state.pullX) || 0, -1, 1);
      const pullY = clamp(Number(state.pullY) || 0, -1, 1);
      const mag = clamp(Math.hypot(pullX, pullY), 0, 1);
      return {
        ParamAngleX: clamp(pullX * 18, -24, 24),
        ParamAngleY: clamp(-pullY * 14, -22, 22),
        ParamAngleZ: clamp(pullX * 13, -22, 22),
        ParamBodyAngleX: clamp(pullX * 5.2, -9, 9),
        ParamBodyAngleY2: clamp(-pullY * 4.5, -9, 9),
        ParamMouthForm2: clamp(-0.55 * (0.4 + 0.6 * mag), -1, 1),
        ParamAngleX2: clamp(pullX * 17, -24, 24),
        ParamAngleX3: clamp(-pullY * 13, -24, 24),
        ParamAngleX4: clamp(pullX * 12, -24, 24),
      };
    }
    default:
      return null;
  }
}

/**
 * Sample continuous procedural bone overrides for ambient/interactive scenes.
 */
export function sampleSceneBoneOverrides(scene, t) {
  const safeT = Number.isFinite(t) ? t : 0;
  switch (scene) {
    case 'speaking': {
      const g1 = sin(safeT * 3.1);
      const g2 = sin(safeT * 2.2 + 0.9);
      const g2Lag = sin(safeT * 2.2 + 0.65);
      const nod = sin(safeT * 5.6);
      const nodLag = sin(safeT * 5.6 - 0.35);
      return {
        Param175: -0.42 + 0.36 * g1,
        Param176: -0.50 + 0.45 * g1,
        Param177: -0.35 + 0.40 * g1,
        Param171: -0.24 - 0.28 * g2,
        Param172: -0.30 - 0.34 * g2,
        ParamAngleY: 4 + 7.5 * nod,
        ParamAngleX: 8.5 * g2,
        ParamAngleZ: -7.5 * g1,
        ParamBodyAngleX: 4.2 * g2,
        ParamBodyAngleY3: 2.8 * nod,
        ParamAngleX2: 11 * g2Lag,
        ParamAngleX3: 9 * nodLag,
        ParamAngleX4: -8 * g1,
      };
    }
    case 'think': {
      const sway = sin(safeT * 1.35);
      const swayLag = sin(safeT * 1.35 - 0.3);
      const glance = sin(safeT * 0.85);
      return {
        Param175: 0.92,
        Param176: 0.88,
        Param177: 0.72,
        Param171: 0.28 + 0.08 * sway,
        ParamAngleZ: 13 + 3 * sway,
        ParamAngleX: -6 + 4 * glance,
        ParamAngleY: 6 + 3.5 * sin(safeT * 1.1),
        ParamEyeBallY: 0.62,
        ParamEyeBallX: 0.35 * glance,
        ParamBodyAngleZ5: 4.5 + 1.5 * sway,
        ParamBodyAngleX: -3,
        ParamAngleX2: -7 + 5 * glance,
        ParamAngleX3: 7 + 4 * sin(safeT * 1.1 - 0.25),
        ParamAngleX4: 13 + 3.5 * swayLag,
      };
    }
    case 'inspect': {
      const scan = sin(safeT * 1.4);
      const scanLag = sin(safeT * 1.4 - 0.28);
      const bob = sin(safeT * 2.2);
      return {
        ParamAngleZ4: -0.78,
        ParamAngleZ3: -0.68,
        ParamBodyAngleY3: -5.5,
        ParamBodyAngleY2: -4.5,
        ParamAngleX: 12 * scan,
        ParamEyeBallX: 0.78 * scan,
        ParamEyeBallY: 0.15 + 0.18 * bob,
        ParamAngleY: -4 + 3.2 * bob,
        ParamAngleZ: -6.5 * scan,
        Param171: 0.36,
        Param175: 0.36,
        ParamAngleX2: 14 * scanLag,
        ParamAngleX3: -10 + 4 * bob,
        ParamAngleX4: -7 * scanLag,
      };
    }
    case 'phone_browse': {
      const tap = sin(safeT * 3.8);
      return {
        ParamAngleY: -12 + 2 * sin(safeT * 1.5),
        ParamEyeBallY: -0.52,
        ParamAngleZ: 5 + 2 * sin(safeT * 1.1),
        Param175: 0.55 + 0.12 * tap,
        Param176: 0.62 + 0.15 * tap,
        ParamAngleX3: -11,
        ParamAngleX4: 5,
      };
    }
    case 'desk_work': {
      const typeL = sin(safeT * 9.5);
      const typeR = sin(safeT * 9.5 + 1.6);
      return {
        ParamBodyAngleY3: -4.5,
        ParamAngleY: -7 + 2 * sin(safeT * 1.8),
        Param171: 0.42 + 0.18 * typeL,
        Param175: 0.42 + 0.18 * typeR,
        ParamAngleX3: -7,
      };
    }
    default:
      return null;
  }
}

/**
 * Sample boundary-continuous bone overrides for action-chaining transition steps.
 * Boundary endpoints between chained segments match within < 0.05 normalized delta:
 * - impact_cushion(1) -> tumble_to_dizzy(0)
 * - tumble_to_dizzy(1) -> dizzy_grounded(0)
 * - dizzy_grounded(1) -> dizzy_recover(0)
 * - dizzy_recover(1) -> 0
 */
export function sampleTransitionBoneOverrides(stepId, rawK) {
  const k = clamp(Number.isFinite(rawK) ? rawK : 0, 0, 1);
  const s = smoothstep(k);

  switch (stepId) {
    case 'impact_cushion': {
      // Compress smoothly from 0 at touchdown to settled crouched impact pose at k=1
      // matching tumble_to_dizzy(0) so there is zero seam pop between steps
      const overshoot = sin(PI * k) * 0.14;
      const p = s + overshoot;
      return {
        ParamBodyAngleY2: -8.0 * p,
        ParamBodyAngleY3: -7.5 * p,
        ParamAngleZ3: clamp(-0.68 * p, -1, 1),
        ParamAngleY: -12.0 * p,
        Param171: clamp(-0.72 * p, -1, 1),
        Param175: clamp(-0.72 * p, -1, 1),
        ParamAngleX3: -16.0 * p,
        ParamAngleZ4: clamp(-0.72 * p, -1, 1),
      };
    }
    case 'tumble_to_dizzy': {
      // Smoothly bridge from impact_cushion(1) into dizzy_grounded(0) (dizzy at k=0.18)
      const w = sin(PI * k);
      const startY2 = -8.0, endY2 = -9.5;
      const startY3 = -7.5, endY3 = -10.0;
      const startZ3 = -0.68, endZ3 = -0.82;
      const startAY = -12.0, endAY = -14.0 + 10 * sin(0.18 * PI * 6);
      const endAX = 22 * cos(0.18 * PI * 6);
      const endAZ = 20 * sin(0.18 * PI * 6);
      const startArm = -0.72, endArm = -0.92;
      return {
        ParamBodyAngleY2: startY2 + (endY2 - startY2) * s,
        ParamBodyAngleY3: startY3 + (endY3 - startY3) * s,
        ParamAngleZ3: startZ3 + (endZ3 - startZ3) * s,
        ParamAngleY: startAY + (endAY - startAY) * s - 2.5 * w,
        ParamAngleX: endAX * s + 6 * w,
        ParamAngleZ: endAZ * s - 4 * w,
        Param171: startArm + (endArm - startArm) * s,
        Param175: startArm + (endArm - startArm) * s,
        ParamAngleX2: (26 * cos(0.18 * PI * 6 - 0.3)) * s,
        ParamAngleX3: -16.0 + ((-14 + 14 * sin(0.18 * PI * 6 - 0.3)) - (-16.0)) * s,
        ParamAngleX4: (24 * sin(0.18 * PI * 6 - 0.3)) * s,
        fase86: k > 0.25 ? 1 : 0,
      };
    }
    case 'dizzy_grounded':
      return sampleMotionBoneOverrides('dizzy', clamp(0.18 + k * 0.60, 0, 1));
    case 'dizzy_recover': {
      // Smoothly bridge from dizzy_grounded(1) (dizzy at k=0.78) back to neutral 0
      const inv = 1 - s;
      const endOrbit = 0.78 * PI * 6;
      const startAY = -14 + 10 * sin(endOrbit);
      const startAX = 22 * cos(endOrbit);
      const startAZ = 20 * sin(endOrbit);
      const startArmL = 0.45 + 0.25 * sin(endOrbit);
      const startArmR = 0.45 - 0.25 * sin(endOrbit);
      const shake = sin(k * PI * 4) * inv * smoothstep(k / 0.15);
      return {
        ParamBodyAngleY2: -9.5 * inv,
        ParamBodyAngleY3: -10.0 * inv,
        ParamAngleZ3: -0.82 * inv,
        ParamAngleY: startAY * inv + 5 * sin(PI * k),
        ParamAngleX: startAX * inv + 18 * shake,
        ParamAngleZ: startAZ * inv,
        Param171: startArmL * inv,
        Param175: startArmR * inv,
        ParamAngleX2: (26 * cos(endOrbit - 0.3)) * inv + 16 * shake,
        ParamAngleX3: (-14 + 14 * sin(endOrbit - 0.3)) * inv + 8 * sin(PI * k),
        ParamAngleX4: (24 * sin(endOrbit - 0.3)) * inv,
        fase86: k < 0.25 ? 1 : 0,
      };
    }
    case 'crouch_anticipate':
      return {
        ParamBodyAngleY2: -8.5 * s,
        ParamBodyAngleY3: -8.0 * s,
        ParamAngleZ3: -0.52 * s,
        ParamAngleY: 8 * s,
        Param171: 0.45 * s,
        Param175: 0.45 * s,
        ParamAngleX3: -14 * s,
      };
    case 'air_jump':
      return {
        Param171: -0.82,
        Param172: -0.78,
        Param175: -0.82,
        Param176: -0.78,
        ParamAngleY: 12,
        ParamBodyAngleY2: 7,
        ParamAngleX3: 20,
      };
    case 'land':
      return sampleMotionBoneOverrides('land', k);
    case 'decel_stop': {
      const inv = 1 - s;
      return {
        ParamBodyAngleX: 4 * inv,
        ParamAngleX: 5 * inv,
        ParamAngleX2: 6 * inv,
      };
    }
    case 'wake_stretch': {
      const e = fourBeatEnvelope(k, { anti: 0.14, peak: 0.48, settle: 0.78, dip: -0.08, overshoot: 1.05 });
      return {
        Param171: clamp(-0.82 * e, -1, 1),
        Param172: clamp(-0.76 * e, -1, 1),
        Param175: clamp(-0.82 * e, -1, 1),
        Param176: clamp(-0.76 * e, -1, 1),
        ParamBodyAngleY2: 7.5 * e,
        ParamAngleY: 14 * e,
        ParamAngleZ: -6 * e,
        ParamAngleX3: 16 * e,
      };
    }
    case 'posture_crouch_prep':
    case 'mantle_settle': {
      const c = sin(PI * k);
      return {
        ParamBodyAngleY2: -6 * c,
        ParamBodyAngleY3: -5.5 * c,
        ParamAngleY: -5 * c,
        ParamAngleX3: -10 * c,
      };
    }
    default:
      return null;
  }
}
