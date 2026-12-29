/**
 * Shared FFmpeg / ffprobe discovery, media inspection, and streaming SHA-256 helpers
 * extracted from the retired legacy `core/video/` World so Creator Ops video pipelines
 * (`narrated-video.ts`, `voiceover-engine.ts`) remain completely self-contained.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;

export interface Tools {
  ffmpeg: string;
  ffprobe: string;
  version: string;
}

export interface Probe {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  sizeBytes: number;
  videoCodec: string;
  pixelFormat: string;
  audioCodec: string | null;
}

export class RenderFailure extends Error {}

const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

function locate(binary: string): string {
  const resourcePaths = resourcesPath
    ? [join(resourcesPath, 'ffmpeg', binary), join(resourcesPath, 'bin', binary)]
    : [];
  const paths = [
    ...resourcePaths,
    ...(process.platform === 'darwin' ? [join('/opt/homebrew/bin', binary), join('/usr/local/bin', binary)] : []),
    ...(process.platform !== 'win32' ? [join('/usr/bin', binary)] : []),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, binary)),
  ];
  return paths.find((path) => existsSync(path)) ?? binary;
}

/** Locates FFmpeg and ffprobe from explicit overrides, env vars, packaged/common locations, or PATH. */
export async function discoverTools(configured?: string, configuredProbe?: string): Promise<Tools> {
  const ffmpeg =
    configured?.trim() ||
    process.env.COOPANION_FFMPEG ||
    locate(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const siblingProbe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (_match, extension = '') => `ffprobe${extension}`);
  const ffprobe =
    configuredProbe?.trim() ||
    process.env.COOPANION_FFPROBE ||
    (siblingProbe !== ffmpeg && existsSync(siblingProbe)
      ? siblingProbe
      : locate(process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'));
  try {
    const { stdout } = await run(ffmpeg, ['-version'], { timeout: 10_000, maxBuffer: MAX_BUFFER });
    const version = String(stdout).split('\n')[0]?.trim() ?? '';
    await run(ffprobe, ['-version'], { timeout: 10_000, maxBuffer: MAX_BUFFER });
    return { ffmpeg, ffprobe, version };
  } catch (error) {
    throw new RenderFailure(`FFmpeg was not found (${ffmpeg}): ${(error as Error).message}`);
  }
}

const probeOf = (json: string): Probe => {
  const parsed = JSON.parse(json) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video') ?? {};
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const rate = String(video.avg_frame_rate ?? '0/1').split('/').map(Number);
  return {
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    fps: rate[0] && rate[1] ? Number((rate[0] / rate[1]).toFixed(3)) : 0,
    durationSec: Number(parsed.format?.duration) || 0,
    sizeBytes: Number(parsed.format?.size) || 0,
    videoCodec: String(video.codec_name ?? ''),
    pixelFormat: String(video.pix_fmt ?? ''),
    audioCodec: audio ? String(audio.codec_name ?? '') : null,
  };
};

/** Probes a media file via ffprobe and returns normalized stream/container metadata. */
export async function inspectVideo(tools: Tools, file: string, signal?: AbortSignal): Promise<Probe> {
  const { stdout } = await run(
    tools.ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { timeout: 30_000, maxBuffer: MAX_BUFFER, signal },
  );
  return probeOf(String(stdout));
}

/** Computes the streaming SHA-256 hex digest of a file on disk. */
export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolveHash, reject) => {
    const stream = createReadStream(file, signal ? { signal } : undefined);
    stream.on('data', (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    stream.once('error', reject);
    stream.once('end', resolveHash);
  });
  return hash.digest('hex');
}
