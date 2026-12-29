/**
 * Headless local image upscaler powered by installed macOS Upscayl NCNN CLI (`upscayl-bin`).
 *
 * Design & Safety Guarantees (Phase C0-v2 / 3B):
 * - Direct invocation of `/Applications/Upscayl.app/Contents/Resources/bin/upscayl-bin`
 *   with Apple Silicon MoltenVK GPU acceleration (zero GUI window, zero external downloads).
 * - Automatic model selection by image content type across Upscayl's 7 built-in NCNN models:
 *     - `mixed_25d` (default 2.5D mixed-reality): `ultramix-balanced-4x`
 *     - `photoreal` (pure realistic photography): `high-fidelity-4x`
 *     - `anime_2d`  (pure 2D anime / Xi sheets):  `digital-art-4x`
 *     - `product`   (gear / bean bag white-bg):   `remacri-4x`
 * - Hard scale cap: `scale` strictly in `{2, 3, 4}` (NEVER > 4x), with metadata guard preventing
 *   accidental chained multi-pass upscaling.
 * - Long-edge cap using `-r ${targetW}x${targetH}` computed from exact source aspect ratio
 *   (NEVER `-w`, which miscalculates portrait images' long edge).
 * - Built-in serialization lock (prevents concurrent GPU/MoltenVK contention), 60s per-image timeout,
 *   and graceful degradation if `Upscayl.app` is unavailable.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_UPSCAYL_BIN = '/Applications/Upscayl.app/Contents/Resources/bin/upscayl-bin';
export const DEFAULT_UPSCAYL_MODELS_DIR = '/Applications/Upscayl.app/Contents/Resources/models';
export const UPSCAYL_MAX_SCALE = 4;
export const UPSCAYL_SKIP_MIN_LONG_EDGE = 2048;
export const UPSCAYL_SOCIAL_MAX_LONG_EDGE = 2880;
export const UPSCAYL_MASTER_MAX_LONG_EDGE = 3840;
export const UPSCAYL_DEFAULT_TIMEOUT_MS = 60_000;

export type UpscaleImageKind = 'mixed_25d' | 'photoreal' | 'anime_2d' | 'product';
export type UpscaleProfile = 'social' | 'master';

export const UPSCAYL_MODEL_BY_KIND: Record<UpscaleImageKind, string> = {
  mixed_25d: 'ultramix-balanced-4x',
  photoreal: 'high-fidelity-4x',
  anime_2d: 'digital-art-4x',
  product: 'remacri-4x',
};

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface UpscalePlan {
  shouldUpscale: boolean;
  skipReason?: string;
  srcWidth: number;
  srcHeight: number;
  scale: 2 | 3 | 4;
  targetWidth: number;
  targetHeight: number;
  maxLongEdge: number;
  model: string;
  /** Exact `-r WxH` resize argument when capped, or undefined if exact `scale` fits within cap. */
  resizeArg?: string;
}

export interface UpscaleImageOptions {
  inputPath: string;
  outputPath: string;
  imageKind?: UpscaleImageKind;
  profile?: UpscaleProfile;
  requestedScale?: number;
  maxLongEdge?: number;
  forceUpscale?: boolean;
  /** Prevents accidental multi-pass upscaling when caller marks input already upscaled. */
  alreadyUpscaled?: boolean;
  binPath?: string;
  modelsDir?: string;
  customModelsDir?: string;
  timeoutMs?: number;
  /** Optional runner override for deterministic unit tests. */
  execRunner?: (bin: string, args: string[], timeoutMs: number) => Promise<void>;
}

export interface UpscaleImageResult {
  ok: boolean;
  skipped: boolean;
  degraded?: boolean;
  inputPath: string;
  outputPath: string;
  plan?: UpscalePlan;
  reason?: string;
}

