const { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } = require('node:fs');
const { basename, join } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MIME_FORMATS = new Map([
  ['image/png', { format: 'png', extension: 'png' }],
  ['image/jpeg', { format: 'jpeg', extension: 'jpg' }],
  ['image/webp', { format: 'webp', extension: 'webp' }],
]);

function isChatGPTPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['chatgpt.com', 'chat.openai.com'].includes(url.hostname.toLowerCase());
  } catch { return false; }
}

function isChatGPTImageDownloadUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'blob:') return isChatGPTPageUrl(url.origin);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'chatgpt.com' || host === 'chat.openai.com' || host === 'oaiusercontent.com' || host.endsWith('.oaiusercontent.com'));
  } catch { return false; }
}

function isGeminiPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'gemini.google.com';
  } catch { return false; }
}

function isGeminiImageDownloadUrl(value) {
  try {
    if (typeof value === 'string' && /^data:image\/(?:png|jpeg|webp);base64,/i.test(value)) return true;
    const url = new URL(value);
    if (url.protocol === 'blob:') return !url.origin || url.origin === 'null' || isGeminiPageUrl(url.origin);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (
      host === 'gemini.google.com'
      || host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com')
      || host === 'ggpht.com' || host.endsWith('.ggpht.com')
      || host === 'googleapis.com' || host.endsWith('.googleapis.com')
      || host === 'gstatic.com' || host.endsWith('.gstatic.com')
      || host === 'google.com' || host.endsWith('.google.com')
      || host === 'gvt1.com' || host.endsWith('.gvt1.com')
    );
  } catch { return false; }
}

function sanitizeSegment(value, fallback) {
  const clean = String(value || '').trim().replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return clean || fallback;
}

function imageFormat(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function fileSha256(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function generatedImagePath(mediaDir, mime, opts = {}) {
  const kind = MIME_FORMATS.get(String(mime).toLowerCase().split(';')[0].trim());
  if (!kind) throw new Error('Web image download must be PNG, JPEG or WebP');
  const provider = opts.provider === 'gemini' ? 'gemini' : 'chatgpt';
  const taskSlug = opts.taskSlug ? sanitizeSegment(opts.taskSlug, '') : '';
  const folder = taskSlug ? join(mediaDir, 'tasks', taskSlug, opts.final ? 'final' : 'versions') : mediaDir;
  mkdirSync(folder, { recursive: true });
  const root = realpathSync(folder);
  const relPrefix = taskSlug ? `tasks/${taskSlug}/${opts.final ? 'final' : 'versions'}/` : '';
  const normalizedMime = `image/${kind.format === 'jpeg' ? 'jpeg' : kind.format}`;
  const contentDigest = typeof opts.contentDigest === 'string' && /^[a-f0-9]{64}$/i.test(opts.contentDigest)
    ? opts.contentDigest.toLowerCase()
    : '';
  const expectedBytes = Number.isFinite(opts.expectedBytes) && opts.expectedBytes > 0 ? Number(opts.expectedBytes) : 0;

  if (contentDigest) {
    if (opts.versionName) {
      const stem = sanitizeSegment(opts.versionName.replace(/\.(png|jpe?g|webp)$/i, ''), '');
      if (stem) {
        const direct = join(root, `${stem}.${kind.extension}`);
        if (existsSync(direct)) {
          try {
            const st = statSync(direct);
            if (st.isFile() && (!expectedBytes || st.size === expectedBytes) && fileSha256(direct) === contentDigest) {
              return { file: direct, name: `${relPrefix}${basename(direct)}`, mime: normalizedMime, reusedExisting: true };
            }
          } catch { /* fall through */ }
        }
      }
    }
    if (taskSlug) {
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.startsWith('.')) continue;
          if (!/\.(?:png|jpe?g|webp)$/i.test(entry.name)) continue;
          const candidate = join(root, entry.name);
          const st = statSync(candidate);
          if (expectedBytes && st.size !== expectedBytes) continue;
          if (fileSha256(candidate) === contentDigest) {
            return { file: candidate, name: `${relPrefix}${entry.name}`, mime: normalizedMime, reusedExisting: true };
          }
        }
      } catch { /* fall through */ }
    }
  }

  if (opts.versionName) {
    const stem = sanitizeSegment(opts.versionName.replace(/\.(png|jpe?g|webp)$/i, ''), `${provider}-${Date.now()}`);
    let candidate = join(root, `${stem}.${kind.extension}`);
    if (existsSync(candidate)) candidate = join(root, `${stem}-${Date.now()}.${kind.extension}`);
    return {
      file: candidate,
      name: `${relPrefix}${basename(candidate)}`,
      mime: normalizedMime,
      reusedExisting: false,
    };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = join(root, `${provider}-image-${Date.now()}-${randomUUID()}.${kind.extension}`);
    if (!existsSync(file)) {
      return {
        file,
        name: `${relPrefix}${basename(file)}`,
        mime: normalizedMime,
        reusedExisting: false,
      };
    }
  }
  throw new Error('could not allocate a new media filename');
}

