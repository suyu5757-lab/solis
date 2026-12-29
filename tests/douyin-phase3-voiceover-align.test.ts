import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  alignExpectedTextToAsrChars,
  deriveWhisperDtwModel,
  normalizeAlignChar,
  parseWhisperJsonTokens,
  type WhisperCharTiming,
} from '../core/worlds/creator/tracks/douyin/local-whisper-aligner.ts';
import {
  STORY_BEAT_VOICE_PRESETS,
  alignCuesWithCharTimings,
  buildVoiceoverSrt,
  buildVoiceoverTimeline,
  groupContinuousSpokenParagraphs,
  splitSubtitleCuesForSlide,
  type VoiceoverSlideInput,
  type VoiceoverTimeline,
} from '../core/worlds/creator/tracks/douyin/voiceover-engine.ts';
import { buildNarratedVideoArgs, normalizeMixConfig } from '../core/worlds/creator/tracks/douyin/narrated-video.ts';

function writeSilentPcmWav(filePath: string, durationSec: number, sampleRate = 24000): void {
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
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
  buf.writeUInt32LE(dataSize, 40);
  // Subtle non-zero tone so trim/loudnorm don't see pure digital silence.
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 4000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  writeFileSync(filePath, buf);
}

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'douyin-phase3-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 3 Module 3: Subtitle punctuation & isolated closing quote fix', () => {
  it('keeps closing quote attached to expressive question mark without orphan quote on next cue', () => {
    const cues = splitSubtitleCuesForSlide('“这项目是AI写的吗？”一句话把我问成山顶洞人。', 0, 4.0);
    expect(cues.map((c) => c.text)).toEqual([
      '“这项目是AI写的吗？”',
      '一句话把我问成山顶洞人',
    ]);
    for (const cue of cues) {
      expect(cue.text).not.toMatch(/^[”’」』》）)】]/);
      expect(cue.text).not.toMatch(/[“‘「『《（(【]$/);
    }
  });

  it('handles period before closing quote and strips trailing separator cleanly in SRT', () => {
    const cues = splitSubtitleCuesForSlide('他说：“这根本行不通。”结果第二天全城都在排队！', 0, 5.0);
    expect(cues.length).toBeGreaterThanOrEqual(2);
    for (const cue of cues) {
      expect(cue.text).not.toMatch(/^[”’」』》）)】]/);
      expect(cue.text).not.toMatch(/[“‘「『《（(【]$/);
    }
    const srt = buildVoiceoverSrt([
      {
        index: 1,
        slotKey: 'slot_01',
        imagePath: '/tmp/a.png',
        voiceText: '“这项目是AI写的吗？”一句话把我问成山顶洞人。',
        subtitleText: '“这项目是AI写的吗？”一句话把我问成山顶洞人。',
        subtitleCues: splitSubtitleCuesForSlide('“这项目是AI写的吗？”一句话把我问成山顶洞人。', 0, 4.0),
        audioPath: null,
        speechDurationSec: 4.0,
        slideStartSec: 0,
        slideDurationSec: 4.0,
        speechStartSec: 0,
        speechEndSec: 4.0,
      },
    ]);
    expect(srt).toContain('“这项目是AI写的吗？”');
    expect(srt).not.toMatch(/\n[”’」』》）)】]/);
  });

  it('protects short quoted terms and book titles from mid-span splits', () => {
    const cues = splitSubtitleCuesForSlide('那年他们画了一幅《反公制漫画》把米制形容成怪物', 0, 5.0, { maxCharsPerCue: 14 });
    expect(cues.some((c) => c.text.includes('《反公制漫画》'))).toBe(true);
  });
});