/** Reads PNG / JPEG / WebP pixel dimensions from local file header bytes. */
export function readImageDimensions(filePath: string): ImageDimensions | null {
  try {
    if (!existsSync(filePath)) return null;
    const bytes = readFileSync(filePath);
    // PNG
    if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    // JPEG
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) break;
        const marker = bytes[offset + 1]!;
        offset += 2;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (marker === 0xd9 || marker === 0xda) break;
        const len = bytes.readUInt16BE(offset);
        if (len < 2 || offset + len > bytes.length) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
        }
        offset += len;
      }
    }
    // WebP
    if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = bytes.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        return { width, height };
      }
      if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && bytes[20] === 0x2f) {
        const bits = bytes.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Pure planner computing the exact scale (`<= 4`), model, and `-r WxH` long-edge cap
 * while preserving the true source aspect ratio for both landscape and portrait images.
 */
export function computeUpscalePlan(params: {
  srcWidth: number;
  srcHeight: number;
  imageKind?: UpscaleImageKind;
  profile?: UpscaleProfile;
  requestedScale?: number;
  maxLongEdge?: number;
  forceUpscale?: boolean;
  alreadyUpscaled?: boolean;
  customModelOverride?: string;
}): UpscalePlan {
  const srcWidth = Math.max(1, Math.round(params.srcWidth));
  const srcHeight = Math.max(1, Math.round(params.srcHeight));
  const longEdge = Math.max(srcWidth, srcHeight);
  const kind: UpscaleImageKind = params.imageKind ?? 'mixed_25d';
  const profile: UpscaleProfile = params.profile ?? 'social';
  const maxLongEdge = Math.max(
    512,
    Math.round(params.maxLongEdge ?? (profile === 'master' ? UPSCAYL_MASTER_MAX_LONG_EDGE : UPSCAYL_SOCIAL_MAX_LONG_EDGE)),
  );
  const model = params.customModelOverride?.trim() || UPSCAYL_MODEL_BY_KIND[kind];

  if (params.alreadyUpscaled) {
    return {
      shouldUpscale: false,
      skipReason: 'already_upscaled_guard',
      srcWidth,
      srcHeight,
      scale: 2,
      targetWidth: srcWidth,
      targetHeight: srcHeight,
      maxLongEdge,
      model,
    };
  }

  if (!params.forceUpscale && longEdge >= UPSCAYL_SKIP_MIN_LONG_EDGE) {
    return {
      shouldUpscale: false,
      skipReason: `source_long_edge_already_hd (${longEdge} >= ${UPSCAYL_SKIP_MIN_LONG_EDGE})`,
      srcWidth,
      srcHeight,
      scale: 2,
      targetWidth: srcWidth,
      targetHeight: srcHeight,
      maxLongEdge,
      model,
    };
  }

  // Auto scale selection strictly capped at <= 4x
  let rawScale: number;
  if (typeof params.requestedScale === 'number' && Number.isFinite(params.requestedScale)) {
    rawScale = Math.round(params.requestedScale);
  } else if (longEdge >= 1024) {
    rawScale = 2;
  } else if (longEdge >= 640) {
    rawScale = 3;
  } else {
    rawScale = 4;
  }
  const clamped = Math.max(2, Math.min(UPSCAYL_MAX_SCALE, rawScale)) as 2 | 3 | 4;

  let targetWidth = srcWidth * clamped;
  let targetHeight = srcHeight * clamped;
  let resizeArg: string | undefined;

  const projectedLong = Math.max(targetWidth, targetHeight);
  if (projectedLong > maxLongEdge) {
    const ratio = maxLongEdge / projectedLong;
    targetWidth = Math.max(1, Math.round(targetWidth * ratio));
    targetHeight = Math.max(1, Math.round(targetHeight * ratio));
    resizeArg = `${targetWidth}x${targetHeight}`;
  }

  return {
    shouldUpscale: true,
    srcWidth,
    srcHeight,
    scale: clamped,
    targetWidth,
    targetHeight,
    maxLongEdge,
    model,
    ...(resizeArg ? { resizeArg } : {}),
  };
}

/** Builds exact CLI arguments for `upscayl-bin` (never uses `-w`, always uses `-r WxH` when capped). */
export function buildUpscaylArgs(params: {
  inputPath: string;
  outputPath: string;
  modelsDir: string;
  plan: UpscalePlan;
}): string[] {
  const fmt = extname(params.outputPath).toLowerCase() === '.jpg' || extname(params.outputPath).toLowerCase() === '.jpeg'
    ? 'jpg'
    : extname(params.outputPath).toLowerCase() === '.webp'
      ? 'webp'
      : 'png';
  const args = [
    '-i', params.inputPath,
    '-o', params.outputPath,
    '-m', params.modelsDir,
    '-n', params.plan.model,
    '-s', String(params.plan.scale),
    '-f', fmt,
  ];
  if (params.plan.resizeArg) {
    args.push('-r', params.plan.resizeArg);
  }
  return args;
}

// Process-wide serialization queue so concurrent calls never fight over MoltenVK GPU.
let upscaleQueue: Promise<unknown> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = upscaleQueue.then(fn, fn);
  upscaleQueue = next.then(() => undefined, () => undefined);
  return next;
}

