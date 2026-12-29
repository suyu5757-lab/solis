/**
 * Pure multi-zone touch hit-testing, gesture state machine, and sensitive-zone
 * reaction engine for desktop pet avatars.
 *
 * Zero DOM / Pixi dependencies — runs identically in browser frames and Vitest.
 */

export const EXPR_PRIORITY = Object.freeze({
  PHYSICS: 0,
  EXPLICIT: 1,
  ACTION: 2,
  AMBIENT: 3,
});

/**
 * Built-in anatomical zone defaults.
 * `chest` and `abdomen` are high-sensitivity by default (`grabbable: false`, `pettable: false`);
 * `ear` is sensitive (`pettable: true`); `cheek_left` / `cheek_right` are pinchable;
 * `body` and `hand` are the primary grab areas.
 */
export const BUILTIN_ZONE_META = Object.freeze({
  crown: Object.freeze({ id: 'crown', role: 'head', sensitivity: 'normal', sensitive: false, pinchable: false, grabbable: true, pettable: true }),
  head: Object.freeze({ id: 'head', role: 'head', sensitivity: 'normal', sensitive: false, pinchable: false, grabbable: true, pettable: true }),
  cheek_left: Object.freeze({ id: 'cheek_left', role: 'cheek', sensitivity: 'normal', sensitive: false, pinchable: true, grabbable: false, pettable: false }),
  cheek_right: Object.freeze({ id: 'cheek_right', role: 'cheek', sensitivity: 'normal', sensitive: false, pinchable: true, grabbable: false, pettable: false }),
  ear: Object.freeze({ id: 'ear', role: 'ear', sensitivity: 'sensitive', sensitive: true, pinchable: false, grabbable: false, pettable: true }),
  chest: Object.freeze({ id: 'chest', role: 'chest', sensitivity: 'high', sensitive: true, pinchable: false, grabbable: false, pettable: false }),
  abdomen: Object.freeze({ id: 'abdomen', role: 'abdomen', sensitivity: 'high', sensitive: true, pinchable: false, grabbable: false, pettable: false }),
  thigh: Object.freeze({ id: 'thigh', role: 'thigh', sensitivity: 'high', sensitive: true, pinchable: false, grabbable: false, pettable: false }),
  foot: Object.freeze({ id: 'foot', role: 'foot', sensitivity: 'high', sensitive: true, pinchable: false, grabbable: false, pettable: false }),
  hand: Object.freeze({ id: 'hand', role: 'hand', sensitivity: 'normal', sensitive: false, pinchable: false, grabbable: true, pettable: false }),
  body: Object.freeze({ id: 'body', role: 'body', sensitivity: 'normal', sensitive: false, pinchable: false, grabbable: true, pettable: false }),
});

/**
 * Built-in Live2D HitArea name heuristics (checked in specificity order).
 */
const BUILTIN_HIT_AREA_RULES = [
  { id: 'ear', re: /ear/i },
  { id: 'chest', re: /(chest|bust|breast|boob)/i },
  { id: 'abdomen', re: /(abdomen|belly|stomach|waist|tummy)/i },
  { id: 'cheek_left', re: /cheek[_-]?(l|left)/i },
  { id: 'cheek_right', re: /cheek[_-]?(r|right)/i },
  { id: 'crown', re: /(crown|hairtop|ahoge)/i },
  { id: 'head', re: /head/i },
  { id: 'hand', re: /(hand|arm|paw|sleeve)/i },
  { id: 'foot', re: /(foot|feet|ankle|toe|shoe|sock)/i },
  { id: 'thigh', re: /(thigh|leg|knee|skirt)/i },
  { id: 'body', re: /body/i },
];

/**
 * Built-in 2D zone layouts in facing-normalized coordinates across 11 pose variants:
 * - Vertical postures (`stand`, `walk`, `stretch`, `point`, `phone_stand`, `sit_floor`, `sit_ledge`, `sit_low`, `jelly`): `relX` in `[0, 1]` (0.5 = center, mirrored when `facing === -1`), `relY` in `[0, 1]` (0 = top, 1 = bottom).
 * - Horizontal postures (`lie_prone`, `sleep_curled`): `relY` is longitudinal position from crown (`0`) to feet (`1`), `relX` is transverse position from top (`0`) to bottom (`1`).
 */
