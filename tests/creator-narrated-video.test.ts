import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverTools } from '../core/media/ffmpeg-tools.ts';
import { wrapTextForSatori } from '../core/worlds/creator/shared/cover-renderer.ts';
import { buildMergedVoiceoverArgs } from '../core/worlds/creator/tracks/douyin/narrated-video.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import {
  CREATOR_DIRECT_DOMAINS,
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  DEFAULT_NARRATED_VIDEO_MIX,
  DEFAULT_STORY_VOICE_INSTRUCT,
  DEFAULT_STORY_VOICE_SPEED,
  DEFAULT_VOICEOVER_LEAD_SEC,
  STORY_PAUSE_BEAT_TURN_SEC,
  STORY_PAUSE_SAME_SCENE_SEC,
  STORY_VOICEOVER_INTER_SLIDE_LEAD_SEC,
  STORY_VOICEOVER_PAD_SEC,
  alignCuesWithSilenceMidpoints,
  buildContinuousStoryVoiceover,
  buildNarratedVideoArgs,
  buildVoiceoverSrt,
  buildVoiceoverTimeline,
  checkCreatorNetworkPreflight,
  compressInternalSilences,
  dbToLinearVolume,
  detectInternalSilenceMidpoints,
  exportJianyingDraft,
  fetchAndCacheOnlineBgm,
  formatSrtTimestamp,
  inspectVoiceoverAudioHealth,
  looksLikeValidAudioBuffer,
  mapMoodToInstrumentalQuery,
  measureWavTailRmsDb,
  normalizeMixConfig,
  parseWavDurationSec,
  renderNarratedVideo,
  resolveBgmAsset,
  sanitizeVoiceoverLine,
  splitSubtitleCuesForSlide,
  synthesizeXiVoiceoverLine,
  trimAudioSilence,
} from '../core/worlds/creator/index.ts';

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Writes a valid 16-bit mono PCM WAV sine tone of exact duration for offline audio/FFmpeg tests. */
function writeSyntheticWav(filePath: string, durationSec: number, freqHz = 440, sampleRate = 24000): void {
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 9000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  writeFileSync(filePath, buf);
}

/** Minimal valid solid-color 1x1 PNG (FFmpeg scales it cleanly to 1080x1440). */
const SOLID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function writeSamplePng(filePath: string): void {
  writeFileSync(filePath, Buffer.from(SOLID_PNG_BASE64, 'base64'));
}

