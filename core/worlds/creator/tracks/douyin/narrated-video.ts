/**
 * Minimal, clean FFmpeg narrated graphic-video renderer for Creator Ops Route C:
 * - Combines Step 5 graphic cards/photos with Xi's MLX voiceover and optional BGM.
 * - Keeps visual editing intentionally clean (`subtle_zoom` 1.00->1.04 + 0.3s soft fade, or `static_fade`).
 * - Balances voice vs. BGM loudness: EBU R128 voice normalization (-16 LUFS) + adjustable voice/BGM gain
 *   (default voice 0 dB, BGM -18 dB) + sidechain auto-ducking so BGM gently yields whenever Xi speaks.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { discoverTools, inspectVideo, sha256File, type Probe } from '../../../../media/ffmpeg-tools.ts';
import { renderSubtitleStripPng, renderTopTitleOverlayPng } from '../../shared/cover-renderer.ts';
import { resolveLocalSfxAsset } from './online-sfx.ts';
import { compressInternalSilences, inspectVoiceoverAudioHealth, splitSubtitleCuesForSlide, type ResolvedBgmAsset, type SubtitleCue, type VoiceoverAlignmentSource, type VoiceoverTimeline } from './voiceover-engine.ts';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;
const RENDER_TIMEOUT_MS = 10 * 60_000;

export type NarratedVideoMotionMode = 'subtle_zoom' | 'static_fade' | 'story_dynamic';

export interface NarratedVideoMixConfig {
  /** Voiceover gain adjustment in dB after -16 LUFS normalization (default 0, range -12..6). */
  voiceGainDb: number;
  /** BGM base volume in dB relative to full scale (default -18, range -30..-6). */
  bgmGainDb: number;
  /** Auto-duck BGM by ~4-6 dB whenever Xi speaks (default true). */
  bgmDucking: boolean;
  /** BGM fade-in seconds (default 0.6). */
  bgmFadeInSec: number;
  /** BGM fade-out seconds (default 1.2). */
  bgmFadeOutSec: number;
}

export const DEFAULT_NARRATED_VIDEO_MIX: NarratedVideoMixConfig = {
  voiceGainDb: 0,
  bgmGainDb: -20,
  bgmDucking: true,
  bgmFadeInSec: 0.6,
  bgmFadeOutSec: 1.2,
};

export interface BurnedSubtitleOverlayInput {
  pngPath: string;
  startSec: number;
  endSec: number;
}

export interface RenderNarratedVideoOptions {
  timeline: VoiceoverTimeline;
  outputVideoPath: string;
  /** Optional path to save the continuous merged Xi voiceover WAV (reused by Jianying draft export). */
  mergedVoiceoverWavPath?: string;
  bgm?: ResolvedBgmAsset | null;
  width?: number;
  height?: number;
  fps?: number;
  motionMode?: NarratedVideoMotionMode;
  crossfadeSec?: number;
  mix?: Partial<NarratedVideoMixConfig>;
  /** When true, renders transparent Satori PNG subtitle strips (with warm-gold keyword highlights) and burns them via FFmpeg overlay. */
  burnSubtitles?: boolean;
  /** When true, mixes subtle transition SFX cues on slides carrying an active non-'none' `sfxCue` (max 5 per video). */
  enableSfx?: boolean;
  /** Optional local directory containing natural SFX clips (`<cue>.{wav,mp3,m4a,ogg}` and `online/` cache). */
  sfxDir?: string;
  /** Optional source labels for pre-warmed SFX cues (e.g. `online_fetched` vs `online_cache`). */
  sfxSourceHints?: ReadonlyMap<string, 'local' | 'online_cache' | 'online_fetched'>;
  /** v5.0: Optional 0.15s–3.0s top hook title bar (<=12 chars) rendered in top 12%-18% safe zone. */
  topHookTitle?: string;
  /** v5.0: Optional climax slot index (1-based) to trigger a 3s BGM drop/mute window immediately before it. */
  climaxDropSlotIndex?: number;
  /** Optional CJK fonts directory for Satori subtitle strip rendering. */
  fontsDir?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
}

export interface ResolvedSfxUsage {
  cue: string;
  source: 'local' | 'online_cache' | 'online_fetched' | 'skipped_missing';
  filePath?: string;
}

export interface RenderedVideoHealthReport {
  passed: boolean;
  checkedAt: string;
  durationSec: number;
  width: number;
  height: number;
  maxSilenceGapSec: number;
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
  maxSlideDurationSec?: number;
  alignmentSource?: VoiceoverAlignmentSource;
  issues: string[];
}

