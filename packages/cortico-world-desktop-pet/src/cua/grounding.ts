/**
 * Agent-S inspired lightweight A11y Grounding Layer for macOS Desktop CUA (P2-2):
 * Decouples high-level LLM planning from low-level pixel hunting by:
 *   1. Filtering zero-size / unlabeled container noise from raw AX trees
 *   2. Computing screenshot-relative click centers `(cx, cy)` directly from AX frames
 *   3. Ranking interactive controls (pressable > editable > readable) and query matches
 *   4. Tracking compact snapshot diffs so repeated checks avoid full-screen screenshot bloat
 */
import type { DriverCapture, DriverElement } from './driver.ts';

export interface GroundedWindowGeometry {
  bounds: DriverCapture['bounds'];
  width: number;
  height: number;
}

export interface GroundedElement {
  element: DriverElement;
  kind: 'press' | 'edit' | 'observe';
  score: number;
  center: { x: number; y: number } | null;
}

export interface GroundedAccessibilityResult {
  pressableCount: number;
  editableCount: number;
  lines: string[];
  tokenSet: Set<string>;
  diffSummary: string | null;
}

const EDITABLE_ROLE_RE = /textfield|textarea|combobox|searchfield|textview|editor/i;
const INTERACTIVE_ROLE_RE = /button|menuitem|checkbox|radiobutton|tab|link|popupbutton|slider|switch|toolbarbutton/i;

function computeShotCenter(
  frame: DriverElement['frame'] | undefined,
  geom: GroundedWindowGeometry,
): { x: number; y: number } | null {
  if (!frame || !geom.bounds || geom.bounds.width <= 0 || geom.bounds.height <= 0) return null;
  if (frame.width <= 0 || frame.height <= 0) return null;
  const relX = frame.x + frame.width / 2 - geom.bounds.x;
  const relY = frame.y + frame.height / 2 - geom.bounds.y;
  const scaleX = geom.width > 0 ? geom.width / geom.bounds.width : 1;
  const scaleY = geom.height > 0 ? geom.height / geom.bounds.height : 1;
  const cx = Math.round(relX * scaleX);
  const cy = Math.round(relY * scaleY);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  if (geom.width > 0 && (cx < 0 || cx >= geom.width)) return null;
  if (geom.height > 0 && (cy < 0 || cy >= geom.height)) return null;
  return { x: cx, y: cy };
}

function classifyKind(el: DriverElement): 'press' | 'edit' | 'observe' {
  if (el.actions.some((a) => a.toLowerCase() === 'press')) return 'press';
  if (EDITABLE_ROLE_RE.test(el.role || '')) return 'edit';
  return 'observe';
}

function isLowSignalNoise(el: DriverElement, kind: 'press' | 'edit' | 'observe'): boolean {
  if (kind !== 'observe') return false;
  const hasLabel = Boolean(el.label && el.label.trim());
  const hasActions = el.actions.length > 0;
  const isInteractiveRole = INTERACTIVE_ROLE_RE.test(el.role || '');
  if (!hasLabel && !hasActions && !isInteractiveRole) return true;
  if (el.frame && (el.frame.width < 2 || el.frame.height < 2) && !hasLabel) return true;
  return false;
}

export function buildGroundedAccessibilityView(
  elements: readonly DriverElement[],
  snapshotId: string,
  geom: GroundedWindowGeometry,
  opts: {
    query?: string;
    limit?: number;
    prevTokens?: ReadonlySet<string> | null;
  } = {},
): GroundedAccessibilityResult {
  const limit = Math.max(10, Math.min(200, opts.limit ?? 100));
  const needle = (opts.query ?? '').trim().toLowerCase();
  const valid = elements.filter((el) => el.token.startsWith(`${snapshotId}:`));

  const grounded: GroundedElement[] = [];
  const seenKeys = new Set<string>();
  let pressableCount = 0;
  let editableCount = 0;

  for (const el of valid) {
    const kind = classifyKind(el);
    if (isLowSignalNoise(el, kind)) continue;
    const center = computeShotCenter(el.frame, geom);
    // Deduplicate identical role+label+center clones produced by nested AX wrappers
    const dedupeKey = `${kind}|${el.role}|${(el.label || '').trim().slice(0, 60)}|${center ? `${Math.round(center.x / 4)},${Math.round(center.y / 4)}` : el.token}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    if (kind === 'press') pressableCount += 1;
    else if (kind === 'edit') editableCount += 1;

    let score = kind === 'press' ? 30 : kind === 'edit' ? 25 : 10;
    const label = (el.label || '').trim();
    if (label) score += 8;
    if (center) score += 4;
    if (needle) {
      const hay = `${el.role || ''} ${label}`.toLowerCase();
      if (hay === needle) score += 40;
      else if (hay.includes(needle)) score += 20;
    }
    grounded.push({ element: el, kind, score, center });
  }

  grounded.sort((a, b) => b.score - a.score);

  const lines: string[] = [];
  const tokenSet = new Set<string>();
  for (const item of grounded) {
    const sig = JSON.stringify([
      item.kind, item.element.role, (item.element.label || '').trim(), item.element.value,
      [...item.element.actions].sort(), item.element.frame, geom.bounds, geom.width, geom.height,
    ]);
    tokenSet.add(sig);
  }

  let diffSummary: string | null = null;
  if (opts.prevTokens && opts.prevTokens.size > 0) {
    let added = 0;
    let removed = 0;
    for (const sig of tokenSet) if (!opts.prevTokens.has(sig)) added += 1;
    for (const sig of opts.prevTokens) if (!tokenSet.has(sig)) removed += 1;
    diffSummary = added === 0 && removed === 0
      ? 'AX diff: unchanged controls and geometry vs previous snapshot'
      : `AX diff: +${added}/-${removed} controls vs previous snapshot`;
  }

  for (const item of grounded.slice(0, limit)) {
    const { element, kind, center } = item;
    const label = element.label ? ` "${element.label.slice(0, kind === 'press' ? 140 : 110)}"` : '';
    const coord = center ? ` @(${center.x},${center.y})` : '';
    if (kind === 'press') {
      lines.push(`- [press] ${element.token} ${element.role || 'element'}${label}${coord}`);
    } else if (kind === 'edit') {
      lines.push(`- [edit] ${element.token} ${element.role || 'textbox'}${label}${coord}`);
    } else {
      const actions = element.actions.length ? ` actions=[${element.actions.join(',')}]` : '';
      lines.push(`- [observe] ${element.token} ${element.role || 'element'}${label}${coord}${actions}`);
    }
  }
  if (grounded.length > limit) {
    lines.push(`… ${grounded.length - limit} more grounded controls`);
  }

  return {
    pressableCount,
    editableCount,
    lines,
    tokenSet,
    diffSummary,
  };
}
