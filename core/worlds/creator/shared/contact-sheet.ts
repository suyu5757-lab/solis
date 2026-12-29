/**
 * High-resolution numbered contact sheet generator (`contact_sheet.png`) for WeChat review packages.
 * Uses macOS native AppKit/CoreGraphics via JXA (`osascript -l JavaScript`) so zero Python/npm
 * image libraries are required.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MACOS_CONTACT_SHEET_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");

const env = $.NSProcessInfo.processInfo.environment;
const pathsJson = ObjC.unwrap(env.objectForKey("COOPANION_SHEET_IMAGES"));
const labelsJson = ObjC.unwrap(env.objectForKey("COOPANION_SHEET_LABELS"));
const outPath = ObjC.unwrap(env.objectForKey("COOPANION_SHEET_OUT"));
const cols = Math.max(1, Number(ObjC.unwrap(env.objectForKey("COOPANION_SHEET_COLS")) || "2"));
const cellW = Math.max(240, Number(ObjC.unwrap(env.objectForKey("COOPANION_SHEET_CELL_W")) || "600"));
const cellH = Math.max(320, Number(ObjC.unwrap(env.objectForKey("COOPANION_SHEET_CELL_H")) || "800"));
const pad = 24;

const paths = JSON.parse(pathsJson || "[]");
if (!paths.length || !outPath) {
  "EMPTY";
} else {
  const rows = Math.ceil(paths.length / cols);
  const totalW = pad + cols * (cellW + pad);
  const totalH = pad + rows * (cellH + pad);
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, totalW, totalH, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
  );
  const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext(ctx);

  $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.96, 0.96, 0.97, 1.0).setFill;
  $.NSRectFill($.NSMakeRect(0, 0, totalW, totalH));

  const badgeAttrs = $.NSMutableDictionary.dictionary;
  badgeAttrs.setObjectForKey($.NSFont.boldSystemFontOfSize(32), $.NSFontAttributeName);
  badgeAttrs.setObjectForKey($.NSColor.whiteColor, $.NSForegroundColorAttributeName);

  for (let i = 0; i < paths.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = pad + col * (cellW + pad);
    const y = totalH - pad - (row + 1) * cellH - row * pad;

    const img = $.NSImage.alloc.initWithContentsOfFile(paths[i]);
    if (img) {
      const sz = img.size;
      const scale = Math.min(cellW / Math.max(1, sz.width), cellH / Math.max(1, sz.height));
      const drawW = sz.width * scale;
      const drawH = sz.height * scale;
      const dx = x + (cellW - drawW) / 2;
      const dy = y + (cellH - drawH) / 2;
      img.drawInRectFromRectOperationFraction(
        $.NSMakeRect(dx, dy, drawW, drawH),
        $.NSZeroRect,
        $.NSCompositingOperationSourceOver,
        1.0
      );
    }

    const customLabels = JSON.parse(labelsJson || "[]");
    const labelText = (customLabels[i] && String(customLabels[i]).trim()) ? String(customLabels[i]).trim() : ("#" + String(i + 1));
    const badgeW = labelText.length >= 3 ? 92 : 76;
    const badgeX = x + 16;
    const badgeY = y + cellH - 64;
    $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.08, 0.11, 0.18, 0.85).setFill;
    const badgePath = $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(badgeX, badgeY, badgeW, 48), 10, 10);
    badgePath.fill;
    const label = $(labelText);
    label.drawAtPointWithAttributes($.NSMakePoint(badgeX + 14, badgeY + 6), badgeAttrs);
  }

  $.NSGraphicsContext.restoreGraphicsState;
  const pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  pngData.writeToFileAtomically(outPath, true);
  "OK:" + totalW + "x" + totalH;
}
`;

export const CONTACT_SHEET_MAX_CELLS = 16;

export interface ContactSheetPagePlan {
  pageIndex: number;
  imagePaths: string[];
  slotNumbers: number[];
  labels: string[];
}

/**
 * Plans 1 or 2 contact-sheet pages (hard-capped at 16 cells / 4x4 per sheet).
 * When `paginateStoryAnchors` is true and there are >16 images (Douyin story videos up to 26 slides),
 * page 1 contains slots 1..16 and page 2 retains slot_01 & slot_02 as anchor references + slot_17..N.
 */
