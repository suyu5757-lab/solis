#!/usr/bin/env node
/**
 * Pack Xi (xi-jellyfish) loose pose PNG frames into WebP Spritesheet Atlases (<= 4096x4096 each)
 * and update `figure.json` with `file` + `frame: { x, y, w, h }` metadata.
 *
 * Each pose group shares 1 (or 2 for 28-48 frame groups) WebP BaseTexture, cutting disk size from
 * ~121 MB to < 25 MB and reducing per-action GPU uploads from 16-48 textures down to 1-2.
 *
 * Usage:
 *   node packages/cortico-world-desktop-pet/scripts/pack-pose-atlases.mjs \
 *     --figure-dir "$HOME/Library/Application Support/Coopanion/home/companion/data/figures/xi-jellyfish" \
 *     --sharp-path /tmp/webp-tools/node_modules/sharp \
 *     --quality 86 \
 *     --clean-loose-pngs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const args = {
    figureDir: '',
    sharpPath: 'sharp',
    quality: 86,
    alphaQuality: 96,
    maxAtlasDim: 4096,
    cleanLoosePngs: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--figure-dir') args.figureDir = argv[++i];
    else if (a === '--sharp-path') args.sharpPath = argv[++i];
    else if (a === '--quality') args.quality = Number(argv[++i]);
    else if (a === '--alpha-quality') args.alphaQuality = Number(argv[++i]);
    else if (a === '--max-atlas-dim') args.maxAtlasDim = Number(argv[++i]);
    else if (a === '--clean-loose-pngs') args.cleanLoosePngs = true;
  }
  if (!args.figureDir) throw new Error('Missing required --figure-dir');
  return args;
}

function poseGroupOf(id) {
  const m = /^(walk|run|sit|lie|sleep|climb|point|wave|stretch|yawn|jelly|dizzy_fall|tidy_hair|cheer|think|phone_stand|phone_sit)(?:_(\d+))?$/.exec(id);
  if (m) return { group: m[1], index: m[2] ? Number(m[2]) : 0 };
  if (id === 'mini_jelly') return { group: '__standalone__', index: 0 };
  return { group: 'singles', index: 0 };
}

async function packGroup(sharp, groupName, items, figureDir, atlasesDir, opts) {
  // Partition items into chunks that fit within maxAtlasDim x maxAtlasDim
  // All items in a cycle group share identical frame dimensions; singles may mix 640x854 & 854x640 (pad cell to maxW x maxH)
  const cellW = Math.max(...items.map((it) => it.w));
  const cellH = Math.max(...items.map((it) => it.h));
  const maxCols = Math.max(1, Math.floor(opts.maxAtlasDim / cellW));
  const maxRows = Math.max(1, Math.floor(opts.maxAtlasDim / cellH));
  const perSheet = maxCols * maxRows;

  const outputs = [];
  for (let start = 0, sheetIdx = 0; start < items.length; start += perSheet, sheetIdx++) {
    const chunk = items.slice(start, start + perSheet);
    const cols = Math.min(maxCols, chunk.length);
    const rows = Math.ceil(chunk.length / cols);
    const sheetW = cols * cellW;
    const sheetH = rows * cellH;

    const composites = [];
    const framesMeta = {};
    const poseUpdates = [];
    const relWebp = `poses/atlases/${groupName}_${sheetIdx}.webp`;
    const absWebp = path.join(atlasesDir, `${groupName}_${sheetIdx}.webp`);
    const absJson = path.join(atlasesDir, `${groupName}_${sheetIdx}.json`);

    for (let idx = 0; idx < chunk.length; idx++) {
      const it = chunk[idx];
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = col * cellW;
      const y = row * cellH;
      composites.push({ input: it.absPath, left: x, top: y });
      const frameRect = { x, y, w: it.w, h: it.h };
      framesMeta[it.id] = {
        frame: frameRect,
        rotated: false,
        trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: it.w, h: it.h },
        sourceSize: { w: it.w, h: it.h },
      };
      poseUpdates.push({ id: it.id, file: relWebp, frame: frameRect });
    }

    await sharp({
      create: {
        width: sheetW,
        height: sheetH,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite(composites)
      .webp({
        quality: opts.quality,
        alphaQuality: opts.alphaQuality,
        effort: 5,
        smartSubsample: true,
      })
      .toFile(absWebp);

    const sheetJson = {
      frames: framesMeta,
      meta: {
        app: 'coopanion-pack-pose-atlases',
        version: '1.0',
        image: `${groupName}_${sheetIdx}.webp`,
        format: 'RGBA8888',
        size: { w: sheetW, h: sheetH },
        scale: '1',
      },
    };
    fs.writeFileSync(absJson, JSON.stringify(sheetJson, null, 2) + '\n', 'utf8');
    const bytes = fs.statSync(absWebp).size;
    outputs.push({ relWebp, sheetW, sheetH, frames: chunk.length, bytes, poseUpdates });
  }
  return outputs;
}

async function main() {
  const opts = parseArgs(process.argv);
  const sharp = require(opts.sharpPath);
  const figPath = path.join(opts.figureDir, 'figure.json');
  const posesDir = path.join(opts.figureDir, 'poses');
  const atlasesDir = path.join(posesDir, 'atlases');

  const manifest = JSON.parse(fs.readFileSync(figPath, 'utf8'));
  const poses = manifest.avatar?.poses;
  if (!poses || typeof poses !== 'object') throw new Error('figure.json missing avatar.poses');

  // Auto-sync any extra think_21..think_36 frames present on disk
  const thinkTemplate = poses.think_1 ?? { topRatio: 0.0375, bottomRatio: 0.9789, halfWidthRatio: 0.33, scale: 1.0, offsetY: 0 };
  for (const fname of fs.readdirSync(posesDir)) {
    const m = /^think_(\d+)\.png$/.exec(fname);
    if (m) {
      const id = `think_${m[1]}`;
      if (!poses[id]) {
        poses[id] = {
          topRatio: thinkTemplate.topRatio,
          bottomRatio: thinkTemplate.bottomRatio,
          halfWidthRatio: thinkTemplate.halfWidthRatio,
          scale: thinkTemplate.scale,
          offsetY: thinkTemplate.offsetY,
          file: `poses/${fname}`,
        };
      }
    }
  }

  // Backup figure.json before modifying
  const backupPath = path.join(opts.figureDir, 'figure.json.pre-phase4.bak');
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(figPath, backupPath);
  }

  fs.mkdirSync(atlasesDir, { recursive: true });

  // Group all pose entries
  const groups = new Map();
  const loosePngsToClean = new Set();
  for (const [id, cfg] of Object.entries(poses)) {
    if (!cfg || typeof cfg !== 'object' || typeof cfg.file !== 'string') continue;
    const absPath = path.join(opts.figureDir, cfg.file);
    if (!fs.existsSync(absPath)) {
      console.warn(`Skipping missing pose file for ${id}: ${cfg.file}`);
      continue;
    }
    const { group, index } = poseGroupOf(id);
    if (group === '__standalone__') {
      // Convert standalone mini_jelly to crisp WebP too
      const outRel = `poses/atlases/${id}.webp`;
      const outAbs = path.join(opts.figureDir, outRel);
      await sharp(absPath).webp({ quality: 90, alphaQuality: 100, effort: 5 }).toFile(outAbs);
      if (cfg.file.endsWith('.png')) loosePngsToClean.add(absPath);
      poses[id] = { ...cfg, file: outRel };
      delete poses[id].frame;
      continue;
    }
    const meta = await sharp(absPath).metadata();
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ id, index, absPath, w: meta.width, h: meta.height });
    if (cfg.file.endsWith('.png')) loosePngsToClean.add(absPath);
  }

  let totalAtlasBytes = 0;
  let totalAtlases = 0;
  let totalFrames = 0;

  for (const [groupName, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    items.sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
    const sheets = await packGroup(sharp, groupName, items, opts.figureDir, atlasesDir, opts);
    for (const s of sheets) {
      totalAtlasBytes += s.bytes;
      totalAtlases++;
      totalFrames += s.frames;
      console.log(`${s.relWebp.padEnd(34)} | ${String(s.frames).padStart(2)} frames | ${s.sheetW}x${s.sheetH} | ${(s.bytes / 1024 / 1024).toFixed(2)} MB`);
      for (const u of s.poseUpdates) {
        poses[u.id] = {
          ...poses[u.id],
          file: u.file,
          frame: u.frame,
        };
      }
    }
  }

  fs.writeFileSync(figPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  if (opts.cleanLoosePngs) {
    let removed = 0;
    for (const p of loosePngsToClean) {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed++;
      }
    }
    console.log(`Cleaned ${removed} loose pose PNGs.`);
  }

  console.log(`\nDONE: ${totalFrames} frames -> ${totalAtlases} WebP atlases | Total atlas size: ${(totalAtlasBytes / 1024 / 1024).toFixed(2)} MB`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