describe('Phase 3 Module 1: Local Whisper DP alignment & token parsing', () => {
  it('normalizes Chinese/Arabic digits and lowercase Latin cleanly', () => {
    expect(normalizeAlignChar('一')).toBe('1');
    expect(normalizeAlignChar('两')).toBe('2');
    expect(normalizeAlignChar('N')).toBe('n');
    expect(normalizeAlignChar('，')).toBe('');
    expect(deriveWhisperDtwModel('/Users/x/.wechat/whisper-models/ggml-medium.bin')).toBe('medium');
    expect(deriveWhisperDtwModel('/tmp/ggml-small.bin')).toBe('small');
  });

  it('aligns mixed Chinese + English proper nouns + numbers with monotonic interpolated timings', () => {
    const expected = '1917年NASA和Brophy在《漫画》里吵翻了。';
    // Simulated ASR with Chinese numerals, lowercase English, and one omitted char ('里').
    const asrText = '一九一七年nasa和brophy在漫画吵翻了';
    const asrChars: WhisperCharTiming[] = [...asrText].map((ch, idx) => ({
      char: ch,
      startSec: Number((idx * 0.2).toFixed(3)),
      endSec: Number(((idx + 1) * 0.2).toFixed(3)),
    }));
    const aligned = alignExpectedTextToAsrChars(expected, asrChars, 4.6);
    expect(aligned.coverage).toBeGreaterThan(0.85);
    expect(aligned.cer).toBeLessThan(0.15);
    expect(aligned.charTimings.length).toBe([...expected].length);
    for (let i = 1; i < aligned.charTimings.length; i++) {
      expect(aligned.charTimings[i]!.startSec).toBeGreaterThanOrEqual(aligned.charTimings[i - 1]!.startSec);
      expect(aligned.charTimings[i]!.endSec).toBeLessThanOrEqual(4.6);
    }
  });

  it('parses whisper-cli -ojf JSON skipping control tokens and distributing multi-char tokens', () => {
    const rawJson = {
      transcription: [
        {
          offsets: { from: 0, to: 1200 },
          tokens: [
            { text: '[_BEG_]', offsets: { from: 0, to: 0 }, t_dtw: -1 },
            { text: '你好世界', offsets: { from: 100, to: 900 }, t_dtw: -1 },
            { text: '[_EOT_]', offsets: { from: 900, to: 1200 }, t_dtw: -1 },
          ],
        },
      ],
    };
    const { asrChars, asrText } = parseWhisperJsonTokens(rawJson, 1.2);
    expect(asrText).toBe('你好世界');
    expect(asrChars).toHaveLength(4);
    expect(asrChars[0]!.startSec).toBeCloseTo(0.1, 2);
    expect(asrChars[3]!.endSec).toBeCloseTo(0.9, 2);
  });
});

