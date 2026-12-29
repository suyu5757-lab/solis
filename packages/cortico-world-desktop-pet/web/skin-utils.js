/**
 * Shared skin normalization, palette CSS variables, and fallback mini-avatar SVG
 * extracted from web/coo/coo.js so pet-app.js and status pages do not depend on
 * the legacy Coo figure module directly.
 */

export const PALETTES = [
  { id: 'solis',     l: ['#263156', '#4A67C2'], d: ['#E8EFFC', '#85B6FF'] },
  { id: 'mint',      l: ['#1B1626', '#00A870'], d: ['#FFFFFF', '#2FD59B'] },
  { id: 'mono',      l: ['#1B1626', '#1B1626'], d: ['#FFFFFF', '#FFFFFF'] },
  { id: 'navigator', l: ['#14213A', '#1F6FE0'], d: ['#FFFFFF', '#5EA3FF'] },
  { id: 'claude',    l: ['#2A1C16', '#C9623F'], d: ['#FFFFFF', '#E58B69'] },
  { id: 'fox',       l: ['#26140F', '#DD3526'], d: ['#FFFFFF', '#FF6655'] },
  { id: 'purple',    l: ['#1D1430', '#8B3DF0'], d: ['#FFFFFF', '#B98AFF'] },
  { id: 'lemon',     l: ['#252010', '#D9B300'], d: ['#FFFFFF', '#FFE14F'] },
  { id: 'lantern',   l: ['#252010', '#C9A000'], d: ['#FFFFFF', '#FFE300'] },
  { id: 'grail',     l: ['#2A120F', '#E0452F'], d: ['#FFFFFF', '#FE6150'] },
  { id: 'forge',     l: ['#2A1A10', '#E06A12'], d: ['#FFFFFF', '#FF8E3E'] },
  { id: 'heart',     l: ['#2A1420', '#D9506A'], d: ['#FFFFFF', '#FE7E8B'] },
  { id: 'winter',    l: ['#12202A', '#3A9DC4'], d: ['#FFFFFF', '#BEEEFF'] },
];

export const HEADS = ['none', 'cat', 'bear', 'bunny', 'antenna', 'halo', 'tophat', 'party', 'sailor'];
export const SIDES = ['none', 'headphones', 'feather', 'earring', 'clip', 'bow'];
export const GLASSES = ['none', 'round', 'square', 'monocle'];
export const NECKS = ['none', 'bowtie', 'bell', 'scarf'];
export const HEAD_TOP = { none: 12, cat: -14, bear: -4, bunny: -34, antenna: -34, halo: -8, tophat: -28, party: -34, sailor: -20 };

export const ACC_COLORS = [
  { id: 'solis',     l: '#4A67C2', d: '#85B6FF' },
  { id: 'mint',      l: '#00A870', d: '#2FD59B' },
  { id: 'leaf',      l: '#3C9A2C', d: '#80D46B' },
  { id: 'lemon',     l: '#D9B300', d: '#FFE14F' },
  { id: 'fox',       l: '#DD3526', d: '#FF6655' },
  { id: 'claude',    l: '#C9623F', d: '#E58B69' },
  { id: 'rose',      l: '#DB3F76', d: '#FF85AE' },
  { id: 'purple',    l: '#8B3DF0', d: '#B98AFF' },
  { id: 'navigator', l: '#1F6FE0', d: '#5EA3FF' },
  { id: 'holo',      l: '#1AA3D9', d: '#6FD3FF' },
];

export const LINKED = [{ id: 'body' }, { id: 'eye' }];
export const SLOTS = ['head', 'side', 'glasses', 'neck'];
export const SLOT_LISTS = { head: HEADS, side: SIDES, glasses: GLASSES, neck: NECKS };
export const CHANNEL_DEFAULT = {
  head: { main: 'body', acc: 'eye' },
  side: { main: 'eye', acc: 'eye' },
  glasses: { main: 'body', acc: 'eye' },
  neck: { main: 'eye', acc: 'eye' },
};
export const NO_BODY = { head: false, side: true, glasses: false, neck: true };
export const ITEM_COLORS = {
  sailor: { main: 'body', acc: 'navigator' },
  feather: { main: 'holo', acc: 'navigator' },
  headphones: { main: 'claude', acc: 'holo' },
};
export const ROLES = {
  cat: ['main'], bear: ['main'], bunny: ['main'], antenna: ['main', 'acc'], halo: ['acc'],
  tophat: ['main', 'acc'], party: ['main', 'acc'], round: ['main'], square: ['main'], monocle: ['main'],
  bowtie: ['main'], bell: ['main', 'acc'], scarf: ['main'], sailor: ['main', 'acc'],
  headphones: ['main', 'acc'], feather: ['main', 'acc'], earring: ['main'], clip: ['main'], bow: ['main'],
};

const FIGURE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function defaultSkin() {
  return {
    figure: 'coo',
    scheme: 'deepseek',
    palette: 'solis',
    head: 'none',
    side: 'none',
    glasses: 'none',
    neck: 'none',
    colors: JSON.parse(JSON.stringify(CHANNEL_DEFAULT)),
  };
}

