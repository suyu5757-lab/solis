import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FigurePack } from 'cortico-world-desktop-pet';
import { COO_SCHEME, SOLIS_XI_SCHEME, figureSchemes, followPetLook } from '../core/console-theme.ts';
import { BUILTIN_PALETTES, DEFAULT_SCHEME_ID } from '../console/base/theme/schemes.ts';

const syntheticPack = {
  id: 'xi-sample',
  dir: '/tmp/xi-sample',
  base: '/packs/xi-sample/',
  builtin: false,
  manifest: {
    id: 'xi-sample',
    name: { zh: '曦样本', en: 'Xi Sample' },
    axes: [
      { id: 'color', options: [{ id: 'claude' }, { id: 'kimi' }] },
      { id: 'outfit', options: [{ id: 'base' }, { id: 'cape' }] },
    ],
    presets: [
      {
        id: 'claude',
        name: { zh: '暖橙', en: 'Warm' },
        pick: { color: 'claude', outfit: 'base' },
        console: {
          note: { zh: '暖色', en: 'Warm' },
          light: { accent: '#c9623f' },
          dark: { accent: '#e58b69' },
        },
      },
      {
        id: 'kimi',
        name: { zh: '夜蓝', en: 'Night' },
        pick: { color: 'kimi', outfit: 'base' },
        console: {
          note: { zh: '夜色', en: 'Night' },
          light: { accent: '#1f6fe0' },
          dark: { accent: '#5ea3ff' },
        },
      },
    ],
  },
} as unknown as FigurePack;

const packs = [syntheticPack];
const PACK_SCHEMES = figureSchemes(packs);

const theme = (dir: string) => JSON.parse(readFileSync(join(dir, 'theme.json'), 'utf8')) as { selectedId: string; mode: string; custom: Array<{ id: string }> };

describe('console colours follow the pet', () => {
  it('switches between Coo and a figure pack scheme, keeping the light/dark mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-theme-'));
    followPetLook(dir, { figure: 'coo', scheme: 'claude' }, packs);
    expect(theme(dir).selectedId).toBe(COO_SCHEME);
    writeFileSync(join(dir, 'theme.json'), JSON.stringify({ ...theme(dir), mode: 'dark' }));
    followPetLook(dir, { figure: 'xi-sample', scheme: 'claude' }, packs);
    expect(theme(dir)).toMatchObject({ selectedId: 'coo-fig-xi-sample-claude', mode: 'dark' });
    expect(theme(dir).custom.map((s) => s.id)).toEqual(PACK_SCHEMES.map((s) => s.id));
    followPetLook(dir, { figure: 'coo' }, packs);
    expect(theme(dir).selectedId).toBe(COO_SCHEME);
  });

  it('gives a look that is no preset the colours of the preset with its colour scheme', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-theme-'));
    followPetLook(dir, { figure: 'xi-sample', scheme: 'claude-cape' }, packs);
    expect(theme(dir).selectedId).toBe('coo-fig-xi-sample-claude');
  });

  it('leaves a scheme picked on the appearance page, and keeps the person\'s own schemes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-theme-'));
    const mine = { id: 'mine', name: '我的', note: '', palettes: { light: {}, dark: {} } };
    writeFileSync(join(dir, 'theme.json'), JSON.stringify({ selectedId: 'navigator', mode: 'system', custom: [mine] }));
    followPetLook(dir, { figure: 'xi-sample', scheme: 'kimi' }, packs);
    expect(theme(dir).selectedId).toBe('navigator');
    expect(theme(dir).custom.map((s) => s.id)).toEqual(['mine', ...PACK_SCHEMES.map((s) => s.id)]);
  });

  it('defaults to Xi Starlight and migrates legacy default mint deployments automatically', () => {
    expect(DEFAULT_SCHEME_ID).toBe(SOLIS_XI_SCHEME);
    expect(BUILTIN_PALETTES[SOLIS_XI_SCHEME].light.accent).toBe('#4a67c2');
    expect(BUILTIN_PALETTES[SOLIS_XI_SCHEME].dark.accent).toBe('#85b6ff');
    const dir = mkdtempSync(join(tmpdir(), 'cc-theme-'));
    writeFileSync(join(dir, 'theme.json'), JSON.stringify({ selectedId: 'mint', mode: 'dark', custom: [] }));
    followPetLook(dir, { figure: 'xi-custom' }, packs);
    expect(theme(dir)).toMatchObject({ selectedId: SOLIS_XI_SCHEME, mode: 'dark' });
  });
});