export function planContactSheetPages(
  imagePaths: readonly string[],
  opts?: { paginateStoryAnchors?: boolean },
): ContactSheetPagePlan[] {
  const valid = imagePaths.filter((p) => typeof p === 'string' && p.trim().length > 0);
  if (valid.length === 0) return [];
  if (!opts?.paginateStoryAnchors || valid.length <= CONTACT_SHEET_MAX_CELLS) {
    const slice = valid.slice(0, CONTACT_SHEET_MAX_CELLS);
    return [{
      pageIndex: 1,
      imagePaths: slice,
      slotNumbers: slice.map((_, idx) => idx + 1),
      labels: slice.map((_, idx) => `#${idx + 1}`),
    }];
  }
  const pages: ContactSheetPagePlan[] = [];
  const page1Paths = valid.slice(0, CONTACT_SHEET_MAX_CELLS);
  pages.push({
    pageIndex: 1,
    imagePaths: page1Paths,
    slotNumbers: page1Paths.map((_, idx) => idx + 1),
    labels: page1Paths.map((_, idx) => `#${idx + 1}`),
  });
  const overflowPerPage = CONTACT_SHEET_MAX_CELLS - 2;
  for (let offset = CONTACT_SHEET_MAX_CELLS; offset < valid.length; offset += overflowPerPage) {
    const chunk = valid.slice(offset, offset + overflowPerPage);
    const pagePaths = [valid[0]!, valid[1]!, ...chunk];
    const pageSlots = [1, 2, ...chunk.map((_, idx) => offset + 1 + idx)];
    pages.push({
      pageIndex: pages.length + 1,
      imagePaths: pagePaths,
      slotNumbers: pageSlots,
      labels: pageSlots.map((n) => `#${n}`),
    });
  }
  return pages;
}

export interface ContactSheetResult {
  ok: boolean;
  outputPath: string;
  imageCount: number;
  bytes?: number;
  dimensions?: string;
  error?: string;
}

/**
 * Composes 1..16 generated images into a single numbered `contact_sheet.png` for WeChat review.
 * Hard-capped at 16 cells (4x4). Dynamic grid: <=2 -> n cols, 3..4 -> 2 cols, 5..9 -> 3 cols, 10..16 -> 4 cols.
 */
export async function buildContactSheet(opts: {
  imagePaths: readonly string[];
  outputPath: string;
  labels?: readonly string[];
  columns?: number;
  cellWidth?: number;
  cellHeight?: number;
}): Promise<ContactSheetResult> {
  const validPairs: Array<{ path: string; label?: string }> = [];
  for (let i = 0; i < opts.imagePaths.length && validPairs.length < CONTACT_SHEET_MAX_CELLS; i++) {
    const p = opts.imagePaths[i];
    if (typeof p === 'string' && p.trim() && existsSync(p)) {
      validPairs.push({ path: p, label: opts.labels?.[i] });
    }
  }
  const validPaths = validPairs.map((pair) => pair.path);
  const validLabels = validPairs.map((pair, idx) => pair.label || `#${idx + 1}`);
  if (!validPaths.length) {
    return { ok: false, outputPath: opts.outputPath, imageCount: 0, error: 'no valid input images' };
  }
  if (process.platform !== 'darwin') {
    return { ok: false, outputPath: opts.outputPath, imageCount: validPaths.length, error: 'contact sheet requires macOS AppKit' };
  }
  mkdirSync(dirname(opts.outputPath), { recursive: true });
  const cols = opts.columns ?? (
    validPaths.length <= 2 ? validPaths.length
      : validPaths.length <= 4 ? 2
        : validPaths.length <= 9 ? 3
          : 4
  );
  const cellW = opts.cellWidth ?? (validPaths.length > 9 ? 480 : 600);
  const cellH = opts.cellHeight ?? (validPaths.length > 9 ? 640 : 800);

  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MACOS_CONTACT_SHEET_JXA], {
      timeout: 20_000,
      env: {
        ...process.env,
        COOPANION_SHEET_IMAGES: JSON.stringify(validPaths),
        COOPANION_SHEET_LABELS: JSON.stringify(validLabels),
        COOPANION_SHEET_OUT: opts.outputPath,
        COOPANION_SHEET_COLS: String(cols),
        COOPANION_SHEET_CELL_W: String(cellW),
        COOPANION_SHEET_CELL_H: String(cellH),
      },
    });
    const out = stdout.trim();
    if (!existsSync(opts.outputPath)) {
      return { ok: false, outputPath: opts.outputPath, imageCount: validPaths.length, error: `contact sheet not written (${out})` };
    }
    const bytes = statSync(opts.outputPath).size;
    return {
      ok: bytes > 0,
      outputPath: opts.outputPath,
      imageCount: validPaths.length,
      bytes,
      dimensions: out.startsWith('OK:') ? out.slice(3) : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      outputPath: opts.outputPath,
      imageCount: validPaths.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
