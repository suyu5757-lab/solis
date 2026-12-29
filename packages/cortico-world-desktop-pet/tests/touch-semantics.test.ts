/** Phase 4 semantic touch events: model-text, chat parsing, and DesktopPetWorld coalescing/waking. */
import { describe, expect, it, vi } from 'vitest';
import { MODEL_TEXT } from '../src/model-text.ts';
import { chatItem } from '../src/chat.ts';
import { DesktopPetWorld } from '../src/world.ts';

describe('modelText touch formatting', () => {
  it('preserves exact legacy zh/en output when zone and new fields are omitted', () => {
    const zh = MODEL_TEXT.zh;
    expect(zh.pokedAwake('你')).toBe('你把睡着的你戳醒了');
    expect(zh.poked('你', 1)).toBe('你戳了你一下');
    expect(zh.poked('你', 3)).toBe('你戳了你 3 下');
    expect(zh.pettedAsleep('你')).toBe('你摸了摸睡着的你');
    expect(zh.petted('你', 1)).toBe('你摸了摸你的头');
    expect(zh.petted('你', 2)).toBe('你摸了你好几下');
    expect(zh.thrown('你', false)).toBe('你把你拎起来甩了出去');
    expect(zh.thrown('你', true)).toBe('你把你拎起来甩了出去,你重重落地,摔晕了一会儿');
    expect(zh.dropped('你', '40%', false)).toBe('你把你拎起来,放到了屏幕横向 40% 处');

    const en = MODEL_TEXT.en;
    expect(en.pokedAwake('You')).toBe('You poked you awake');
    expect(en.poked('You', 1)).toBe('You poked you');
    expect(en.poked('You', 2)).toBe('You poked you 2 times');
    expect(en.pettedAsleep('You')).toBe('You patted you while you were asleep');
    expect(en.petted('You', 1)).toBe('You patted your head');
    expect(en.petted('You', 2)).toBe('You patted you several times');
    expect(en.thrown('You', false)).toBe('You picked you up and threw you');
    expect(en.dropped('You', '40%', false)).toBe('You picked you up and put you down at 40% across the screen');
  });

  it('formats zone, sensitivity, durationMs, pinch, shake, shaken, and perch in zh and en', () => {
    const zh = MODEL_TEXT.zh;
    expect(zh.poked('你', 2, 'chest', 'high')).toBe('你戳了你的胸部(非常敏感的部位) 2 下');
    expect(zh.poked('你', 1, 'thigh', 'high')).toBe('你戳了戳你的大腿(非常敏感的部位)');
    expect(zh.poked('你', 2, 'foot', 'high')).toBe('你戳了你的脚(非常敏感的部位) 2 下');
    expect(zh.petted('你', 1, 'ear', 3200, 'sensitive')).toBe('你摸了摸你的耳边(敏感部位),持续了约 3 秒');
    expect(zh.pinched('你', 'cheek_left', 2400)).toBe('你捏了捏你的左脸颊,捏了约 2 秒');
    expect(zh.shaken('你')).toBe('你把你拎起来晃了晃');
    expect(zh.thrown('你', false, true)).toBe('你把你拎起来晃晕后甩了出去');
    expect(zh.dropped('你', '50%', false, 'VS Code', true)).toBe('你把你拎起来,晃了晃,放到了「VS Code」上');

    const en = MODEL_TEXT.en;
    expect(en.poked('You', 1, 'abdomen', 'high')).toBe('You poked your stomach (very sensitive spot)');
    expect(en.poked('You', 1, 'thigh', 'high')).toBe('You poked your thigh (very sensitive spot)');
    expect(en.poked('You', 2, 'foot', 'high')).toBe('You poked your foot (very sensitive spot) 2 times');
    expect(en.petted('You', 1, 'head', 4100, 'normal')).toBe('You patted your head for about 4s');
    expect(en.pinched('You', 'cheek_right', 3000, true)).toBe('You pinched your right cheek awake');
    expect(en.shaken('You')).toBe('You picked you up and shook you');
    expect(en.thrown('You', false, true)).toBe('You picked you up, shook you, and threw you');
    expect(en.dropped('You', '50%', false, 'Safari', true)).toBe('You picked you up, shook you, and put you down on "Safari"');
  });
});

