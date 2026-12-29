import { describe, expect, it } from 'vitest';
import { DESKTOP_PET_DEFAULTS } from '../src/config.ts';
import { figurePacks } from '../src/packs.ts';
import { planSettings } from '../src/self.ts';

const cfg = () => structuredClone(DESKTOP_PET_DEFAULTS);
const packs = figurePacks([]).packs;

describe('pet_set', () => {
  it('changes what reaches the person only after asking them', () => {
    const { changes } = planSettings({ roam: 'free', sound: false, scale: 1.5, bubbleSize: 1.2, fontSize: 1.2, theme: 'light', user: '小明', hoverButtons: ['chat'] }, cfg(), packs);
    expect(Object.fromEntries(changes.map((c) => [c.key, c.tier]))).toEqual({ roam: 'self', sound: 'ask', scale: 'ask', bubbleSize: 'ask', fontSize: 'ask', theme: 'ask', user: 'ask', hoverButtons: 'ask' });
  });

  it('refuses settings that are not the bot\'s', () => {
    const { changes, errors } = planSettings({ asr: { enabled: false }, rememberPosition: true }, cfg(), packs);
    expect(changes).toEqual([]);
    expect(errors).toHaveLength(2);
  });

  it('takes a pack\'s picks only for that pack', () => {
    const customPack = {
      id: 'xi-sample', dir: '/tmp/xi-sample', base: '/packs/xi-sample/', builtin: false,
      manifest: {
        id: 'xi-sample',
        name: { zh: '曦样本', en: 'Xi' },
        axes: [{ id: 'color', name: { zh: '配色', en: 'Color' }, options: [{ id: 'claude', name: { zh: '暖橙', en: 'Warm' } }] }],
        presets: [{ id: 'claude', name: { zh: '暖橙', en: 'Warm' }, pick: { color: 'claude' } }],
        vocab: [],
      },
    } as unknown as (typeof packs)[number];
    expect(planSettings({ figure: 'xi-sample', scheme: 'claude' }, cfg(), [...packs, customPack]).errors).toEqual([]);
    expect(planSettings({ scheme: 'claude' }, cfg(), [...packs, customPack]).errors).toHaveLength(1);
  });

  it('dresses Coo through its skin\'s own fields', () => {
    const { changes, errors } = planSettings({ scheme: 'fox-cat-none-none-none' }, cfg(), packs);
    expect(errors).toEqual([]);
    expect(changes.map((c) => c.patch)).toEqual([{ skin: { palette: 'fox', head: 'cat', side: 'none', glasses: 'none', neck: 'none' } }]);
  });
});