export async function upscaleImageWithUpscayl(opts: UpscaleImageOptions): Promise<UpscaleImageResult> {
  const inputPath = resolve(opts.inputPath);
  const outputPath = resolve(opts.outputPath);
  if (!existsSync(inputPath)) {
    return { ok: false, skipped: false, inputPath, outputPath, reason: `input image not found: ${inputPath}` };
  }

  const dims = readImageDimensions(inputPath);
  if (!dims) {
    return { ok: false, skipped: false, inputPath, outputPath, reason: `could not read image dimensions: ${inputPath}` };
  }

  const binPath = opts.binPath ?? DEFAULT_UPSCAYL_BIN;
  let modelsDir = opts.modelsDir ?? DEFAULT_UPSCAYL_MODELS_DIR;
  let customModelOverride: string | undefined;
  if (opts.imageKind === 'anime_2d' && opts.customModelsDir && existsSync(resolve(opts.customModelsDir, 'realesrgan-x4plus-anime.bin'))) {
    modelsDir = opts.customModelsDir;
    customModelOverride = 'realesrgan-x4plus-anime';
  }

  const plan = computeUpscalePlan({
    srcWidth: dims.width,
    srcHeight: dims.height,
    imageKind: opts.imageKind,
    profile: opts.profile,
    requestedScale: opts.requestedScale,
    maxLongEdge: opts.maxLongEdge,
    forceUpscale: opts.forceUpscale,
    alreadyUpscaled: opts.alreadyUpscaled,
    customModelOverride,
  });

  mkdirSync(dirname(outputPath), { recursive: true });

  if (!plan.shouldUpscale) {
    if (inputPath !== outputPath) copyFileSync(inputPath, outputPath);
    return {
      ok: true,
      skipped: true,
      inputPath,
      outputPath,
      plan,
      reason: plan.skipReason,
    };
  }

  if (!opts.execRunner && (!existsSync(binPath) || !existsSync(modelsDir))) {
    if (inputPath !== outputPath) copyFileSync(inputPath, outputPath);
    return {
      ok: true,
      skipped: true,
      degraded: true,
      inputPath,
      outputPath,
      plan,
      reason: `Upscayl CLI or models directory unavailable (${binPath}); gracefully degraded by copying original image.`,
    };
  }

  const args = buildUpscaylArgs({ inputPath, outputPath, modelsDir, plan });
  const timeoutMs = Math.max(5_000, Math.min(180_000, opts.timeoutMs ?? UPSCAYL_DEFAULT_TIMEOUT_MS));

  return runSerialized(async () => {
    try {
      if (opts.execRunner) {
        await opts.execRunner(binPath, args, timeoutMs);
      } else {
        await execFileAsync(binPath, args, { timeout: timeoutMs });
      }
      if (!existsSync(outputPath) || statSync(outputPath).size < 64) {
        return { ok: false, skipped: false, inputPath, outputPath, plan, reason: 'upscayl-bin produced empty or missing output file' };
      }
      return { ok: true, skipped: false, inputPath, outputPath, plan };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const stderr = typeof (error as { stderr?: unknown })?.stderr === 'string' ? (error as { stderr: string }).stderr : '';
      const stdout = typeof (error as { stdout?: unknown })?.stdout === 'string' ? (error as { stdout: string }).stdout : '';
      const combined = `${msg}\n${stdout}\n${stderr}`;
      if (/VK_ERROR_INCOMPATIBLE_DRIVER|Invalid GPU Device|MoltenVK requires Metal/i.test(combined)) {
        if (inputPath !== outputPath) copyFileSync(inputPath, outputPath);
        return {
          ok: true,
          skipped: true,
          degraded: true,
          inputPath,
          outputPath,
          plan,
          reason: 'Upscayl Metal/MoltenVK GPU is unavailable in the current restricted/sandbox environment; gracefully degraded by copying original image.',
        };
      }
      return { ok: false, skipped: false, inputPath, outputPath, plan, reason: `upscayl-bin failed: ${msg}` };
    }
  });
}