describe('chatItem desktop-pet.touch parsing', () => {
  it('parses extended semantic touch metadata while staying compatible with legacy records', () => {
    const legacy = chatItem({
      cursor: 1,
      ts: '2026-12-05T10:00:00.000Z',
      type: 'desktop-pet.touch',
      source: 'desktop-pet',
      origin: 'external',
      text: '[touch]',
      meta: { touch: { kind: 'poke', count: 2, woke: false, crashed: false } },
    });
    expect(legacy).toEqual({
      kind: 'touch',
      cursor: 1,
      ts: '2026-12-05T10:00:00.000Z',
      touch: { kind: 'poke', count: 2, woke: false, crashed: false },
    });

    const semantic = chatItem({
      cursor: 2,
      ts: '2026-12-05T10:00:01.000Z',
      type: 'desktop-pet.touch',
      source: 'desktop-pet',
      origin: 'external',
      text: '[touch]',
      meta: {
        touch: {
          kind: 'pinch',
          count: 1,
          woke: false,
          crashed: false,
          zone: 'cheek_left',
          sensitivity: 'sensitive',
          sensitive: true,
          durationMs: 2500.4,
          shaken: true,
          perch: 'Browser',
        },
      },
    });
    expect(semantic).toEqual({
      kind: 'touch',
      cursor: 2,
      ts: '2026-12-05T10:00:01.000Z',
      touch: {
        kind: 'pinch',
        count: 1,
        woke: false,
        crashed: false,
        zone: 'cheek_left',
        sensitivity: 'sensitive',
        sensitive: true,
        durationMs: 2500,
        shaken: true,
        perch: 'Browser',
      },
    });
  });
});