describe('Phase 3 Module 2: Emotion-beat grouping, Whisper dual-layer alignment & ASR retry', () => {
  it('groups slides by storyBeat buckets in storyMode without merging hook/aftertaste', () => {
    const refs = [
      { slideIndex: 0, cleanedVoice: '一九一七年美国竟然有人抗议公制？', storyBeat: 'hook' as const },
      { slideIndex: 1, cleanedVoice: '当时全美工厂都在争论要不要换掉英寸。', storyBeat: 'setup' as const },
      { slideIndex: 2, cleanedVoice: '反对派干脆画了一张荒诞漫画登报。', storyBeat: 'setup' as const },
      { slideIndex: 3, cleanedVoice: '结果漫画里把厘米画成了怪物。', storyBeat: 'turn' as const },
      { slideIndex: 4, cleanedVoice: '最离谱的是国会还真被吓退了！', storyBeat: 'climax' as const },
      { slideIndex: 5, cleanedVoice: '难怪一百年后他们还在用英尺量身高。', storyBeat: 'aftertaste' as const },
    ];
    const groups = groupContinuousSpokenParagraphs(refs, 110, { storyMode: true });
    expect(groups.map((g) => g.map((x) => x.slideIndex))).toEqual([
      [0],
      [1, 2],
      [3, 4],
      [5],
    ]);
  });

  it('forwards per-beat instruct/speed, applies word_align, and self-heals on high CER / low coverage', async () => {
    const dir = makeTmpDir();
    const dummyImg = join(dir, 'slide.png');
    writeFileSync(dummyImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const slides: VoiceoverSlideInput[] = [
      { imagePath: dummyImg, voiceText: '一百年前美国居然为了厘米吵翻天？', storyBeat: 'hook' },
      { imagePath: dummyImg, voiceText: '当时工程师提出改用公制单位省去换算麻烦。', storyBeat: 'setup' },
      { imagePath: dummyImg, voiceText: '没想到反公制协会立刻刊登了一幅漫画。', storyBeat: 'setup' },
      { imagePath: dummyImg, voiceText: '他们把公制画成要吞掉工厂的巨兽。', storyBeat: 'turn' },
      { imagePath: dummyImg, voiceText: '结果法案当场搁浅，这一拖就是一百年！', storyBeat: 'climax' },
      { imagePath: dummyImg, voiceText: '看来习惯这东西，比算术题难改多了。', storyBeat: 'aftertaste' },
    ];

    const synthCalls: Array<{ text: string; instruct?: string; speed?: number; temperature?: number; topP?: number }> = [];
    const alignCallCounts = new Map<string, number>();

    const built = await buildVoiceoverTimeline(slides, {
      outputDir: join(dir, 'vo'),
      storyMode: true,
      trimSilence: false,
      compressInternalSilences: false,
      alignWithSilence: false,
      synthesizeLineImpl: async ({ text, outputWavPath, instruct, speed, temperature, topP }) => {
        synthCalls.push({ text, instruct, speed, temperature, topP });
        const dur = Math.max(1.8, [...text].length * 0.14);
        writeSilentPcmWav(outputWavPath, dur);
        return { ok: true, durationSec: dur };
      },
      alignParagraphImpl: async (_wavPath, expectedText, opts) => {
        const count = (alignCallCounts.get(expectedText) ?? 0) + 1;
        alignCallCounts.set(expectedText, count);
        const dur = opts?.audioDurationSec ?? 3.0;
        // Simulate ASR glitch on paragraph 1 first attempt to verify self-heal retry.
        if (expectedText.includes('一百年前') && count === 1) {
          return { ok: false, reason: 'low_asr_coverage_0.45', asrText: '乱码', coverage: 0.45, cer: 0.65 };
        }
        const chars = [...expectedText];
        const step = dur / Math.max(1, chars.length);
        return {
          ok: true,
          backend: 'whisper_cli',
          asrText: expectedText,
          coverage: 0.96,
          cer: 0.04,
          usedDtw: true,
          charTimings: chars.map((ch, idx) => ({
            index: idx,
            char: ch,
            startSec: Number((idx * step).toFixed(3)),
            endSec: Number(((idx + 1) * step).toFixed(3)),
            matched: true,
          })),
        };
      },
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.timeline.alignmentSource).toBe('word_align');
    expect(built.timeline.alignmentBackend).toBe('whisper_cli');
    expect(built.timeline.continuousParagraphCount).toBe(4);
    expect(built.timeline.asrCoverage).toBeCloseTo(0.96, 2);

    // Paragraph 1 triggered retry with steadier sampling (temperature: 0.58, topP: 0.82).
    const retryCall = synthCalls.find((c) => c.temperature === 0.58 && c.topP === 0.82);
    expect(retryCall).toBeDefined();
    expect(built.timeline.paragraphs?.[0]?.retried).toBe(true);

    // Distinct emotion presets were forwarded for hook vs setup vs climax vs aftertaste.
    expect(synthCalls.some((c) => c.instruct === STORY_BEAT_VOICE_PRESETS.hook.instruct && c.speed === STORY_BEAT_VOICE_PRESETS.hook.speed)).toBe(true);
    expect(synthCalls.some((c) => c.instruct === STORY_BEAT_VOICE_PRESETS.setup.instruct && c.speed === STORY_BEAT_VOICE_PRESETS.setup.speed)).toBe(true);
    expect(synthCalls.some((c) => c.instruct === STORY_BEAT_VOICE_PRESETS.climax.instruct && c.speed === STORY_BEAT_VOICE_PRESETS.climax.speed)).toBe(true);
    expect(synthCalls.some((c) => c.instruct === STORY_BEAT_VOICE_PRESETS.aftertaste.instruct && c.speed === STORY_BEAT_VOICE_PRESETS.aftertaste.speed)).toBe(true);
  });

  it('degrades safely to silence_snap when local whisper-cli is unavailable', async () => {
    const dir = makeTmpDir();
    const dummyImg = join(dir, 'slide.png');
    writeFileSync(dummyImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const slides: VoiceoverSlideInput[] = [
      { imagePath: dummyImg, voiceText: '第一句开场白用来测试降级链路。', storyBeat: 'hook' },
      { imagePath: dummyImg, voiceText: '第二句铺垫背景信息用来凑够字数。', storyBeat: 'setup' },
      { imagePath: dummyImg, voiceText: '第三句继续推进故事情节发展。', storyBeat: 'turn' },
      { imagePath: dummyImg, voiceText: '第四句温柔收尾结束本次测试。', storyBeat: 'aftertaste' },
    ];

    const built = await buildVoiceoverTimeline(slides, {
      outputDir: join(dir, 'vo_fallback'),
      storyMode: true,
      trimSilence: false,
      compressInternalSilences: false,
      alignWithSilence: false,
      synthesizeLineImpl: async ({ text, outputWavPath }) => {
        const dur = Math.max(1.5, [...text].length * 0.14);
        writeSilentPcmWav(outputWavPath, dur);
        return { ok: true, durationSec: dur };
      },
      alignParagraphImpl: async () => ({ ok: false, reason: 'whisper_cli_not_found' }),
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.timeline.alignmentSource).toBe('silence_snap');
    expect(built.timeline.alignmentBackend).toBe('silence_snap');
  });

  it('alignCuesWithCharTimings aligns cues strictly monotonically within speech window', () => {
    const cues = splitSubtitleCuesForSlide('“这项目是AI写的吗？”一句话把我问成山顶洞人。', 2.0, 6.0);
    const fullText = '“这项目是AI写的吗？”一句话把我问成山顶洞人。';
    const chars = [...fullText].map((ch, idx) => ({
      index: idx,
      char: ch,
      startSec: Number((idx * 0.16).toFixed(3)),
      endSec: Number(((idx + 1) * 0.16).toFixed(3)),
      matched: true,
    }));
    const aligned = alignCuesWithCharTimings(cues, chars, 2.0, 6.0);
    expect(aligned).toHaveLength(2);
    expect(aligned[0]!.startSec).toBe(2.0);
    expect(aligned[0]!.endSec).toBeLessThanOrEqual(aligned[1]!.startSec);
    expect(aligned[1]!.startSec - aligned[0]!.endSec).toBeLessThanOrEqual(0.25);
    expect(aligned[1]!.endSec).toBeLessThanOrEqual(6.0);
    expect(aligned[1]!.endSec).toBeGreaterThan(aligned[1]!.startSec);
  });
});

describe('Phase 3 Module 4: 6-motion dynamic Ken Burns & structural xfade FFmpeg args', () => {
  it('generates 6 motion variants, 1.07 zoom for >=4.8s slides, and structural xfade transitions', () => {
    const slides = Array.from({ length: 7 }, (_, i) => ({
      index: i + 1,
      slotKey: `slot_${String(i + 1).padStart(2, '0')}`,
      imagePath: `/tmp/img_${i + 1}.png`,
      voiceText: `第${i + 1}句`,
      subtitleText: `第${i + 1}句`,
      audioPath: null,
      speechDurationSec: i === 2 ? 5.2 : 3.0,
      slideStartSec: i * 3.0,
      slideDurationSec: i === 2 ? 5.2 : 3.0,
      speechStartSec: i * 3.0,
      speechEndSec: i * 3.0 + (i === 2 ? 5.2 : 3.0),
      transitionType: i === 2 ? ('black_flash' as const) : i === 4 ? ('graphic_wipe' as const) : ('hard_cut' as const),
    }));
    const timeline: VoiceoverTimeline = {
      slides,
      totalDurationSec: slides.reduce((a, s) => a + s.slideDurationSec, 0),
      hasVoiceover: false,
      srtPath: '/tmp/vo.srt',
      timelinePath: '/tmp/timeline.json',
      ttsModel: 'mlx-e12-8bit',
      ttsVoice: 'n1t2',
      alignmentSource: 'word_align',
    };

    const args = buildNarratedVideoArgs({
      timeline,
      mergedVoiceoverWavPath: null,
      bgmPath: null,
      outputVideoPath: '/tmp/out.mp4',
      width: 1080,
      height: 1920,
      fps: 30,
      motionMode: 'story_dynamic',
      crossfadeSec: 0.15,
      mix: normalizeMixConfig(),
    });
    const fcIdx = args.indexOf('-filter_complex');
    expect(fcIdx).toBeGreaterThan(-1);
    const fc = args[fcIdx + 1]!;

    // 6 motion variants: zoom_in (idx 0), zoom_out (idx 1), pan_lr (idx 2, >=4.8s -> 1.07), pan_rl (idx 3), tilt_up (idx 4), tilt_down (idx 5)
    expect(fc).toContain("z='min(1.05,1+");
    expect(fc).toContain("z='max(1.0,1.05-");
    expect(fc).toContain("z='1.07':x='(iw-iw/zoom)*(on/"); // slide 2 has dur 5.2s >= 4.8s -> 1.07
    expect(fc).toContain("z='1.05':x='(iw-iw/zoom)*(1-on/");
    expect(fc).toContain("y='(ih-ih/zoom)*(1-on/"); // tilt_up
    expect(fc).toContain("y='(ih-ih/zoom)*(on/"); // tilt_down

    // v5.0 hard-cut default + explicit transitionType xfade (black_flash / graphic_wipe)
    expect(fc).toContain('concat=n=2:v=1:a=0');
    expect(fc).toContain('xfade=transition=fadeblack:duration=0.180');
    expect(fc).toContain('xfade=transition=wipeleft:duration=0.180');
  });
});
