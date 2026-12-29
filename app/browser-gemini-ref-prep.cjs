/**
 * Pre-upload reference image preparation and poison-anchor identification for Gemini web image generation.
 * Oversized (>1.5MB or >1536px) reference images are transparently downscaled and cached as high-quality JPEGs
 * so uploads stay fast and reliable without modifying original character or scene assets on disk.
 */
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');

const GEMINI_REF_MAX_BYTES = 1_500_000;
const GEMINI_REF_MAX_DIM = 1536;
const GEMINI_REF_JPEG_QUALITY = 88;

const BASE_ASSET_PATH_RE = /(?:^|[/\\])assets[/\\](?:characters|scenes|products)[/\\]/i;
const GENERATED_ANCHOR_RE = /(?:^|[/\\])(?:raw|versions|final)[/\\]|(?:^|[/\\])slot_\d+[^/\\]*\.(?:jpe?g|png|webp)$/i;

/**
 * Identifies self-generated continuity anchor references (e.g. `raw/slot_01.jpg`, `versions/*.jpg`)
 * that can trigger Gemini's silent visual safety fallback when re-uploaded across turns.
 */
function identifySuspectedPoisonReferences(refPaths) {
  if (!Array.isArray(refPaths) || refPaths.length === 0) return [];
  const suspects = [];
  for (const raw of refPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const p = raw.trim();
    if (BASE_ASSET_PATH_RE.test(p)) continue;
    if (GENERATED_ANCHOR_RE.test(p)) suspects.push(p);
  }
  return suspects;
}

/**
 * Downscales and JPEG-compresses oversized reference images into a content-keyed cache directory.
 * Returns original paths untouched when files are already compact or when `nativeImage` is unavailable.
 */
function prepareGeminiReferenceImages(refPaths, opts = {}) {
  const list = Array.isArray(refPaths) ? refPaths.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (list.length === 0) return { paths: [], prepared: [] };

  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : GEMINI_REF_MAX_BYTES;
  const maxDim = Number.isFinite(opts.maxDim) && opts.maxDim > 0 ? opts.maxDim : GEMINI_REF_MAX_DIM;
  const jpegQuality = Number.isFinite(opts.jpegQuality) && opts.jpegQuality >= 50 && opts.jpegQuality <= 100
    ? Math.round(opts.jpegQuality)
    : GEMINI_REF_JPEG_QUALITY;
  const cacheDir = typeof opts.cacheDir === 'string' && opts.cacheDir.trim()
    ? opts.cacheDir.trim()
    : join(tmpdir(), 'coopanion-gemini-ref-cache');

  let nativeImg = opts.nativeImage ?? null;
  if (!nativeImg) {
    try {
      nativeImg = require('electron').nativeImage;
    } catch {
      nativeImg = null;
    }
  }

  const paths = [];
  const prepared = [];

  for (const src of list) {
    let st = null;
    try {
      st = statSync(src);
    } catch {
      paths.push(src);
      prepared.push({ source: src, target: src, originalBytes: 0, preparedBytes: 0, compressed: false });
      continue;
    }

    if (!nativeImg || typeof nativeImg.createFromPath !== 'function') {
      paths.push(src);
      prepared.push({ source: src, target: src, originalBytes: st.size, preparedBytes: st.size, compressed: false });
      continue;
    }

    try {
      const cacheKey = createHash('sha256')
        .update(JSON.stringify([src, Math.trunc(st.mtimeMs), st.size, maxDim, jpegQuality]))
        .digest('hex')
        .slice(0, 24);
      const cachedPath = join(cacheDir, `${cacheKey}-${basename(src).replace(/[^a-zA-Z0-9._-]+/g, '_')}.jpg`);

      if (existsSync(cachedPath)) {
        const cachedStat = statSync(cachedPath);
        if (cachedStat.size > 0 && cachedStat.size < st.size) {
          paths.push(cachedPath);
          prepared.push({
            source: src,
            target: cachedPath,
            originalBytes: st.size,
            preparedBytes: cachedStat.size,
            compressed: true,
            cached: true,
          });
          continue;
        }
      }

      const img = nativeImg.createFromPath(src);
      if (!img || typeof img.isEmpty !== 'function' || img.isEmpty()) {
        paths.push(src);
        prepared.push({ source: src, target: src, originalBytes: st.size, preparedBytes: st.size, compressed: false });
        continue;
      }

      const size = img.getSize();
      const longSide = Math.max(size?.width || 0, size?.height || 0);
      if (st.size <= maxBytes && longSide > 0 && longSide <= maxDim) {
        paths.push(src);
        prepared.push({ source: src, target: src, originalBytes: st.size, preparedBytes: st.size, compressed: false });
        continue;
      }

      let targetImg = img;
      if (longSide > maxDim && size.width > 0 && size.height > 0) {
        const scale = maxDim / longSide;
        const nextW = Math.max(1, Math.round(size.width * scale));
        const nextH = Math.max(1, Math.round(size.height * scale));
        targetImg = img.resize({ width: nextW, height: nextH, quality: 'best' });
      }

      const jpegBuf = targetImg.toJPEG(jpegQuality);
      if (!Buffer.isBuffer(jpegBuf) || jpegBuf.length === 0 || jpegBuf.length >= st.size) {
        paths.push(src);
        prepared.push({ source: src, target: src, originalBytes: st.size, preparedBytes: st.size, compressed: false });
        continue;
      }

      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cachedPath, jpegBuf);
      paths.push(cachedPath);
      prepared.push({
        source: src,
        target: cachedPath,
        originalBytes: st.size,
        preparedBytes: jpegBuf.length,
        compressed: true,
        cached: false,
      });
    } catch {
      paths.push(src);
      prepared.push({ source: src, target: src, originalBytes: st.size, preparedBytes: st.size, compressed: false });
    }
  }

  return { paths, prepared };
}

module.exports = {
  GEMINI_REF_MAX_BYTES,
  GEMINI_REF_MAX_DIM,
  GEMINI_REF_JPEG_QUALITY,
  identifySuspectedPoisonReferences,
  prepareGeminiReferenceImages,
};
