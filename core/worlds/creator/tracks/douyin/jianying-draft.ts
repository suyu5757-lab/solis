/**
 * Lightweight Jianying Pro multi-track draft & import-pack exporter (Route C).
 *
 * Follows the isolated-new-draft pattern (`pyJianYingDraft` / `VectCutAPI`):
 * - Never reads, decrypts, or overwrites existing encrypted Jianying Pro v6+/v11+ drafts.
 * - Writes a fresh, self-contained draft directory (`draft_content.json`, `draft_info.json`,
 *   `draft_meta_info.json`, `draft_settings`, and copied local media under `Resources/media/`).
 * - Also bundles a flat `import_pack/` + `IMPORT_GUIDE.md` so Jianying Pro v11.6+ users can
 *   still drag-and-drop exact synced slides, Xi voiceover WAV, BGM, and SRT in one step if a
 *   newer client build enforces encrypted draft headers.
 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import {
  DEFAULT_NARRATED_VIDEO_MIX,
  normalizeMixConfig,
  type NarratedVideoMixConfig,
} from './narrated-video.ts';
import type { ResolvedBgmAsset, VoiceoverTimeline } from './voiceover-engine.ts';

export const DEFAULT_MACOS_JIANYING_DRAFT_ROOT = join(
  homedir(),
  'Movies',
  'JianyingPro',
  'User Data',
  'Projects',
  'com.lveditor.draft',
);

const US_PER_SEC = 1_000_000;

export interface ExportJianyingDraftOptions {
  draftName: string;
  timeline: VoiceoverTimeline;
  /** Output root directory where `<draftName>/` will be created. */
  outputRootDir: string;
  /** Optional merged continuous Xi voiceover WAV for easy 1-track drag-and-drop. */
  mergedVoiceoverWavPath?: string | null;
  bgm?: ResolvedBgmAsset | null;
  width?: number;
  height?: number;
  fps?: number;
  mix?: Partial<NarratedVideoMixConfig>;
  /** Optional Jianying Pro draft folder root to also copy the fresh draft into. */
  installToJianyingRoot?: string | null;
}

export interface ExportJianyingDraftResult {
  ok: true;
  draftName: string;
  draftDir: string;
  installedDraftDir: string | null;
  importPackDir: string;
  srtPath: string;
  trackSummary: {
    slides: number;
    voiceSegments: number;
    hasBgm: boolean;
    subtitles: number;
    totalDurationSec: number;
    voiceLinearVolume: number;
    bgmLinearVolume: number;
  };
  compatibilityNote: string;
}

function toUs(seconds: number): number {
  return Math.max(0, Math.round(seconds * US_PER_SEC));
}

/** Converts dB gain (e.g. -18 dB) into linear amplitude ratio (`0.0..2.0`). */
export function dbToLinearVolume(db: number): number {
  if (!Number.isFinite(db)) return 1;
  return Number(Math.max(0.01, Math.min(2.0, Math.pow(10, db / 20))).toFixed(4));
}

