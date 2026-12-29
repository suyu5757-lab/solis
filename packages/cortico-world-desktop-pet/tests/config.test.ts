/** config.ts: which recognizer voice input uses, and how the self-adjustment and touch settings read. */
import { describe, expect, it } from 'vitest';
import { SELF_DEFAULT, TOUCH_KINDS, asrEngineFor, directSettings, selfAdjustMode, touchWakes } from '../src/config.ts';

describe('asrEngineFor', () => {
  it('unset, picks SenseVoice for the languages it hears and Whisper for the other app languages', () => {
    for (const language of ['zh', 'zh-Hant', 'en', 'ja', 'ko']) expect(asrEngineFor('', language, true)).toBe('funasr');
    for (const language of ['fr', 'de', 'es-419', 'pt-BR', 'it', 'ru']) expect(asrEngineFor('', language, true)).toBe('whisper');
  });

  it('keeps a chosen engine; system only where Windows has its recognizer, the language picks elsewhere', () => {
    expect(asrEngineFor('whisper', 'zh', false)).toBe('whisper');
    expect(asrEngineFor('funasr', 'fr', false)).toBe('funasr');
    expect(asrEngineFor('system', 'fr', true)).toBe('system');
    expect(asrEngineFor('system', 'fr', false)).toBe('whisper');
    expect(asrEngineFor('system', 'ja', false)).toBe('funasr');
  });

  it('reads a value this version does not take as unset', () => {
    expect(asrEngineFor('auto', 'de', true)).toBe('whisper');
    expect(asrEngineFor('auto', 'ko', true)).toBe('funasr');
  });
});

describe('selfAdjust', () => {
  it('reads the boolean earlier versions wrote: true as default, false as off', () => {
    expect(selfAdjustMode(true)).toBe('default');
    expect(selfAdjustMode(false)).toBe('off');
    expect(directSettings({ selfAdjust: true })).toEqual(SELF_DEFAULT);
  });

  it('custom takes the per-item picks, any makes every item direct', () => {
    const custom = { ...SELF_DEFAULT, figure: false, sound: true };
    expect(directSettings({ selfAdjust: 'custom', selfAdjustCustom: custom })).toEqual(custom);
    expect(directSettings({ selfAdjust: 'default', selfAdjustCustom: custom })).toEqual(SELF_DEFAULT);
    expect(Object.values(directSettings({ selfAdjust: 'any' })).every(Boolean)).toBe(true);
  });
});

describe('touchWakes', () => {
  it('includes pinch and shake in TOUCH_KINDS', () => {
    expect(TOUCH_KINDS).toEqual(['poke', 'pet', 'pinch', 'throw', 'drop', 'shake']);
  });

  it('handles none, all, poke (with sensitivity), and custom wake modes', () => {
    expect(touchWakes({ wakeOn: 'none' }, 'poke', 'high')).toBe(false);
    expect(touchWakes({ wakeOn: 'all' }, 'drop', 'normal')).toBe(true);

    // Default 'poke' mode wakes on poke, pinch, or high-sensitivity spots, not passive drop/normal pet
    expect(touchWakes({ wakeOn: 'poke' }, 'poke')).toBe(true);
    expect(touchWakes({ wakeOn: 'poke' }, 'pinch')).toBe(true);
    expect(touchWakes({ wakeOn: 'poke' }, 'pet', 'high')).toBe(true);
    expect(touchWakes({ wakeOn: 'poke' }, 'pet', 'normal')).toBe(false);
    expect(touchWakes({ wakeOn: 'poke' }, 'pet', 'sensitive')).toBe(false);
    expect(touchWakes({ wakeOn: 'poke' }, 'drop', 'normal')).toBe(false);

    // Custom mode remains backward-compatible with existing wakeKinds arrays
    const touch = { wakeOn: 'custom' as const, wakeKinds: ['pet', 'drop'] };
    expect(TOUCH_KINDS.filter((k) => touchWakes(touch, k))).toEqual(['pet', 'drop']);
    expect(touchWakes({ wakeOn: 'custom', wakeKinds: ['pinch', 'shake'] }, 'pinch')).toBe(true);
    expect(touchWakes({ wakeOn: 'custom', wakeKinds: ['pinch', 'shake'] }, 'poke', 'high')).toBe(false);
  });
});