const POSE_ZONE_TABLES = Object.freeze({
  stand: [
    { id: 'ear', shape: 'circle', x: 0.23, y: 0.175, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.77, y: 0.175, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.50, y: 0.08, w: 0.44, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.37, y: 0.232, r: 0.056 },
    { id: 'cheek_right', shape: 'circle', x: 0.63, y: 0.232, r: 0.056 },
    { id: 'head', shape: 'rect', x: 0.50, y: 0.165, w: 0.54, h: 0.21 },
    { id: 'chest', shape: 'rect', x: 0.50, y: 0.35, w: 0.46, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.50, y: 0.465, w: 0.38, h: 0.10 },
    { id: 'hand', shape: 'rect', x: 0.16, y: 0.50, w: 0.18, h: 0.18 },
    { id: 'hand', shape: 'rect', x: 0.84, y: 0.50, w: 0.18, h: 0.18 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.635, w: 0.46, h: 0.21 },
    { id: 'foot', shape: 'rect', x: 0.50, y: 0.91, w: 0.48, h: 0.18 },
  ],
  walk: [
    { id: 'ear', shape: 'circle', x: 0.26, y: 0.175, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.78, y: 0.175, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.52, y: 0.08, w: 0.44, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.40, y: 0.232, r: 0.056 },
    { id: 'cheek_right', shape: 'circle', x: 0.64, y: 0.232, r: 0.056 },
    { id: 'head', shape: 'rect', x: 0.52, y: 0.165, w: 0.52, h: 0.21 },
    { id: 'chest', shape: 'rect', x: 0.52, y: 0.35, w: 0.46, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.51, y: 0.465, w: 0.38, h: 0.10 },
    { id: 'hand', shape: 'rect', x: 0.18, y: 0.50, w: 0.20, h: 0.18 },
    { id: 'hand', shape: 'rect', x: 0.84, y: 0.49, w: 0.20, h: 0.18 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.64, w: 0.50, h: 0.21 },
    { id: 'foot', shape: 'rect', x: 0.50, y: 0.91, w: 0.56, h: 0.18 },
  ],
  stretch: [
    { id: 'hand', shape: 'rect', x: 0.20, y: 0.10, w: 0.24, h: 0.18 },
    { id: 'hand', shape: 'rect', x: 0.80, y: 0.11, w: 0.24, h: 0.18 },
    { id: 'ear', shape: 'circle', x: 0.28, y: 0.18, r: 0.075 },
    { id: 'ear', shape: 'circle', x: 0.72, y: 0.18, r: 0.075 },
    { id: 'crown', shape: 'rect', x: 0.50, y: 0.09, w: 0.40, h: 0.13 },
    { id: 'cheek_left', shape: 'circle', x: 0.39, y: 0.232, r: 0.054 },
    { id: 'cheek_right', shape: 'circle', x: 0.61, y: 0.232, r: 0.054 },
    { id: 'head', shape: 'rect', x: 0.50, y: 0.17, w: 0.48, h: 0.19 },
    { id: 'chest', shape: 'rect', x: 0.50, y: 0.35, w: 0.44, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.50, y: 0.465, w: 0.38, h: 0.10 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.635, w: 0.44, h: 0.21 },
    { id: 'foot', shape: 'rect', x: 0.50, y: 0.91, w: 0.46, h: 0.18 },
  ],
  point: [
    { id: 'ear', shape: 'circle', x: 0.23, y: 0.175, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.77, y: 0.175, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.50, y: 0.08, w: 0.44, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.37, y: 0.232, r: 0.056 },
    { id: 'cheek_right', shape: 'circle', x: 0.63, y: 0.232, r: 0.056 },
    { id: 'head', shape: 'rect', x: 0.50, y: 0.165, w: 0.54, h: 0.21 },
    { id: 'hand', shape: 'rect', x: 0.88, y: 0.24, w: 0.24, h: 0.18 },
    { id: 'chest', shape: 'rect', x: 0.50, y: 0.35, w: 0.46, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.50, y: 0.465, w: 0.38, h: 0.10 },
    { id: 'hand', shape: 'rect', x: 0.18, y: 0.52, w: 0.18, h: 0.18 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.635, w: 0.46, h: 0.21 },
    { id: 'foot', shape: 'rect', x: 0.50, y: 0.91, w: 0.48, h: 0.18 },
  ],
  phone_stand: [
    { id: 'ear', shape: 'circle', x: 0.25, y: 0.18, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.77, y: 0.18, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.52, y: 0.08, w: 0.44, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.39, y: 0.235, r: 0.056 },
    { id: 'cheek_right', shape: 'circle', x: 0.65, y: 0.235, r: 0.056 },
    { id: 'head', shape: 'rect', x: 0.52, y: 0.17, w: 0.54, h: 0.21 },
    { id: 'hand', shape: 'rect', x: 0.78, y: 0.34, w: 0.22, h: 0.16 },
    { id: 'hand', shape: 'rect', x: 0.22, y: 0.48, w: 0.18, h: 0.16 },
    { id: 'chest', shape: 'rect', x: 0.48, y: 0.355, w: 0.42, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.50, y: 0.465, w: 0.38, h: 0.10 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.635, w: 0.46, h: 0.21 },
    { id: 'foot', shape: 'rect', x: 0.50, y: 0.91, w: 0.48, h: 0.18 },
  ],
  sit_floor: [
    { id: 'ear', shape: 'circle', x: 0.23, y: 0.185, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.77, y: 0.185, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.50, y: 0.08, w: 0.44, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.37, y: 0.235, r: 0.056 },
    { id: 'cheek_right', shape: 'circle', x: 0.63, y: 0.235, r: 0.056 },
    { id: 'head', shape: 'rect', x: 0.50, y: 0.17, w: 0.54, h: 0.21 },
    { id: 'chest', shape: 'rect', x: 0.50, y: 0.36, w: 0.44, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.50, y: 0.475, w: 0.38, h: 0.10 },
    { id: 'hand', shape: 'rect', x: 0.16, y: 0.55, w: 0.18, h: 0.14 },
    { id: 'hand', shape: 'rect', x: 0.84, y: 0.55, w: 0.18, h: 0.14 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.64, w: 0.48, h: 0.20 },
    { id: 'foot', shape: 'rect', x: 0.52, y: 0.91, w: 0.46, h: 0.18 },
  ],
  sit_ledge: [
    { id: 'ear', shape: 'circle', x: 0.23, y: 0.18, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.77, y: 0.18, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.50, y: 0.08, w: 0.44, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.37, y: 0.232, r: 0.056 },
    { id: 'cheek_right', shape: 'circle', x: 0.63, y: 0.232, r: 0.056 },
    { id: 'head', shape: 'rect', x: 0.50, y: 0.165, w: 0.54, h: 0.21 },
    { id: 'chest', shape: 'rect', x: 0.50, y: 0.355, w: 0.44, h: 0.13 },
    { id: 'abdomen', shape: 'rect', x: 0.50, y: 0.47, w: 0.38, h: 0.10 },
    { id: 'hand', shape: 'rect', x: 0.16, y: 0.54, w: 0.18, h: 0.14 },
    { id: 'hand', shape: 'rect', x: 0.84, y: 0.54, w: 0.18, h: 0.14 },
    { id: 'thigh', shape: 'rect', x: 0.50, y: 0.635, w: 0.48, h: 0.20 },
    { id: 'foot', shape: 'rect', x: 0.50, y: 0.91, w: 0.44, h: 0.18 },
  ],
  sit_low: [
    { id: 'ear', shape: 'circle', x: 0.26, y: 0.24, r: 0.075 },
    { id: 'ear', shape: 'circle', x: 0.47, y: 0.24, r: 0.075 },
    { id: 'crown', shape: 'rect', x: 0.37, y: 0.11, w: 0.28, h: 0.14 },
    { id: 'cheek_left', shape: 'circle', x: 0.33, y: 0.29, r: 0.05 },
    { id: 'cheek_right', shape: 'circle', x: 0.42, y: 0.29, r: 0.05 },
    { id: 'head', shape: 'rect', x: 0.37, y: 0.24, w: 0.30, h: 0.24 },
    { id: 'chest', shape: 'rect', x: 0.40, y: 0.48, w: 0.24, h: 0.14 },
    { id: 'abdomen', shape: 'rect', x: 0.41, y: 0.63, w: 0.24, h: 0.14 },
    { id: 'hand', shape: 'rect', x: 0.52, y: 0.46, w: 0.14, h: 0.16 },
    { id: 'hand', shape: 'rect', x: 0.23, y: 0.75, w: 0.14, h: 0.14 },
    { id: 'thigh', shape: 'rect', x: 0.61, y: 0.66, w: 0.28, h: 0.26 },
    { id: 'foot', shape: 'rect', x: 0.83, y: 0.87, w: 0.30, h: 0.24 },
  ],
  lie_prone: [
    { id: 'ear', shape: 'circle', x: 0.36, y: 0.10, r: 0.08 },
    { id: 'ear', shape: 'circle', x: 0.36, y: 0.38, r: 0.08 },
    { id: 'crown', shape: 'rect', x: 0.20, y: 0.24, w: 0.20, h: 0.24 },
    { id: 'cheek_left', shape: 'circle', x: 0.47, y: 0.19, r: 0.06 },
    { id: 'cheek_right', shape: 'circle', x: 0.47, y: 0.29, r: 0.06 },
    { id: 'head', shape: 'rect', x: 0.38, y: 0.24, w: 0.38, h: 0.30 },
    { id: 'hand', shape: 'rect', x: 0.58, y: 0.19, w: 0.16, h: 0.12 },
    { id: 'hand', shape: 'rect', x: 0.58, y: 0.32, w: 0.16, h: 0.12 },
    { id: 'chest', shape: 'rect', x: 0.73, y: 0.28, w: 0.26, h: 0.20 },
    { id: 'abdomen', shape: 'rect', x: 0.78, y: 0.46, w: 0.26, h: 0.18 },
    { id: 'thigh', shape: 'rect', x: 0.76, y: 0.76, w: 0.28, h: 0.22 },
    { id: 'foot', shape: 'rect', x: 0.36, y: 0.84, w: 0.38, h: 0.32 },
  ],
  sleep_curled: [
    { id: 'ear', shape: 'circle', x: 0.18, y: 0.26, r: 0.09 },
    { id: 'crown', shape: 'rect', x: 0.20, y: 0.14, w: 0.22, h: 0.18 },
    { id: 'cheek_left', shape: 'circle', x: 0.36, y: 0.22, r: 0.065 },
    { id: 'cheek_right', shape: 'circle', x: 0.44, y: 0.26, r: 0.065 },
    { id: 'head', shape: 'rect', x: 0.34, y: 0.22, w: 0.38, h: 0.28 },
    { id: 'chest', shape: 'rect', x: 0.44, y: 0.44, w: 0.24, h: 0.16 },
    { id: 'abdomen', shape: 'rect', x: 0.58, y: 0.54, w: 0.24, h: 0.16 },
    { id: 'hand', shape: 'rect', x: 0.64, y: 0.34, w: 0.18, h: 0.18 },
    { id: 'thigh', shape: 'rect', x: 0.64, y: 0.68, w: 0.28, h: 0.20 },
    { id: 'foot', shape: 'rect', x: 0.66, y: 0.88, w: 0.28, h: 0.24 },
  ],
  jelly: [
    { id: 'crown', shape: 'rect', x: 0.50, y: 0.16, w: 0.50, h: 0.18 },
    { id: 'cheek_left', shape: 'circle', x: 0.34, y: 0.42, r: 0.10 },
    { id: 'cheek_right', shape: 'circle', x: 0.66, y: 0.42, r: 0.10 },
    { id: 'head', shape: 'rect', x: 0.50, y: 0.34, w: 0.64, h: 0.36 },
  ],
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function hitShape(rx, ry, def) {
  const shape = def.shape ?? (typeof def.r === 'number' ? 'circle' : 'rect');
  if (shape === 'circle') {
    const r = typeof def.r === 'number' && def.r > 0 ? def.r : 0.12;
    const dx = rx - def.x;
    const dy = ry - def.y;
    return dx * dx + dy * dy <= r * r;
  }
  const hw = (typeof def.w === 'number' && def.w > 0 ? def.w : 0.20) * 0.5;
  const hh = (typeof def.h === 'number' && def.h > 0 ? def.h : 0.15) * 0.5;
  return Math.abs(rx - def.x) <= hw && Math.abs(ry - def.y) <= hh;
}

function normalizeCoords(point, frame, posture, facing, poseVariant = null) {
  const topY = frame?.topY ?? 0;
  const bottomY = frame?.bottomY ?? 100;
  const visH = Math.max(1, bottomY - topY);
  const halfW = Math.max(1, frame?.halfW ?? visH * 0.32);
  const visW = halfW * 2;
  const isHorizontal = Boolean(frame?.horizontal)
    || posture === 'lie' || posture === 'sleep'
    || poseVariant === 'lie_prone' || poseVariant === 'sleep_curled';

  if (isHorizontal) {
    const headX = frame?.headX ?? (frame?.sideX ?? 0) - facing * halfW * 0.5;
    const sideX = frame?.sideX ?? headX + facing * halfW * 0.5;
    // Direction from head toward feet along X
    const headToFeet = sideX >= headX ? 1 : -1;
    const crownEdgeX = headX - headToFeet * visW * 0.22;
    const along = ((point.x - crownEdgeX) * headToFeet) / visW;
    const across = (point.y - topY) / visH;
    return { relX: across, relY: along, horizontal: true };
  }

  const cx = frame?.sideX ?? frame?.headX ?? frame?.cx ?? halfW;
  const rawRelX = (point.x - (cx - halfW)) / visW;
  const relX = facing === -1 ? 1 - rawRelX : rawRelX;
  const relY = (point.y - topY) / visH;
  return { relX, relY, horizontal: false };
}

function applyZoneOverrides(zoneId, touchZones, sensitiveZones) {
  const base = BUILTIN_ZONE_META[zoneId] ?? {
    id: zoneId,
    role: zoneId,
    sensitivity: 'normal',
    sensitive: false,
    pinchable: false,
    grabbable: true,
    pettable: false,
  };
  let sensitivity = base.sensitivity;
  let sensitive = base.sensitive;
  let pinchable = base.pinchable;
  let grabbable = base.grabbable;
  let pettable = base.pettable;
  let label;

  if (Array.isArray(sensitiveZones) && sensitiveZones.includes(zoneId)) {
    if (sensitivity === 'normal') sensitivity = 'sensitive';
    sensitive = true;
  }

  const ov = touchZones && typeof touchZones === 'object' ? touchZones[zoneId] : null;
  if (ov && typeof ov === 'object') {
    if (ov.sensitivity === 'normal' || ov.sensitivity === 'sensitive' || ov.sensitivity === 'high') {
      sensitivity = ov.sensitivity;
      sensitive = sensitivity !== 'normal';
    } else if (typeof ov.sensitive === 'boolean') {
      sensitive = ov.sensitive;
      if (ov.sensitive && sensitivity === 'normal') sensitivity = 'sensitive';
      if (!ov.sensitive) sensitivity = 'normal';
    }
    if (typeof ov.pinchable === 'boolean') pinchable = ov.pinchable;
    if (typeof ov.grabbable === 'boolean') grabbable = ov.grabbable;
    if (typeof ov.pettable === 'boolean') pettable = ov.pettable;
    if (ov.label && typeof ov.label === 'object') label = ov.label;
  }

  sensitive = sensitivity !== 'normal';

  return {
    id: zoneId,
    role: base.role,
    sensitivity,
    sensitive,
    pinchable,
    grabbable,
    pettable,
    ...(label ? { label } : {}),
  };
}

/**
 * Resolves which anatomical touch zone a pointer coordinate hits.
 *
 * Priority:
 * 1. Live2D `.model3.json` `HitAreas` (custom `touchZones[id].hitArea` first, then built-in rules).
 * 2. Custom 2D zones in `opts.touchZones` (mirrored horizontally when `facing === -1`).
 * 3. Built-in posture-aware 2D zones (`stand` / `sit` / `lie` / `sleep`), falling back to `body`.
 *
 * Property-only entries in `opts.touchZones` and `opts.sensitiveZones` always override the matched zone's attributes.
 */
export function resolveTouchZone(point, frame, opts = {}) {
  const posture = opts.posture ?? 'stand';
  const poseVariant = typeof opts.poseVariant === 'string' && opts.poseVariant ? opts.poseVariant : null;
  const facing = opts.facing === -1 ? -1 : 1;
  const touchZones = opts.touchZones && typeof opts.touchZones === 'object' ? opts.touchZones : null;
  const sensitiveZones = Array.isArray(opts.sensitiveZones) ? opts.sensitiveZones : null;
  const hitAreaNames = Array.isArray(opts.hitAreaNames) ? opts.hitAreaNames : [];

  const { relX, relY, horizontal } = normalizeCoords(point, frame, posture, facing, poseVariant);

  // 1. Live2D HitAreas match
  if (hitAreaNames.length > 0) {
    const lowerHits = hitAreaNames.map((n) => String(n).toLowerCase());
    if (touchZones) {
      for (const [zk, zv] of Object.entries(touchZones)) {
        if (!zv || typeof zv !== 'object' || typeof zv.hitArea !== 'string') continue;
        const target = zv.hitArea.trim().toLowerCase();
        if (target && lowerHits.includes(target)) {
          return { ...applyZoneOverrides(zk, touchZones, sensitiveZones), relX, relY };
        }
      }
    }
    for (const rule of BUILTIN_HIT_AREA_RULES) {
      if (hitAreaNames.some((name) => rule.re.test(String(name)))) {
        return { ...applyZoneOverrides(rule.id, touchZones, sensitiveZones), relX, relY };
      }
    }
  }

  // 2. Custom 2D touchZones (with explicit x/y coordinates)
  if (touchZones) {
    for (const [zk, zv] of Object.entries(touchZones)) {
      if (!zv || typeof zv !== 'object') continue;
      if (typeof zv.x !== 'number' || typeof zv.y !== 'number') continue;
      if (hitShape(relX, relY, zv)) {
        return { ...applyZoneOverrides(zk, touchZones, sensitiveZones), relX, relY };
      }
    }
  }

  // 3. Built-in pose-variant / posture-aware 2D zones
  const defs = (poseVariant && POSE_ZONE_TABLES[poseVariant])
    ?? (horizontal
      ? (posture === 'sleep' ? POSE_ZONE_TABLES.sleep_curled : POSE_ZONE_TABLES.lie_prone)
      : posture === 'sit'
        ? POSE_ZONE_TABLES.sit_floor
        : POSE_ZONE_TABLES.stand);

  for (const def of defs) {
    if (hitShape(relX, relY, def)) {
      return { ...applyZoneOverrides(def.id, touchZones, sensitiveZones), relX, relY };
    }
  }

  return { ...applyZoneOverrides('body', touchZones, sensitiveZones), relX, relY };
}

/**
 * Pure mapping from a semantic touch event to expression, motion, VFX, physics impulse,
 * and ordered sound fallback slots.
 */
export function selectTouchReaction(event) {
  const kind = event?.kind ?? 'poke';
  const phase = event?.phase ?? 'trigger';
  const zone = event?.zone ?? 'body';
  const sensitivity = event?.sensitivity ?? 'normal';
  const comboTier = clamp(Math.round(event?.comboTier ?? 1), 1, 3);
  const asleep = Boolean(event?.asleep);
  const woke = Boolean(event?.woke);
  const evadeDir = event?.evadeDir === -1 ? -1 : 1;

  // High-sensitivity zones (chest / abdomen / thigh / foot) produce strong guard / evade reactions
  if (sensitivity === 'high' && (kind === 'poke' || kind === 'pet')) {
    const soundSlots = [`touch_${zone}_${kind}`, `touch_${zone}`, 'touch_high_sensitive', `touch_${kind}`, 'sensitiveHigh'];
    if (zone === 'thigh') {
      if (comboTier === 1) {
        return {
          expression: 'shy',
          exprPriority: EXPR_PRIORITY.PHYSICS,
          exprDuration: 2.2,
          motion: 'touch_flinch',
          emote: 'shy',
          particles: [{ type: 'sweat_burst', count: 2 }],
          impulse: { x: evadeDir * 8, y: -6, z: -6 },
          squashV: -0.14,
          soundSlots,
          reactionKey: 'thigh_t1',
        };
      }
      if (comboTier === 2) {
        return {
          expression: 'blush_intense',
          exprPriority: EXPR_PRIORITY.PHYSICS,
          exprDuration: 2.8,
          motion: 'touch_guard_flinch',
          emote: 'blush_intense',
          particles: [{ type: 'sweat_burst', count: 4 }, { type: 'anger_puff', count: 2 }],
          impulse: { x: evadeDir * 15, y: -11, z: -12 },
          squashV: -0.22,
          soundSlots,
          reactionKey: 'thigh_t2',
          evadeHop: 'light',
          evadeDir,
        };
      }
      return {
        expression: 'furious',
        exprPriority: EXPR_PRIORITY.PHYSICS,
        exprDuration: 3.2,
        motion: 'touch_guard_flinch',
        emote: 'furious',
        particles: [{ type: 'anger_puff', count: 5 }, { type: 'sweat_burst', count: 3 }],
        impulse: { x: evadeDir * 22, y: -16, z: -18 },
        squashV: -0.28,
        soundSlots,
        reactionKey: 'thigh_t3',
        evadeHop: 'strong',
        evadeDir,
      };
    }
    if (zone === 'foot') {
      if (comboTier === 1) {
        return {
          expression: 'panic',
          exprPriority: EXPR_PRIORITY.PHYSICS,
          exprDuration: 2.4,
          motion: 'touch_flinch',
          emote: 'panic',
          particles: [{ type: 'sweat_burst', count: 4 }],
          impulse: { x: evadeDir * 12, y: -10, z: -8 },
          squashV: -0.18,
          soundSlots,
          reactionKey: 'foot_t1',
        };
      }
      return {
        expression: 'furious',
        exprPriority: EXPR_PRIORITY.PHYSICS,
        exprDuration: 3.2,
        motion: 'touch_guard_flinch',
        emote: 'furious',
        particles: [{ type: 'anger_puff', count: 5 }, { type: 'sweat_burst', count: 3 }],
        impulse: { x: evadeDir * 22, y: -16, z: -18 },
        squashV: -0.28,
        soundSlots,
        reactionKey: 'foot_t2',
        evadeHop: 'strong',
        evadeDir,
      };
    }
    if (comboTier === 1) {
      return {
        expression: 'blush_intense',
        exprPriority: EXPR_PRIORITY.PHYSICS,
        exprDuration: 2.6,
        motion: 'touch_guard_flinch',
        emote: 'blush_intense',
        particles: [{ type: 'sweat_burst', count: 4 }, { type: 'anger_puff', count: 2 }],
        impulse: { x: evadeDir * 14, y: -10, z: -12 },
        squashV: -0.22,
        soundSlots,
        reactionKey: `${zone}_t1`,
      };
    }
    return {
      expression: 'furious',
      exprPriority: EXPR_PRIORITY.PHYSICS,
      exprDuration: 3.2,
      motion: 'touch_guard_flinch',
      emote: 'furious',
      particles: [{ type: 'anger_puff', count: 5 }, { type: 'sweat_burst', count: 3 }],
      impulse: { x: evadeDir * 22, y: -16, z: -18 },
      squashV: -0.28,
      soundSlots,
      reactionKey: `${zone}_t2`,
      evadeHop: 'strong',
      evadeDir,
    };
  }

  // Sensitive zones (e.g. ear)
  if (sensitivity === 'sensitive' && (kind === 'poke' || kind === 'pet')) {
    const soundSlots = [`touch_${zone}_${kind}`, `touch_${zone}`, 'touch_sensitive', `touch_${kind}`, 'sensitive'];
    if (comboTier >= 3) {
      return {
        expression: 'panic',
        exprPriority: EXPR_PRIORITY.PHYSICS,
        exprDuration: 2.6,
        motion: 'touch_flinch',
        emote: 'panic',
        particles: [{ type: 'sweat_burst', count: 4 }],
        impulse: { x: evadeDir * 12, y: -10, z: -8 },
        squashV: -0.16,
        soundSlots,
        reactionKey: `${zone}_t2`,
        evadeHop: 'light',
        evadeDir,
      };
    }
    return {
      expression: 'shy',
      exprPriority: EXPR_PRIORITY.ACTION,
      exprDuration: 2.0,
      motion: 'touch_flinch',
      emote: 'shy',
      particles: [{ type: 'sparkle', count: 3 }],
      impulse: { x: evadeDir * 6, y: -6, z: -4 },
      squashV: -0.10,
      soundSlots,
      reactionKey: `${zone}_t1`,
    };
  }

  // Gentle hover head-pat
  if (kind === 'pet') {
    if (asleep && !woke) {
      return {
        expression: 'sleepy',
        exprPriority: EXPR_PRIORITY.AMBIENT,
        exprDuration: 1.4,
        motion: 'touch_pet_sleep',
        emote: null,
        particles: [{ type: 'z', count: 1 }, { type: 'heart', count: 1 }],
        impulse: { x: 0, y: 2, z: 0 },
        squashV: -0.04,
        soundSlots: [`touch_${zone}_pet`, 'touch_pet', 'purr'],
        reactionKey: 'sleep_pet',
      };
    }
    return {
      expression: comboTier >= 2 ? 'love' : 'happy',
      exprPriority: EXPR_PRIORITY.ACTION,
      exprDuration: 1.8,
      motion: 'touch_pet',
      emote: 'heart',
      particles: [{ type: 'heart', count: comboTier >= 2 ? 3 : 2 }],
      impulse: { x: 0, y: 4, z: 2 },
      squashV: -0.06,
      soundSlots: [`touch_${zone}_pet`, `touch_${zone}`, 'touch_pet', 'purr'],
      reactionKey: zone === 'crown' ? 'head_pet' : `${zone}_pet`,
    };
  }

  // Cheek pinch
  if (kind === 'pinch') {
    if (phase === 'end') {
      return {
        expression: 'pout',
        exprPriority: EXPR_PRIORITY.PHYSICS,
        exprDuration: 2.0,
        motion: 'touch_pinch_release',
        emote: 'pout',
        particles: [{ type: 'sparkle', count: 2 }],
        impulse: { x: 0, y: -6, z: 4 },
        squashV: 0.14,
        soundSlots: [`touch_${zone}_pinch_release`, 'touch_pinch_release', 'pinchRelease'],
        reactionKey: 'cheek_pinch',
      };
    }
    return {
      expression: 'flustered',
      exprPriority: EXPR_PRIORITY.PHYSICS,
      exprDuration: 1.6,
      motion: 'touch_pinch',
      emote: 'flustered',
      particles: [],
      impulse: { x: 0, y: 0, z: 0 },
      squashV: -0.05,
      soundSlots: [`touch_${zone}_pinch`, 'touch_pinch', 'pinch'],
      reactionKey: 'cheek_pinch',
    };
  }

  // Shake while grabbed
  if (kind === 'shake') {
    return {
      expression: 'dizzy',
      exprPriority: EXPR_PRIORITY.PHYSICS,
      exprDuration: 2.4,
      motion: 'touch_shake',
      emote: 'dizzy',
      particles: [{ type: 'sparkle', count: 4 }, { type: 'dust', count: 2 }],
      impulse: { x: evadeDir * 10, y: -8, z: 12 },
      squashV: -0.14,
      soundSlots: ['touch_shake', 'shakeDizzy'],
      reactionKey: 'shake_dizzy',
    };
  }

  // Grab / Drop
  if (kind === 'grab') {
    return {
      expression: 'flustered',
      exprPriority: EXPR_PRIORITY.PHYSICS,
      exprDuration: 4.0,
      motion: 'grab',
      emote: 'flustered',
      particles: [],
      impulse: { x: 0, y: -6, z: 0 },
      squashV: 0.12,
      soundSlots: ['touch_grab', 'grab'],
      reactionKey: 'grab_lift',
    };
  }
  if (kind === 'drop') {
    return {
      expression: 'neutral',
      exprPriority: EXPR_PRIORITY.ACTION,
      exprDuration: 0.8,
      motion: 'drop',
      emote: null,
      particles: [{ type: 'dust', count: 2 }],
      impulse: { x: 0, y: 6, z: 0 },
      squashV: -0.10,
      soundSlots: ['touch_drop', 'land'],
    };
  }

  // Default: normal poke (or sleep wake)
  const pokeSlots = [`touch_${zone}_poke`, `touch_${zone}`, 'touch_poke', 'poke'];
  if (woke) {
    return {
      expression: 'surprised',
      exprPriority: EXPR_PRIORITY.PHYSICS,
      exprDuration: 2.2,
      motion: 'wake',
      emote: 'surprised',
      particles: [{ type: 'sparkle', count: 3 }],
      impulse: { x: 0, y: -8, z: -6 },
      squashV: -0.12,
      soundSlots: pokeSlots,
      reactionKey: 'sleep_wake',
    };
  }

  const isHeadZone = zone === 'head' || zone === 'crown';
  const expr = comboTier >= 3 ? 'disgust' : comboTier === 2 ? 'speechless' : (isHeadZone ? 'confused' : 'deadpan');
  const emote = comboTier >= 3 ? 'disgust' : comboTier === 2 ? 'speechless' : (isHeadZone ? 'confused' : 'deadpan');
  const particles = comboTier >= 3
    ? [{ type: 'anger_puff', count: 3 }]
    : comboTier === 2
      ? [{ type: 'gloom_line', count: 2 }]
      : (isHeadZone ? [] : [{ type: 'gloom_line', count: 2 }]);
  return {
    expression: expr,
    exprPriority: EXPR_PRIORITY.ACTION,
    exprDuration: 1.6,
    motion: 'touch_poke',
    emote,
    particles,
    impulse: { x: evadeDir * 4, y: -5, z: -4 },
    squashV: -0.09,
    soundSlots: pokeSlots,
    reactionKey: comboTier >= 3 ? 'poke_annoyed' : 'poke_neutral',
  };
}

/**
 * Creates a stateful multi-gesture touch controller.
 * Pure JS state machine — caller feeds pointer events and periodic `tick(now)`.
 */
export function createTouchController(config = {}) {
  const comboWindowMs = config.comboWindowMs ?? 3800;
  const petMinReversals = config.petMinReversals ?? 2;
  const petMinDwellMs = config.petMinDwellMs ?? 220;
  const petPeriodicMs = config.petPeriodicMs ?? 900;
  const petPauseTimeoutMs = config.petPauseTimeoutMs ?? 650;
  const pinchThresholdPx = config.pinchThresholdPx ?? 4;
  const pinchMaxRadiusPx = config.pinchMaxRadiusPx ?? 48;
  const grabThresholdPx = config.grabThresholdPx ?? 6;
  const shakeThreshold = config.shakeThreshold ?? 3;
  const shakeThrottleMs = config.shakeThrottleMs ?? 750;
  const highSensRubCooldownMs = config.highSensRubCooldownMs ?? 900;
  const touchZones = config.touchZones ?? null;
  const sensitiveZones = config.sensitiveZones ?? null;

  /** @type {Map<string, number[]>} */
  const comboHits = new Map();

  let mode = 'idle'; // 'idle' | 'pending' | 'pinch' | 'grab' | 'guard'
  let press = null;
  let hover = null;
  let activePet = null;
  let activePinch = null;
  let activeGrab = null;
  let lastShakeEmitAt = -Infinity;
  let lastHighSensRubAt = -Infinity;

  function pruneCombo(key, now) {
    const list = comboHits.get(key);
    if (!list) return [];
    const cutoff = now - comboWindowMs;
    const kept = list.filter((t) => t >= cutoff);
    if (kept.length > 0) comboHits.set(key, kept);
    else comboHits.delete(key);
    return kept;
  }

  function recordCombo(zone, now) {
    const bucket = zone.sensitivity === 'high' ? '__high_sensitive__' : zone.id;
    const list = pruneCombo(bucket, now);
    list.push(now);
    comboHits.set(bucket, list);
    const combo = list.length;
    const comboTier = combo >= 3 ? 3 : combo === 2 ? 2 : 1;
    return { combo, comboTier };
  }

  function computeEvadeDir(x, frame) {
    const cx = frame?.sideX ?? frame?.headX ?? frame?.cx ?? x;
    return x >= cx ? -1 : 1;
  }

  function buildEvent(payload) {
    return { ...payload, reaction: selectTouchReaction(payload) };
  }

  function settlePet(now, events) {
    if (!activePet) return;
    const durationMs = Math.max(0, now - activePet.startAt);
    events.push(buildEvent({
      kind: 'pet',
      phase: 'end',
      zone: activePet.zone.id,
      role: activePet.zone.role,
      sensitivity: activePet.zone.sensitivity,
      sensitive: activePet.zone.sensitive,
      combo: activePet.ticks + 1,
      comboTier: clamp(activePet.ticks + 1, 1, 3),
      asleep: activePet.asleep,
      woke: false,
      durationMs,
      evadeDir: 1,
    }));
    activePet = null;
    hover = null;
  }

  function getState() {
    return {
      mode,
      activePet: activePet ? {
        zone: activePet.zone.id,
        vx: activePet.vx,
        intensity: activePet.intensity,
        durationMs: activePet.durationMs,
        sensitivity: activePet.zone.sensitivity,
      } : null,
      activePinch: activePinch ? { ...activePinch } : null,
      activeGrab: activeGrab ? { ...activeGrab } : null,
    };
  }

  function reset() {
    comboHits.clear();
    mode = 'idle';
    press = null;
    hover = null;
    activePet = null;
    activePinch = null;
    activeGrab = null;
    lastShakeEmitAt = -Infinity;
    lastHighSensRubAt = -Infinity;
  }

  function tick(now) {
    const events = [];
    for (const key of Array.from(comboHits.keys())) pruneCombo(key, now);
    if (activePet && now - activePet.lastMoveAt > petPauseTimeoutMs) {
      settlePet(now, events);
    } else if (hover && now - hover.lastMoveAt > petPauseTimeoutMs) {
      hover = null;
    }
    return { events, state: getState() };
  }

  function onPointer(input) {
    const events = [];
    const {
      type,
      x = 0,
      y = 0,
      now = 0,
      frame = null,
      facing = 1,
      posture = 'stand',
      poseVariant = null,
      hitAreaNames = [],
      isAirborne = false,
      isAsleep = false,
      inside = true,
    } = input ?? {};

    const resolveOpts = { posture, poseVariant, facing, hitAreaNames, touchZones, sensitiveZones };

    if (type === 'leave') {
      if (mode === 'idle') {
        settlePet(now, events);
        hover = null;
      }
      return { events, state: getState() };
    }

    if (type === 'down') {
      settlePet(now, events);
      hover = null;
      const zone = resolveTouchZone({ x, y }, frame, resolveOpts);
      press = {
        startX: x,
        startY: y,
        lastX: x,
        lastY: y,
        startAt: now,
        lastAt: now,
        zone,
        frame,
        isAirborne,
        isAsleep,
        shakeAccum: 0,
        shakeDir: 0,
      };
      if (isAirborne) {
        mode = 'grab';
        activeGrab = {
          zone: zone.id,
          dx: 0,
          dy: 0,
          vx: 0,
          vy: 0,
          shakeAccum: 0,
          durationMs: 0,
        };
        events.push(buildEvent({
          kind: 'grab',
          phase: 'start',
          zone: zone.id,
          role: zone.role,
          sensitivity: zone.sensitivity,
          sensitive: zone.sensitive,
          combo: 1,
          comboTier: 1,
          asleep: isAsleep,
          woke: isAsleep,
          vx: 0,
          vy: 0,
          durationMs: 0,
          evadeDir: computeEvadeDir(x, frame),
        }));
      } else {
        mode = 'pending';
      }
      return { events, state: getState() };
    }

    if (type === 'move') {
      // Hover (unpressed) path: head-pat & high-sensitivity rub interception
      if (mode === 'idle') {
        if (!inside) {
          settlePet(now, events);
          hover = null;
          return { events, state: getState() };
        }
        const zone = resolveTouchZone({ x, y }, frame, resolveOpts);
        const isRubTarget = zone.pettable || zone.sensitivity === 'high';
        if (!isRubTarget) {
          settlePet(now, events);
          hover = null;
          return { events, state: getState() };
        }
        // Switching between high-sens and pettable resets tracking
        if (hover && (hover.zone.sensitivity === 'high') !== (zone.sensitivity === 'high')) {
          settlePet(now, events);
          hover = null;
        }
        if (activePet && !zone.pettable) {
          settlePet(now, events);
        }

        if (!hover) {
          hover = {
            zone,
            startAt: now,
            lastMoveAt: now,
            lastX: x,
            lastY: y,
            dir: 0,
            reversals: 0,
            cumDist: 0,
          };
          return { events, state: getState() };
        }

        const dx = x - hover.lastX;
        const dy = y - hover.lastY;
        const step = Math.hypot(dx, dy);
        const dt = Math.max(1, now - hover.lastMoveAt);
        const isHorizontal = Boolean(frame?.horizontal) || posture === 'lie' || posture === 'sleep';
        const axisDelta = isHorizontal ? (Math.abs(dy) >= Math.abs(dx) ? dy : dx) : dx;

        if (Math.abs(axisDelta) >= 2) {
          const dir = axisDelta > 0 ? 1 : -1;
          if (hover.dir !== 0 && dir !== hover.dir) hover.reversals += 1;
          hover.dir = dir;
        }
        hover.cumDist += step;
        hover.lastX = x;
        hover.lastY = y;
        hover.lastMoveAt = now;
        hover.zone = zone;

        const headW = Math.max(40, (frame?.halfW ?? 50) * 1.1);
        const minDist = Math.max(55, headW * 0.85);
        const dwellMs = now - hover.startAt;
        const meetsThreshold = hover.reversals >= petMinReversals && hover.cumDist >= minDist && dwellMs >= petMinDwellMs;

        // High-sensitivity hover-rub interception (never enters gentle petting)
        if (zone.sensitivity === 'high') {
          if (meetsThreshold && now - lastHighSensRubAt >= highSensRubCooldownMs) {
            lastHighSensRubAt = now;
            const { combo, comboTier } = recordCombo(zone, now);
            const evadeDir = computeEvadeDir(x, frame);
            events.push(buildEvent({
              kind: 'poke',
              phase: 'trigger',
              zone: zone.id,
              role: zone.role,
              sensitivity: zone.sensitivity,
              sensitive: true,
              combo,
              comboTier,
              asleep: isAsleep,
              woke: isAsleep,
              rubbed: true,
              evadeDir,
            }));
            hover = null;
          }
          return { events, state: getState() };
        }

        // Pettable zone: activate or continue gentle petting
        const vx = (dx / dt) * 1000;
        const intensity = clamp(Math.abs(vx) / 360, 0.15, 1);

        if (!activePet && meetsThreshold) {
          const woke = isAsleep && zone.sensitivity !== 'normal';
          const comboInfo = zone.sensitivity === 'sensitive' ? recordCombo(zone, now) : { combo: 1, comboTier: 1 };
          activePet = {
            zone,
            startAt: hover.startAt,
            lastMoveAt: now,
            lastEmitAt: now,
            durationMs: dwellMs,
            vx,
            intensity,
            ticks: 0,
            asleep: isAsleep && !woke,
          };
          events.push(buildEvent({
            kind: 'pet',
            phase: 'start',
            zone: zone.id,
            role: zone.role,
            sensitivity: zone.sensitivity,
            sensitive: zone.sensitive,
            combo: comboInfo.combo,
            comboTier: comboInfo.comboTier,
            asleep: isAsleep,
            woke,
            durationMs: dwellMs,
            evadeDir: computeEvadeDir(x, frame),
          }));
        } else if (activePet) {
          activePet.zone = zone;
          activePet.lastMoveAt = now;
          activePet.durationMs = now - activePet.startAt;
          activePet.vx = vx;
          activePet.intensity = intensity;
          if (now - activePet.lastEmitAt >= petPeriodicMs) {
            activePet.lastEmitAt = now;
            activePet.ticks += 1;
            const comboInfo = zone.sensitivity === 'sensitive'
              ? recordCombo(zone, now)
              : { combo: activePet.ticks + 1, comboTier: clamp(activePet.ticks + 1, 1, 3) };
            events.push(buildEvent({
              kind: 'pet',
              phase: 'tick',
              zone: zone.id,
              role: zone.role,
              sensitivity: zone.sensitivity,
              sensitive: zone.sensitive,
              combo: comboInfo.combo,
              comboTier: comboInfo.comboTier,
              asleep: activePet.asleep,
              woke: false,
              durationMs: activePet.durationMs,
              evadeDir: computeEvadeDir(x, frame),
            }));
          }
        }
        return { events, state: getState() };
      }

      // Pressed move path
      if (!press) return { events, state: getState() };
      const dist = Math.hypot(x - press.startX, y - press.startY);
      const dx = x - press.lastX;
      const dy = y - press.lastY;
      const dt = Math.max(1, now - press.lastAt);
      const vx = (dx / dt) * 1000;
      const vy = (dy / dt) * 1000;

      if (mode === 'pending') {
        if (!press.isAirborne && press.zone.pinchable) {
          if (dist > pinchThresholdPx) {
            mode = 'pinch';
            const pullX = clamp((x - press.startX) / pinchMaxRadiusPx, -1, 1);
            const pullY = clamp((y - press.startY) / pinchMaxRadiusPx, -1, 1);
            activePinch = { zone: press.zone.id, pullX, pullY, durationMs: now - press.startAt };
            events.push(buildEvent({
              kind: 'pinch',
              phase: 'start',
              zone: press.zone.id,
              role: press.zone.role,
              sensitivity: press.zone.sensitivity,
              sensitive: press.zone.sensitive,
              combo: 1,
              comboTier: 1,
              asleep: press.isAsleep,
              woke: press.isAsleep,
              pullX,
              pullY,
              durationMs: activePinch.durationMs,
              evadeDir: computeEvadeDir(x, press.frame),
            }));
          }
        } else if (!press.isAirborne && press.zone.sensitivity === 'high' && !press.zone.grabbable) {
          if (dist > pinchThresholdPx) {
            mode = 'guard';
            const { combo, comboTier } = recordCombo(press.zone, now);
            events.push(buildEvent({
              kind: 'poke',
              phase: 'trigger',
              zone: press.zone.id,
              role: press.zone.role,
              sensitivity: press.zone.sensitivity,
              sensitive: true,
              combo,
              comboTier,
              asleep: press.isAsleep,
              woke: press.isAsleep,
              rubbed: true,
              evadeDir: computeEvadeDir(x, press.frame),
            }));
          }
        } else if (press.isAirborne || press.zone.grabbable) {
          if (dist > grabThresholdPx) {
            mode = 'grab';
            activeGrab = {
              zone: press.zone.id,
              dx: x - press.startX,
              dy: y - press.startY,
              vx,
              vy,
              shakeAccum: 0,
              durationMs: now - press.startAt,
            };
            events.push(buildEvent({
              kind: 'grab',
              phase: 'start',
              zone: press.zone.id,
              role: press.zone.role,
              sensitivity: press.zone.sensitivity,
              sensitive: press.zone.sensitive,
              combo: 1,
              comboTier: 1,
              asleep: press.isAsleep,
              woke: press.isAsleep,
              vx,
              vy,
              durationMs: activeGrab.durationMs,
              evadeDir: computeEvadeDir(x, press.frame),
            }));
          }
        }
      } else if (mode === 'pinch') {
        const pullX = clamp((x - press.startX) / pinchMaxRadiusPx, -1, 1);
        const pullY = clamp((y - press.startY) / pinchMaxRadiusPx, -1, 1);
        activePinch = { zone: press.zone.id, pullX, pullY, durationMs: now - press.startAt };
      } else if (mode === 'grab') {
        if (Math.abs(dx) >= 12) {
          const dir = dx > 0 ? 1 : -1;
          if (press.shakeDir !== 0 && dir !== press.shakeDir) {
            press.shakeAccum += 1;
          }
          press.shakeDir = dir;
        }
        activeGrab = {
          zone: press.zone.id,
          dx: x - press.startX,
          dy: y - press.startY,
          vx,
          vy,
          shakeAccum: press.shakeAccum,
          durationMs: now - press.startAt,
        };
        if (press.shakeAccum >= shakeThreshold && now - lastShakeEmitAt >= shakeThrottleMs) {
          lastShakeEmitAt = now;
          const emittedAccum = press.shakeAccum;
          press.shakeAccum = 0;
          activeGrab.shakeAccum = 0;
          events.push(buildEvent({
            kind: 'shake',
            phase: 'trigger',
            zone: press.zone.id,
            role: press.zone.role,
            sensitivity: press.zone.sensitivity,
            sensitive: press.zone.sensitive,
            combo: 1,
            comboTier: 1,
            asleep: press.isAsleep,
            woke: press.isAsleep,
            shakeAccum: emittedAccum,
            vx,
            vy,
            durationMs: activeGrab.durationMs,
            evadeDir: press.shakeDir || 1,
          }));
        }
      }

      press.lastX = x;
      press.lastY = y;
      press.lastAt = now;
      return { events, state: getState() };
    }

    if (type === 'up' || type === 'cancel') {
      if (!press) return { events, state: getState() };
      const durationMs = Math.max(0, now - press.startAt);
      const dt = Math.max(1, now - press.lastAt);
      const vx = ((x - press.lastX) / dt) * 1000;
      const vy = ((y - press.lastY) / dt) * 1000;

      if (mode === 'pinch') {
        const pullX = activePinch?.pullX ?? 0;
        const pullY = activePinch?.pullY ?? 0;
        events.push(buildEvent({
          kind: 'pinch',
          phase: 'end',
          zone: press.zone.id,
          role: press.zone.role,
          sensitivity: press.zone.sensitivity,
          sensitive: press.zone.sensitive,
          combo: 1,
          comboTier: 1,
          asleep: press.isAsleep,
          woke: press.isAsleep,
          pullX,
          pullY,
          durationMs,
          evadeDir: computeEvadeDir(x, press.frame),
        }));
      } else if (mode === 'grab') {
        events.push(buildEvent({
          kind: 'drop',
          phase: 'end',
          zone: press.zone.id,
          role: press.zone.role,
          sensitivity: press.zone.sensitivity,
          sensitive: press.zone.sensitive,
          combo: 1,
          comboTier: 1,
          asleep: press.isAsleep,
          woke: false,
          vx,
          vy,
          durationMs,
          evadeDir: computeEvadeDir(x, press.frame),
        }));
      } else if (mode === 'pending' && type === 'up') {
        const { combo, comboTier } = recordCombo(press.zone, now);
        events.push(buildEvent({
          kind: 'poke',
          phase: 'trigger',
          zone: press.zone.id,
          role: press.zone.role,
          sensitivity: press.zone.sensitivity,
          sensitive: press.zone.sensitive,
          combo,
          comboTier,
          asleep: press.isAsleep,
          woke: press.isAsleep,
          durationMs,
          evadeDir: computeEvadeDir(x, press.frame),
        }));
      }

      mode = 'idle';
      press = null;
      activePinch = null;
      activeGrab = null;
      return { events, state: getState() };
    }

    return { events, state: getState() };
  }

  return {
    onPointer,
    tick,
    getState,
    reset,
  };
}