const validColor = (slot, v) => (v === 'eye' || (v === 'body' && !NO_BODY[slot]) || ACC_COLORS.some((c) => c.id === v));

/** Keeps what is valid in `raw`, defaults the rest. */
export function normalizeSkin(raw) {
  const skin = defaultSkin();
  if (!raw || typeof raw !== 'object') return skin;
  if (typeof raw.figure === 'string' && FIGURE_ID.test(raw.figure)) skin.figure = raw.figure;
  if (typeof raw.scheme === 'string' && /^[a-z0-9-]*$/.test(raw.scheme)) skin.scheme = raw.scheme;
  if (PALETTES.some((p) => p.id === raw.palette)) skin.palette = raw.palette;
  for (const slot of SLOTS) if (SLOT_LISTS[slot].includes(raw[slot])) skin[slot] = raw[slot];
  for (const slot of SLOTS) {
    for (const ch of ['main', 'acc']) {
      const v = raw.colors?.[slot]?.[ch];
      if (validColor(slot, v)) skin.colors[slot][ch] = v;
    }
  }
  return skin;
}

export function wear(skin, slot, id) {
  const next = { ...skin, colors: JSON.parse(JSON.stringify(skin.colors)) };
  next[slot] = id;
  if (ITEM_COLORS[id]) Object.assign(next.colors[slot], ITEM_COLORS[id]);
  return next;
}

function channelValue(skin, slot, ch, dark) {
  const v = skin.colors[slot][ch];
  if (v === 'body') return 'var(--skin-ink)';
  if (v === 'eye') return 'var(--skin-eye)';
  const c = ACC_COLORS.find((x) => x.id === v);
  return dark ? c.d : c.l;
}

/** CSS custom properties for one theme side. */
export function skinVars(skin, dark) {
  const p = PALETTES.find((x) => x.id === skin.palette) || PALETTES[0];
  let s = `--skin-ink:${p[dark ? 'd' : 'l'][0]};--skin-eye:${p[dark ? 'd' : 'l'][1]};`;
  for (const slot of SLOTS) {
    for (const ch of ['main', 'acc']) s += `--c-${slot}-${ch}:${channelValue(skin, slot, ch, dark)};`;
  }
  return s;
}

/** A stylesheet applying `skin` under `selector`, following the page's light/dark choice. */
export function skinCss(skin, selector = 'html:root') {
  return `${selector}{${skinVars(skin, false)}}` +
    `@media (prefers-color-scheme: dark){${selector}:not([data-theme="light"]){${skinVars(skin, true)}}}` +
    `${selector}[data-theme="dark"]{${skinVars(skin, true)}}`;
}

/** Base CSS custom properties and drawing classes used by pet bubbles and fallback avatars. */
export const COO_CSS = `
:root{--skin-ink:#263156;--skin-eye:#4A67C2;--blush:#E895AD;--tear:#6FAFF5;--anger:#C9556E}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--skin-ink:#E8EFFC;--skin-eye:#85B6FF;--blush:#EF9DB5;--tear:#85C4FF;--anger:#EE7D96}}
:root[data-theme="dark"]{--skin-ink:#E8EFFC;--skin-eye:#85B6FF;--blush:#EF9DB5;--tear:#85C4FF;--anger:#EE7D96}
.ink{stroke:var(--skin-ink)} .inkf{fill:var(--skin-ink)} .eye{stroke:var(--skin-eye)}
.blush{fill:var(--blush)} .tearf{fill:var(--tear)} .angry{stroke:var(--anger)}
.c-head-main{stroke:var(--c-head-main, var(--skin-ink))} .c-head-acc{stroke:var(--c-head-acc, var(--skin-eye))}
.c-glasses-main{stroke:var(--c-glasses-main, var(--skin-ink))} .c-glasses-acc{stroke:var(--c-glasses-acc, var(--skin-eye))}
.c-side-main{stroke:var(--c-side-main, var(--skin-eye))} .c-side-acc{stroke:var(--c-side-acc, var(--skin-eye))}
.c-neck-main{stroke:var(--c-neck-main, var(--skin-eye))} .c-neck-acc{stroke:var(--c-neck-acc, var(--skin-eye))}
.f-head-main{fill:var(--c-head-main, var(--skin-ink))} .f-head-acc{fill:var(--c-head-acc, var(--skin-eye))}
.f-side-main{fill:var(--c-side-main, var(--skin-eye))} .f-side-acc{fill:var(--c-side-acc, var(--skin-eye))}
.f-neck-main{fill:var(--c-neck-main, var(--skin-eye))} .f-neck-acc{fill:var(--c-neck-acc, var(--skin-eye))}
`;

/** Minimal static Solis crescent-and-star SVG fallback for the pet menu when no custom avatar image is provided. */
export function mini(_face = 'neutral', _acc = null) {
  return '<g>' +
    '<path class="inkf" d="M167 166.5A64 64 0 0 1 92 92a64 64 0 1 0 75 74.5Z"/>' +
    '<path class="eye" fill="var(--skin-eye)" stroke-width="6" stroke-linejoin="round" d="M174 62l7.5 21.5L203 91l-21.5 7.5L174 120l-7.5-21.5L145 91l21.5-7.5L174 62Z"/>' +
    '</g>';
}