function imageDimensions(bytes) {
  const fmt = imageFormat(bytes);
  if (fmt === 'png' && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (fmt === 'jpeg') {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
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
  if (fmt === 'webp' && bytes.length >= 30) {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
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
  return null;
}

function verifyGeneratedImage(file, mime, opts = {}) {
  const expected = MIME_FORMATS.get(String(mime).toLowerCase().split(';')[0].trim());
  if (!expected) throw new Error('Web image download has an unsupported MIME type');
  const info = statSync(file);
  if (!info.isFile() || info.size <= 0 || info.size > MAX_IMAGE_BYTES) throw new Error('Web image download is empty or larger than 40 MB');
  const fd = openSync(file, 'r');
  const header = Buffer.alloc(Math.min(info.size, 64 * 1024));
  const digest = createHash('sha256');
  const chunk = Buffer.alloc(64 * 1024);
  let dims = null;
  try {
    const headerBytes = readSync(fd, header, 0, header.length, 0);
    if (imageFormat(header.subarray(0, headerBytes)) !== expected.format) throw new Error('downloaded file contents do not match the image type');
    dims = imageDimensions(header.subarray(0, headerBytes));
    for (let offset = 0; offset < info.size;) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, info.size - offset), offset);
      if (read <= 0) throw new Error('downloaded image changed while it was being checked');
      digest.update(chunk.subarray(0, read));
      offset += read;
    }
  } finally { closeSync(fd); }
  const minWidth = Number.isFinite(opts.minWidth) && opts.minWidth > 0 ? opts.minWidth : 0;
  const minHeight = Number.isFinite(opts.minHeight) && opts.minHeight > 0 ? opts.minHeight : 0;
  if (dims && (dims.width < minWidth || dims.height < minHeight)) {
    throw new Error(`downloaded image resolution ${dims.width}x${dims.height} is below minimum ${minWidth}x${minHeight}`);
  }
  return {
    bytes: info.size,
    format: expected.format,
    digest: digest.digest('hex'),
    ...(dims ? { width: dims.width, height: dims.height } : {}),
  };
}

function upgradeGeminiFullSizeUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return value;
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    if (host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com') || host === 'ggpht.com' || host.endsWith('.ggpht.com')) {
      const nextPath = u.pathname.replace(/=[a-zA-Z0-9_-]+$/, '') + '=s0';
      u.pathname = nextPath;
      return u.toString();
    }
  } catch { /* ignore */ }
  return value;
}

module.exports = {
  MAX_IMAGE_BYTES,
  generatedImagePath,
  imageDimensions,
  imageFormat,
  isChatGPTImageDownloadUrl,
  isChatGPTPageUrl,
  isGeminiImageDownloadUrl,
  isGeminiPageUrl,
  sanitizeSegment,
  upgradeGeminiFullSizeUrl,
  verifyGeneratedImage,
};