describe('Creator Route C: Voiceover engine, BGM mix, Jianying draft & Douyin video upload', () => {
  it('sanitizes spoken lines, parses WAV durations, formats SRT, and matches mood BGM tracks', async () => {
    expect(sanitizeVoiceoverLine('**晚风**吹过窗边 #日常陪伴 https://example.com\n真的好舒服')).toBe('晚风吹过窗边，真的好舒服');
    expect(formatSrtTimestamp(65.432)).toBe('00:01:05,432');

    const root = makeTempDir('creator-vo-unit-');
    const wavPath = join(root, 'tone.wav');
    writeSyntheticWav(wavPath, 1.5, 440);
    expect(parseWavDurationSec(wavPath)).toBeCloseTo(1.5, 2);

    const bgmDir = join(root, 'bgm');
    mkdirSync(bgmDir, { recursive: true });
    writeSyntheticWav(join(bgmDir, 'morning_acoustic.wav'), 3.0, 220);
    writeSyntheticWav(join(bgmDir, '深夜治愈钢琴_soft.wav'), 4.0, 330);

    const matched = await resolveBgmAsset({ bgmDir, mood: '深夜治愈钢琴' });
    expect(matched.selected?.source).toBe('mood_match');
    expect(matched.selected?.name).toBe('深夜治愈钢琴_soft.wav');
    expect(matched.selected?.durationSec).toBeCloseTo(4.0, 2);

    const explicit = await resolveBgmAsset({ bgmDir, explicitPath: 'morning_acoustic.wav' });
    expect(explicit.selected?.source).toBe('explicit');
    expect(explicit.selected?.name).toBe('morning_acoustic.wav');

    const emptyRes = await resolveBgmAsset({ bgmDir: join(root, 'missing-bgm') });
    expect(emptyRes.selected).toBeNull();
    expect(emptyRes.availableTracks).toEqual([]);

    // Jianying Pro local cached BGM discovery + resourceId lookup via downLoadcfg
    const jianyingCacheDir = join(root, 'jianying-music-cache');
    mkdirSync(jianyingCacheDir, { recursive: true });
    writeSyntheticWav(join(jianyingCacheDir, 'cached_track_a.wav'), 1.0, 220);
    writeSyntheticWav(join(jianyingCacheDir, 'cached_track_b.wav'), 2.0, 330);
    writeFileSync(
      join(jianyingCacheDir, 'downLoadcfg'),
      JSON.stringify({ list: [{ path: 'cached_track_a.wav', resourceId: '7216516627171412796' }] }),
      'utf8',
    );
    const jianyingFallback = await resolveBgmAsset({
      bgmDir: join(root, 'empty-local-bgm'),
      extraBgmDirs: [jianyingCacheDir],
    });
    expect(jianyingFallback.selected?.source).toBe('jianying_cache');
    expect(jianyingFallback.selected?.name).toBe('cached_track_b.wav');
    expect(jianyingFallback.jianyingCachedTracks.length).toBe(2);

    const jianyingByResourceId = await resolveBgmAsset({
      bgmDir: join(root, 'empty-local-bgm'),
      extraBgmDirs: [jianyingCacheDir],
      explicitPath: '7216516627171412796',
    });
    expect(jianyingByResourceId.selected?.source).toBe('explicit');
    expect(jianyingByResourceId.selected?.name).toBe('cached_track_a.wav');
  });

  it('enforces Jianying domestic DIRECT domains in creator network preflight', async () => {
    expect(CREATOR_DIRECT_DOMAINS).toContain('*.jianying.com');
    expect(CREATOR_DIRECT_DOMAINS).toContain('*.ulikecam.com');
    expect(CREATOR_DIRECT_DOMAINS).toContain('*.capcut.cn');

    const proxiedJianying = await checkCreatorNetworkPreflight({
      resolveRoute: async (url) => ({
        proxy: url.includes('gemini') || url.includes('jianying') ? 'http://127.0.0.1:7897' : null,
        rule: url.includes('gemini') || url.includes('jianying') ? 'proxy' : 'direct',
      }),
    });
    expect(proxiedJianying.jianying.ok).toBe(false);
    expect(proxiedJianying.ok).toBe(false);
    expect(proxiedJianying.warnings.some((w) => w.includes('jianying.com'))).toBe(true);

    const directJianying = await checkCreatorNetworkPreflight({
      resolveRoute: async (url) => ({
        proxy: url.includes('gemini') ? 'http://127.0.0.1:7897' : null,
        rule: url.includes('gemini') ? 'proxy' : 'direct',
      }),
    });
    expect(directJianying.jianying.ok).toBe(true);
    expect(directJianying.ok).toBe(true);
  });

  it('maps Chinese moods and downloads + caches instrumental BGM from online Openverse API (mocked, offline)', async () => {
    expect(mapMoodToInstrumentalQuery('深夜治愈钢琴')).toContain('piano');
    expect(mapMoodToInstrumentalQuery('深夜治愈钢琴')).toContain('instrumental');
    expect(mapMoodToInstrumentalQuery('咖啡馆 lo-fi')).toContain('lofi');

    const root = makeTempDir('creator-online-bgm-');
    const wavSamplePath = join(root, 'sample.wav');
    writeSyntheticWav(wavSamplePath, 1.5, 330);
    const wavBytes = readFileSync(wavSamplePath);
    expect(looksLikeValidAudioBuffer(wavBytes)).toBe(true);
    expect(looksLikeValidAudioBuffer(Buffer.from('<html>404</html>', 'utf8'))).toBe(false);

    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.startsWith('https://api.openverse.org/v1/audio/')) {
        return new Response(JSON.stringify({
          results: [
            {
              id: 'vocal-skip',
              title: 'Pop Vocal Singing Track',
              url: 'https://cdn.example/vocal.wav',
              creator: 'Singer',
              license: 'by',
              provider: 'jamendo',
              filetype: 'wav',
              duration: 90_000,
              tags: [{ name: 'vocal' }],
            },
            {
              id: 'piano-best',
              title: 'Warm Night Piano',
              url: 'https://cdn.example/warm_piano.wav',
              foreign_landing_url: 'https://www.jamendo.com/track/12345',
              creator: 'Makesound',
              license: 'by',
              license_url: 'https://creativecommons.org/licenses/by/4.0/',
              attribution: '"Warm Night Piano" by Makesound (CC BY)',
              provider: 'jamendo',
              filetype: 'wav',
              duration: 120_000,
              tags: [{ name: 'instrumental' }, { name: 'piano' }, { name: 'calm' }],
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://cdn.example/warm_piano.wav') {
        return new Response(wavBytes, { status: 200, headers: { 'content-type': 'audio/wav' } });
      }
      return new Response('not found', { status: 404 });
    };

    const cacheDir = join(root, 'bgm', 'online');
    const first = await fetchAndCacheOnlineBgm({
      mood: '深夜治愈钢琴',
      cacheDir,
      fetchImpl: mockFetch,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.cacheHit).toBe(false);
    expect(first.asset.source).toBe('online_library');
    expect(first.track.id).toBe('piano-best');
    expect(existsSync(first.asset.path)).toBe(true);
    expect(existsSync(first.metaPath)).toBe(true);

    // Second call hits local disk cache without re-downloading audio bytes
    const dlCountBefore = fetchedUrls.filter((u) => u.includes('warm_piano.wav')).length;
    const second = await fetchAndCacheOnlineBgm({
      mood: '深夜治愈钢琴',
      cacheDir,
      fetchImpl: mockFetch,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.cacheHit).toBe(true);
    expect(fetchedUrls.filter((u) => u.includes('warm_piano.wav')).length).toBe(dlCountBefore);
  });

  it('builds FFmpeg filter graphs with loudness normalization, adjustable BGM dB, sidechain ducking, and normalize=0', async () => {
    const root = makeTempDir('creator-ffargs-');
    const img1 = join(root, 'slide_01.png');
    const img2 = join(root, 'slide_02.png');
    writeSamplePng(img1);
    writeSamplePng(img2);

    const built = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '今天窗外的云慢慢飘过去了。' },
        { imagePath: img2, voiceText: '留给自己一点发呆的时间吧。' },
      ],
      {
        outputDir: join(root, 'vo'),
        synthesizeLineImpl: async ({ outputWavPath }) => {
          writeSyntheticWav(outputWavPath, 1.8, 520);
          return { ok: true, durationSec: 1.8 };
        },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const srt = buildVoiceoverSrt(built.timeline.slides);
    expect(srt).toContain('今天窗外的云慢慢飘过去了');
    expect(srt).not.toContain('今天窗外的云慢慢飘过去了。');
    expect(srt).toContain('留给自己一点发呆的时间吧');

    const mix = normalizeMixConfig({ voiceGainDb: 2, bgmGainDb: -20, bgmDucking: true });
    expect(mix).toMatchObject({ voiceGainDb: 2, bgmGainDb: -20, bgmDucking: true });
    expect(DEFAULT_NARRATED_VIDEO_MIX.bgmGainDb).toBe(-20);

    const args = buildNarratedVideoArgs({
      timeline: built.timeline,
      mergedVoiceoverWavPath: join(root, 'merged.wav'),
      bgmPath: join(root, 'bgm.wav'),
      outputVideoPath: join(root, 'out.mp4'),
      width: 1080,
      height: 1440,
      fps: 30,
      motionMode: 'subtle_zoom',
      crossfadeSec: 0.3,
      mix,
    });
    const filterIdx = args.indexOf('-filter_complex');
    expect(filterIdx).toBeGreaterThan(-1);
    const graph = args[filterIdx + 1]!;
    expect(graph).toContain('loudnorm=I=-16:TP=-2.0:LRA=11,volume=2dB');
    expect(graph).toContain('volume=-20dB');
    expect(graph).toContain('sidechaincompress=threshold=0.04:ratio=2.2:attack=25:release=900');
    expect(graph).toContain('amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95');
    expect(graph).toContain('xfade=transition=fade');
    expect(graph).toContain('zoompan=');
  });

  it('renders a real vertical MP4 with Xi voiceover + ducked BGM and exports an isolated Jianying draft', async () => {
    let hasFfmpeg = true;
    try {
      await discoverTools();
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const root = makeTempDir('creator-real-render-');
    const img1 = join(root, 'slide_01.png');
    const img2 = join(root, 'slide_02.png');
    const bgmFile = join(root, 'soft_piano.wav');
    writeSamplePng(img1);
    writeSamplePng(img2);
    writeSyntheticWav(bgmFile, 3.0, 261.63);

    const built = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '第一页，今天光影刚刚好。' },
        { imagePath: img2, voiceText: '第二页，配着音乐慢慢看。' },
      ],
      {
        outputDir: join(root, 'voiceover'),
        synthesizeLineImpl: async ({ outputWavPath }) => {
          writeSyntheticWav(outputWavPath, 1.2, 440);
          return { ok: true, durationSec: 1.2 };
        },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const outMp4 = join(root, 'final', 'narrated_video.mp4');
    const mergedWav = join(root, 'voiceover', 'voiceover_merged.wav');
    const rendered = await renderNarratedVideo({
      timeline: built.timeline,
      outputVideoPath: outMp4,
      mergedVoiceoverWavPath: mergedWav,
      bgm: { path: bgmFile, name: 'soft_piano.wav', source: 'explicit', durationSec: 3.0 },
      width: 540,
      height: 720,
      fps: 24,
      motionMode: 'static_fade',
      mix: { voiceGainDb: 0, bgmGainDb: -18, bgmDucking: true },
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(existsSync(outMp4)).toBe(true);
    expect(existsSync(mergedWav)).toBe(true);
    expect(rendered.probe.width).toBe(540);
    expect(rendered.probe.height).toBe(720);
    expect(rendered.probe.videoCodec).toBe('h264');
    expect(rendered.probe.audioCodec).toBe('aac');
    expect(rendered.probe.durationSec).toBeGreaterThan(4.0);

    // Export lightweight Jianying draft & verify isolated install without modifying sibling encrypted drafts.
    const fakeJianyingRoot = join(root, 'fake-jianying-root');
    mkdirSync(join(fakeJianyingRoot, 'existing_encrypted_draft'), { recursive: true });
    const encryptedSentinel = 'ENCRYPTED_EXISTING_DRAFT_DO_NOT_TOUCH';
    writeFileSync(join(fakeJianyingRoot, 'existing_encrypted_draft', 'draft_info.json'), encryptedSentinel, 'utf8');

    const exported = exportJianyingDraft({
      draftName: 'dy_route_c_test',
      timeline: built.timeline,
      outputRootDir: join(root, 'jianying_draft'),
      mergedVoiceoverWavPath: mergedWav,
      bgm: { path: bgmFile, name: 'soft_piano.wav', source: 'explicit', durationSec: 3.0 },
      width: 1080,
      height: 1440,
      mix: { voiceGainDb: 0, bgmGainDb: -18, bgmDucking: true },
      installToJianyingRoot: fakeJianyingRoot,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    expect(existsSync(join(exported.draftDir, 'draft_content.json'))).toBe(true);
    expect(existsSync(join(exported.draftDir, 'draft_info.json'))).toBe(true);
    expect(existsSync(join(exported.draftDir, 'draft_meta_info.json'))).toBe(true);
    expect(existsSync(join(exported.importPackDir, 'IMPORT_GUIDE.md'))).toBe(true);
    expect(existsSync(join(exported.importPackDir, 'xi_voiceover_full.wav'))).toBe(true);
    expect(exported.installedDraftDir).toBe(join(fakeJianyingRoot, 'dy_route_c_test'));
    expect(readFileSync(join(fakeJianyingRoot, 'existing_encrypted_draft', 'draft_info.json'), 'utf8')).toBe(encryptedSentinel);

    const parsedDraft = JSON.parse(readFileSync(join(exported.draftDir, 'draft_info.json'), 'utf8')) as {
      tracks: Array<{ type: string; segments: Array<{ volume?: number }> }>;
    };
    const videoTrack = parsedDraft.tracks.find((t) => t.type === 'video');
    const audioTracks = parsedDraft.tracks.filter((t) => t.type === 'audio');
    const textTrack = parsedDraft.tracks.find((t) => t.type === 'text');
    expect(videoTrack?.segments.length).toBe(2);
    expect(audioTracks.length).toBe(2);
    expect(audioTracks[0]?.segments[0]?.volume).toBeCloseTo(1.0, 3);
    expect(audioTracks[1]?.segments[0]?.volume).toBeCloseTo(dbToLinearVolume(-18), 3);
    expect(textTrack?.segments.length).toBe(2);
  });

  it('wires CreatorWorld render_narrated_video -> creator_prepare_review -> Douyin video publish & BrowserWorld staging', async () => {
    let hasFfmpeg = true;
    try {
      await discoverTools();
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const root = makeTempDir('creator-world-video-');
    const workspaceDir = join(root, 'workspace');
    const runtimeDir = join(root, 'runtime');
    const mediaDir = join(root, 'video-media');
    mkdirSync(join(workspaceDir, 'creator-ops', 'assets', 'bgm'), { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    writeSyntheticWav(join(workspaceDir, 'creator-ops', 'assets', 'bgm', '晚风轻钢琴.wav'), 3.0, 293.66);

    const bridgeCalls: Array<{ op: string; args: Record<string, unknown> }> = [];
    const fakeBridge: BrowserTransport = {
      call: async (op, args = {}) => {
        bridgeCalls.push({ op, args });
        if (op === 'douyin-prepare-post') {
          return { status: 'OK', stage: 'draft_ready', mediaMode: args.mediaMode, account: { matched: true } };
        }
        if (op === 'douyin-publish-post') {
          return { ok: true, status: 'PUBLISHED', submittedClick: true };
        }
        if (op === 'douyin-check-posts') {
          return { matchedPost: { postId: 'aweme_video_001', postUrl: 'https://www.douyin.com/video/aweme_video_001', status: 'PUBLISHED' } };
        }
        return { ok: true };
      },
      onEvent: () => () => undefined,
    };

    const browserWorld = new BrowserWorld({
      bridge: fakeBridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir,
      mediaDir,
    });

    const creatorWorld = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({
        ...DEFAULT_CREATOR_CONFIG,
        enabled: true,
        autonomyLevel: 'L1',
        douyinAutonomousPublish: true,
        douyinMaxPostsPerDay: 2,
        douyinAccountName: '@肥鱼本鱼',
      }),
      workspaceDir,
      runtimeDir,
      disableBackgroundTimers: true,
      resolveRoute: async () => ({ proxy: null, rule: 'DIRECT' }),
      synthesizeLineImpl: async ({ outputWavPath }) => {
        writeSyntheticWav(outputWavPath, 1.2, 480);
        return { ok: true, durationSec: 1.2 };
      },
      douyinBrowserPublisher: (req) => browserWorld.executeVerifiedCreatorDouyinPublish(req),
    });

    const tools = new Map(creatorWorld.tools().map((t) => [t.name, t]));
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await tools.get(name)!.handler(args, {} as never);
      const text = typeof res === 'string' ? res : res.text;
      return JSON.parse(text) as Record<string, unknown>;
    };

    // 1. Initialize Douyin task and create 2 programmatic cards synced to final/
    await callTool('creator_task', {
      action: 'init',
      track: 'douyin-companion',
      taskId: 'dy_video_01',
      targetAccount: '@肥鱼本鱼',
      topic: '晚风散步切片',
      title: '今天的晚风好温柔',
      body: '我傍晚在窗边看了好一会儿晚霞，风吹过来的时候什么烦心事都轻了一点。',
      tags: ['日常切片', '晚风'],
    });
    await callTool('creator_postprocess', {
      action: 'render_styled_card',
      track: 'douyin-companion',
      taskId: 'dy_video_01',
      templateId: 'card_journal_note',
      themeId: 'editorial_cream',
      headline: '晚风吹过的时候',
      noteLines: ['不用急着赶路，风吹过来的时候就已经很好了。'],
      syncToFinalIndex: 1,
    });
    await callTool('creator_postprocess', {
      action: 'render_styled_card',
      track: 'douyin-companion',
      taskId: 'dy_video_01',
      templateId: 'card_manifesto_quote',
      themeId: 'midnight_amber',
      headline: '慢慢来也很好',
      syncToFinalIndex: 2,
    });

    // 2. Render narrated video + Jianying draft
    const vidRes = await callTool('creator_postprocess', {
      action: 'render_narrated_video',
      track: 'douyin-companion',
      taskId: 'dy_video_01',
      voiceoverLines: ['今天傍晚的风特别温柔。', '不用急着赶路，慢慢来也很好。'],
      bgmMood: '晚风钢琴',
      voiceGainDb: 0,
      bgmGainDb: -18,
      bgmDucking: true,
      motionMode: 'static_fade',
      width: 540,
      height: 720,
      alsoExportJianyingDraft: true,
    });
    expect(vidRes.ok).toBe(true);
    expect(typeof vidRes.outputVideoPath).toBe('string');
    expect(existsSync(String(vidRes.outputVideoPath))).toBe(true);
    expect((vidRes.bgmUsed as { name?: string })?.name).toBe('晚风轻钢琴.wav');

    // 3. Prepare review (marks READY with contentHash bound to finalVideoPath)
    const revRes = await callTool('creator_prepare_review', {
      track: 'douyin-companion',
      taskId: 'dy_video_01',
      skipAlbumCoherence: true,
    });
    expect(revRes.ok).toBe(true);

    // 4. Publish via Douyin autonomous video channel
    const pubRes = await callTool('creator_publish', {
      track: 'douyin-companion',
      taskId: 'dy_video_01',
    });
    expect(pubRes.ok).toBe(true);
    expect(pubRes.mediaMode).toBe('video');

    const prepCall = bridgeCalls.find((c) => c.op === 'douyin-prepare-post');
    expect(prepCall?.args.mediaMode).toBe('video');
    expect(prepCall?.args.video).toBe('creator-publish/dy_video_01/narrated_video.mp4');
    expect(prepCall?.args.music).toBe('');
    expect(existsSync(join(mediaDir, 'creator-publish', 'dy_video_01', 'narrated_video.mp4'))).toBe(true);

    const publishCall = bridgeCalls.find((c) => c.op === 'douyin-publish-post');
    expect(publishCall?.args.requireMusic).toBe(false);

    // 5. Ensure xhs-coffee remains strictly graphic-only
    await callTool('creator_task', {
      action: 'init',
      track: 'xhs-coffee',
      taskId: 'xhs_guard_01',
      targetAccount: '咖啡日记',
      topic: '手冲耶加雪菲',
    });
    const xhsRaw = await tools.get('creator_postprocess')!.handler({
      action: 'render_narrated_video',
      track: 'xhs-coffee',
      taskId: 'xhs_guard_01',
    }, {} as never);
    const xhsText = typeof xhsRaw === 'string' ? xhsRaw : xhsRaw.text;
    expect(xhsText).toMatch(/Error:.*xhs-coffee/i);
  });

  it('normalizes full-range JPEG slides (yuvj*) to TV-range h264/yuv420p for both motion modes', async () => {
    let tools: { ffmpeg: string; ffprobe: string };
    try {
      tools = await discoverTools();
    } catch {
      return;
    }

    const root = makeTempDir('creator-jpeg-yuv420p-');
    const slide1 = join(root, 'slot_01.jpg');
    const slide2 = join(root, 'slot_02.jpg');
    execFileSync(tools.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x480:duration=1', '-frames:v', '1', slide1]);
    execFileSync(tools.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x480:duration=1', '-frames:v', '1', slide2]);

    const built = await buildVoiceoverTimeline(
      [
        { imagePath: slide1, voiceText: '第一句' },
        { imagePath: slide2, voiceText: '第二句' },
      ],
      {
        outputDir: join(root, 'vo'),
        synthesizeLineImpl: async ({ outputWavPath }) => {
          writeSyntheticWav(outputWavPath, 1.0, 440);
          return { ok: true, durationSec: 1.0 };
        },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    for (const motionMode of ['static_fade', 'subtle_zoom'] as const) {
      const res = await renderNarratedVideo({
        timeline: built.timeline,
        outputVideoPath: join(root, `out_${motionMode}.mp4`),
        width: 480,
        height: 640,
        fps: 24,
        motionMode,
        crossfadeSec: 0.2,
      });
      expect(res.ok, motionMode).toBe(true);
      if (res.ok) {
        expect(res.probe.videoCodec).toBe('h264');
        expect(res.probe.pixelFormat).toBe('yuv420p');
      }
    }
  }, 30_000);

  it('protects English/numeric tokens, CJK word boundaries, and expressive punctuation in subtitle segmentation', () => {
    expect(DEFAULT_VOICEOVER_LEAD_SEC).toBe(0.1);

    // Protects English/numeric tokens (ChatGPT, GPT-4o, v2.5) from mid-token splitting
    const techCues = splitSubtitleCuesForSlide(
      '昨天我用ChatGPT和GPT-4o测试了v2.5的新版本效果特别明显',
      0.1,
      4.1,
      { maxCharsPerCue: 14 },
    );
    const joinedTech = techCues.map((c) => c.text).join('|');
    expect(joinedTech).toContain('ChatGPT');
    expect(joinedTech).toContain('GPT-4o');
    expect(joinedTech).toContain('v2.5');
    for (const c of techCues) {
      expect([...c.text].length).toBeLessThanOrEqual(14);
    }

    // Uses Intl.Segmenter word boundary so "高一学生" is not split mid-word
    const wordCues = splitSubtitleCuesForSlide(
      '这个发明竟然出自一位高一学生的课后随手实验',
      0.1,
      3.5,
      { maxCharsPerCue: 12 },
    );
    expect(wordCues.some((c) => c.text.includes('高一') && !c.text.includes('高一学生'))).toBe(false);
    expect(wordCues.some((c) => c.text.includes('高一学生'))).toBe(true);

    // Preserves expressive ！/？ and merges short clauses with comma without merging past terminal ！
    const exprCues = splitSubtitleCuesForSlide(
      '大石头，好用！敲骨头，棒棒！',
      0.1,
      3.0,
      { maxCharsPerCue: 14 },
    );
    expect(exprCues.map((c) => c.text)).toEqual(['大石头，好用！', '敲骨头，棒棒！']);

    // Protects digit-prefixed tokens (00后, 2.5D, 4K) in subtitle splitting
    const eraCues = splitSubtitleCuesForSlide(
      '连00后都用2.5D和4K画面做了对比测试实验',
      0.1,
      3.2,
      { maxCharsPerCue: 12 },
    );
    const joinedEra = eraCues.map((c) => c.text).join('|');
    expect(joinedEra).toContain('00后');
    expect(joinedEra).toContain('2.5D');
    expect(joinedEra).toContain('4K');

    // Satori line wrapper never splits protected English/compound tokens or orphans punctuation
    const wrapped = wrapTextForSatori('大石头，好用！高一学生用ChatGPT破局', 14, ['高一学生']);
    expect(wrapped.length).toBe(2);
    expect(wrapped.join('|')).toContain('ChatGPT');
    expect(wrapped.join('|')).toContain('高一学生');
    for (const line of wrapped) {
      expect([...line].length).toBeLessThanOrEqual(14);
      expect(/^[，,。！？!?;；：:、]/.test(line)).toBe(false);
    }
  });

  it('trims leading TTS silence with <0.15s fallback, aligns cues to internal silence midpoints, and supports P1 hooks', async () => {
    let hasFfmpeg = true;
    try {
      await discoverTools();
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const root = makeTempDir('creator-vo-silence-');
    const sampleRate = 24000;
    const writeSegmentedWav = (filePath: string, segments: Array<{ durationSec: number; freqHz: number }>) => {
      const totalSamples = segments.reduce((acc, s) => acc + Math.round(s.durationSec * sampleRate), 0);
      const dataBytes = totalSamples * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write('RIFF', 0, 'ascii');
      buf.writeUInt32LE(36 + dataBytes, 4);
      buf.write('WAVE', 8, 'ascii');
      buf.write('fmt ', 12, 'ascii');
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(sampleRate, 24);
      buf.writeUInt32LE(sampleRate * 2, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write('data', 36, 'ascii');
      buf.writeUInt32LE(dataBytes, 40);
      let cursor = 0;
      for (const seg of segments) {
        const count = Math.round(seg.durationSec * sampleRate);
        for (let i = 0; i < count; i++) {
          const val = seg.freqHz > 0 ? Math.round(Math.sin((2 * Math.PI * seg.freqHz * i) / sampleRate) * 9000) : 0;
          buf.writeInt16LE(val, 44 + (cursor + i) * 2);
        }
        cursor += count;
      }
      writeFileSync(filePath, buf);
    };

    // 1. Leading 0.5s silence + 1.0s tone -> trimmed down to ~1.0s
    const leadWav = join(root, 'leading_silence.wav');
    writeSegmentedWav(leadWav, [
      { durationSec: 0.5, freqHz: 0 },
      { durationSec: 1.0, freqHz: 440 },
    ]);
    const trimRes = await trimAudioSilence(leadWav);
    expect(trimRes.trimmed).toBe(true);
    expect(trimRes.durationSec).not.toBeNull();
    expect(trimRes.durationSec!).toBeLessThan(1.25);
    expect(trimRes.durationSec!).toBeGreaterThan(0.8);

    // 2. Pure silence WAV -> safety fallback (< 0.15s) preserves original file
    const pureSilenceWav = join(root, 'pure_silence.wav');
    writeSegmentedWav(pureSilenceWav, [{ durationSec: 0.8, freqHz: 0 }]);
    const fallbackRes = await trimAudioSilence(pureSilenceWav);
    expect(fallbackRes.trimmed).toBe(false);
    expect(fallbackRes.durationSec).toBeCloseTo(0.8, 1);

    // 3. Internal pause detection + cue boundary snapping
    const pausedWav = join(root, 'internal_pause.wav');
    writeSegmentedWav(pausedWav, [
      { durationSec: 1.0, freqHz: 440 },
      { durationSec: 0.36, freqHz: 0 },
      { durationSec: 1.0, freqHz: 520 },
    ]);
    const midpoints = await detectInternalSilenceMidpoints(pausedWav);
    expect(midpoints.length).toBeGreaterThanOrEqual(1);
    expect(midpoints[0]!).toBeGreaterThan(1.0);
    expect(midpoints[0]!).toBeLessThan(1.36);

    const rawCues = splitSubtitleCuesForSlide('第一句稍微长一点点，第二句稍微短', 0.1, 2.46, { maxCharsPerCue: 14 });
    expect(rawCues.length).toBe(2);
    const aligned = alignCuesWithSilenceMidpoints(rawCues, 0.1, 2.46, midpoints);
    expect(aligned[0]!.endSec).toBeCloseTo(0.1 + midpoints[0]!, 2);
    expect(aligned[1]!.startSec).toBeCloseTo(0.1 + midpoints[0]!, 2);

    // 4. P1 alignSlideImpl + verifySpeechImpl hooks in buildVoiceoverTimeline
    const slideImg = join(root, 'slide.png');
    writeSamplePng(slideImg);
    let alignCalled = false;
    let verifyCalled = false;
    const built = await buildVoiceoverTimeline(
      [{ imagePath: slideImg, voiceText: '大石头，好用！敲骨头，棒棒！' }],
      {
        outputDir: join(root, 'vo_hooks'),
        synthesizeLineImpl: async ({ outputWavPath }) => {
          writeSegmentedWav(outputWavPath, [
            { durationSec: 0.8, freqHz: 440 },
            { durationSec: 0.3, freqHz: 0 },
            { durationSec: 0.8, freqHz: 520 },
          ]);
          return { ok: true, durationSec: 1.9 };
        },
        alignSlideImpl: async ({ defaultCues }) => {
          alignCalled = true;
          return defaultCues.map((c) => ({ ...c, text: c.text }));
        },
        verifySpeechImpl: async () => {
          verifyCalled = true;
          return { ok: false, warning: 'mock_asr_mismatch' };
        },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(alignCalled).toBe(true);
    expect(verifyCalled).toBe(true);
    expect(built.timeline.slides[0]?.speechStartSec).toBeCloseTo(0.1, 2);
    expect(built.timeline.slides[0]?.speechVerifyWarning).toBe('mock_asr_mismatch');
    expect(built.timeline.alignmentSource).toBe('word_align');
  });

  it('v3 Phase 1: forwards instruct/speed, compresses >0.32s internal silences, enforces dynamic pause budget, and catches >0.38s gaps', async () => {
    let hasFfmpeg = true;
    try {
      await discoverTools();
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const root = makeTempDir('creator-vo-v3-p1-');
    const sampleRate = 24000;
    const writeSegmentedWav = (filePath: string, segments: Array<{ durationSec: number; freqHz: number }>) => {
      const totalSamples = segments.reduce((acc, s) => acc + Math.round(s.durationSec * sampleRate), 0);
      const dataBytes = totalSamples * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write('RIFF', 0, 'ascii');
      buf.writeUInt32LE(36 + dataBytes, 4);
      buf.write('WAVE', 8, 'ascii');
      buf.write('fmt ', 12, 'ascii');
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(sampleRate, 24);
      buf.writeUInt32LE(sampleRate * 2, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write('data', 36, 'ascii');
      buf.writeUInt32LE(dataBytes, 40);
      let cursor = 0;
      for (const seg of segments) {
        const count = Math.round(seg.durationSec * sampleRate);
        for (let i = 0; i < count; i++) {
          const val = seg.freqHz > 0 ? Math.round(Math.sin((2 * Math.PI * seg.freqHz * i) / sampleRate) * 9000) : 0;
          buf.writeInt16LE(val, 44 + (cursor + i) * 2);
        }
        cursor += count;
      }
      writeFileSync(filePath, buf);
    };

    // 1. synthesizeXiVoiceoverLine forwards instruct and speed, and validates non-0xFFFFFFFF WAV header
    const refWav = join(root, 'ref.wav');
    writeSyntheticWav(refWav, 1.0, 440);
    const refBytes = readFileSync(refWav);
    let capturedBody: Record<string, unknown> = {};
    const synthRes = await synthesizeXiVoiceoverLine('测试自然口播语调', join(root, 'out_instruct.wav'), {
      instruct: DEFAULT_STORY_VOICE_INSTRUCT,
      speed: DEFAULT_STORY_VOICE_SPEED,
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(refBytes, { status: 200, headers: { 'content-type': 'audio/wav' } });
      },
    });
    expect(synthRes.ok).toBe(true);
    expect(capturedBody.instruct).toBe(DEFAULT_STORY_VOICE_INSTRUCT);
    expect(capturedBody.speed).toBe(DEFAULT_STORY_VOICE_SPEED);
    const outHeader = readFileSync(join(root, 'out_instruct.wav'));
    expect(outHeader.readUInt32LE(4)).not.toBe(0xffffffff);
    expect(outHeader.readUInt32LE(40)).not.toBe(0xffffffff);

    // 2. compressInternalSilences shrinks a 0.65s internal stutter down to <= 0.25s
    const stutterWav = join(root, 'stutter.wav');
    writeSegmentedWav(stutterWav, [
      { durationSec: 0.7, freqHz: 440 },
      { durationSec: 0.65, freqHz: 0 },
      { durationSec: 0.7, freqHz: 520 },
    ]);
    const healthBefore = await inspectVoiceoverAudioHealth(stutterWav, { tailIgnoreSec: 0.1 });
    expect(healthBefore.ok).toBe(false);
    expect(healthBefore.longGapTimestamps.length).toBe(1);
    expect(healthBefore.maxSilenceGapSec).toBeGreaterThan(0.5);

    const comp = await compressInternalSilences(stutterWav, { maxPauseSec: 0.22, triggerSec: 0.32 });
    expect(comp.compressed).toBe(true);
    expect(comp.compressedCount).toBe(1);
    expect(comp.durationSec!).toBeLessThan(1.75);
    const healthAfter = await inspectVoiceoverAudioHealth(stutterWav, { tailIgnoreSec: 0.1 });
    expect(healthAfter.ok).toBe(true);
    expect(healthAfter.maxSilenceGapSec).toBeLessThanOrEqual(0.32);

    // 3. buildContinuousStoryVoiceover applies dynamic pause budgets (0.12s same_scene, 0.26s beat_turn)
    const cont = await buildContinuousStoryVoiceover(
      [
        { text: '第一幕开头直接抛反差结果。', pauseAfterKind: 'same_scene' },
        { text: '第二幕推进细节不拖泥带水。', pauseAfterKind: 'beat_turn' },
        { text: '第三幕收束抛出互动问题。' },
      ],
      {
        outputDir: join(root, 'continuous'),
        synthesizeLineImpl: async ({ outputWavPath }) => {
          writeSyntheticWav(outputWavPath, 0.9, 480);
          return { ok: true, durationSec: 0.9 };
        },
      },
    );
    expect(cont.ok).toBe(true);
    if (!cont.ok) return;
    expect(cont.segments.length).toBe(3);
    expect(cont.segments[0]!.pauseAfterSec).toBeCloseTo(STORY_PAUSE_SAME_SCENE_SEC, 2);
    expect(cont.segments[1]!.pauseAfterSec).toBeCloseTo(STORY_PAUSE_BEAT_TURN_SEC, 2);
    expect(cont.alignmentSource).toBe('silence_snap');
    expect(cont.health.ok).toBe(true);
    expect(cont.health.maxSilenceGapSec).toBeLessThanOrEqual(0.35);

    // 4. storyMode tightens per-slide inter-frame pause to <= 0.22s (0.15s pad + 0.06s lead)
    const img1 = join(root, 's1.png');
    const img2 = join(root, 's2.png');
    writeSamplePng(img1);
    writeSamplePng(img2);
    const storyTl = await buildVoiceoverTimeline(
      [
        { imagePath: img1, voiceText: '第一句故事口播。' },
        { imagePath: img2, voiceText: '第二句故事口播。' },
      ],
      {
        outputDir: join(root, 'story_tl'),
        storyMode: true,
        minSlideDurationSec: 1.0,
        synthesizeLineImpl: async ({ outputWavPath }) => {
          writeSyntheticWav(outputWavPath, 1.5, 440);
          return { ok: true, durationSec: 1.5 };
        },
      },
    );
    expect(storyTl.ok).toBe(true);
    if (!storyTl.ok) return;
    const gapBetweenSlides = storyTl.timeline.slides[1]!.speechStartSec - storyTl.timeline.slides[0]!.speechEndSec;
    expect(gapBetweenSlides).toBeCloseTo(STORY_VOICEOVER_PAD_SEC + STORY_VOICEOVER_INTER_SLIDE_LEAD_SEC, 2);
    expect(gapBetweenSlides).toBeLessThanOrEqual(0.22);
  });

  it('v4 Phase 4: protects multi-word English phrases, fades WAV tails <= -40 dB without areverse-clipping, and synthesizes 6-frame stories continuously', async () => {
    // 1. Multi-word English phrases (Flyway Games, OpenAI API, Steam Deck) are never split mid-phrase
    const phraseCues = splitSubtitleCuesForSlide(
      '他们用OpenAI API在Steam Deck上试玩Flyway Games的新作',
      0.1,
      5.0,
      { maxCharsPerCue: 16 },
    );
    const joinedPhrases = phraseCues.map((c) => c.text).join('|');
    expect(joinedPhrases).toContain('OpenAI API');
    expect(joinedPhrases).toContain('Steam Deck');
    expect(joinedPhrases).toContain('Flyway Games');

    // 2. Source code must not contain destructive areverse + silenceremove
    const engineSrc = readFileSync(join(process.cwd(), 'core/worlds/creator/tracks/douyin/voiceover-engine.ts'), 'utf8');
    expect(engineSrc).not.toContain('areverse,silenceremove');

    let hasFfmpeg = true;
    try {
      await discoverTools();
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const root = makeTempDir('creator-vo-v4-p4-');

    // 3. trimAudioSilence preserves gentle tail decay so trailing 20ms RMS <= -40 dB
    const abruptWav = join(root, 'abrupt_tail.wav');
    writeSyntheticWav(abruptWav, 1.2, 440);
    const beforeTailDb = measureWavTailRmsDb(abruptWav, 20);
    expect(beforeTailDb).not.toBeNull();
    expect(beforeTailDb!).toBeGreaterThan(-25);
    const trimRes = await trimAudioSilence(abruptWav);
    expect(trimRes.trimmed).toBe(true);
    expect(trimRes.tailRmsDb).not.toBeNull();
    expect(trimRes.tailRmsDb!).toBeLessThanOrEqual(-40);

    // 4. 6-frame storyMode story automatically uses continuous paragraph synthesis (1-2 calls instead of 6)
    const imgs = Array.from({ length: 6 }, (_, idx) => {
      const p = join(root, `frame_${idx + 1}.png`);
      writeSamplePng(p);
      return p;
    });
    const lines = [
      '凌晨两点便利店的灯突然灭了，柜台后面却还亮着一盏小台灯。',
      '值夜班的男生刚想拉闸，门口风铃叮当响了一声。',
      '走进来一只浑身淋透的小黑狗，嘴里紧紧咬着一张皱巴巴的纸条。',
      '纸条上只写着一行歪歪扭扭的字，说它等了整整三个冬天。',
      '男生认出了那串旧门牌号，立刻抓起雨伞跟着小狗冲进雨夜。',
      '原来有些告别从来没有真正结束，你见过这样固执的小生命吗？',
    ];
    const synthCalls: string[] = [];
    const sampleRate = 24000;
    const writeParagraphWav = (filePath: string, toneCount: number) => {
      const segs: Array<{ durationSec: number; freqHz: number }> = [];
      for (let k = 0; k < toneCount; k++) {
        segs.push({ durationSec: 0.7, freqHz: 420 + k * 40 });
        if (k < toneCount - 1) segs.push({ durationSec: 0.18, freqHz: 0 });
      }
      const totalSamples = segs.reduce((acc, s) => acc + Math.round(s.durationSec * sampleRate), 0);
      const dataBytes = totalSamples * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write('RIFF', 0, 'ascii');
      buf.writeUInt32LE(36 + dataBytes, 4);
      buf.write('WAVE', 8, 'ascii');
      buf.write('fmt ', 12, 'ascii');
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(sampleRate, 24);
      buf.writeUInt32LE(sampleRate * 2, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write('data', 36, 'ascii');
      buf.writeUInt32LE(dataBytes, 40);
      let cursor = 0;
      for (const seg of segs) {
        const count = Math.round(seg.durationSec * sampleRate);
        for (let i = 0; i < count; i++) {
          const val = seg.freqHz > 0 ? Math.round(Math.sin((2 * Math.PI * seg.freqHz * i) / sampleRate) * 9000) : 0;
          buf.writeInt16LE(val, 44 + (cursor + i) * 2);
        }
        cursor += count;
      }
      writeFileSync(filePath, buf);
    };

    const built = await buildVoiceoverTimeline(
      imgs.map((imagePath, idx) => ({ imagePath, voiceText: lines[idx]! })),
      {
        outputDir: join(root, 'vo_continuous_6'),
        storyMode: true,
        synthesizeLineImpl: async ({ text, outputWavPath }) => {
          synthCalls.push(text);
          writeParagraphWav(outputWavPath, 3);
          return { ok: true, durationSec: 2.46 };
        },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.timeline.synthesisMode).toBe('continuous_paragraph');
    expect(synthCalls.length).toBeGreaterThanOrEqual(1);
    expect(synthCalls.length).toBeLessThanOrEqual(3);
    expect(built.timeline.slides.length).toBe(6);
    for (const slide of built.timeline.slides) {
      expect(slide.audioPath).not.toBeNull();
      expect(existsSync(slide.audioPath!)).toBe(true);
      const tailDb = measureWavTailRmsDb(slide.audioPath!, 20);
      expect(tailDb).not.toBeNull();
    }
    // Paragraph tail slide (final slide) carries gentle decay + 25ms apad -> trailing 20ms RMS <= -40 dB
    const lastSlide = built.timeline.slides[built.timeline.slides.length - 1]!;
    const lastTailDb = measureWavTailRmsDb(lastSlide.audioPath!, 20);
    expect(lastTailDb).not.toBeNull();
    expect(lastTailDb!).toBeLessThanOrEqual(-40);

    // P1-1: real FFmpeg merge + audio health gate must pass (maxAllowedGapSec: 0.38)
    const tools = await discoverTools();
    const mergedWavPath = join(root, 'vo_continuous_6', 'voiceover_merged.wav');
    const mergeArgs = buildMergedVoiceoverArgs(built.timeline, mergedWavPath);
    expect(mergeArgs).not.toBeNull();
    execFileSync(tools.ffmpeg, mergeArgs!, { stdio: 'pipe' });
    expect(existsSync(mergedWavPath)).toBe(true);
    const health = await inspectVoiceoverAudioHealth(mergedWavPath, { maxAllowedGapSec: 0.38 });
    expect(health.ok).toBe(true);
    expect(health.maxSilenceGapSec).toBeLessThanOrEqual(0.38);
  });
});