export interface RenderNarratedVideoResult {
  ok: true;
  outputVideoPath: string;
  mergedVoiceoverWavPath: string | null;
  srtPath: string;
  timelinePath: string;
  videoDigest: string;
  probe: Probe;
  mix: NarratedVideoMixConfig;
  motionMode: NarratedVideoMotionMode;
  subtitlesBurned?: boolean;
  burnedCueCount?: number;
  sfxCueCount?: number;
  sfxResolved?: ResolvedSfxUsage[];
  bgmUsed: { path: string; name: string; source: ResolvedBgmAsset['source'] } | null;
  ffmpegVersion: string;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function normalizeMixConfig(raw?: Partial<NarratedVideoMixConfig>): NarratedVideoMixConfig {
  return {
    voiceGainDb: clamp(raw?.voiceGainDb ?? DEFAULT_NARRATED_VIDEO_MIX.voiceGainDb, -12, 6, 0),
    bgmGainDb: clamp(raw?.bgmGainDb ?? DEFAULT_NARRATED_VIDEO_MIX.bgmGainDb, -30, -6, -20),
    bgmDucking: raw?.bgmDucking !== false,
    bgmFadeInSec: clamp(raw?.bgmFadeInSec ?? DEFAULT_NARRATED_VIDEO_MIX.bgmFadeInSec, 0, 5, 0.6),
    bgmFadeOutSec: clamp(raw?.bgmFadeOutSec ?? DEFAULT_NARRATED_VIDEO_MIX.bgmFadeOutSec, 0, 6, 1.2),
  };
}

const sec = (n: number): string => Math.max(0, n).toFixed(3);

/**
 * Builds the FFmpeg filter graph & argv to merge per-slide Xi WAVs into one clean,
 * continuous 48kHz stereo voiceover WAV aligned to `timeline.slides[i].speechStartSec`.
 */
export function buildMergedVoiceoverArgs(
  timeline: VoiceoverTimeline,
  outputWavPath: string,
): string[] | null {
  const voiced = timeline.slides.filter((s) => Boolean(s.audioPath && existsSync(s.audioPath)));
  if (!voiced.length) return null;

  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const parts: string[] = [];
  const labels: string[] = [];

  voiced.forEach((slide, idx) => {
    args.push('-i', slide.audioPath!);
    const delayMs = Math.max(0, Math.round(slide.speechStartSec * 1000));
    parts.push(
      `[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${delayMs}|${delayMs}[vseg${idx}]`,
    );
    labels.push(`[vseg${idx}]`);
  });

  if (labels.length === 1) {
    parts.push(`${labels[0]}apad=whole_dur=${sec(timeline.totalDurationSec)}[vmerged]`);
  } else {
    parts.push(
      `${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${sec(timeline.totalDurationSec)}[vmerged]`,
    );
  }

  args.push(
    '-filter_complex', parts.join(';'),
    '-map', '[vmerged]',
    '-t', sec(timeline.totalDurationSec),
    '-c:a', 'pcm_s16le',
    '-ar', '48000',
    '-ac', '2',
    outputWavPath,
  );
  return args;
}

/**
 * Builds FFmpeg arguments for the complete narrated graphic video:
 * - Video: slide images with gentle `subtle_zoom` (1.00->1.04) or `static_fade`, joined by soft `xfade`.
 * - Audio: normalized Xi voiceover + looped BGM with fade-in/out and optional `sidechaincompress` ducking.
 */
const MAX_SFX_CUES_PER_VIDEO = 5;

/** Returns true only when `sfxCue` is an active cue name (filters out empty, 'none', 'off', 'null'). */
export function isActiveSfxCue(raw?: string | null): boolean {
  const normalized = String(raw ?? '').trim().toLowerCase();
  return Boolean(normalized) && normalized !== 'none' && normalized !== 'off' && normalized !== 'null';
}

/** Detects leading silence (>1.5s) in a BGM file so FFmpeg can skip dead intro via `-ss`. */
async function detectBgmIntroSilenceSec(ffmpegPath: string, bgmPath: string, signal?: AbortSignal): Promise<number> {
  try {
    const { stderr } = await execFileAsync(
      ffmpegPath,
      ['-hide_banner', '-i', bgmPath, '-t', '10', '-af', 'silencedetect=noise=-42dB:d=1.5', '-f', 'null', '-'],
      { timeout: 10_000, maxBuffer: 2 * 1024 * 1024, signal },
    );
    const startMatch = stderr.match(/silence_start:\s*([0-9.]+)/);
    const endMatch = stderr.match(/silence_end:\s*([0-9.]+)/);
    if (startMatch && endMatch) {
      const sStart = Number(startMatch[1]);
      const sEnd = Number(endMatch[1]);
      if (Number.isFinite(sStart) && sStart <= 0.2 && Number.isFinite(sEnd) && sEnd > 1.5 && sEnd < 9.5) {
        return Number(Math.max(0, sEnd - 0.15).toFixed(2));
      }
    }
  } catch { /* ignore silence probe failure */ }
  return 0;
}

export function buildNarratedVideoArgs(params: {
  timeline: VoiceoverTimeline;
  mergedVoiceoverWavPath: string | null;
  bgmPath: string | null;
  outputVideoPath: string;
  width: number;
  height: number;
  fps: number;
  motionMode: NarratedVideoMotionMode;
  crossfadeSec: number;
  mix: NarratedVideoMixConfig;
  subtitleOverlays?: readonly BurnedSubtitleOverlayInput[];
  topTitleOverlayPath?: string | null;
  climaxDropWindow?: { startSec: number; endSec: number } | null;
  enableSfx?: boolean;
  sfxDir?: string;
  bgmStartOffsetSec?: number;
}): string[] {
  const {
    timeline,
    mergedVoiceoverWavPath,
    bgmPath,
    outputVideoPath,
    width,
    height,
    fps,
    motionMode,
    mix,
    subtitleOverlays = [],
    topTitleOverlayPath = null,
    climaxDropWindow = null,
    enableSfx = false,
    sfxDir,
    bgmStartOffsetSec = 0,
  } = params;
  const slides = timeline.slides;
  const maxAllowedFade = slides.length > 1
    ? Math.max(0, Math.min(...slides.map((s) => s.slideDurationSec)) * 0.25)
    : 0;
  const fade = slides.length > 1 ? Math.min(Math.max(0, params.crossfadeSec), maxAllowedFade) : 0;

  const transitionSpecs: Array<{ transition: string; duration: number }> = [];
  if (slides.length > 1) {
    if (motionMode === 'story_dynamic') {
      // v5.0: hard_cut default (0ms concat); only black_flash / graphic_wipe use 0.18s xfade.
      for (let i = 0; i < slides.length - 1; i++) {
        const tType = slides[i + 1]?.transitionType ?? slides[i]?.transitionType ?? 'hard_cut';
        if (tType === 'black_flash') {
          transitionSpecs.push({ transition: 'fadeblack', duration: Number(Math.min(0.18, maxAllowedFade).toFixed(3)) });
        } else if (tType === 'graphic_wipe') {
          transitionSpecs.push({ transition: 'wipeleft', duration: Number(Math.min(0.18, maxAllowedFade).toFixed(3)) });
        } else {
          transitionSpecs.push({ transition: 'hard_cut', duration: 0 });
        }
      }
    } else if (fade > 0.01) {
      for (let i = 0; i < slides.length - 1; i++) {
        transitionSpecs.push({ transition: 'fade', duration: Number(fade.toFixed(3)) });
      }
    }
  }

  const clipDurations = slides.map((s, idx) => {
    const transDur = idx < transitionSpecs.length ? transitionSpecs[idx]!.duration : 0;
    return idx < slides.length - 1 ? Number((s.slideDurationSec + transDur).toFixed(3)) : s.slideDurationSec;
  });

  const isVideoSlide = (slide: VoiceoverTimeline['slides'][number]): boolean =>
    Boolean(slide.videoClipPath) || /\.(mp4|mov|webm|mkv)$/i.test(slide.imagePath);

  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  slides.forEach((slide, idx) => {
    const srcPath = slide.videoClipPath || slide.imagePath;
    if (isVideoSlide(slide)) {
      args.push('-stream_loop', '-1', '-t', sec(clipDurations[idx]!), '-i', srcPath);
    } else {
      args.push('-loop', '1', '-framerate', String(fps), '-t', sec(clipDurations[idx]!), '-i', srcPath);
    }
  });

  let nextInputIdx = slides.length;
  const voiceInputIdx = mergedVoiceoverWavPath ? nextInputIdx++ : -1;
  if (mergedVoiceoverWavPath) {
    args.push('-i', mergedVoiceoverWavPath);
  }
  const bgmInputIdx = bgmPath ? nextInputIdx++ : -1;
  if (bgmPath) {
    if (bgmStartOffsetSec > 0.1) {
      args.push('-ss', sec(bgmStartOffsetSec));
    }
    args.push('-stream_loop', '-1', '-i', bgmPath);
  }
  const subtitleInputIndices: Array<{ idx: number; startSec: number; endSec: number }> = [];
  for (const ov of subtitleOverlays) {
    const inputIdx = nextInputIdx++;
    args.push('-i', ov.pngPath);
    subtitleInputIndices.push({ idx: inputIdx, startSec: ov.startSec, endSec: ov.endSec });
  }
  const topTitleInputIdx = topTitleOverlayPath ? nextInputIdx++ : -1;
  if (topTitleOverlayPath) {
    args.push('-i', topTitleOverlayPath);
  }

  // v3: NEVER synthesize fake sine-wave SFX via aevalsrc; only mix real local/cached SFX assets.
  const sfxEntries = enableSfx
    ? slides
        .filter((s, idx) => isActiveSfxCue(s.sfxCue) && (idx > 0 || s.slideStartSec >= 0))
        .slice(0, MAX_SFX_CUES_PER_VIDEO)
        .flatMap((s) => {
          const resolved = resolveLocalSfxAsset(sfxDir, s.sfxCue!);
          if (!resolved) return [];
          const inputIdx = nextInputIdx++;
          args.push('-i', resolved.filePath);
          return [{ slide: s, cue: s.sfxCue!, localFile: resolved.filePath, inputIdx }];
        })
    : [];

  const parts: string[] = [];

  // Video filter chain: clean fit / blurred-pillarbox + motion + xfade transitions (frame-1 zero black fade-in).
  slides.forEach((slide, idx) => {
    const dur = clipDurations[idx]!;
    const frames = Math.max(1, Math.round(dur * fps));
    if (isVideoSlide(slide)) {
      if (motionMode === 'story_dynamic') {
        parts.push(`[${idx}:v]split=2[bgraw${idx}][fgraw${idx}]`);
        parts.push(`[bgraw${idx}]scale=${width}:${height}:force_original_aspect_ratio=increase:out_range=tv,crop=${width}:${height},gblur=sigma=28,eq=brightness=-0.08,setsar=1[bg${idx}]`);
        parts.push(`[fgraw${idx}]scale=${width}:${height}:force_original_aspect_ratio=decrease:out_range=tv,setsar=1[fg${idx}]`);
        parts.push(`[bg${idx}][fg${idx}]overlay=(W-w)/2:(H-h)/2,fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`);
      } else {
        const baseFit = `scale=${width}:${height}:force_original_aspect_ratio=decrease:out_range=tv,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#111111,setsar=1`;
        parts.push(
          `[${idx}:v]${baseFit},fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`,
        );
      }
      return;
    }
    if (motionMode === 'story_dynamic') {
      parts.push(`[${idx}:v]split=2[bgraw${idx}][fgraw${idx}]`);
      parts.push(`[bgraw${idx}]scale=${width}:${height}:force_original_aspect_ratio=increase:out_range=tv,crop=${width}:${height},gblur=sigma=28,eq=brightness=-0.08,setsar=1[bg${idx}]`);
      parts.push(`[fgraw${idx}]scale=${width}:${height}:force_original_aspect_ratio=decrease:out_range=tv,setsar=1[fg${idx}]`);
      parts.push(`[bg${idx}][fg${idx}]overlay=(W-w)/2:(H-h)/2,setsar=1[fit${idx}]`);
      const tier = slide.motionTier ?? 'tier_B_kenburns';
      if (tier === 'tier_A_still' || tier === 'tier_A_micro_acting') {
        parts.push(
          `[fit${idx}]fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`,
        );
      } else if (tier === 'tier_C_graphic_freeze') {
        const shakeFrames = Math.max(1, Math.round(0.15 * fps));
        const zpExpr = `z='1.03':x='iw/2-(iw/zoom/2)+if(lt(on,${shakeFrames}),sin(on*2.8)*10,0)':y='ih/2-(ih/zoom/2)+if(lt(on,${shakeFrames}),cos(on*3.1)*8,0)'`;
        parts.push(
          `[fit${idx}]trim=end_frame=1,scale=${width * 2}:${height * 2}:flags=lanczos:out_range=tv,zoompan=${zpExpr}:d=${frames}:s=${width}x${height}:fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`,
        );
      } else {
        const variant = idx % 6;
        // Phase 3: dynamic Ken Burns amplitude (1.05 normal, 1.07 for slides >= 4.8s) across 6 motion variants on 2x Lanczos canvas.
        const maxZoom = dur >= 6.5 ? 1.08 : (dur >= 4.8 ? 1.07 : 1.05);
        const maxZoomStr = maxZoom.toFixed(2);
        const zStep = ((maxZoom - 1) / Math.max(1, frames)).toFixed(6);
        const frameDenom = Math.max(1, frames);
        let zpExpr: string;
        if (variant === 0) {
          // zoom_in
          zpExpr = `z='min(${maxZoomStr},1+${zStep}*on)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
        } else if (variant === 1) {
          // zoom_out
          zpExpr = `z='max(1.0,${maxZoomStr}-${zStep}*on)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
        } else if (variant === 2) {
          // pan_lr
          zpExpr = `z='${maxZoomStr}':x='(iw-iw/zoom)*(on/${frameDenom})':y='ih/2-(ih/zoom/2)'`;
        } else if (variant === 3) {
          // pan_rl
          zpExpr = `z='${maxZoomStr}':x='(iw-iw/zoom)*(1-on/${frameDenom})':y='ih/2-(ih/zoom/2)'`;
        } else if (variant === 4) {
          // tilt_up
          zpExpr = `z='${maxZoomStr}':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*(1-on/${frameDenom})'`;
        } else {
          // tilt_down
          zpExpr = `z='${maxZoomStr}':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*(on/${frameDenom})'`;
        }
        parts.push(
          `[fit${idx}]trim=end_frame=1,scale=${width * 2}:${height * 2}:flags=lanczos:out_range=tv,zoompan=${zpExpr}:d=${frames}:s=${width}x${height}:fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`,
        );
      }
    } else if (motionMode === 'subtle_zoom') {
      const baseFit = `scale=${width}:${height}:force_original_aspect_ratio=decrease:out_range=tv,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#111111,setsar=1`;
      const zoomStep = (0.04 / Math.max(1, frames)).toFixed(6);
      const zoomExpr = idx % 2 === 0
        ? `min(1.04,1+${zoomStep}*on)`
        : `max(1.0,1.04-${zoomStep}*on)`;
      parts.push(
        `[${idx}:v]trim=end_frame=1,${baseFit},scale=${width * 2}:${height * 2}:out_range=tv,zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`,
      );
    } else {
      const baseFit = `scale=${width}:${height}:force_original_aspect_ratio=decrease:out_range=tv,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#111111,setsar=1`;
      parts.push(
        `[${idx}:v]${baseFit},fps=${fps},trim=duration=${sec(dur)},setpts=PTS-STARTPTS,format=yuv420p[vs${idx}]`,
      );
    }
  });

  const hasAnyOverlay = subtitleInputIndices.length > 0 || topTitleInputIdx >= 0;
  const baseVideoLabel = hasAnyOverlay ? 'vbase' : 'vout';
  const hasActiveXfade = transitionSpecs.some((s) => s.duration > 0.001);
  if (slides.length === 1) {
    parts.push(`[vs0]copy[${baseVideoLabel}]`);
  } else if (hasActiveXfade) {
    let prevLabel = 'vs0';
    let offset = 0;
    for (let i = 0; i < slides.length - 1; i++) {
      offset = Number((offset + slides[i]!.slideDurationSec).toFixed(3));
      const outLabel = i === slides.length - 2 ? baseVideoLabel : `vx${i + 1}`;
      const spec = transitionSpecs[i]!;
      if (spec.duration <= 0.001) {
        parts.push(`[${prevLabel}][vs${i + 1}]concat=n=2:v=1:a=0[${outLabel}]`);
      } else {
        parts.push(`[${prevLabel}][vs${i + 1}]xfade=transition=${spec.transition}:duration=${sec(spec.duration)}:offset=${sec(offset)}[${outLabel}]`);
      }
      prevLabel = outLabel;
    }
  } else {
    parts.push(`${slides.map((_, i) => `[vs${i}]`).join('')}concat=n=${slides.length}:v=1:a=0[${baseVideoLabel}]`);
  }

  if (hasAnyOverlay) {
    let curV = 'vbase';
    if (topTitleInputIdx >= 0) {
      const nextV = subtitleInputIndices.length > 0 ? 'vtitle' : 'vout';
      parts.push(
        `[${curV}][${topTitleInputIdx}:v]overlay=0:0:enable='between(t,0.15,3.0)':format=auto[${nextV}]`,
      );
      curV = nextV;
    }
    subtitleInputIndices.forEach((sub, i) => {
      const nextV = i === subtitleInputIndices.length - 1 ? 'vout' : `vsub${i}`;
      parts.push(
        `[${curV}][${sub.idx}:v]overlay=0:0:enable='between(t,${sec(sub.startSec)},${sec(sub.endSec)})':format=auto[${nextV}]`,
      );
      curV = nextV;
    });
  }

  const total = timeline.totalDurationSec;
  const fadeOutStart = Math.max(0, Number((total - mix.bgmFadeOutSec).toFixed(3)));
  const bgmFades: string[] = [];
  if (mix.bgmFadeInSec > 0.01) bgmFades.push(`afade=t=in:st=0:d=${sec(Math.min(mix.bgmFadeInSec, total / 2))}`);
  if (mix.bgmFadeOutSec > 0.01 && fadeOutStart < total) {
    bgmFades.push(`afade=t=out:st=${sec(fadeOutStart)}:d=${sec(Math.min(mix.bgmFadeOutSec, total - fadeOutStart))}`);
  }
  const bgmFadeFilter = bgmFades.length ? `,${bgmFades.join(',')}` : '';
  let bgmDropFilter = '';
  if (climaxDropWindow && climaxDropWindow.endSec > climaxDropWindow.startSec + 0.3) {
    const s0 = sec(climaxDropWindow.startSec);
    const s1 = sec(climaxDropWindow.startSec + 0.15);
    const e0 = sec(climaxDropWindow.endSec);
    const e1 = sec(climaxDropWindow.endSec + 0.15);
    bgmDropFilter = `,volume='if(between(t,${s0},${s1}),max(0,1-(t-${s0})/0.15),if(between(t,${s1},${e0}),0,if(between(t,${e0},${e1}),min(1,(t-${e0})/0.15),1)))':eval=frame`;
  }

  const hasSfx = sfxEntries.length > 0;
  const primaryAudioLabel = hasSfx ? 'amain' : 'aout';

  if (voiceInputIdx >= 0 && bgmInputIdx >= 0) {
    parts.push(
      `[${voiceInputIdx}:a]atrim=0:${sec(total)},asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-2.0:LRA=11,volume=${mix.voiceGainDb}dB,aresample=48000,aformat=channel_layouts=stereo[vo_norm]`,
    );
    parts.push(
      `[${bgmInputIdx}:a]atrim=0:${sec(total)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${mix.bgmGainDb}dB${bgmFadeFilter}${bgmDropFilter}[bgm_base]`,
    );
    if (mix.bgmDucking) {
      parts.push('[vo_norm]asplit=2[vo_mix][vo_sc]');
      parts.push('[bgm_base][vo_sc]sidechaincompress=threshold=0.04:ratio=2.2:attack=25:release=900:makeup=1[bgm_duck]');
      parts.push(`[vo_mix][bgm_duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[${primaryAudioLabel}]`);
    } else {
      parts.push(`[vo_norm][bgm_base]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[${primaryAudioLabel}]`);
    }
  } else if (voiceInputIdx >= 0) {
    parts.push(
      `[${voiceInputIdx}:a]atrim=0:${sec(total)},asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-2.0:LRA=11,volume=${mix.voiceGainDb}dB,aresample=48000,aformat=channel_layouts=stereo,alimiter=limit=0.95[${primaryAudioLabel}]`,
    );
  } else if (bgmInputIdx >= 0) {
    parts.push(
      `[${bgmInputIdx}:a]atrim=0:${sec(total)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${mix.bgmGainDb}dB${bgmFadeFilter}${bgmDropFilter},alimiter=limit=0.95[${primaryAudioLabel}]`,
    );
  }

  const hasAnyAudio = voiceInputIdx >= 0 || bgmInputIdx >= 0 || hasSfx;
  if (hasSfx) {
    const sfxLabels: string[] = [];
    sfxEntries.forEach((entry, i) => {
      const delayMs = Math.max(0, Math.round(entry.slide.slideStartSec * 1000) + 120);
      parts.push(
        `[${entry.inputIdx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:1.8,afade=t=in:st=0:d=0.015,afade=t=out:st=1.65:d=0.15,volume=-10dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${sec(total)}[sfx${i}]`,
      );
      sfxLabels.push(`[sfx${i}]`);
    });
    const mixInputs = (voiceInputIdx >= 0 || bgmInputIdx >= 0) ? ['[amain]', ...sfxLabels] : sfxLabels;
    if (mixInputs.length === 1) {
      parts.push(`${mixInputs[0]}atrim=0:${sec(total)},alimiter=limit=0.95[aout]`);
    } else {
      parts.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,atrim=0:${sec(total)},alimiter=limit=0.95[aout]`);
    }
  }

  args.push('-filter_complex', parts.join(';'), '-map', '[vout]');
  if (hasAnyAudio) {
    args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-r', String(fps),
    '-t', sec(total),
    '-movflags', '+faststart',
    outputVideoPath,
  );
  return args;
}

/** Renders and verifies a narrated graphic video MP4 using local FFmpeg. */
export async function renderNarratedVideo(
  opts: RenderNarratedVideoOptions,
): Promise<RenderNarratedVideoResult | { ok: false; error: string }> {
  const { timeline } = opts;
  if (!timeline.slides.length) return { ok: false, error: 'timeline has no slides' };

  const width = Math.max(480, Math.min(2160, Math.floor((opts.width ?? 1080) / 2) * 2));
  const height = Math.max(480, Math.min(3840, Math.floor((opts.height ?? 1440) / 2) * 2));
  const fps = Math.max(15, Math.min(60, Math.round(opts.fps ?? 30)));
  const motionMode: NarratedVideoMotionMode = opts.motionMode === 'static_fade'
    ? 'static_fade'
    : opts.motionMode === 'story_dynamic'
      ? 'story_dynamic'
      : 'subtle_zoom';
  const defaultCrossfade = motionMode === 'story_dynamic' ? 0.15 : 0.3;
  const crossfadeSec = clamp(opts.crossfadeSec ?? defaultCrossfade, 0, 1.0, defaultCrossfade);
  const mix = normalizeMixConfig(opts.mix);
  const outputVideoPath = resolve(opts.outputVideoPath);
  mkdirSync(dirname(outputVideoPath), { recursive: true });

  let tools;
  try {
    tools = await discoverTools(opts.ffmpegPath, opts.ffprobePath);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const tempDir = mkdtempSync(join(dirname(outputVideoPath), '.narrated-work-'));
  let mergedVoiceoverWavPath: string | null = null;
  try {
    const hasVoicedSlides = timeline.slides.some((s) => Boolean(s.audioPath && existsSync(s.audioPath)));
    if (hasVoicedSlides) {
      const targetWav = opts.mergedVoiceoverWavPath
        ? resolve(opts.mergedVoiceoverWavPath)
        : join(tempDir, 'voiceover_merged.wav');
      mkdirSync(dirname(targetWav), { recursive: true });
      const mergeArgs = buildMergedVoiceoverArgs(timeline, targetWav);
      if (mergeArgs) {
        await execFileAsync(tools.ffmpeg, mergeArgs, { timeout: RENDER_TIMEOUT_MS, maxBuffer: MAX_BUFFER, signal: opts.signal });
        if (motionMode === 'story_dynamic') {
          const preHealth = await inspectVoiceoverAudioHealth(targetWav, {
            ffmpegPath: tools.ffmpeg,
            ffprobePath: tools.ffprobe,
            maxAllowedGapSec: 0.95,
          });
          if (!preHealth.ok && preHealth.longGapTimestamps.length > 0) {
            await compressInternalSilences(targetWav, {
              triggerSec: 0.90,
              maxPauseSec: 0.65,
              ffmpegPath: tools.ffmpeg,
              ffprobePath: tools.ffprobe,
            });
          }
        }
        mergedVoiceoverWavPath = targetWav;
      }
    }

    const subtitleOverlays: BurnedSubtitleOverlayInput[] = [];
    if (opts.burnSubtitles === true) {
      const allCues: SubtitleCue[] = [];
      for (const slide of timeline.slides) {
        if (slide.subtitleCues && slide.subtitleCues.length > 0) {
          allCues.push(...slide.subtitleCues);
        } else if (slide.subtitleText?.trim()) {
          const start = slide.audioPath ? slide.speechStartSec : slide.slideStartSec;
          const end = slide.audioPath ? slide.speechEndSec : (slide.slideStartSec + slide.slideDurationSec - 0.15);
          allCues.push(...splitSubtitleCuesForSlide(slide.subtitleText, start, end, { highlightTerms: slide.highlightTerms }));
        }
      }
      for (let i = 0; i < allCues.length; i++) {
        const cue = allCues[i]!;
        const pngPath = join(tempDir, `sub_${String(i + 1).padStart(3, '0')}.png`);
        const progressRatio = timeline.totalDurationSec > 0 ? Math.min(1, cue.endSec / timeline.totalDurationSec) : 0;
        const strip = await renderSubtitleStripPng({
          text: cue.text,
          outputPath: pngPath,
          width,
          height,
          highlightTerms: cue.highlightTerms,
          progressRatio,
          fontsDir: opts.fontsDir,
        });
        if (!strip.ok) {
          return { ok: false, error: strip.error || `failed to render subtitle cue #${i + 1}` };
        }
        subtitleOverlays.push({ pngPath, startSec: cue.startSec, endSec: cue.endSec });
      }
    }