describe('DesktopPetWorld touch coalescing and waking', () => {
  function createHarness(wakeOn: 'poke' | 'all' | 'none' | 'custom' = 'poke') {
    const world = new DesktopPetWorld({
      cfg: {
        touch: { enabled: true, wakeOn, wakeKinds: ['poke'] },
        user: '你',
        asr: {
          segment: { thresholdDb: -35, minSpeechMs: 120, silenceMs: 600, maxMs: 15000, preRollMs: 200 },
          mic: { mode: 'toggle' },
        },
      } as never,
      timezone: 'Asia/Shanghai',
      persist: () => {},
      runtimesRoot: () => '/tmp',
      modelsDir: () => '/tmp',
      language: () => 'zh',
    });
    const pushed: Array<{ type: string; text: string; mode: string; meta: Record<string, unknown> }> = [];
    const internal = world as unknown as {
      touchWoke: boolean;
      onTouch: (msg: Record<string, unknown>) => void;
      flushTouch: () => void;
      push: (type: string, key: string, text: string, mode: string, extra?: { meta?: Record<string, unknown> }) => Promise<null>;
    };
    internal.push = async (type, _key, text, mode, extra) => {
      pushed.push({ type, text, mode, meta: extra?.meta ?? {} });
      return null;
    };
    return { internal, pushed };
  }

  it('coalesces same (kind, zone) and flushes immediately when switching zones', () => {
    vi.useFakeTimers();
    try {
      const { internal, pushed } = createHarness('poke');
      internal.onTouch({ kind: 'poke', zone: 'cheek_left', sensitivity: 'normal' });
      internal.onTouch({ kind: 'poke', zone: 'cheek_left', sensitivity: 'sensitive' });
      expect(pushed).toHaveLength(0);

      // Switching zone flushes cheek_left immediately
      internal.onTouch({ kind: 'poke', zone: 'chest', sensitivity: 'high' });
      expect(pushed).toHaveLength(1);
      expect(pushed[0].text).toContain('左脸颊(敏感部位) 2 下');
      expect(pushed[0].mode).toBe('debounce');
      expect(pushed[0].meta.touch).toMatchObject({ kind: 'poke', zone: 'cheek_left', count: 2, sensitivity: 'sensitive', sensitive: true });

      internal.touchWoke = false;
      vi.runAllTimers();
      expect(pushed).toHaveLength(2);
      expect(pushed[1].text).toContain('胸部(非常敏感的部位)');
      expect(pushed[1].mode).toBe('debounce');
      expect(pushed[1].meta.touch).toMatchObject({ kind: 'poke', zone: 'chest', count: 1, sensitivity: 'high', sensitive: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes on high-sensitivity pet under poke mode, while normal head pet piggybacks', () => {
    vi.useFakeTimers();
    try {
      const { internal, pushed } = createHarness('poke');
      internal.onTouch({ kind: 'pet', zone: 'head', sensitivity: 'normal', durationMs: 2600 });
      vi.runAllTimers();
      expect(pushed).toHaveLength(1);
      expect(pushed[0].mode).toBe('piggyback');
      expect(pushed[0].meta.touch).toMatchObject({ kind: 'pet', zone: 'head', durationMs: 2600 });

      internal.onTouch({ kind: 'pet', zone: 'chest', sensitivity: 'high', sensitive: true, durationMs: 1200 });
      vi.runAllTimers();
      expect(pushed).toHaveLength(2);
      expect(pushed[1].mode).toBe('debounce');
      expect(pushed[1].meta.touch).toMatchObject({ kind: 'pet', zone: 'chest', sensitivity: 'high', sensitive: true });

      internal.touchWoke = false;
      internal.onTouch({ kind: 'poke', zone: 'thigh', sensitivity: 'high', sensitive: true });
      vi.runAllTimers();
      expect(pushed).toHaveLength(3);
      expect(pushed[2].mode).toBe('debounce');
      expect(pushed[2].text).toContain('大腿(非常敏感的部位)');

      internal.touchWoke = false;
      internal.onTouch({ kind: 'poke', zone: 'foot', sensitivity: 'high', sensitive: true });
      vi.runAllTimers();
      expect(pushed).toHaveLength(4);
      expect(pushed[3].mode).toBe('debounce');
      expect(pushed[3].text).toContain('脚(非常敏感的部位)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards shaken and perch on drop/throw and absorbs preceding shake into drop/throw', () => {
    vi.useFakeTimers();
    try {
      const { internal, pushed } = createHarness('all');
      internal.onTouch({ kind: 'shake' });
      internal.onTouch({ kind: 'drop', perch: 'Terminal' });
      vi.runAllTimers();
      expect(pushed).toHaveLength(1);
      expect(pushed[0].text).toContain('晃了晃');
      expect(pushed[0].text).toContain('Terminal');
      expect(pushed[0].meta.touch).toMatchObject({ kind: 'drop', shaken: true, perch: 'Terminal' });

      internal.touchWoke = false;
      internal.onTouch({ kind: 'shake' });
      internal.onTouch({ kind: 'throw' });
      vi.runAllTimers();
      expect(pushed).toHaveLength(2);
      expect(pushed[1].text).toContain('晃晕后甩了出去');
      expect(pushed[1].meta.touch).toMatchObject({ kind: 'throw', shaken: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps localVoice across merged bursts and shake-to-drop handoff so pre-recorded touch voices do not wake the LLM', () => {
    vi.useFakeTimers();
    try {
      const { internal, pushed } = createHarness('all');
      // 1. Merged same-zone burst: first touch had localVoice, follow-up did not -> batch stays piggyback
      internal.onTouch({ kind: 'poke', zone: 'thigh', sensitivity: 'high', localVoice: true });
      internal.onTouch({ kind: 'poke', zone: 'thigh', sensitivity: 'high' });
      vi.runAllTimers();
      expect(pushed).toHaveLength(1);
      expect(pushed[0].mode).toBe('piggyback');

      // 2. Voiced shake absorbed into drop -> drop inherits localVoice and piggybacks instead of waking LLM
      internal.onTouch({ kind: 'shake', localVoice: true });
      internal.onTouch({ kind: 'drop', x: 400 });
      vi.runAllTimers();
      expect(pushed).toHaveLength(2);
      expect(pushed[1].mode).toBe('piggyback');
      expect(pushed[1].meta.touch).toMatchObject({ kind: 'drop', shaken: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('invokes real-time onTouch on flush, archives non-waking touches without piggyback, and wakes immediately when wakeNow overrides localVoice', () => {
    vi.useFakeTimers();
    try {
      const seen: Array<{ kind: string; zone?: string; sensitivity?: string; localVoice?: boolean }> = [];
      let sensitiveHits = 0;
      const world = new DesktopPetWorld({
        cfg: {
          touch: { enabled: true, wakeOn: 'poke', wakeKinds: ['poke'] },
          user: '你',
          asr: {
            segment: { thresholdDb: -35, minSpeechMs: 120, silenceMs: 600, maxMs: 15000, preRollMs: 200 },
            mic: { mode: 'toggle' },
          },
        } as never,
        timezone: 'Asia/Shanghai',
        persist: () => {},
        runtimesRoot: () => '/tmp',
        modelsDir: () => '/tmp',
        language: () => 'zh',
        onTouch: (touch) => {
          seen.push({ kind: touch.kind, zone: touch.zone, sensitivity: touch.sensitivity, localVoice: touch.localVoice });
          if (touch.sensitivity === 'high') {
            sensitiveHits += touch.count;
            return { wakeNow: sensitiveHits >= 3, archiveOnly: true };
          }
          return { wakeNow: false, archiveOnly: true };
        },
      });
      const pushed: Array<{ mode: string; deliver?: boolean; touch: unknown }> = [];
      const internal = world as unknown as {
        onTouch: (msg: Record<string, unknown>) => void;
        push: (type: string, key: string, text: string, mode: string, extra?: { meta?: Record<string, unknown>; deliver?: boolean }) => Promise<null>;
      };
      internal.push = async (_type, _key, _text, mode, extra) => {
        pushed.push({ mode, deliver: extra?.deliver, touch: extra?.meta?.touch });
        return null;
      };

      // 1. Casual head pet -> real-time onTouch fires, archived with deliver: false (no piggyback pile-up)
      internal.onTouch({ kind: 'pet', zone: 'head', sensitivity: 'normal', durationMs: 1800, localVoice: true });
      vi.runAllTimers();
      expect(seen).toHaveLength(1);
      expect(pushed[0]).toMatchObject({ mode: 'piggyback', deliver: false });

      // 2. 1st & 2nd high-sensitivity pokes with localVoice -> archived (deliver: false), real-time observer saw each one
      internal.onTouch({ kind: 'poke', zone: 'thigh', sensitivity: 'high', sensitive: true, localVoice: true });
      internal.onTouch({ kind: 'poke', zone: 'chest', sensitivity: 'high', sensitive: true, localVoice: true });
      vi.runAllTimers();
      expect(seen).toHaveLength(3);
      expect(pushed[1]).toMatchObject({ deliver: false });
      expect(pushed[2]).toMatchObject({ deliver: false });

      // 3. 3rd high-sensitivity poke with localVoice -> wakeNow: true overrides localVoice and delivers via debounce!
      internal.onTouch({ kind: 'poke', zone: 'abdomen', sensitivity: 'high', sensitive: true, localVoice: true });
      vi.runAllTimers();
      expect(seen).toHaveLength(4);
      expect(pushed[3]).toMatchObject({ mode: 'debounce', deliver: undefined });
    } finally {
      vi.useRealTimers();
    }
  });
});