function sanitizeDraftName(raw: string): string {
  const clean = String(raw ?? '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 64);
  return clean || `coopanion_xi_${Date.now()}`;
}

function makeUuid(): string {
  return randomUUID().toUpperCase();
}

function buildDraftPayload(params: {
  draftId: string;
  draftName: string;
  draftDir: string;
  width: number;
  height: number;
  fps: number;
  totalUs: number;
  slides: Array<{
    mediaPath: string;
    name: string;
    startUs: number;
    durationUs: number;
  }>;
  voiceClips: Array<{
    mediaPath: string;
    name: string;
    startUs: number;
    durationUs: number;
  }>;
  bgmClip: {
    mediaPath: string;
    name: string;
    sourceDurationUs: number;
    targetDurationUs: number;
  } | null;
  subtitles: Array<{
    text: string;
    startUs: number;
    durationUs: number;
  }>;
  voiceLinearVolume: number;
  bgmLinearVolume: number;
}): { draftContent: Record<string, unknown>; draftMeta: Record<string, unknown> } {
  const videoMaterials: Record<string, unknown>[] = [];
  const audioMaterials: Record<string, unknown>[] = [];
  const textMaterials: Record<string, unknown>[] = [];

  const videoSegments: Record<string, unknown>[] = [];
  const voiceSegments: Record<string, unknown>[] = [];
  const bgmSegments: Record<string, unknown>[] = [];
  const textSegments: Record<string, unknown>[] = [];

  const metaVideoEntries: Record<string, unknown>[] = [];
  const metaAudioEntries: Record<string, unknown>[] = [];
  const nowUs = Date.now() * 1000;

  for (const slide of params.slides) {
    const matId = makeUuid();
    videoMaterials.push({
      id: matId,
      type: 'photo',
      material_name: slide.name,
      path: slide.mediaPath,
      width: params.width,
      height: params.height,
      duration: slide.durationUs,
      category_name: 'local',
    });
    metaVideoEntries.push({
      id: matId,
      file_Path: slide.mediaPath,
      extra_info: slide.name,
      duration: slide.durationUs,
      width: params.width,
      height: params.height,
      metetype: 'photo',
      create_time: Math.floor(nowUs / US_PER_SEC),
    });
    videoSegments.push({
      id: makeUuid(),
      material_id: matId,
      target_timerange: { start: slide.startUs, duration: slide.durationUs },
      source_timerange: { start: 0, duration: slide.durationUs },
      speed: 1.0,
      volume: 1.0,
      visible: true,
      clip: {
        alpha: 1.0,
        flip: { horizontal: false, vertical: false },
        rotation: 0.0,
        scale: { x: 1.0, y: 1.0 },
        transform: { x: 0.0, y: 0.0 },
      },
    });
  }

  for (const clip of params.voiceClips) {
    const matId = makeUuid();
    audioMaterials.push({
      id: matId,
      type: 'extract_music',
      name: clip.name,
      path: clip.mediaPath,
      duration: clip.durationUs,
      category_name: 'local',
    });
    metaAudioEntries.push({
      id: matId,
      file_Path: clip.mediaPath,
      extra_info: clip.name,
      duration: clip.durationUs,
      metetype: 'music',
      create_time: Math.floor(nowUs / US_PER_SEC),
    });
    voiceSegments.push({
      id: makeUuid(),
      material_id: matId,
      target_timerange: { start: clip.startUs, duration: clip.durationUs },
      source_timerange: { start: 0, duration: clip.durationUs },
      speed: 1.0,
      volume: params.voiceLinearVolume,
      visible: true,
    });
  }

  if (params.bgmClip) {
    const matId = makeUuid();
    const bgmDur = Math.max(US_PER_SEC, params.bgmClip.sourceDurationUs || params.bgmClip.targetDurationUs);
    audioMaterials.push({
      id: matId,
      type: 'music',
      name: params.bgmClip.name,
      path: params.bgmClip.mediaPath,
      duration: bgmDur,
      category_name: 'local',
    });
    metaAudioEntries.push({
      id: matId,
      file_Path: params.bgmClip.mediaPath,
      extra_info: params.bgmClip.name,
      duration: bgmDur,
      metetype: 'music',
      create_time: Math.floor(nowUs / US_PER_SEC),
    });
    let cursor = 0;
    while (cursor < params.bgmClip.targetDurationUs) {
      const segDur = Math.min(bgmDur, params.bgmClip.targetDurationUs - cursor);
      bgmSegments.push({
        id: makeUuid(),
        material_id: matId,
        target_timerange: { start: cursor, duration: segDur },
        source_timerange: { start: 0, duration: segDur },
        speed: 1.0,
        volume: params.bgmLinearVolume,
        visible: true,
      });
      cursor += segDur;
      if (segDur <= 0) break;
    }
  }

  for (const sub of params.subtitles) {
    const matId = makeUuid();
    const styledContent = JSON.stringify({
      text: sub.text,
      styles: [{
        fill: { alpha: 1.0, content: { render_type: 'solid', solid: { alpha: 1.0, color: [1, 1, 1] } } },
        range: [0, sub.text.length],
        size: 7.0,
      }],
    });
    textMaterials.push({
      id: matId,
      type: 'subtitle',
      content: styledContent,
      alignment: 1,
      font_size: 7.0,
      global_alpha: 1.0,
    });
    textSegments.push({
      id: makeUuid(),
      material_id: matId,
      target_timerange: { start: sub.startUs, duration: sub.durationUs },
      visible: true,
      clip: {
        alpha: 1.0,
        flip: { horizontal: false, vertical: false },
        rotation: 0.0,
        scale: { x: 1.0, y: 1.0 },
        transform: { x: 0.0, y: -0.68 },
      },
    });
  }

  const tracks: Record<string, unknown>[] = [
    { id: makeUuid(), type: 'video', attribute: 0, flag: 0, segments: videoSegments },
  ];
  if (voiceSegments.length) {
    tracks.push({ id: makeUuid(), type: 'audio', attribute: 0, flag: 0, segments: voiceSegments });
  }
  if (bgmSegments.length) {
    tracks.push({ id: makeUuid(), type: 'audio', attribute: 0, flag: 0, segments: bgmSegments });
  }
  if (textSegments.length) {
    tracks.push({ id: makeUuid(), type: 'text', attribute: 0, flag: 0, segments: textSegments });
  }

  const draftContent: Record<string, unknown> = {
    id: params.draftId,
    name: params.draftName,
    version: 360000,
    new_version: '110.0.0',
    platform: { os: 'mac', os_version: '14.0', app_id: 3704, app_source: 'lv' },
    canvas_config: {
      width: params.width,
      height: params.height,
      ratio: `${params.width}:${params.height}`,
    },
    fps: params.fps,
    duration: params.totalUs,
    materials: {
      videos: videoMaterials,
      audios: audioMaterials,
      texts: textMaterials,
      audio_fades: [],
      transitions: [],
      speeds: [],
    },
    tracks,
  };

  const draftMeta: Record<string, unknown> = {
    draft_id: params.draftId,
    draft_name: params.draftName,
    draft_fold_path: params.draftDir,
    draft_root_path: resolve(params.draftDir, '..'),
    draft_cover: 'draft_cover.jpg',
    draft_timeline_materials_size_: 0,
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_duration: params.totalUs,
    draft_materials: [
      { type: 0, value: metaVideoEntries },
      { type: 1, value: metaAudioEntries },
    ],
  };

  return { draftContent, draftMeta };
}

function writeDraftDirectory(params: {
  targetDir: string;
  draftName: string;
  timeline: VoiceoverTimeline;
  mergedVoiceoverWavPath?: string | null;
  bgm?: ResolvedBgmAsset | null;
  width: number;
  height: number;
  fps: number;
  mix: NarratedVideoMixConfig;
}): {
  importPackDir: string;
  srtPath: string;
  voiceSegments: number;
  subtitles: number;
  voiceLinearVolume: number;
  bgmLinearVolume: number;
} {
  const draftDir = resolve(params.targetDir);
  const mediaDir = join(draftDir, 'Resources', 'media');
  const importPackDir = join(draftDir, 'import_pack');
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(importPackDir, { recursive: true });

  const slidesForDraft: Array<{ mediaPath: string; name: string; startUs: number; durationUs: number }> = [];
  const voiceForDraft: Array<{ mediaPath: string; name: string; startUs: number; durationUs: number }> = [];
  const subtitlesForDraft: Array<{ text: string; startUs: number; durationUs: number }> = [];

  for (const slide of params.timeline.slides) {
    const ext = extname(slide.imagePath) || '.png';
    const slideFileName = `${String(slide.index).padStart(2, '0')}_slide${ext}`;
    const destMedia = join(mediaDir, slideFileName);
    const destPack = join(importPackDir, slideFileName);
    copyFileSync(slide.imagePath, destMedia);
    copyFileSync(slide.imagePath, destPack);
    slidesForDraft.push({
      mediaPath: destMedia,
      name: slideFileName,
      startUs: toUs(slide.slideStartSec),
      durationUs: toUs(slide.slideDurationSec),
    });

    if (slide.audioPath && existsSync(slide.audioPath)) {
      const voiceFileName = `voice_${String(slide.index).padStart(2, '0')}${extname(slide.audioPath) || '.wav'}`;
      const voiceDest = join(mediaDir, voiceFileName);
      copyFileSync(slide.audioPath, voiceDest);
      voiceForDraft.push({
        mediaPath: voiceDest,
        name: voiceFileName,
        startUs: toUs(slide.speechStartSec),
        durationUs: toUs(slide.speechDurationSec),
      });
    }

    if (slide.subtitleCues?.length) {
      for (const cue of slide.subtitleCues) {
        const cueText = cue.text.trim();
        if (!cueText) continue;
        subtitlesForDraft.push({
          text: cueText,
          startUs: toUs(cue.startSec),
          durationUs: toUs(Math.max(0.2, cue.endSec - cue.startSec)),
        });
      }
    } else if (slide.subtitleText.trim()) {
      const subStart = slide.audioPath ? slide.speechStartSec : slide.slideStartSec;
      const subDur = slide.audioPath
        ? Math.max(0.3, slide.speechEndSec - slide.speechStartSec)
        : Math.max(0.5, slide.slideDurationSec - 0.15);
      subtitlesForDraft.push({
        text: slide.subtitleText.trim(),
        startUs: toUs(subStart),
        durationUs: toUs(subDur),
      });
    }
  }

  if (params.mergedVoiceoverWavPath && existsSync(params.mergedVoiceoverWavPath)) {
    copyFileSync(params.mergedVoiceoverWavPath, join(importPackDir, 'xi_voiceover_full.wav'));
  }

  let bgmForDraft: { mediaPath: string; name: string; sourceDurationUs: number; targetDurationUs: number } | null = null;
  if (params.bgm?.path && existsSync(params.bgm.path)) {
    const bgmExt = extname(params.bgm.path) || '.mp3';
    const bgmName = `bgm_${basename(params.bgm.path, bgmExt).replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, '_')}${bgmExt}`;
    const bgmDest = join(mediaDir, bgmName);
    copyFileSync(params.bgm.path, bgmDest);
    copyFileSync(params.bgm.path, join(importPackDir, bgmName));
    bgmForDraft = {
      mediaPath: bgmDest,
      name: bgmName,
      sourceDurationUs: toUs(params.bgm.durationSec ?? params.timeline.totalDurationSec),
      targetDurationUs: toUs(params.timeline.totalDurationSec),
    };
  }

  const srtDest = join(importPackDir, 'voiceover.srt');
  if (existsSync(params.timeline.srtPath)) {
    copyFileSync(params.timeline.srtPath, srtDest);
  }

  const voiceLinearVolume = dbToLinearVolume(params.mix.voiceGainDb);
  const bgmLinearVolume = dbToLinearVolume(params.mix.bgmGainDb);
  const totalUs = toUs(params.timeline.totalDurationSec);

  const { draftContent, draftMeta } = buildDraftPayload({
    draftId: makeUuid(),
    draftName: params.draftName,
    draftDir,
    width: params.width,
    height: params.height,
    fps: params.fps,
    totalUs,
    slides: slidesForDraft,
    voiceClips: voiceForDraft,
    bgmClip: bgmForDraft,
    subtitles: subtitlesForDraft,
    voiceLinearVolume,
    bgmLinearVolume,
  });

  const contentJson = `${JSON.stringify(draftContent, null, 2)}\n`;
  const metaJson = `${JSON.stringify(draftMeta, null, 2)}\n`;
  writeFileSync(join(draftDir, 'draft_content.json'), contentJson, 'utf8');
  writeFileSync(join(draftDir, 'draft_info.json'), contentJson, 'utf8');
  writeFileSync(join(draftDir, 'draft_meta_info.json'), metaJson, 'utf8');
  writeFileSync(
    join(draftDir, 'draft_settings'),
    `[General]\ndraft_create_time=${Math.floor(Date.now() / 1000)}\ndraft_last_edit_time=${Math.floor(Date.now() / 1000)}\n`,
    'utf8',
  );

  const guideLines = [
    `# 剪映轻量素材与草稿说明（${params.draftName}）`,
    '',
    `- 画布：${params.width}×${params.height} @ ${params.fps}fps｜总时长：${params.timeline.totalDurationSec.toFixed(2)}s`,
    `- 音量建议：曦人声 \`${params.mix.voiceGainDb} dB\`（线性 ${voiceLinearVolume}），配乐 \`${params.mix.bgmGainDb} dB\`（线性 ${bgmLinearVolume}）`,
    `- 兼容性提示：若剪映专业版 v11.6+ 因高版本加密策略未自动识别明文草稿，可直接将 \`import_pack/\` 内文件拖入新建工程，并导入 \`voiceover.srt\` 字幕。`,
    '',
    '| 序号 | 图片 | 停留时长 | 曦配音起止 | 口播台词 |',
    '| --- | --- | --- | --- | --- |',
    ...params.timeline.slides.map((s) =>
      `| ${s.index} | ${String(s.index).padStart(2, '0')}_slide${extname(s.imagePath) || '.png'} | ${s.slideDurationSec.toFixed(2)}s | ${s.audioPath ? `${s.speechStartSec.toFixed(2)}s–${s.speechEndSec.toFixed(2)}s` : '无配音'} | ${s.voiceText || '—'} |`,
    ),
    '',
  ];
  writeFileSync(join(importPackDir, 'IMPORT_GUIDE.md'), guideLines.join('\n'), 'utf8');

  return {
    importPackDir,
    srtPath: srtDest,
    voiceSegments: voiceForDraft.length,
    subtitles: subtitlesForDraft.length,
    voiceLinearVolume,
    bgmLinearVolume,
  };
}

/** Exports a fresh, self-contained Jianying draft + fallback import pack without touching existing encrypted drafts. */
export function exportJianyingDraft(
  opts: ExportJianyingDraftOptions,
): ExportJianyingDraftResult | { ok: false; error: string } {
  if (!opts.timeline.slides.length) {
    return { ok: false, error: 'timeline has no slides to export' };
  }
  const draftName = sanitizeDraftName(opts.draftName);
  const width = Math.max(480, Math.min(2160, Math.floor((opts.width ?? 1080) / 2) * 2));
  const height = Math.max(480, Math.min(3840, Math.floor((opts.height ?? 1440) / 2) * 2));
  const fps = Math.max(15, Math.min(60, Math.round(opts.fps ?? 30)));
  const mix = normalizeMixConfig(opts.mix ?? DEFAULT_NARRATED_VIDEO_MIX);

  try {
    const draftDir = join(resolve(opts.outputRootDir), draftName);
    const written = writeDraftDirectory({
      targetDir: draftDir,
      draftName,
      timeline: opts.timeline,
      mergedVoiceoverWavPath: opts.mergedVoiceoverWavPath,
      bgm: opts.bgm,
      width,
      height,
      fps,
      mix,
    });

    let installedDraftDir: string | null = null;
    const installRoot = opts.installToJianyingRoot?.trim();
    if (installRoot && existsSync(installRoot)) {
      const targetInstall = join(resolve(installRoot), draftName);
      if (resolve(targetInstall) !== resolve(draftDir)) {
        writeDraftDirectory({
          targetDir: targetInstall,
          draftName,
          timeline: opts.timeline,
          mergedVoiceoverWavPath: opts.mergedVoiceoverWavPath,
          bgm: opts.bgm,
          width,
          height,
          fps,
          mix,
        });
        installedDraftDir = targetInstall;
      }
    }

    return {
      ok: true,
      draftName,
      draftDir,
      installedDraftDir,
      importPackDir: written.importPackDir,
      srtPath: written.srtPath,
      trackSummary: {
        slides: opts.timeline.slides.length,
        voiceSegments: written.voiceSegments,
        hasBgm: Boolean(opts.bgm?.path && existsSync(opts.bgm.path)),
        subtitles: written.subtitles,
        totalDurationSec: opts.timeline.totalDurationSec,
        voiceLinearVolume: written.voiceLinearVolume,
        bgmLinearVolume: written.bgmLinearVolume,
      },
      compatibilityNote: 'Fresh isolated plaintext draft generated alongside import_pack/ (existing encrypted Jianying Pro v11+ drafts are never modified).',
    };
  } catch (err) {
    return {
      ok: false,
      error: `jianying draft export failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