    const enableSfx = opts.enableSfx === true;
    const activeSfxSlides = enableSfx
      ? timeline.slides.filter((s) => isActiveSfxCue(s.sfxCue)).slice(0, MAX_SFX_CUES_PER_VIDEO)
      : [];
    const sfxCueCount = activeSfxSlides.length;
    const sfxResolved: ResolvedSfxUsage[] = activeSfxSlides.map((s) => {
      const cue = s.sfxCue!;
      const hit = resolveLocalSfxAsset(opts.sfxDir, cue);
      if (hit) {
        const hinted = opts.sfxSourceHints?.get(cue);
        return { cue, source: hinted ?? hit.source, filePath: hit.filePath };
      }
      return { cue, source: 'skipped_missing' };
    });
    const realSfxCount = sfxResolved.filter((s) => s.source !== 'skipped_missing').length;
    let topTitleOverlayPath: string | null = null;
    if (opts.topHookTitle?.trim()) {
      const titlePngPath = join(tempDir, 'top_hook_title.png');
      const titleRes = await renderTopTitleOverlayPng({
        title: opts.topHookTitle.trim(),
        outputPath: titlePngPath,
        width,
        height,
        fontsDir: opts.fontsDir,
      });
      if (titleRes.ok) {
        topTitleOverlayPath = titlePngPath;
      }
    }
    let climaxDropWindow: { startSec: number; endSec: number } | null = null;
    if (typeof opts.climaxDropSlotIndex === 'number' && Number.isFinite(opts.climaxDropSlotIndex)) {
      const dropSlide = timeline.slides.find((s) => s.index === opts.climaxDropSlotIndex)
        ?? timeline.slides[opts.climaxDropSlotIndex - 1];
      if (dropSlide && dropSlide.slideStartSec > 0.35) {
        climaxDropWindow = {
          startSec: Number(Math.max(0, dropSlide.slideStartSec - 3.0).toFixed(3)),
          endSec: Number(dropSlide.slideStartSec.toFixed(3)),
        };
      }
    }
    const bgmPath = opts.bgm?.path && existsSync(opts.bgm.path) ? resolve(opts.bgm.path) : null;
    const bgmStartOffsetSec = bgmPath ? await detectBgmIntroSilenceSec(tools.ffmpeg, bgmPath, opts.signal) : 0;
    const renderArgs = buildNarratedVideoArgs({
      timeline,
      mergedVoiceoverWavPath,
      bgmPath,
      outputVideoPath,
      width,
      height,
      fps,
      motionMode,
      crossfadeSec,
      mix,
      subtitleOverlays,
      topTitleOverlayPath,
      climaxDropWindow,
      enableSfx,
      ...(opts.sfxDir ? { sfxDir: opts.sfxDir } : {}),
      ...(bgmStartOffsetSec > 0 ? { bgmStartOffsetSec } : {}),
    });

