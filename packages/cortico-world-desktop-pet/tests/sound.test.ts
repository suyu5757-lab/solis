/** v2.2 pre-recorded touch voice channel exclusivity, 30ms fade-out interruption, exact index cue playback, and mute/failure handling. */
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error Browser-native module has no declaration file.
import { createSfx } from '../web/sound.js';

describe('sound.js v2.2 voice channel and cue playback', () => {
  it('enforces exclusive voice channel with 30ms fade-out interruption, exact index playback, stopVoice, and mute/failure guards', async () => {
    const sources: Array<any> = [];
    class FakeAudioContext {
      currentTime = 10;
      state = 'running';
      destination = {};
      resume = vi.fn();
      createDynamicsCompressor() {
        return { connect: vi.fn() };
      }
      createGain() {
        return {
          gain: {
            value: 1,
            cancelScheduledValues: vi.fn(),
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
      createBufferSource() {
        const src: any = {
          buffer: null,
          onended: null,
          connect: (g: any) => { src.gain = g; },
          start: vi.fn(),
          stop: vi.fn(),
        };
        sources.push(src);
        return src;
      }
      async decodeAudioData(buf: ArrayBuffer) {
        const tag = new TextDecoder().decode(new Uint8Array(buf));
        return { duration: tag.includes('v2') ? 3.5 : 1.2, tag };
      }
    }

    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('location', { href: 'https://pack.test/pet/' });
    vi.stubGlobal('fetch', vi.fn(async (url: URL | string) => {
      const s = String(url);
      if (s.includes('broken')) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(s).buffer };
    }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const sfx = createSfx({ storageKey: 'test.v22.sound' });
      sfx.unlock();
      sfx.usePack('/packs/solis/', {
        voice_a: { kind: 'touch', channel: 'voice', files: ['a1.ogg', 'v2.ogg'], volume: 0.9 },
        voice_b: { kind: 'touch', channel: 'voice', file: 'b.ogg', volume: 0.85 },
        sfx_click: { kind: 'touch', channel: 'sfx', file: 'click.ogg', volume: 0.6 },
        broken_cue: { kind: 'touch', channel: 'voice', file: 'broken.ogg' },
      });
      await new Promise((r) => setTimeout(r, 20));

      // hasSound excludes entries whose variants all failed to load/decode
      expect(sfx.hasSound('voice_a')).toBe(true);
      expect(sfx.hasSound('broken_cue')).toBe(false);
      expect(sfx.hasSound('missing')).toBe(false);

      // Missing and failed cues report structured metadata without throwing
      expect(sfx.playCue('missing')).toEqual({ played: false, state: 'missing', durationSec: 0, isVoice: false });
      expect(sfx.playCue('broken_cue')).toEqual({ played: false, state: 'failed', durationSec: 0, isVoice: true });

      // Exact index playback selects v2.ogg (duration 3.5s) deterministically
      expect(sfx.playCue('voice_a', { index: 1 })).toEqual({ played: true, state: 'played', durationSec: 3.5, isVoice: true });
      expect(sources[0].buffer.tag).toContain('v2.ogg');

      // Concurrent sfx playback does NOT interrupt active voice
      expect(sfx.playCue('sfx_click')).toEqual({ played: true, state: 'played', durationSec: 1.2, isVoice: false });
      expect(sources[0].stop).not.toHaveBeenCalled();

      // New voice clip interrupts previous voice with 30ms fade-out without touching sfx
      expect(sfx.playCue('voice_b')).toEqual({ played: true, state: 'played', durationSec: 1.2, isVoice: true });
      expect(sources[0].gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.0001, 10.03);
      expect(sources[0].stop).toHaveBeenCalledWith(10.04);
      expect(sources[1].stop).not.toHaveBeenCalled();

      // Explicit stopVoice (e.g. live StreamVoice TTS or mic start) fades out active voice
      sfx.stopVoice(0.03);
      expect(sources[2].gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.0001, 10.03);
      expect(sources[2].stop).toHaveBeenCalledWith(10.04);

      // Muting touch suppresses playCue and reports muted (preventing synth fallback)
      sfx.configure({ kinds: { touch: false } });
      expect(sfx.playCue('voice_b')).toEqual({ played: false, state: 'muted', durationSec: 0, isVoice: true });
      sfx.configure({ kinds: { touch: true } });

      // playWithFallback skips broken_cue and plays sfx_click cleanly
      const before = sources.length;
      sfx.playWithFallback(['broken_cue', 'sfx_click'], 'touch');
      expect(sources.length).toBe(before + 1);

      // Disabling synthesized SFX (`set(false)`) silences sfx channel but still allows pre-recorded voice channel
      sfx.set(false);
      expect(sfx.playCue('sfx_click')).toEqual({ played: false, state: 'silent', durationSec: 0, isVoice: false });
      expect(sfx.playCue('voice_b')).toEqual({ played: true, state: 'played', durationSec: 1.2, isVoice: true });
      sfx.set(true);
    } finally {
      errSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('pre-decodes voice clips while SFX is off and plays pending voice once decoded unless cancelled', async () => {
    const sources: Array<any> = [];
    const pendingDecodes: Array<() => void> = [];
    class DeferredAudioContext {
      currentTime = 5;
      state = 'running';
      destination = {};
      resume = vi.fn();
      createDynamicsCompressor() { return { connect: vi.fn() }; }
      createGain() {
        return {
          gain: {
            value: 1,
            cancelScheduledValues: vi.fn(),
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
      createBufferSource() {
        const src: any = { buffer: null, onended: null, connect: (g: any) => { src.gain = g; }, start: vi.fn(), stop: vi.fn() };
        sources.push(src);
        return src;
      }
      decodeAudioData() {
        return new Promise((resolve) => {
          pendingDecodes.push(() => resolve({ duration: 1.8 }));
        });
      }
    }

    vi.stubGlobal('window', { AudioContext: DeferredAudioContext });
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('location', { href: 'https://pack.test/pet/' });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) })));

    try {
      const sfx = createSfx({ storageKey: 'test.v22.pending' });
      sfx.set(false);
      sfx.unlock();
      sfx.usePack('/packs/solis/', {
        v_slow: { kind: 'touch', channel: 'voice', file: 'slow.ogg', volume: 0.9 },
      });
      await new Promise((r) => setTimeout(r, 10));

      // First click while decode is still in flight returns pending and plays automatically upon decode
      expect(sfx.playCue('v_slow')).toEqual({ played: false, state: 'pending', durationSec: 0, isVoice: true });
      expect(sources.length).toBe(0);
      expect(pendingDecodes.length).toBe(1);
      pendingDecodes.shift()!();
      await new Promise((r) => setTimeout(r, 15));
      expect(sources.length).toBe(1);
      expect(sources[0].start).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('waits for suspended AudioContext resume before starting voice and drops stale resumed cues', async () => {
    const sources: Array<any> = [];
    const resumeResolvers: Array<() => void> = [];
    class SuspendedAudioContext {
      currentTime = 2;
      state = 'suspended';
      destination = {};
      resume = vi.fn(() => new Promise<void>((resolve) => {
        resumeResolvers.push(() => {
          this.state = 'running';
          resolve();
        });
      }));
      createDynamicsCompressor() { return { connect: vi.fn() }; }
      createGain() {
        return {
          gain: {
            value: 1,
            cancelScheduledValues: vi.fn(),
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
      createBufferSource() {
        const src: any = { buffer: null, onended: null, connect: (g: any) => { src.gain = g; }, start: vi.fn(), stop: vi.fn() };
        sources.push(src);
        return src;
      }
      async decodeAudioData() { return { duration: 1.5 }; }
    }

    vi.stubGlobal('window', { AudioContext: SuspendedAudioContext });
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('location', { href: 'https://pack.test/pet/' });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) })));

    try {
      const sfx = createSfx({ storageKey: 'test.v22.suspended' });
      sfx.unlock();
      sfx.usePack('/packs/solis/', {
        v_one: { kind: 'touch', channel: 'voice', file: 'one.ogg', volume: 0.9 },
        v_two: { kind: 'touch', channel: 'voice', file: 'two.ogg', volume: 0.9 },
      });
      await new Promise((r) => setTimeout(r, 15));

      // Trigger v_one while suspended: must wait for resume() rather than starting silently
      sfx.playCue('v_one');
      expect(sources.length).toBe(0);
      // Supersede with v_two before resume finishes: only v_two should start after resume resolves
      sfx.playCue('v_two');
      expect(sources.length).toBe(0);
      while (resumeResolvers.length) resumeResolvers.shift()!();
      await new Promise((r) => setTimeout(r, 15));
      expect(sources.length).toBe(1);
      expect(sources[0].start).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
