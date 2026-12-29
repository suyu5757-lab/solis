import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUILTIN_PACKS, figurePacks, lookOf, lookPatch, readManifest, scanPacks } from '../src/packs.ts';
import { vocabId } from '../src/script.ts';

function pack(manifest: Record<string, unknown>, files: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'pack-'));
  writeFileSync(join(dir, 'figure.json'), JSON.stringify(manifest));
  for (const f of files) writeFileSync(join(dir, f), '');
  return dir;
}
const word = { id: 'beep', kind: 'motion', names: { zh: ['哔'] }, about: { zh: '亮一下灯' }, seconds: 1 };
const base = { manifest: 2, api: 2, id: 'robot', name: { zh: '机器人' }, about: { zh: '一个机器人' }, entry: 'figure.js', export: 'createBody', axes: [], presets: [], vocab: [word] };

describe('figure packs', () => {
  it('reads the built-in Coo and opencode packs', () => {
    const { packs, problems } = figurePacks([]);
    expect(problems).toEqual([]);
    expect(packs.map((p) => p.id)).toEqual(['coo', 'opencode']);
  });

  it('refuses a pack whose files lie outside it', () => {
    expect(readManifest(pack({ ...base, entry: '../../web/pet-app.js' }))).toMatch(/entry/);
    expect(readManifest(pack({ ...base, model: 'C:/secrets.json' }))).toMatch(/model/);
    expect(readManifest(pack({ ...base, sounds: { boing: { file: '../boing.ogg', kind: 'move' } } }))).toMatch(/sounds/);
  });

  it('refuses a file path holding markup characters', () => {
    const markup = 't.png"><iframe src="x.html"></iframe>';
    expect(readManifest(pack({ ...base, thumb: markup }))).toMatch(/thumb/);
    const axis = { id: 'tone', name: { zh: '色调' }, options: [{ id: 'day', name: { zh: '白天' }, thumb: markup }] };
    expect(readManifest(pack({ ...base, axes: [axis] }))).toMatch(/day/);
  });

  it('a built-in id is not taken over by an installed pack, Coo\'s included', () => {
    const root = mkdtempSync(join(tmpdir(), 'packs-'));
    for (const id of ['opencode', 'coo']) {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, 'figure.json'), JSON.stringify({ ...base, id }));
    }
    const { packs, problems } = figurePacks([root]);
    expect(packs.filter((p) => p.id === 'opencode' || p.id === 'coo').map((p) => p.builtin)).toEqual([true, true]);
    expect(problems).toHaveLength(2);
  });

  it('with a built-in pack\'s directory left out of the app, an installed pack with its id loads in its place', () => {
    const root = mkdtempSync(join(tmpdir(), 'packs-'));
    mkdirSync(join(root, '3401'));
    writeFileSync(join(root, '3401', 'figure.json'), JSON.stringify({ ...base, id: 'opencode' }));
    const builtin = BUILTIN_PACKS.map((b) => (b.base === '/web/opencode/' ? { ...b, dir: join(root, 'not-shipped') } : b));
    const { packs, problems } = scanPacks(builtin, [root]);
    expect(problems).toEqual([]);
    expect(packs.map((p) => [p.id, p.builtin, p.base])).toEqual([['coo', true, '/web/coo/'], ['opencode', false, '/packs/opencode/']]);
  });

  it('refuses a word name a script could never write: a marker\'s separator in it, longer than an inline marker, or naming two words', () => {
    expect(readManifest(pack({ ...base, vocab: [{ ...word, names: { zh: ['哔 哔'] } }] }))).toMatch(/名字/);
    expect(readManifest(pack({ ...base, vocab: [{ ...word, names: { zh: ['哔'.repeat(33)] } }] }))).toMatch(/名字/);
    expect(readManifest(pack({ ...base, vocab: [word, { ...word, id: 'boop' }] }))).toMatch(/不止一个词/);
  });

  it('loads a pack without what this version does not know (a sound\'s kind or file type, a word\'s kind) and without a sound file that is not there', () => {
    const skipped: string[] = [];
    const m = readManifest(pack({
      ...base,
      vocab: [word, { ...word, id: 'pose', kind: 'pose', names: { zh: ['摆姿势'] } }],
      sounds: {
        boing: { file: 'boing.ogg', kind: 'move' }, chime: { file: 'chime.ogg', kind: 'ui' },
        hum: { file: 'hum.flac', kind: 'move' }, clunk: { file: 'clunk.wav', kind: 'touch' },
      },
    }, ['boing.ogg', 'chime.ogg', 'hum.flac']), false, skipped);
    if (typeof m === 'string') throw new Error(m);
    expect(Object.keys(m.sounds)).toEqual(['boing']);
    expect(m.vocab.map((w) => w.id)).toEqual(['beep']);
    expect(skipped).toHaveLength(4);
  });

  it('reads the frozen api 2 pack as it was published (tests/fixtures/api2-pack)', () => {
    const skipped: string[] = [];
    const m = readManifest(fileURLToPath(new URL('./fixtures/api2-pack/', import.meta.url)), false, skipped);
    if (typeof m === 'string') throw new Error(m);
    expect(skipped).toEqual([]);
    expect(m).toMatchObject({ id: 'fixture-api2', api: 2, entry: 'figure.js', export: 'createFixtureBody', model: 'model.json', thumb: 'thumb.png', can: { walk: true }, moves: [], needs: [] });
    expect(m.vocab.map((w) => [w.id, w.kind, w.lasting ?? false])).toEqual([['happy', 'expression', false], ['sit', 'motion', true], ['salute', 'motion', false]]);
    expect(m.sounds).toEqual({ beep: { file: 'beep.wav', kind: 'touch', volume: .5 } });
    expect(m.axes.map((a) => [a.id, a.options.map((o) => o.id)])).toEqual([['tone', ['day', 'night']]]);
    expect(m.presets).toMatchObject([{ id: 'dusk', pick: { tone: 'night' }, accent: '#996633' }]);
  });

  it("reads a pack's own move targets and the desktop data it asks for, leaving out data this version does not provide", () => {
    const skipped: string[] = [];
    const shelf = { id: 'shelf', name: { zh: '书架顶' }, about: { zh: '跳上书架' }, params: [{ id: 'height', about: { zh: '跳多高' }, min: 0, max: 1 }] };
    const m = readManifest(pack({ ...base, needs: ['windows', 'weather'], moves: [shelf] }), false, skipped);
    if (typeof m === 'string') throw new Error(m);
    expect(m.needs).toEqual(['windows']);
    expect(m.moves).toEqual([shelf]);
    expect(skipped).toHaveLength(1);
    // a default target's name or a number would never reach the pack; a number without bounds is not a parameter
    for (const id of ['left', 'cursor', '0.5']) expect(readManifest(pack({ ...base, moves: [{ ...shelf, id }] }))).toMatch(/moves/);
    expect(readManifest(pack({ ...base, moves: [{ ...shelf, params: [{ id: 'height', about: { zh: '跳多高' }, min: 1, max: 1 }] }] }))).toMatch(/params/);
    expect(readManifest(pack({ ...base, moves: [{ ...shelf, params: [1, 2, 3].map((i) => ({ id: `p${i}`, about: { zh: '量' }, min: 0, max: 1 })) }] }))).toMatch(/params/);
  });

  it('says a pack made for a newer manifest or contract needs the app updated', () => {
    expect(readManifest(pack({ ...base, manifest: 3 }))).toMatch(/更新应用/);
    expect(readManifest(pack({ ...base, api: 3 }))).toMatch(/更新应用/);
  });

  it('Coo\'s pick is its skin\'s own fields, a pack\'s is the scheme', () => {
    const { packs } = figurePacks([]);
    const coo = packs.find((p) => p.id === 'coo')!, opencode = packs.find((p) => p.id === 'opencode')!;
    const skin = { scheme: 'deepseek', palette: 'fox', head: 'cat', side: 'none', glasses: 'round', neck: 'none' };
    expect(lookOf(coo, skin)).toBe('fox-cat-none-round-none');
    expect(lookPatch(coo, 'mint-none-bow-none-bell')).toEqual({ palette: 'mint', head: 'none', side: 'bow', glasses: 'none', neck: 'bell' });
    expect(lookOf(opencode, skin)).toBe('deepseek');
    expect(lookPatch(opencode, 'claude')).toEqual({ scheme: 'claude' });
  });

  it('parses and sanitizes avatar touchZones, sensitiveZones, and touchReactions', () => {
    const m = readManifest(pack({
      ...base,
      avatar: {
        touchZones: {
          chest: { shape: 'rect', x: 0.5, y: 0.45, w: 0.24, h: 0.14, sensitivity: 'high', grabbable: false, pettable: false, label: { zh: '胸部', en: 'chest' } },
          ear: { hitArea: 'HitAreaEar', sensitive: true, pettable: true },
          'bad key!': { x: 0.5, y: 0.5, r: 0.1 },
          empty_coords: { shape: 'circle', r: 0.1 },
        },
        sensitiveZones: ['ear', 'chest', 'ear', 'bad key!'],
        touchReactions: {
          zh: {
            chest_t1: ['干嘛？！', '  \u0007喂！别乱碰！  ', ''],
            empty_list: [],
          },
          en: {
            chest_t1: ['Hey! Hands off!'],
          },
        },
      },
    }));
    if (typeof m === 'string') throw new Error(m);
    expect(m.avatar?.touchZones).toEqual({
      chest: { shape: 'rect', x: 0.5, y: 0.45, w: 0.24, h: 0.14, sensitivity: 'high', grabbable: false, pettable: false, label: { zh: '胸部', en: 'chest' } },
      ear: { hitArea: 'HitAreaEar', sensitive: true, pettable: true },
    });
    expect(m.avatar?.sensitiveZones).toEqual(['ear', 'chest']);
    expect(m.avatar?.touchReactions).toEqual({
      zh: { chest_t1: ['干嘛？！', '喂！别乱碰！'] },
      en: { chest_t1: ['Hey! Hands off!'] },
    });
  });

  it('preserves property-only touchZones overrides without coordinates or hitArea', () => {
    const m = readManifest(pack({
      ...base,
      avatar: {
        touchZones: {
          chest: { sensitivity: 'normal', grabbable: true },
          ear: { label: { zh: '雪白绒耳', en: 'fluffy ear' }, sensitivity: 'high' },
          empty_only: { shape: 'rect', w: 0.2, h: 0.2 },
        },
      },
    }));
    if (typeof m === 'string') throw new Error(m);
    expect(m.avatar?.touchZones).toEqual({
      chest: { sensitivity: 'normal', grabbable: true },
      ear: { label: { zh: '雪白绒耳', en: 'fluffy ear' }, sensitivity: 'high' },
    });
  });

  it('supports multi-variant sound files arrays, skips missing or invalid variants, and keeps single-file sounds compatible', () => {
    const skipped: string[] = [];
    const m = readManifest(pack({
      ...base,
      sounds: {
        touch_chest: { files: ['chest1.wav', 'missing.wav', 'bad.flac', 'chest2.ogg'], kind: 'touch', volume: 0.8 },
        touch_abdomen: { files: ['none.wav'], kind: 'touch' },
        beep: { file: 'beep.wav', kind: 'touch', volume: 0.5 },
      },
    }, ['chest1.wav', 'chest2.ogg', 'bad.flac', 'beep.wav']), false, skipped);
    if (typeof m === 'string') throw new Error(m);
    expect(m.sounds).toEqual({
      touch_chest: { file: 'chest1.wav', files: ['chest1.wav', 'chest2.ogg'], kind: 'touch', volume: 0.8 },
      beep: { file: 'beep.wav', kind: 'touch', volume: 0.5 },
    });
    expect(skipped).toHaveLength(3);
    // traversal in files[] is rejected outright
    expect(readManifest(pack({ ...base, sounds: { touch_chest: { files: ['chest1.wav', '../escape.wav'], kind: 'touch' } } }, ['chest1.wav']))).toMatch(/sounds/);
  });

  it('v2.2: parses optional sound channel (voice/sfx), ignores unknown channel silently, and parses paired { text, sound } touchReactions', () => {
    const skipped: string[] = [];
    const m = readManifest(pack({
      ...base,
      sounds: {
        chest_t1_01: { file: 'chest1.ogg', kind: 'touch', volume: 0.9, channel: 'voice' },
        tap: { file: 'tap.wav', kind: 'touch', channel: 'sfx' },
        legacy: { file: 'legacy.wav', kind: 'touch', channel: 'unknown-channel' },
      },
      avatar: {
        touchReactions: {
          zh: {
            chest_t1: [
              { text: '干嘛？！', sound: 'chest_t1_01' },
              { text: '  \u0007别乱碰！  ', sound: '../bad.ogg' },
              { text: '   ', sound: 'chest_t1_01' },
              '普通纯文本台词',
            ],
          },
        },
      },
    }, ['chest1.ogg', 'tap.wav', 'legacy.wav']), false, skipped);
    if (typeof m === 'string') throw new Error(m);
    expect(skipped).toEqual([]);
    expect(m.sounds).toEqual({
      chest_t1_01: { file: 'chest1.ogg', kind: 'touch', volume: 0.9, channel: 'voice' },
      tap: { file: 'tap.wav', kind: 'touch', volume: 1, channel: 'sfx' },
      legacy: { file: 'legacy.wav', kind: 'touch', volume: 1 },
    });
    expect(m.avatar?.touchReactions).toEqual({
      zh: {
        chest_t1: [
          { text: '干嘛？！', sound: 'chest_t1_01' },
          '别乱碰！',
          '普通纯文本台词',
        ],
      },
    });
  });
});