    await execFileAsync(tools.ffmpeg, renderArgs, { timeout: RENDER_TIMEOUT_MS, maxBuffer: MAX_BUFFER, signal: opts.signal });

    const probe = await inspectVideo(tools, outputVideoPath, opts.signal);
    if (probe.width !== width || probe.height !== height) {
      return { ok: false, error: `rendered video dimensions ${probe.width}x${probe.height} do not match ${width}x${height}` };
    }
    if (probe.videoCodec !== 'h264' || probe.pixelFormat !== 'yuv420p') {
      return { ok: false, error: `unexpected rendered video encoding: ${probe.videoCodec}/${probe.pixelFormat}` };
    }
    if ((mergedVoiceoverWavPath || bgmPath || realSfxCount > 0) && probe.audioCodec !== 'aac') {
      return { ok: false, error: `expected AAC audio track, got ${probe.audioCodec || 'none'}` };
    }
    if (probe.sizeBytes < 1024) {
      return { ok: false, error: 'rendered video file is unexpectedly small or empty' };
    }
    const videoDigest = await sha256File(outputVideoPath, opts.signal);

    return {
      ok: true,
      outputVideoPath,
      mergedVoiceoverWavPath: opts.mergedVoiceoverWavPath && mergedVoiceoverWavPath ? mergedVoiceoverWavPath : null,
      srtPath: timeline.srtPath,
      timelinePath: timeline.timelinePath,
      videoDigest,
      probe,
      mix,
      motionMode,
      ...(subtitleOverlays.length > 0 ? { subtitlesBurned: true, burnedCueCount: subtitleOverlays.length } : {}),
      ...(sfxCueCount > 0 ? { sfxCueCount, sfxResolved } : {}),
      bgmUsed: opts.bgm && bgmPath ? { path: bgmPath, name: opts.bgm.name, source: opts.bgm.source } : null,
      ffmpegVersion: tools.version,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `narrated video render failed: ${msg.slice(0, 320)}` };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Post-render health check for narrated MP4 (v3 Phase 5):
 * verifies video stream geometry, audio presence, and silence-gap health (<= 0.38s hard threshold).
 */
export async function runRenderedVideoHealthCheck(params: {
  videoPath: string;
  voiceoverWavPath?: string | null;
  maxAllowedSilenceGapSec?: number;
  timeline?: VoiceoverTimeline | null;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
}): Promise<RenderedVideoHealthReport> {
  const checkedAt = new Date().toISOString();
  const issues: string[] = [];
  const maxGapLimit = params.maxAllowedSilenceGapSec ?? 0.95;
  const maxSlideDurationSec = params.timeline?.slides?.length
    ? Number(Math.max(...params.timeline.slides.map((s) => s.slideDurationSec)).toFixed(3))
    : undefined;
  const alignmentSource = params.timeline?.alignmentSource;
  if (!params.videoPath || !existsSync(params.videoPath)) {
    return {
      passed: false,
      checkedAt,
      durationSec: 0,
      width: 0,
      height: 0,
      maxSilenceGapSec: 0,
      meanVolumeDb: null,
      maxVolumeDb: null,
      ...(maxSlideDurationSec !== undefined ? { maxSlideDurationSec } : {}),
      ...(alignmentSource ? { alignmentSource } : {}),
      issues: ['rendered MP4 file missing on disk'],
    };
  }
  let width = 0;
  let height = 0;
  let durationSec = 0;
  let maxSilenceGapSec = 0;
  let meanVolumeDb: number | null = null;
  let maxVolumeDb: number | null = null;
  try {
    const tools = await discoverTools(params.ffmpegPath, params.ffprobePath);
    const probe = await inspectVideo(tools, params.videoPath, params.signal);
    width = probe.width;
    height = probe.height;
    durationSec = probe.durationSec;
    if (width <= 0 || height <= 0 || durationSec <= 0) {
      issues.push('invalid video stream dimensions or zero duration');
    }
    const audioInspectTarget = params.voiceoverWavPath && existsSync(params.voiceoverWavPath)
      ? params.voiceoverWavPath
      : params.videoPath;
    const audioHealth = await inspectVoiceoverAudioHealth(audioInspectTarget, {
      ffmpegPath: tools.ffmpeg,
      maxAllowedGapSec: maxGapLimit,
    });
    maxSilenceGapSec = audioHealth.maxSilenceGapSec;
    meanVolumeDb = audioHealth.rmsDb;
    maxVolumeDb = audioHealth.maxVolumeDb;
    if (!audioHealth.ok) {
      issues.push(...audioHealth.warnings);
    }
  } catch (err) {
    issues.push(`health check probe error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    passed: issues.length === 0,
    checkedAt,
    durationSec,
    width,
    height,
    maxSilenceGapSec,
    meanVolumeDb,
    maxVolumeDb,
    ...(maxSlideDurationSec !== undefined ? { maxSlideDurationSec } : {}),
    ...(alignmentSource ? { alignmentSource } : {}),
    issues,
  };
}
