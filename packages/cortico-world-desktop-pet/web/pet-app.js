/**
 * The pet page. Connects to the World over `/socket?role=pet`, runs the body of the figure pack the
 * skin names (Coo's or another, in a sandboxed frame, body-host.js), and turns World orders (say,
 * ask, walk, act, listen, and the steps of an app's conversation) into bubbles and motion. It
 * reports back only what happened on screen: arrivals, answers, touches, typed text, and 16 kHz
 * microphone audio while voice input is on.
 *
 * In the pet window (`window.petHost` from the preload) the page is transparent and the
 * window ignores the mouse except over the figure, a bubble, the menu or the hover buttons.
 * Colors follow the World's `theme` through `data-theme` on the root element, and text the app
 * language (i18n.js): the one stamped on the page, then the one the World's prefs carry.
 */
import { applyTheme, clamp, f, ICONS, linked, renderBubbleContent } from './ui.js';
import { language, t, touchReactionPool, useLanguage } from './i18n.js';
import { createSfx } from './sound.js';
import { createSpeech, textSteps } from './speech.js';
import { COO_CSS, PALETTES, mini, normalizeSkin, skinCss } from './skin-utils.js';
import { loadBody } from './body-host.js';
import { accentColors, announcePainted, dressFloor, glowColor, lightWall, modeButton, setGlow } from './stage.js';
import { bindAppearance } from './appearance.js';
import { createVoiceSyncState, mergePreviewIntoVoiceSyncState, normalizeClockSnapshot, resolveFormalSayAfterCompletedPreview, stepVoiceSync } from './voice-sync.js';

const $ = (s) => document.querySelector(s);
const host = window.petHost || null;
const windowKey = host ? new URLSearchParams(location.hash.slice(1)).get('key') : null;
document.body.classList.add(host ? 'desk' : 'tab');

const stage = $('#stage');
const guestLayer = $('#guestLayer'), guestPortal = $('#guestPortal');
const bubble = $('#bubble'), menu = $('#menu');
const tools = $('#tools');
// Coo's drawing classes for the menu's avatar; the bubbles and buttons take their colours from Coo's palette
// another pack's body sets the theme color instead (accentStyle, after skinStyle so it wins)
const cooStyle = document.createElement('style'), skinStyle = document.createElement('style'), accentStyle = document.createElement('style');
cooStyle.textContent = COO_CSS;
document.head.append(cooStyle, skinStyle, accentStyle);

const prefs = {
  roam: 'calm', sound: true, theme: document.documentElement.dataset.theme, scale: 1, bubbleSize: 1, fontSize: 1, bubbleSpeed: 1, glow: 7, user: '', mic: false, micDevice: '', bot: null,
  /** Voice input: switched on, recognizer ready, why not, how to talk, and the mode in force. */
  voice: { enabled: false, ready: false, detail: null, hint: '', mode: 'hold' },
  /** The actions shown as buttons beside the pet on hover. */
  hoverButtons: ['chat', 'voice'],
  rememberPosition: false,
  /** Double-clicking the pet opens the typing box. */
  doubleClickChat: false,
  statusBubble: true,
  /** What the person typed, said or sent from the chat page stays above Coo (see lines); off, speech shows only while it is heard. */
  saidBubbles: true,
  /** Draw at the moving frame rate while the body rests too. */
  /** Frames a second while the body moves; 0 follows the display. */
  frameRate: 60,
  lockFrameRate: false,
  realtimeTouchVoice: false,
};
// in a tab (the settings window's preview) the page is its own stage: a wall that answers the pointer, a floor with icons, a night/day button
const modeBtn = host ? null : modeButton(document.body, () => prefs.theme, (theme) => applyPrefs({ theme }));
if (!host) {
  lightWall(document.body, document.documentElement);
  dressFloor($('.floor'));
  // the settings window lends its theme color (--host-accent): the light's color when the body's pack names none
  bindAppearance(document, window);
}
/** The pack on screen, as /api/figures lists it: its colors light the wall in a tab. */
let shownPack = null;
const XI_DEFAULT_ACCENT = { light: '#4A67C2', dark: '#85B6FF', inkLight: '#263156', inkDark: '#E8EFFC' };
const lightFor = (s) => {
  if (!host) setGlow(document.body, glowColor(shownPack, s));
  const a = accentColors(shownPack, s);
  const resolved = a ?? (s?.figure && s.figure !== 'coo' ? XI_DEFAULT_ACCENT : null);
  accentStyle.textContent = resolved
    ? `html:root{--skin-eye:${resolved.light}${resolved.inkLight ? `;--skin-ink:${resolved.inkLight}` : ''}}`
      + `@media (prefers-color-scheme: dark){html:root:not([data-theme="light"]){--skin-eye:${resolved.dark}${resolved.inkDark ? `;--skin-ink:${resolved.inkDark}` : ''}}}`
      + `html:root[data-theme="dark"]{--skin-eye:${resolved.dark}${resolved.inkDark ? `;--skin-ink:${resolved.inkDark}` : ''}}`
    : '';
};

const sfx = createSfx();
// Coo's speech stands in for the babble while it is on; its units move the mouth
const speech = createSpeech(sfx, { onUnit: () => body?.talk() });
if (host) sfx.unlock();
else ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => sfx.unlock(), { capture: true }));

/** Page pixels the window reaches below the floor, over a taskbar/Dock (the window process says how many); a figure may draw there. */
let below = 0;
/** True top edge of a visible bottom macOS Dock in page coordinates; null when hidden or non-bottom. */
let dockFloorY = null;
const floorGap = () => (host ? 2 + below : 48);
const bounds = () => {
  const workFloorY = innerHeight - floorGap();
  const floorY = dockFloorY ?? workFloorY;
  return { W: innerWidth, H: innerHeight, floorY, workFloorY, maxY: innerHeight - 4, below, S: .42 * prefs.scale };
};
const guestBounds = () => { const b = bounds(); return { ...b, S: b.S * .75 }; };
/**
 * The body on screen (body-host.js), null until the first one is ready, and the words it does (its pack's
 * vocab, by id). `T` is the page's clock, in seconds of frames drawn.
 */
let body = null, words = new Map(), T = 0;
let guest = null, guestToken = 0, guestOutTimer = null;
/** Where the body last said it is (body-host.js `layout`), or null. */
const at = () => body?.layout ?? null;
/** What the body is told of the page: talking orders hold its roaming off, and these states. */
const bodyState = { listening: false, thinking: false, thoughtShown: true, dialogOpen: false };
const holdRoam = (seconds) => body?.set({ hold: seconds });
host?.onFloor?.((px) => { below = px; body?.set({ bounds: bounds() }); guest?.set({ bounds: guestBounds() }); guestPlace(); });
// the window reads the windows on its display only while the body on screen asks for them (`watchWindows`)
host?.onWindows?.((desk) => body?.setWindows(desk));
host?.onDesktopMap?.((map) => {
  // macOS Dock glass rim rises ~12-16px above the AX icon list top; keep standing feet cleanly on top of the Dock.
  const nextDockY = map?.dock && map.dock.edge === 'bottom' && map.dock.h > 0
    ? clamp(map.dock.y - 16, innerHeight - below - 28, innerHeight - 10)
    : null;
  if (nextDockY !== dockFloorY) {
    dockFloorY = nextDockY;
    body?.set({ bounds: bounds() });
    guest?.set({ bounds: guestBounds() });
    guestPlace();
  }
  body?.setDesktopMap?.(map);
});
host?.onSystemState?.((sys) => body?.setSystemState?.(sys));
host?.onFrontApp?.((front) => {
  if (!front || front.private) return;
  if (typeof front.fullscreen === 'boolean') body?.setSystemState?.({ fullscreen: front.fullscreen });
});
addEventListener('resize', () => {
  body?.set({ bounds: bounds() });
  guest?.set({ bounds: guestBounds() });
  guestPlace();
  // the World reads walk targets and drop spots against the stage the pet is on now
  send({ t: 'hello', screen: { w: innerWidth, h: innerHeight } });
});

/* ---------- connection ---------- */
let ws = null, backoff = 500, watching = false;
function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function connect() {
  const params = new URLSearchParams({ role: 'pet', host: host ? 'window' : 'tab' });
  if (windowKey) params.set('key', windowKey);
  ws = new WebSocket(`ws://${location.host}/socket?${params}`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { backoff = 500; watching = false; send({ t: 'hello', screen: { w: innerWidth, h: innerHeight }, host: host ? 'window' : 'tab' }); reportVisibility(); };
  ws.onmessage = (e) => { try { onOrder(JSON.parse(e.data)); } catch (err) { console.error(err); } };
  ws.onclose = (e) => {
    ws = null;
    stopMic();
    // the World gave up on these steps when the page went; it asks again once the page is back
    dropDialogs();
    setStatus(null);
    if (e.code === 4000 && !host) return;
    setTimeout(connect, backoff);
    backoff = Math.min(8000, backoff * 2);
  };
}
/** The pet window says whether it is shown: hidden from its menu or the tray, it stays connected. */
let windowShown = true;
let loopPaused = false;
function reportVisibility() { if (host) send({ t: 'visibility', hidden: !windowShown }); }
// the page itself always reads as visible (its window does not throttle it): the window process says when it is hidden
host?.onShown?.((shown) => {
  windowShown = shown;
  sfx.setShown(shown);
  reportVisibility();
  if (shown && loopPaused) {
    loopPaused = false;
    last = performance.now();
    dueAt = 0;
    requestAnimationFrame(frame);
  }
});

/* ---------- OBS overlay: while the window streams, each frame drawn is reported with the part it sends, the pet and its bubbles ---------- */
let overlayOn = false;
/** The body's box with room for its halo and what floats above its head, joined with the bubbles shown; null with no body. */
function overlayRect() {
  const boxes = [at()?.box, guest?.layout?.box].filter(Boolean);
  if (!boxes.length) return null;
  // the halo reaches about 40% of a body's width out; emotes and z's float up to its height above
  const parts = boxes.map((b) => {
    const side = Math.max(24, .4 * b.w), top = Math.max(48, b.h);
    return { x: b.x - side, y: b.y - top, width: b.w + 2 * side, height: b.h + top + side };
  });
  for (const el of [bubble, ...lines.map((l) => l.el)]) if (!el.hidden) parts.push(rectOf(el));
  const x = Math.max(0, Math.min(...parts.map((r) => r.x))), y = Math.max(0, Math.min(...parts.map((r) => r.y)));
  const right = Math.min(innerWidth, Math.max(...parts.map((r) => r.x + r.width))), bottom = Math.min(innerHeight, Math.max(...parts.map((r) => r.y + r.height)));
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}
host?.onOverlay?.((on) => { overlayOn = on; });
// the text is in before anything is shown
void useLanguage().then(() => { document.title = t('pet.title'); host?.setLanguage?.(language()); connect(); });

/*
 * ---------- the body: a figure pack (src/packs.ts; Coo is one) run in a sandboxed frame ----------
 * The World hears which body is on screen (`figure`), so the bot is told of a switch, and of a pack that
 * would not load or broke while running (no usable WebGL, a missing texture, a bug in its code): the page
 * then shows Coo instead. A body just loaded also says which words of its vocabulary it knows (`words`,
 * null when it does not say).
 */
let skin = normalizeSkin(null), wanted = null;
function reportFigure(id, ok, reason, scheme, known) {
  send({ t: 'figure', id, ok, ...(scheme ? { scheme } : {}), ...(reason ? { reason } : {}), ...(known !== undefined ? { words: known } : {}) });
}
function bodyFailed(id, err) {
  console.error(err);
  reportFigure(id, false, String(err?.message ?? err));
  // Coo stands in; when Coo itself will not run there is nothing left to show
  if (id !== 'coo' && wanted === id) showFigure({ ...skin, figure: 'coo' }).catch((e) => console.error(e));
}
/** Where the first body stands: the spot the World remembered (`restorePosition`), facing the middle of the screen. */
let firstX = null;
/** Latest P3 ambient mood pushed by Core, replayed whenever a body mounts or swaps. */
let lastAmbientMood = null;
/** The pack whose body is being loaded: skins that come meanwhile wait for it (`skin` holds the latest). */
let loading = null;
async function showFigure(s) {
  wanted = s.figure;
  if (loading === s.figure) return;
  // a pick changed while the same pack is on screen fades in; Coo's picks are its skin
  if (body?.pack === s.figure) {
    body.set({ skin: s });
    if (s.figure !== 'coo') await body.setScheme(s.scheme, { fade: .45 });
    lightFor(s);
    reportFigure(s.figure, true, null, s.figure === 'coo' ? null : s.scheme);
    return;
  }
  loading = s.figure;
  try { await swapBody(s); } finally { if (loading === s.figure) loading = null; }
  // a pick that came while the body was loading
  if (body?.pack === skin.figure && skin !== s) await showFigure(skin);
}
async function swapBody(s) {
  const pack = (await (await fetch('/api/figures')).json()).find((p) => p.id === s.figure);
  if (!pack) throw new Error(t('figure.notInstalled'));
  const was = at();
  const x = was?.x ?? firstX ?? innerWidth * .7;
  const holder = {};
  const next = await loadBody({
    layer: $('#figureLayer'), pack, theme: prefs.theme, bounds: bounds(),
    // the new body stands where the old one stood; the first one drops in
    start: { x, facing: was?.facing ?? (x < innerWidth / 2 ? 1 : -1), enter: body ? undefined : 'drop', skin: s, scheme: s.scheme },
    onEvent: (kind, d) => { if (body === holder.body) onBody(kind, d); },
    onSound: (name, kind, ...args) => { if (body === holder.body) sfx.play(name, kind, ...args); },
    onError: (err) => { if (body === holder.body) bodyFailed(pack.id, err); },
  });
  if (wanted !== s.figure) { next.dispose(); return; }
  holder.body = next;
  next.set({
    roam: prefs.roam,
    ...(prefs.motionProfile ? { motionProfile: prefs.motionProfile } : {}),
    ...(typeof prefs.playfulMode === 'boolean' ? { playfulMode: prefs.playfulMode } : {}),
    ...bodyState,
  });
  if (lastAmbientMood) next.setAmbientMood?.(lastAmbientMood);
  body?.dispose();
  body = next;
  host?.watchWindows?.(next.needsWindows);
  host?.watchDesktopMap?.(next.needsDesktopMap);
  words = new Map(pack.vocab.map((w) => [w.id, w]));
  shownPack = pack;
  lightFor(s);
  sfx.usePack(pack.base, pack.sounds);
  reportFigure(s.figure, true, null, s.figure === 'coo' ? null : s.scheme, next.words);
}
async function applyFigure(s) {
  try { await showFigure(s); } catch (err) { bodyFailed(s.figure, err); }
}

/* ---------- a summoned guest: its own figure frame beside the pet ---------- */
function playSummon() {
  const word = ['summon', 'spout', 'tail-whip', 'wave'].find((w) => words.has(w));
  if (word) body?.do(word);
}
function replayGuestEntrance() {
  guestLayer.classList.remove('guest-in', 'guest-out');
  guestPortal.classList.remove('on', 'out');
  void guestLayer.offsetWidth;
  guestPortal.classList.add('on');
  guestLayer.classList.add('guest-in');
}
function guestPlace() {
  if (!guest) return;
  const main = at();
  if (!main) return;
  const b = bounds();
  const x = Math.min(b.W - 56, Math.max(56, main.x + (main.x < b.W / 2 ? 92 : -92)));
  guest.place(x, x < main.x ? 1 : -1);
  guestLayer.style.transformOrigin = `${x}px ${b.H}px`;
  guestPortal.style.left = `${Math.max(0, x - 39)}px`;
}
async function showGuest(state) {
  const phase = ['boot', 'work', 'wait', 'done', 'oops'].includes(state) ? state : 'work';
  if (guest) {
    if (phase === 'boot') { replayGuestEntrance(); playSummon(); }
    guest.set({ guest: phase, theme: prefs.theme });
    return;
  }
  const token = ++guestToken;
  const pack = (await (await fetch('/api/figures')).json()).find((p) => p.id === 'opencode');
  if (!pack) { console.error('the opencode figure pack is not installed'); return; }
  const main = at();
  const b = bounds();
  const x = main ? Math.min(b.W - 56, Math.max(56, main.x + (main.x < b.W / 2 ? 92 : -92))) : b.W * .55;
  const facing = main && x > main.x ? -1 : 1;
  const gb = guestBounds();
  guestLayer.style.transformOrigin = `${x}px ${gb.H}px`;
  guestPortal.style.left = `${Math.max(0, x - 39)}px`;
  replayGuestEntrance();
  let made;
  try {
    made = await loadBody({
      layer: guestLayer, pack, theme: prefs.theme, bounds: gb,
      start: { x, facing, skin: null },
      onEvent: () => {},
      onSound: () => {},
      onError: (err) => { console.error(err); hideGuest(); },
    });
  } catch (err) {
    console.error(err);
    guestLayer.classList.remove('guest-in');
    guestPortal.classList.remove('on');
    return;
  }
  if (token !== guestToken) { made.dispose(); return; }
  guest = made;
  made.set({ roam: 'off', guest: phase, theme: prefs.theme });
  playSummon();
}
function hideGuest() {
  guestToken++;
  if (!guest) return;
  const gone = guest;
  guest = null;
  guestLayer.classList.remove('guest-in');
  guestPortal.classList.remove('on');
  guestLayer.classList.add('guest-out');
  guestPortal.classList.add('out');
  if (guestOutTimer) clearTimeout(guestOutTimer);
  guestOutTimer = setTimeout(() => {
    guestOutTimer = null;
    gone.dispose();
    if (!guest) {
      guestLayer.classList.remove('guest-out');
      guestPortal.classList.remove('out');
      guestLayer.style.transformOrigin = '';
      guestPortal.style.left = '';
    }
  }, 720);
}
async function onGuest(m) {
  try {
    if (m.show) await showGuest(m.state);
    else hideGuest();
  } catch (err) {
    console.error(err);
  }
}

/**
 * The pet window puts the pet where it stood when the World last stopped (`startX`, a share of the window
 * width) from the first `init` only; after a reconnect it stays where it is. While `rememberPosition` is on it
 * reports where the pet stands each time the body changes mode, so the World holds the place of its last stop.
 */
let restored = false, sentX = null;
function restorePosition(startX) {
  sentX = null;
  if (restored) return;
  restored = true;
  // She starts facing the middle of the screen rather than always right (#59), so a pet
  // resting on the right half is not turned away from the likely interaction area.
  if (host && typeof startX === 'number') {
    firstX = startX * innerWidth;
    body?.place(firstX, firstX < innerWidth / 2 ? 1 : -1);
  }
}
function reportPosition() {
  const l = at();
  if (!host || !prefs.rememberPosition || !l) return;
  const x = l.x / innerWidth;
  if (sentX !== null && Math.abs(x - sentX) * innerWidth < 1) return;
  sentX = x;
  send({ t: 'position', x });
}

/** The skin as the config has it while a dialog card dresses the body in another (`tryOn`); null otherwise. */
let worn = null;
function putOn(s) { skin = s; skinStyle.textContent = skinCss(skin); void applyFigure(skin); }
/** A dialog card's skin on the body, over the config's, until the step ends (`takeOff`). */
function tryOn(patch) {
  worn ??= skin;
  putOn(normalizeSkin({ ...worn, ...patch }));
}
/** Ends a card's try-on: `keep` leaves it on (it was the answer, and the config takes it next), else the config's skin comes back. */
function takeOff(keep) {
  if (!worn) return;
  const was = worn;
  worn = null;
  if (!keep) putOn(was);
}

function applyPrefs(p) {
  // while a card is tried on, the config's skin waits until the step ends
  if (p.skin) { if (worn) worn = normalizeSkin(p.skin); else putOn(normalizeSkin(p.skin)); }
  if (p.roam) { prefs.roam = p.roam; body?.set({ roam: p.roam }); }
  if (typeof p.sound === 'boolean') { prefs.sound = p.sound; sfx.set(p.sound); }
  if (p.sounds && typeof p.sounds === 'object') sfx.configure({ kinds: p.sounds, snoreSeconds: p.sounds.snoreSeconds });
  if (p.speech && typeof p.speech === 'object') speech.configure(p.speech);
  if (p.theme === 'dark' || p.theme === 'light') { prefs.theme = p.theme; applyTheme(p.theme); modeBtn?.show(p.theme); body?.set({ theme: p.theme }); guest?.set({ theme: p.theme }); }
  if (typeof p.glow === 'number') prefs.glow = p.glow;
  if (typeof p.scale === 'number') {
    prefs.scale = p.scale;
    body?.set({ bounds: bounds() });
    guest?.set({ bounds: guestBounds() });
    guestPlace();
    if (item?.kind === 'dialog' && item.pinX !== undefined) {
      const a = at()?.bubble;
      if (a) { item.pinX = a.x; item.pinY = a.y; }
    }
  }
  if (typeof p.bubbleSize === 'number') { prefs.bubbleSize = p.bubbleSize; sizeVar('--bubble-size', p.bubbleSize); }
  if (typeof p.fontSize === 'number') { prefs.fontSize = p.fontSize; sizeVar('--bubble-font', p.fontSize); }
  if (typeof p.bubbleSpeed === 'number') prefs.bubbleSpeed = p.bubbleSpeed;
  if (typeof p.rememberPosition === 'boolean') { prefs.rememberPosition = p.rememberPosition; reportPosition(); }
  if (typeof p.user === 'string') prefs.user = p.user;
  if (typeof p.micDevice === 'string' && p.micDevice !== prefs.micDevice) { prefs.micDevice = p.micDevice; stopMic(); }
  if (typeof p.mic === 'boolean') { prefs.mic = p.mic; p.mic && !watching ? startMic() : stopMic(); }
  if (p.voice && typeof p.voice === 'object') prefs.voice = { ...prefs.voice, ...p.voice };
  if (typeof p.doubleClickChat === 'boolean') prefs.doubleClickChat = p.doubleClickChat;
  if (typeof p.statusBubble === 'boolean') { prefs.statusBubble = p.statusBubble; setBody({ thoughtShown: p.statusBubble }); }
  if (typeof p.saidBubbles === 'boolean') { prefs.saidBubbles = p.saidBubbles; if (!p.saidBubbles) for (const line of lines) if (!line.live) fadeLine(line); }
  if (p.motionProfile === 'eco' || p.motionProfile === 'balanced' || p.motionProfile === 'vivid') { prefs.motionProfile = p.motionProfile; body?.set({ motionProfile: p.motionProfile }); }
  if (typeof p.playfulMode === 'boolean') { prefs.playfulMode = p.playfulMode; body?.set({ playfulMode: p.playfulMode }); }
  if (typeof p.lockFrameRate === 'boolean') prefs.lockFrameRate = p.lockFrameRate;
  if (typeof p.realtimeTouchVoice === 'boolean') prefs.realtimeTouchVoice = p.realtimeTouchVoice;
  if (typeof p.frameRate === 'number' && p.frameRate >= 0) prefs.frameRate = p.frameRate;
  // the window process does the hiding; the page only passes the setting on
  if (typeof p.hideWhenFullscreen === 'boolean') host?.hideWhenFullscreen?.(p.hideWhenFullscreen);
  if (Array.isArray(p.hoverButtons)) prefs.hoverButtons = p.hoverButtons.filter((id) => typeof id === 'string' && id in ACTIONS);
  if (p.bot) { prefs.bot = p.bot; if (!menu.hidden && !menu.querySelector('.m-head.confirm')) renderMenuHead(); }
  if (typeof p.language === 'string' && p.language !== language()) void switchLanguage(p.language);
  if ('status' in p) setStatus(p.status);
  refreshButtons();
}

/** Sets a bubble size factor on the page (pet.css); at 1 it is unset, so the bubbles are drawn exactly as pet.css writes them. */
function sizeVar(name, k) {
  if (k === 1) document.documentElement.style.removeProperty(name);
  else document.documentElement.style.setProperty(name, String(k));
}

/** A new app language: what is drawn from the page's own text is drawn again; bubbles already up keep theirs. */
async function switchLanguage(code) {
  await useLanguage(code);
  document.title = t('pet.title');
  host?.setLanguage?.(code);
  if (!menu.hidden && !menu.querySelector('.m-head.confirm')) renderMenuHead();
  refreshButtons();
}

function onOrder(m) {
  switch (m.t) {
    case 'init': restorePosition(m.startX); applyPrefs(m); if (!host) announcePainted(); break;
    case 'prefs': applyPrefs(m); break;
    case 'watching': watching = true; stopMic(); break;
    // the settings window's 「在桌面上隐藏」: the same as the menu's 「隐藏」
    case 'hide': host?.hide?.(); break;
    case 'type': openTyping(); break;
    case 'say-preview': {
      if (typeof m.epoch === 'number' && m.epoch < activeSayEpoch) break;
      if (typeof m.epoch === 'number') activeSayEpoch = Math.max(activeSayEpoch, m.epoch);
      const previewKey = typeof m.previewKey === 'string' && m.previewKey ? m.previewKey : null;
      if (!previewKey || seenFormalPreviewKeys.has(previewKey) || completedPreviewKeys.has(previewKey) || !m.beat?.text) break;
      if ((item?.kind === 'say' && item.previewKey === previewKey) || queue.some((q) => q.kind === 'say' && q.previewKey === previewKey)) break;
      dropAsks();
      const entry = {
        kind: 'say',
        preview: true,
        previewKey,
        id: m.id,
        epoch: typeof m.epoch === 'number' ? m.epoch : activeSayEpoch,
        generationId: m.generationId || null,
        outputIndex: typeof m.outputIndex === 'number' ? m.outputIndex : null,
        beats: [m.beat],
        bindings: m.binding ? [m.binding] : null,
        i: -1,
      };
      insertSayEntry(entry);
      holdRoam(20);
      break;
    }
    case 'say': {
      if (typeof m.epoch === 'number' && m.epoch < activeSayEpoch) break;
      if (typeof m.epoch === 'number') activeSayEpoch = Math.max(activeSayEpoch, m.epoch);
      dropAsks();
      if (item?.kind === 'say' && item.preview && typeof item.previewKey === 'string' && item.previewKey.startsWith('touch:')) {
        item = null;
      }
      for (let idx = queue.length - 1; idx >= 0; idx--) {
        if (queue[idx]?.kind === 'say' && queue[idx].preview && typeof queue[idx].previewKey === 'string' && queue[idx].previewKey.startsWith('touch:')) {
          queue.splice(idx, 1);
        }
      }
      const previewKey = typeof m.previewKey === 'string' && m.previewKey
        ? m.previewKey
        : (m.generationId && typeof m.outputIndex === 'number' ? `${m.generationId}:${m.outputIndex}` : null);
      if (previewKey) {
        seenFormalPreviewKeys.add(previewKey);
        if (seenFormalPreviewKeys.size > 64) seenFormalPreviewKeys.delete(seenFormalPreviewKeys.values().next().value);
      }
      // Seamless merge into active preview bubble without re-opening or re-typing beat 0.
      if (previewKey && item && item.kind === 'say' && item.preview && item.previewKey === previewKey) {
        item.preview = false;
        item.id = m.id;
        item.beats = m.beats;
        item.bindings = Array.isArray(m.bindings) ? m.bindings : null;
        if (item.i === 0 && item.beats[0]) {
          const b0 = item.beats[0];
          const bind0 = item.bindings?.[0];
          if (item.sync) mergePreviewIntoVoiceSyncState(item.sync, bind0 ? { ...b0, ...bind0 } : b0);
          item.shown = Math.min(item.shown, b0.text.length);
          if (item.bubbleOpened) paintBubble(item, b0.text);
          if (item.shown < b0.text.length) item.beatDone = false;
        }
        holdRoam(20);
        break;
      }
      const qPreviewIdx = previewKey ? queue.findIndex((q) => q.kind === 'say' && q.preview && q.previewKey === previewKey) : -1;
      if (qPreviewIdx >= 0) {
        queue.splice(qPreviewIdx, 1, {
          kind: 'say',
          preview: false,
          previewKey,
          id: m.id,
          epoch: typeof m.epoch === 'number' ? m.epoch : activeSayEpoch,
          generationId: m.generationId || null,
          outputIndex: typeof m.outputIndex === 'number' ? m.outputIndex : null,
          beats: m.beats,
          bindings: Array.isArray(m.bindings) ? m.bindings : null,
          i: -1,
        });
        holdRoam(20);
        break;
      }
      // If say-preview already finished & closed before formal say arrived, skip already-spoken beats[0].
      const reconciled = resolveFormalSayAfterCompletedPreview(
        previewKey,
        completedPreviewKeys,
        m.beats,
        Array.isArray(m.bindings) ? m.bindings : null,
      );
      if (reconciled.skippedFirst && reconciled.beats.length === 0) break;
      const entry = {
        kind: 'say',
        preview: false,
        previewKey,
        id: m.id,
        epoch: typeof m.epoch === 'number' ? m.epoch : activeSayEpoch,
        generationId: m.generationId || null,
        outputIndex: typeof m.outputIndex === 'number' ? m.outputIndex : null,
        beats: reconciled.beats,
        bindings: reconciled.bindings,
        i: -1,
      };
      insertSayEntry(entry);
      holdRoam(20);
      break;
    }
    case 'notice':
      if (typeof m.text === 'string' && m.text.trim()) showQuickHint(m.text.trim());
      break;
    case 'say-clear': dropSays(typeof m.epoch === 'number' ? m.epoch : null); break;
    case 'ask': {
      dropAsks();
      queue.push({
        kind: 'ask',
        id: m.id,
        epoch: typeof m.epoch === 'number' ? m.epoch : activeSayEpoch,
        generationId: m.generationId || null,
        outputIndex: typeof m.outputIndex === 'number' ? m.outputIndex : null,
        binding: m.binding || null,
        question: m.question,
        options: m.options || [],
        own: m.own !== false,
      });
      holdRoam(20);
      break;
    }
    case 'confirm': dropAsks(); queue.push({ kind: 'ask', confirm: true, id: m.id, question: m.question, options: m.options, own: false }); holdRoam(20); break;
    case 'walk':
    case 'move':
      if (T < userActionLockUntil) { send({ t: 'interrupted', walkId: m.id, x: at()?.x ?? .5, by: 'user-lock' }); break; }
      walk(m);
      break;
    case 'walk-stop': body?.stopWalk(m.id); break;
    case 'ask-close': closeAsk(m.id); break;
    case 'act': if (T >= userActionLockUntil) { acts.push(...m.actions); holdRoam(20); } break;
    case 'listen': onListen(m); break;
    // a message sent from the chat page, once the bot has it, and one taken back before delivery
    case 'said': clearUserActionLock(); if (prefs.saidBubbles) addLine('chat', typeof m.text === 'string' ? m.text : '', false, { images: Number(m.images) || 0, cursor: m.cursor ?? null }); break;
    case 'said-withdrawn': withdrawLine(m.cursor); break;
    case 'status': setStatus(m.status); break;
    case 'context': body?.setContextSignal?.(m.context); break;
    case 'ambient':
      lastAmbientMood = { expression: m.expression, intensity: m.intensity, tag: m.tag };
      body?.setAmbientMood?.(lastAmbientMood);
      break;
    case 'guest': void onGuest(m); break;
    case 'dialog': queue.push({ kind: 'dialog', id: m.id, d: m }); holdRoam(20); break;
    case 'dialog-update': updateDialog(m); break;
    case 'dialog-close': endDialog(m.id); break;
  }
}

/** Tells the body of a change in the page's states (listening, thinking, a bubble that wants it to stay put). */
function setBody(change) {
  if (Object.entries(change).every(([k, v]) => bodyState[k] === v)) return;
  Object.assign(bodyState, change);
  body?.set(change);
}

/* ---------- body events → World ---------- */
const walkTargets = new Map();
let quickHintTimer = 0;
let quickHintUntil = 0;
function showQuickHint(text) {
  const hintEl = menu.querySelector('.m-act-hint');
  if (hintEl) {
    if (!hintEl.dataset.defaultText) hintEl.dataset.defaultText = hintEl.textContent;
    hintEl.textContent = text;
  }
  if (!item && !listen.phase && !queue.length) {
    quickHintUntil = T + 2.8;
    drawStatus({ kind: 'look', text }, true);
    status.shown = { kind: 'look', text };
    status.shownAt = T;
    status.fadeAt = null;
  }
  clearTimeout(quickHintTimer);
  quickHintTimer = setTimeout(() => {
    const el = menu.querySelector('.m-act-hint');
    if (el && el.dataset.defaultText) el.textContent = el.dataset.defaultText;
    quickHintUntil = 0;
    if (!status.wanted && bubble.classList.contains('status')) {
      status.fadeAt = T;
      bubble.classList.add('fading');
    }
  }, 2800);
}
function onBody(kind, d) {
  if (kind === 'arrived' || kind === 'interrupted') {
    if (kind === 'interrupted' && (d.by === 'no-window' || d.by === 'no-folder' || d.by === 'no-folder-permission' || d.by === 'window-edge-tight')) {
      const hintMap = {
        'no-window': '没有检测到可停靠的窗口哦～',
        'no-folder': '桌面没有检测到文件夹图标哦～',
        'no-folder-permission': '需要在「系统设置 → 隐私与安全性 → 辅助功能」勾选 Solis 才能看到桌面图标哦～',
        'window-edge-tight': '这个窗口太贴屏幕顶部啦，稍微往下拉一点我再飘上去哦～',
      };
      showQuickHint(hintMap[d.by] ?? '暂时找不到合适的停靠位置哦～');
    }
    if (!d.walkId || !walkTargets.has(d.walkId)) return;
    walkTargets.delete(d.walkId);
    send({ t: kind, walkId: d.walkId, x: (typeof d.x === 'number' ? d.x : at()?.x ?? 0) / innerWidth, by: d.by });
  } else if (kind === 'touch') {
    const gestureWindowMs = Math.max(1500, (typeof d?.durationMs === 'number' && Number.isFinite(d.durationMs) ? d.durationMs : 0) + 1500);
    const nowMs = performance.now();
    if (d.kind === 'grab') {
      dragHadLocalVoice = (activeReactionHasVoice && activeReactionKey === 'grab_lift')
        || (nowMs - lastDragLocalVoiceAt <= 1500);
    }
    const isDragEnd = d.kind === 'drop' || d.kind === 'throw' || d.kind === 'crash';
    const dragLocalVoice = isDragEnd && (dragHadLocalVoice || nowMs - lastDragLocalVoiceAt <= 2500);
    if (d.kind === 'drop' || d.kind === 'throw') dragHadLocalVoice = false;
    const localVoice = (nowMs - lastLocalTouchVoiceAt <= gestureWindowMs)
      || (activeReactionHasVoice && reactionUntil > 0 && T < reactionUntil)
      || dragLocalVoice
      || isLiveVoiceBusy()
      || Boolean(item)
      || queue.length > 0;
    send({ t: 'touch', ...d, ...(localVoice ? { localVoice: true } : {}) });
    if (d.kind === 'grab') closeMenu();
  } else if (kind === 'touch-reaction') {
    // Purely local 0ms visual micro-bubble + pre-recorded voice: never sent over WebSocket or written to chat history.
    showTouchReactionFallback(d);
  } else if (kind === 'mode') {
    reportPosition();
  } else if (kind === 'done') {
    // a word that ends on its own (a walk across the screen) lets the next one start at once
    if (d.word === actWord) actUntil = T;
  } else if (kind === 'playful' && prefs.playfulMode) {
    void host?.playfulNudge?.(d);
  }
}

/** A walk to a default target, or a `move` to one of the pack's own, which the body is handed as the World sent it. */
function walk(m) {
  holdRoam(20);
  if (!body) { send({ t: 'interrupted', walkId: m.id, x: .5, by: 'none' }); return; }
  walkTargets.set(m.id, true);
  if (m.t === 'move') { body.move(m.move, m.id); return; }
  const x = m.to === 'cursor' ? (pointerSeen ? lastPointer.x : innerWidth / 2) : clamp(Number(m.to), 0, 1) * innerWidth;
  body.walk(x, !!m.run, m.id);
}

/* ---------- actions: words of the body's vocabulary, one after another ---------- */
const acts = [];
/** When the word playing lets the next one start (its `seconds`, or its `done`), and which word it is. */
let actUntil = 0, actWord = null;
/** User-clicked showcase actions take priority over AI beat actions without interrupting speech. */
let userActionLockUntil = 0;
function lockUserAction(seconds = 12) {
  userActionLockUntil = Math.max(userActionLockUntil, T + seconds);
  acts.length = 0;
  actWord = null;
  actUntil = T;
}
function clearUserActionLock() {
  userActionLockUntil = 0;
}
function isExprAct(a) {
  return typeof a === 'string' && (a.startsWith('expr:') || words.get(a)?.kind === 'expression');
}
function stepActs() {
  if (T < actUntil || !acts.length) return;
  const l = at();
  if (!l || l.busy) return;
  const a = acts.shift();
  body.do(a);
  let dur = words.get(a)?.seconds ?? 1;
  // v4.0 Phase 5: Dispatch paired expression + motion in parallel on the same beat (no 1s serial stall)
  if (acts.length > 0) {
    const next = acts[0];
    const aIsExpr = isExprAct(a);
    const nextIsExpr = isExprAct(next);
    if (aIsExpr !== nextIsExpr && (words.get(next)?.kind === 'motion' || nextIsExpr)) {
      acts.shift();
      body.do(next);
      dur = Math.max(dur, words.get(next)?.seconds ?? 1);
      if (words.get(next)?.kind === 'motion') previewSceneLockUntil = 0;
    }
  }
  if (a === 'phone_browse' || a === 'think' || a === 'inspect') {
    previewSceneLockUntil = Math.max(previewSceneLockUntil, T + 25);
  } else if (words.get(a)?.kind === 'motion') {
    previewSceneLockUntil = 0;
  }
  actWord = a;
  actUntil = T + dur;
  holdRoam(15);
}

/* ---------- say / ask ---------- */
const queue = [];
let item = null;
/** Where typing pauses: sentence and clause marks, Latin and full-width (Chinese and Japanese share 。、). */
const PAUSE = /[,.!?;:…，。！？；：、]/, SILENT = /[\s,.!?;:…，。！？；：、「」『』()（）]/;

/** A newer question replaces the bot's open one; a World's confirmation stays until answered. */
function dropAsks() {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].kind === 'ask' && !queue[i].confirm) queue.splice(i, 1);
  if (item && item.kind === 'ask' && !item.answered && !item.confirm) closeBubble();
}

/** Highest sayEpoch accepted by this page; older say messages are dropped on arrival. */
let activeSayEpoch = 0;
/** Preview keys that have already received a formal `say` order (prevents late `say-preview` resurrection). */
const seenFormalPreviewKeys = new Set();
/** Preview keys whose `say-preview` bubble already finished and closed before formal `say` arrived. */
const completedPreviewKeys = new Set();
function insertSayEntry(entry) {
  if (entry.generationId && typeof entry.outputIndex === 'number' && entry.outputIndex >= 0) {
    let insertAt = queue.length;
    for (let idx = queue.length - 1; idx >= 0; idx--) {
      const q = queue[idx];
      if (q.kind === 'say' && q.epoch === entry.epoch && q.generationId === entry.generationId && typeof q.outputIndex === 'number' && q.outputIndex > entry.outputIndex) {
        insertAt = idx;
      } else if (q.kind === 'say' && q.epoch === entry.epoch && q.generationId === entry.generationId) {
        break;
      }
    }
    queue.splice(insertAt, 0, entry);
  } else {
    queue.push(entry);
  }
}
/** A new user turn or preempted round clears leftover say bubbles so old lines never resume after the new reply. */
function dropSays(clearEpoch = null) {
  if (typeof clearEpoch === 'number') activeSayEpoch = Math.max(activeSayEpoch, clearEpoch);
  completedPreviewKeys.clear();
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].kind !== 'say') continue;
    if (clearEpoch === null || typeof queue[i].epoch !== 'number' || queue[i].epoch < clearEpoch) queue.splice(i, 1);
  }
  if (item && item.kind === 'say' && (clearEpoch === null || typeof item.epoch !== 'number' || item.epoch < clearEpoch)) closeBubble();
}

function openBubble(kind, html) {
  reactionUntil = 0; reactionFadeAt = null; activeReactionHasVoice = false; activeReactionKey = '';
  bubble.className = 'bubble ' + kind;
  bubble.removeAttribute('aria-label');
  delete bubble.dataset.kind; delete bubble.dataset.icon;
  bubble.innerHTML = html;
  bubble.hidden = false;
  void bubble.offsetWidth;
  bubble.classList.add('pop');
}
function closeBubble() {
  releaseKeys(item);
  host?.setTyping?.(false);
  // v4.0 Phase 5: Release dialog expression hold so held facial expressions enter their 1.2s fade-out tail
  body?.set?.({ dialogExpressionHold: false });
  // a step taken off the bubble unanswered puts back the skin a card tried on
  if (item?.kind === 'dialog') { talk.motion = null; takeOff(false); }
  bubble.hidden = true; bubble.innerHTML = '';
  // the lines it answered fade a moment after (stepLines)
  if (item) item.endedAt = T;
  item = null;
  speech.stop();
  if (e12Clock.data?.playing) pollE12Clock(false, false);
}

/**
 * The typing key: the typing box, as a double-click opens it, or the one already open. The pet window
 * takes the keyboard from the window in front and gives it back when the box closes (releaseKeys).
 */
function openTyping() {
  if (item?.kind !== 'input') openInput();
  // a question waiting on an answer keeps the bubble
  if (item?.kind !== 'input') return;
  // again for a box already open: the keyboard may have gone back to another window meanwhile
  if (host?.grabFocus) { item.grabbed = true; host.grabFocus(); }
  setTimeout(() => bubble.querySelector('textarea')?.focus(), 30);
}

/**
 * While a question's options are up, the pet window takes the keyboard so 1–9 pick one right
 * away, and gives it back to the window that had it once the question is answered or gone.
 */
function grabKeys(it) {
  if (!host?.grabFocus || !it.options.length) return;
  it.grabbed = true;
  host.grabFocus();
}
function releaseKeys(it) {
  if (!it?.grabbed) return;
  it.grabbed = false;
  host.releaseFocus();
}

function openAskBubble(it) {
  if (it.bubbleOpened) return;
  if (!it.confirm) answerLines(it);
  openBubble('ask', `<button class="b-close" type="button" aria-label="${esc(t('bubble.close'))}">×</button><p class="b-text"></p><div class="b-opts" hidden></div>`);
  bubble.querySelector('.b-close').addEventListener('click', () => dismissAsk());
  sfx.pop();
  it.bubbleOpened = true;
}

function startItem(it) {
  item = it;
  if (it.kind === 'dialog') { openDialog(it); return; }
  if (it.kind === 'ask') {
    it.text = it.question; it.shown = 0; it.acc = 0; it.optsShown = false; it.beatDone = false; it.bubbleOpened = false; it.sync = null;
    if (!it.confirm && it.text && it.binding?.generationId) {
      it.sync = createVoiceSyncState({ text: it.text, ...it.binding }, T, e12Clock.data);
      pollE12Clock(true, true);
      if (!it.sync.off && it.sync.generationId) {
        bubble.hidden = true;
        stepAskWithVoice(it, 0);
        return;
      }
    }
    openAskBubble(it);
  }
}

/* ---------- E12 voice clock: the bubble types naturally with the audible voice ---------- */
const e12Clock = { at: 0, busy: false, data: null, gotAt: 0 };
/** Desensitized voice-bubble sync trace ring buffer (no raw text). */
const voiceSyncTrace = [];
window.__petVoiceSyncTrace = voiceSyncTrace;
function recordVoiceSyncTrace(entry) {
  voiceSyncTrace.push(entry);
  if (voiceSyncTrace.length > 128) voiceSyncTrace.shift();
  send({ t: 'sync-trace', entry });
}
const CLOCK_POLL_MS = 100;
const CLOCK_POLL_FAST_MS = 50;
const CLOCK_FRESH_MS = 1800;
function isE12ClockPlaying() {
  return Boolean(e12Clock.data?.ok && e12Clock.data.playing && (performance.now() - e12Clock.gotAt < CLOCK_FRESH_MS));
}
function pollE12Clock(force = false, fast = false) {
  const now = performance.now();
  const interval = fast ? CLOCK_POLL_FAST_MS : CLOCK_POLL_MS;
  if (e12Clock.busy || (!force && now - e12Clock.at < interval)) return;
  e12Clock.busy = true; e12Clock.at = now;
  fetch('/api/clock', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : { ok: false, clockStatus: 'error', httpStatus: r.status, playing: false, current: null, queue: [], recent_finished: [] }))
    .then((d) => { e12Clock.data = normalizeClockSnapshot(d); e12Clock.gotAt = performance.now(); })
    .catch(() => { e12Clock.data = normalizeClockSnapshot(null); e12Clock.gotAt = performance.now(); })
    .finally(() => { e12Clock.busy = false; });
}
function openSayBubble(it) {
  openBubble('say', '<button type="button" class="b-close" aria-label="">×</button><div class="b-text-wrap"><p class="b-text"></p></div><div class="b-say-foot" hidden><span class="b-scroll-hint" hidden></span><button type="button" class="b-view-full" hidden></button></div>');
  it.userScrolledUp = false;
  const closeBtn = bubble.querySelector('.b-close');
  const viewBtn = bubble.querySelector('.b-view-full');
  const hint = bubble.querySelector('.b-scroll-hint');
  const p = bubble.querySelector('.b-text');
  if (closeBtn) {
    closeBtn.title = t('bubble.close');
    closeBtn.setAttribute('aria-label', t('bubble.close'));
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closeBubble(); });
  }
  if (hint) hint.textContent = t('bubble.scrollHint');
  if (viewBtn) {
    viewBtn.textContent = t('bubble.viewFull');
    viewBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ t: 'control', action: 'chat' }); });
  }
  if (p) {
    p.addEventListener('scroll', () => {
      const atBottom = p.scrollTop + p.clientHeight >= p.scrollHeight - 10;
      it.userScrolledUp = !atBottom;
      syncSayOverflow(it, false);
    }, { passive: true });
  }
}
function syncSayOverflow(it, autoScroll = true) {
  if (!bubble.classList.contains('say')) return;
  const p = bubble.querySelector('.b-text');
  if (!p) return;
  const wrap = bubble.querySelector('.b-text-wrap');
  const foot = bubble.querySelector('.b-say-foot');
  const hint = bubble.querySelector('.b-scroll-hint');
  const viewBtn = bubble.querySelector('.b-view-full');
  const overflow = p.scrollHeight > p.clientHeight + 4;
  bubble.classList.toggle('is-long', overflow);
  if (autoScroll && !it.userScrolledUp && p.scrollHeight > p.clientHeight + 2) {
    p.scrollTop = p.scrollHeight;
  }
  const hasMoreBottom = overflow && (p.scrollTop + p.clientHeight < p.scrollHeight - 6);
  wrap?.classList.toggle('has-more-bottom', hasMoreBottom);
  const canChat = Boolean(prefs.bot?.buttons?.chat);
  if (hint) hint.hidden = !hasMoreBottom;
  if (viewBtn) viewBtn.hidden = !(overflow && canChat);
  if (foot) foot.hidden = !(overflow && (hasMoreBottom || canChat));
}
function paintBubble(it, text) {
  const p = bubble.querySelector('.b-text');
  if (!p) return;
  if (it.marks?.length) p.innerHTML = marked(text, it.shown, it.marks);
  else if (bubble.classList.contains('say')) {
    p.replaceChildren(renderBubbleContent(text, it.shown));
    syncSayOverflow(it, true);
  } else p.replaceChildren(linked(text, it.shown));
}
function fireBeatAnchors(it, b) {
  while (it.fired < (b.anchors?.length || 0) && b.anchors[it.fired].at <= it.shown) {
    const list = b.anchors[it.fired++].actions;
    if (T >= userActionLockUntil) acts.push(...list);
  }
}
/**
 * Follow the worker's playback clock via the unified voice-sync state machine.
 * Returns true while voice sync owns the bubble; false when degraded/text-only fallback drives typing.
 */
function stepSayWithVoice(it, b, dt) {
  const s = it.sync;
  if (!s || s.off) return false;
  pollE12Clock(false, !it.bubbleOpened);
  const nowMs = performance.now();
  const ageMs = nowMs - e12Clock.gotAt;
  const fresh = e12Clock.data && ageMs < 1800
    ? { ...e12Clock.data, _ageSec: Math.max(0, ageMs / 1000) }
    : normalizeClockSnapshot(null);
  const prevMode = s.syncMode;
  const newerGenerationIds = new Set(
    queue.filter((q) => q.kind === 'say' && typeof q.generationId === 'string' && q.generationId).map((q) => q.generationId),
  );
  const hasNextBeat = it.i + 1 < it.beats.length || queue.some((q) => q.kind === 'say' || q.kind === 'ask');
  const syncOpts = {
    ...(newerGenerationIds.size > 0 ? { newerGenerationIds } : {}),
    hasNextBeat,
  };
  const res = stepVoiceSync(s, fresh, T, dt, syncOpts);
  const isInstantSkip = Boolean(
    res.beatDone
    && !res.cancelled
    && res.holdSeconds <= 0
    && !it.bubbleOpened
    && (
      res.reason === 'superseded-by-later-segment'
      || res.reason === 'superseded-by-newer-audio'
      || (res.reason === 'already-finished-before-start' && hasNextBeat)
    ),
  );
  if (!isInstantSkip && res.shown > it.shown) {
    if (!it.bubbleOpened) {
      answerLines(it);
      openSayBubble(it);
      sfx.pop();
      it.bubbleOpened = true;
    }
    it.shown = Math.min(b.text.length, res.shown);
    paintBubble(it, b.text);
    body?.talk();
    fireBeatAnchors(it, b);
  }
  if (res.syncMode !== prevMode || res.beatDone) {
    const boundIds = [...s.jobs.keys()];
    const segIds = [...s.jobs.values()].map((r) => r.segmentId).filter(Boolean);
    recordVoiceSyncTrace({
      ts: Date.now(),
      bubbleId: s.bubbleId,
      generationId: s.generationId,
      outputIndex: s.outputIndex,
      sayEpoch: s.sayEpoch,
      jobIds: boundIds,
      segmentIds: segIds,
      syncMode: res.syncMode,
      reason: res.reason,
      clockStatus: fresh.clockStatus,
      shownLen: it.shown,
      totalLen: b.text.length,
      beatDone: res.beatDone,
      cancelled: res.cancelled,
    });
  }
  if (res.beatDone) {
    if (!res.cancelled && it.shown < b.text.length) {
      if (!isInstantSkip) {
        if (!it.bubbleOpened) {
          answerLines(it);
          openSayBubble(it);
          sfx.pop();
          it.bubbleOpened = true;
        }
        it.shown = b.text.length;
        paintBubble(it, b.text);
      } else {
        it.shown = b.text.length;
      }
      fireBeatAnchors(it, b);
    }
    it.beatDone = true;
    it.holdUntil = T + res.holdSeconds;
    it.hoverSince = null;
    return true;
  }
  return res.handled;
}

function stepAskWithVoice(it, dt) {
  const s = it.sync;
  if (!s || s.off) return false;
  pollE12Clock(false, !it.bubbleOpened);
  const nowMs = performance.now();
  const ageMs = nowMs - e12Clock.gotAt;
  const fresh = e12Clock.data && ageMs < 1800
    ? { ...e12Clock.data, _ageSec: Math.max(0, ageMs / 1000) }
    : normalizeClockSnapshot(null);
  const prevMode = s.syncMode;
  const newerGenerationIds = new Set(
    queue.filter((q) => (q.kind === 'say' || q.kind === 'ask') && typeof q.generationId === 'string' && q.generationId).map((q) => q.generationId),
  );
  const res = stepVoiceSync(s, fresh, T, dt, newerGenerationIds.size > 0 ? { newerGenerationIds } : null);
  if (res.shown > it.shown) {
    if (!it.bubbleOpened) openAskBubble(it);
    it.shown = Math.min(it.text.length, res.shown);
    paintBubble(it, it.text);
    body?.talk();
  }
  if (res.syncMode !== prevMode || res.beatDone) {
    recordVoiceSyncTrace({
      ts: Date.now(),
      bubbleId: s.bubbleId,
      generationId: s.generationId,
      outputIndex: s.outputIndex,
      sayEpoch: s.sayEpoch,
      jobIds: [...s.jobs.keys()],
      segmentIds: [...s.jobs.values()].map((r) => r.segmentId).filter(Boolean),
      syncMode: res.syncMode,
      reason: res.reason,
      clockStatus: fresh.clockStatus,
      shownLen: it.shown,
      totalLen: it.text.length,
      beatDone: res.beatDone,
      cancelled: res.cancelled,
    });
  }
  if (res.beatDone) {
    if (!it.bubbleOpened) openAskBubble(it);
    if (!res.cancelled && it.shown < it.text.length) {
      it.shown = it.text.length;
      paintBubble(it, it.text);
    }
    it.beatDone = true;
    return true;
  }
  return res.handled;
}

/** Extracts outputIndex from a streamvoice segmentId like `<genId>#<outputIndex>:<chunk>`. */
function parseSegmentOutputIndex(segmentId) {
  if (typeof segmentId !== 'string') return null;
  const m = /#(-?\d+):/.exec(segmentId);
  return m ? Number(m[1]) : null;
}

/** Max seconds a hovered link may delay an actively queued next say bubble (infinite when nothing waits). */
const LINK_HOVER_QUEUE_CAP_S = 10;
function stepDialog(dt) {
  // Keep clock fresh while a say bubble is holding after completion with another say/ask waiting.
  if (item && item.kind === 'say' && item.beatDone && (item.i + 1 < item.beats.length || queue.some((q) => q.kind === 'say' || q.kind === 'ask'))) {
    pollE12Clock(false, true);
  }
  // Audio-driven preemption: if MLX audio has already moved on to a queued say/ask (different generationId OR different outputIndex in same generation), yield the stale bubble immediately.
  if (item && item.kind === 'say' && queue.length > 0 && isE12ClockPlaying() && e12Clock.data.current?.generationId) {
    const activeGen = e12Clock.data.current.generationId;
    const activeOutIdx = parseSegmentOutputIndex(e12Clock.data.current.segmentId);
    const matchesCurrentItem = item.generationId === activeGen
      && (activeOutIdx === null || item.outputIndex === null || item.outputIndex === activeOutIdx);
    if (!matchesCurrentItem) {
      const hitIdx = queue.findIndex((q) => (q.kind === 'say' || q.kind === 'ask') && q.generationId === activeGen
        && (activeOutIdx === null || q.outputIndex === null || q.outputIndex === activeOutIdx));
      if (hitIdx >= 0) {
        const [target] = queue.splice(hitIdx, 1);
        for (let i = hitIdx - 1; i >= 0; i--) {
          if (queue[i].kind === 'say') queue.splice(i, 1);
        }
        closeBubble();
        startItem(target);
      }
    }
  }
  if (!item && queue.length && at() && !at().busy) startItem(queue.shift());
  const it = item;
  if (!it) return;
  if (it.kind === 'say') {
    if (it.i < 0 || it.beatDone) {
      // Keep the 0.45s completion hold and link-hover keep-alive, but yield immediately once next audio begins playing.
      if (it.beatDone) {
        const hasNextSay = it.i + 1 < it.beats.length || queue.some((q) => q.kind === 'say');
        const nextAudioStarted = hasNextSay && isE12ClockPlaying() && e12Clock.data.current?.id
          && !(it.sync?.jobs?.has(e12Clock.data.current.id));
        if (!nextAudioStarted && T < it.holdUntil) return;
        const hoveringLink = !nextAudioStarted && bubble.matches(':hover') && (!!bubble.querySelector('a') || bubble.classList.contains('is-long'));
        if (hoveringLink) {
          if (it.hoverSince == null) it.hoverSince = T;
          if (!hasNextSay || T - it.hoverSince < LINK_HOVER_QUEUE_CAP_S) return;
        } else {
          it.hoverSince = null;
        }
      }
      for (let hops = 0; hops < Math.max(1, it.beats.length); hops++) {
        const hadOpenSayBubble = it.i >= 0 && !bubble.hidden && bubble.classList.contains('say');
        it.i++;
        it.beatDone = false;
        it.hoverSince = null;
        if (it.i >= it.beats.length) {
          if (it.preview && it.previewKey) {
            completedPreviewKeys.add(it.previewKey);
            if (completedPreviewKeys.size > 64) completedPreviewKeys.delete(completedPreviewKeys.values().next().value);
          }
          closeBubble();
          return;
        }
        const b = it.beats[it.i];
        let lead = 0;
        const beatActions = b.actions || [];
        const hasBeatExpr = beatActions.some((a) => isExprAct(a));
        body?.set?.({ dialogExpressionHold: hasBeatExpr });
        if (T >= userActionLockUntil) {
          for (const a of beatActions) { acts.push(a); lead = .45; }
        }
        it.shown = 0; it.acc = 0; it.fired = 0; it.startAt = T + lead; it.sync = null; it.syncBeat = -1; it.bubbleOpened = false;
        if (b.text) {
          it.syncBeat = it.i;
          const bind = it.bindings?.[it.i];
          it.sync = createVoiceSyncState(bind ? { ...b, ...bind } : b, T, e12Clock.data);
          pollE12Clock(true, true);
          const deferForVoiceOnset = Boolean(it.sync && !it.sync.off && it.sync.generationId);
          if (!deferForVoiceOnset) {
            answerLines(it);
            openSayBubble(it);
            sfx.pop();
            it.bubbleOpened = true;
            return;
          }
          // Preserve an already-open say bubble across inter-beat synthesis gaps instead of hiding it mid-speech.
          if (!hadOpenSayBubble) bubble.hidden = true;
          // Immediately check current clock snapshot so an already-audible job opens the bubble on the same frame.
          stepSayWithVoice(it, b, dt);
          if (it.sync?.matched || it.shown > 0) it.startAt = T;
          if (it.beatDone && it.holdUntil <= T && it.i + 1 < it.beats.length) continue;
          return;
        }
        if (!hadOpenSayBubble) bubble.hidden = true;
        return;
      }
      return;
    }
    const b = it.beats[it.i];
    if (!b.text) {
      if (T < it.startAt) return;
      it.beatDone = true; it.holdUntil = T + .8 / prefs.bubbleSpeed; return;
    }
    if (it.syncBeat !== it.i) { it.syncBeat = it.i; const bind = it.bindings?.[it.i]; it.sync = createVoiceSyncState(bind ? { ...b, ...bind } : b, T, e12Clock.data); pollE12Clock(true); }
    if (T < it.startAt) {
      // Never let a 450ms action lead delay bubble text once audio for this beat is already audible.
      const voicedEarly = stepSayWithVoice(it, b, dt);
      if (it.beatDone) return;
      if (it.sync?.matched || it.shown > 0) { it.startAt = T; return; }
      if (voicedEarly) return;
      return;
    }
    const voiced = stepSayWithVoice(it, b, dt);
    if (it.beatDone) return;
    if (!voiced) {
      if (!it.bubbleOpened) {
        answerLines(it);
        openSayBubble(it);
        sfx.pop();
        it.bubbleOpened = true;
      }
      typeText(it, b.text, dt, b.anchors || []);
    }
    if (it.shown >= b.text.length && !it.beatDone) {
      it.beatDone = true;
      const last = it.i === it.beats.length - 1;
      const hasQueuedNext = it.i + 1 < it.beats.length || queue.some((q) => q.kind === 'say');
      const rawHold = (last ? 1.6 + b.text.length * .07 : .9 + b.text.length * .03) / prefs.bubbleSpeed;
      it.holdUntil = T + (hasQueuedNext ? Math.min(3.2, rawHold) : rawHold);
    }
    return;
  }
  if (it.kind === 'ask') {
    if (!it.beatDone) {
      const voiced = stepAskWithVoice(it, dt);
      if (!voiced) {
        if (!it.bubbleOpened) openAskBubble(it);
        typeText(it, it.text, dt, []);
        if (it.shown >= it.text.length) it.beatDone = true;
      }
    }
    if (it.beatDone && !it.optsShown) { it.optsShown = true; showOptions(it); }
    return;
  }
  if (it.kind === 'dialog') stepTalk(it, dt);
}

function typeText(it, text, dt, anchors) {
  const p = bubble.querySelector('.b-text');
  if (!p || it.shown >= text.length) return;
  if (it.spoken !== text) { it.spoken = text; speech.begin(text); }
  // with speech, each pause mark waits its own time, letters type faster, and the voice makes the sound;
  // estimateSeconds in src/script.ts mirrors these steps, this rate and the holds in stepDialog
  const spoken = speech.active;
  it.acc += dt * 20 * prefs.bubbleSpeed;
  while (it.acc >= 1 && it.shown < text.length) {
    const ch = text[it.shown++];
    it.acc -= spoken ? textSteps(ch) : PAUSE.test(ch) ? 5 : 1;
    if (spoken) speech.reveal(it.shown - 1);
    else if (!SILENT.test(ch)) { sfx.babble(ch); body?.talk(); }
    while (it.fired < anchors.length && anchors[it.fired].at <= it.shown) {
      const list = anchors[it.fired++].actions;
      if (T >= userActionLockUntil) acts.push(...list);
    }
  }
  if (it.marks?.length) p.innerHTML = marked(text, it.shown, it.marks);
  else if (bubble.classList.contains('say')) {
    p.replaceChildren(renderBubbleContent(text, it.shown));
    syncSayOverflow(it, true);
  } else p.replaceChildren(linked(text, it.shown));
}

/** The first `n` characters of `text`, escaped, with every one of `words` in it wrapped for the theme color. */
function marked(text, n, words) {
  const on = new Array(text.length).fill(false);
  for (const w of words) {
    if (!w) continue;
    for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + w.length)) on.fill(true, i, i + w.length);
  }
  let out = '', open = false;
  for (let i = 0; i < n; i++) {
    if (on[i] !== open) { out += on[i] ? '<b class="d-mark">' : '</b>'; open = on[i]; }
    out += esc(text[i]);
  }
  return open ? out + '</b>' : out;
}

function showOptions(it) {
  const box = bubble.querySelector('.b-opts');
  it.options.forEach((label, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'b-opt';
    b.innerHTML = i < 9 ? `<kbd>${i + 1}</kbd><span></span>` : '<span></span>';
    b.querySelector('span').textContent = label;
    b.style.animationDelay = (i * .07) + 's';
    b.addEventListener('click', () => answer(b, { index: i }));
    box.appendChild(b);
    setTimeout(() => sfx.blub(), i * 70);
  });
  if (it.own) {
    const form = document.createElement('form');
    form.className = 'b-own';
    form.innerHTML = `<input type="text" maxlength="200" autocomplete="off" placeholder="${esc(t('bubble.ownPlaceholder'))}" aria-label="${esc(t('bubble.ownLabel'))}"><button type="submit">${esc(t('bubble.send'))}</button>`;
    form.style.animationDelay = (it.options.length * .07) + 's';
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = form.querySelector('input'), v = input.value.trim();
      if (!v) { input.focus(); return; }
      answer(form, { text: v });
    });
    box.appendChild(form);
  }
  box.hidden = false;
  grabKeys(it);
}

function answer(node, a) {
  const it = item;
  if (!it || it.kind !== 'ask' || it.answered) return;
  it.answered = true;
  sfx.select();
  node.classList.add('chosen');
  bubble.querySelectorAll('.b-opt, .b-own').forEach((n) => { if (n !== node) n.classList.add('dim'); });
  send(it.confirm ? { t: 'confirmed', id: it.id, index: a.index } : { t: 'answer', askId: it.id, ...a });
  // the bubble stays a moment longer; the keyboard goes back now
  releaseKeys(it);
  body?.cue('cheer');
  setTimeout(() => { if (item === it) closeBubble(); }, 700);
}
/** The question was answered elsewhere (the chat page): it leaves the queue or the bubble without an answer from here. */
function closeAsk(id) {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].kind === 'ask' && queue[i].id === id) queue.splice(i, 1);
  if (item && item.kind === 'ask' && item.id === id && !item.answered) { item.answered = true; closeBubble(); }
}
function dismissAsk() {
  const it = item;
  if (!it || it.kind !== 'ask' || it.answered) return;
  it.answered = true;
  send(it.confirm ? { t: 'confirmed', id: it.id, index: null } : { t: 'answer', askId: it.id, dismissed: true });
  closeBubble();
}

/* ---------- an app's conversation: one step at a time in Coo's bubble ---------- */
/** How Coo moves while a step's choice cards are up, around the spot the bubble is pinned to. */
const talk = { motion: null, next: 0 };
/** Pixels Coo strays either side of the bubble while showing a motion. */
const TALK_RANGE = 240;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function dropDialogs() {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].kind === 'dialog') queue.splice(i, 1);
  if (item?.kind === 'dialog') closeBubble();
}

function openDialog(it) {
  const d = it.d;
  const dots = Array.isArray(d.step) ? Array.from({ length: d.step[1] }, (_, i) => `<i class="${i + 1 < d.step[0] ? 'past' : i + 1 === d.step[0] ? 'on' : ''}"></i>`).join('') : '';
  openBubble('talk', `${dots || d.closable ? `<div class="d-top"><span class="d-dots">${dots}</span>${d.closable ? `<button class="b-close" type="button" aria-label="${esc(t('bubble.skip'))}" title="${esc(t('bubble.skip'))}">×</button>` : ''}</div>` : ''}<p class="b-text"></p><div class="d-body" hidden></div>`);
  bubble.querySelector('.b-close')?.addEventListener('click', () => settleDialog(it, { closed: true }));
  for (const a of d.actions || []) acts.push(a);
  it.text = d.text || ''; it.shown = 0; it.acc = 0; it.bodyShown = false; it.readUntil = 0;
  it.marks = Array.isArray(d.marks) ? d.marks.filter((w) => typeof w === 'string') : [];
  sfx.pop();
}

function stepTalk(it, dt) {
  if (it.shown < it.text.length) { typeText(it, it.text, dt, []); return; }
  if (it.bodyShown) return;
  it.bodyShown = true;
  if (!it.d.input) { it.readUntil = T + (1.4 + it.text.length * .05) / prefs.bubbleSpeed; return; }
  showDialogInput(it);
}

/** A step with nothing to answer ends once its line has been read. */
function stepTalkRead() {
  const it = item;
  if (it?.kind === 'dialog' && it.readUntil && T > it.readUntil) settleDialog(it, { done: true });
}

function showDialogInput(it) {
  const body = bubble.querySelector('.d-body'), input = it.d.input;
  if (!body) return;
  if (input.kind === 'buttons') {
    if (input.keys) body.insertAdjacentHTML('beforeend', `<div class="d-keys"><kbd class="d-key${input.taps > 1 ? ' taps' : ''}">${esc(input.keys)}</kbd>${input.taps > 1 ? `<span class="d-taps">×${Number(input.taps)}</span>` : ''}</div>`);
    const row = Object.assign(document.createElement('div'), { className: 'd-row' });
    input.options.forEach((o, i) => row.appendChild(pill(o.label, o.primary, () => settleDialog(it, { index: i }), o.hover)));
    body.appendChild(row);
  } else if (input.kind === 'choices') {
    const cards = Object.assign(document.createElement('div'), { className: input.list ? 'd-cards list' : 'd-cards' });
    const extra = Array.isArray(input.more?.options) ? input.more.options : [];
    const all = [...input.options, ...extra];
    const pick = (i, speak) => {
      it.value = i;
      cards.querySelectorAll('.d-card').forEach((c) => c.classList.toggle('on', Number(c.dataset.i) === i));
      const o = all[i];
      // the bubble stays put from here on, so the cards do not run off while Coo shows how it moves
      if (it.pinX === undefined) { const a = at()?.bubble ?? { x: innerWidth / 2, y: innerHeight }; it.pinX = a.x; it.pinY = a.y; }
      talk.motion = o?.motion ?? null; talk.next = 0;
      if (o?.skin) tryOn(o.skin);
      if (speak && o?.line) { it.text = o.line; it.shown = 0; it.acc = 0; }
      if (speak && o?.actions) acts.push(...o.actions);
    };
    const card = (o, k, onClick) => {
      const c = document.createElement('button');
      // the card's own colour, else the eye colour of the palette it tries on
      const pal = PALETTES.find((p) => p.id === o.skin?.palette);
      const tint = o.tint ?? (pal ? { light: pal.l[1], dark: pal.d[1] } : null);
      c.type = 'button'; c.className = tint ? 'd-card tint' : 'd-card';
      if (tint) { c.style.setProperty('--tint-l', tint.light); c.style.setProperty('--tint-d', tint.dark); }
      c.style.animationDelay = (k * .07) + 's';
      const image = typeof o.image === 'string' && o.image.startsWith('data:image/') ? `<img class="d-cardimg" alt="" src="${esc(o.image)}">` : '';
      c.innerHTML = `${image || (o.icon && ICONS[o.icon] ? `<span class="d-cardic ic-${esc(o.icon)}">${ICONS[o.icon]}</span>` : '')}<span class="d-cardlbl">${esc(o.label)}</span>${o.note ? `<span class="d-cardnote">${esc(o.note)}</span>` : ''}${o.level ? `<b class="d-level">${esc(o.level)}</b>` : ''}`;
      c.addEventListener('click', () => { sfx.tick(); onClick(); });
      cards.appendChild(c);
      setTimeout(() => sfx.blub(), k * 70);
      return c;
    };
    const add = (from, to, k0) => { for (let i = from; i < to; i++) card(all[i], k0 + i - from, () => pick(i, true)).dataset.i = String(i); };
    const start = typeof input.value === 'number' ? input.value : 0;
    const folded = extra.length > 0 && start < input.options.length;
    add(0, folded ? input.options.length : all.length, 0);
    if (folded) {
      const more = card(input.more, input.options.length, () => {
        // the "more" card gives its place to the first of the rest, and the cards grow to the new rows instead of jumping there
        const from = cards.offsetHeight;
        more.remove();
        add(input.options.length, all.length, 0);
        pick(input.options.length, false);
        const to = cards.offsetHeight;
        if (to !== from && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
          cards.classList.add('unfolding');
          cards.animate([{ height: from + 'px' }, { height: to + 'px' }], { duration: 320, easing: 'cubic-bezier(.3,1.1,.5,1)' })
            .finished.finally(() => cards.classList.remove('unfolding'));
        }
      });
    }
    body.appendChild(cards);
    const row = Object.assign(document.createElement('div'), { className: input.hint ? 'd-row d-foot-row' : 'd-row' });
    if (input.hint) {
      const h = input.hint, at = h.text.indexOf(h.mark);
      const mark = `<b>${ICONS[h.icon] ?? ''}${esc(h.mark)}</b>`;
      row.insertAdjacentHTML('beforeend', `<span class="d-hint">${at < 0 ? esc(h.text) : esc(h.text.slice(0, at)) + mark + esc(h.text.slice(at + h.mark.length))}</span>`);
    }
    row.appendChild(pill(input.confirm, true, () => settleDialog(it, { index: it.value ?? 0 })));
    body.appendChild(row);
    pick(start, false);
  } else if (input.kind === 'text') {
    const form = Object.assign(document.createElement('form'), { className: 'd-field' });
    form.innerHTML = `<input type="${input.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false" maxlength="${Number(input.maxLength) || 200}">${input.secret ? `<button class="d-peek" type="button" aria-label="${esc(t('bubble.peek'))}" title="${esc(t('bubble.peek'))}">${ICONS.eye}</button>` : ''}<button class="d-send" type="submit"></button>`;
    const field = form.querySelector('input');
    field.placeholder = input.placeholder || '';
    field.value = input.value || '';
    if (Array.isArray(input.suggestions) && input.suggestions.length && !input.secret) {
      const list = document.createElement('datalist');
      list.id = `d-list-${it.id}`;
      for (const s of input.suggestions) list.appendChild(Object.assign(document.createElement('option'), { value: String(s) }));
      form.appendChild(list);
      field.setAttribute('list', list.id);
    }
    field.setAttribute('aria-label', it.text);
    form.querySelector('.d-send').textContent = input.submit;
    form.querySelector('.d-peek')?.addEventListener('click', (e) => {
      const show = field.type === 'password';
      field.type = show ? 'text' : 'password';
      e.currentTarget.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
      field.focus();
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = field.value.trim();
      if (!v) { form.classList.remove('shake'); void form.offsetWidth; form.classList.add('shake'); field.focus(); return; }
      settleDialog(it, { text: v });
    });
    body.appendChild(form);
    if (input.link || input.alt) {
      const row = Object.assign(document.createElement('div'), { className: 'd-links' });
      if (input.link) {
        const a = Object.assign(document.createElement('a'), { className: 'd-link', href: input.link.url, target: '_blank', rel: 'noopener' });
        a.innerHTML = `<span></span>${ICONS.external}`;
        a.querySelector('span').textContent = input.link.label;
        row.appendChild(a);
      }
      if (input.alt) {
        const b = Object.assign(document.createElement('button'), { type: 'button', className: 'd-alt', textContent: input.alt });
        b.addEventListener('click', () => settleDialog(it, { alt: true }));
        row.appendChild(b);
      }
      body.appendChild(row);
    }
    // the window takes the keyboard so the box can be typed in right away
    host?.focus?.();
    setTimeout(() => field.focus(), 30);
  } else if (input.kind === 'progress') {
    body.innerHTML = `<div class="d-bar${typeof it.progress === 'number' ? '' : ' wait'}"><i></i></div><div class="d-barlbl"><span></span><b></b></div>`;
    body.querySelector('.d-barlbl span').textContent = input.label || '';
    drawProgress(it);
  }
  body.hidden = false;
  body.querySelector('.d-send, .d-pill.primary')?.focus?.({ preventScroll: true });
}

/** A button; with `hover`, that label replaces `label` while the button is pointed at or focused, and names it to screen readers. */
function pill(label, primary, onClick, hover) {
  const b = Object.assign(document.createElement('button'), { type: 'button', className: `d-pill${primary ? ' primary' : ''}`, textContent: label });
  if (hover) {
    b.classList.add('swap');
    b.setAttribute('aria-label', hover);
    b.innerHTML = `<span class="d-pill-rest">${esc(label)}</span><span class="d-pill-hover">${esc(hover)}</span>`;
  }
  b.addEventListener('click', onClick);
  return b;
}

function drawProgress(it) {
  const bar = bubble.querySelector('.d-bar');
  if (!bar) return;
  const p = it.progress;
  bar.classList.toggle('wait', typeof p !== 'number');
  bar.querySelector('i').style.width = typeof p === 'number' ? `${Math.round(clamp(p, 0, 1) * 100)}%` : '';
  bubble.querySelector('.d-barlbl b').textContent = typeof p === 'number' ? `${Math.floor(clamp(p, 0, 1) * 100)}%` : '';
}

function updateDialog(m) {
  const it = item?.kind === 'dialog' && item.id === m.id ? item : queue.find((q) => q.kind === 'dialog' && q.id === m.id);
  if (!it) return;
  if ('progress' in m) it.progress = m.progress;
  if (typeof m.text === 'string') {
    it.d = { ...it.d, text: m.text };
    if (it === item) { it.text = m.text; it.shown = 0; it.acc = 0; }
  }
  if (it === item) drawProgress(it);
}

function endDialog(id) {
  const i = queue.findIndex((q) => q.kind === 'dialog' && q.id === id);
  if (i >= 0) queue.splice(i, 1);
  if (item?.kind === 'dialog' && item.id === id) closeBubble();
}

function settleDialog(it, answer) {
  if (item !== it || it.answered) return;
  it.answered = true;
  send({ t: 'dialog', id: it.id, ...answer });
  takeOff('index' in answer);
  if (answer.done) { closeBubble(); return; }
  sfx.select();
  bubble.querySelectorAll('button, input').forEach((n) => { n.disabled = true; });
  if ('index' in answer) bubble.querySelectorAll('.d-pill')[answer.index]?.classList.add('chosen');
  // the chosen button shows a moment; the app's next step waits in the queue meanwhile
  setTimeout(() => { if (item === it) closeBubble(); }, 260);
}

/** Coo shows the picked card's motion near the pinned bubble: standing still, strolling, or running about. */
function stepTalkMotion() {
  const it = item;
  if (it?.kind !== 'dialog') return;
  holdRoam(20);
  const l = at();
  if (!talk.motion || it.pinX === undefined || !l || l.busy || T < talk.next || l.mode !== 'idle') return;
  const home = it.pinX, R = Math.min(TALK_RANGE, innerWidth * .25);
  if (talk.motion === 'still') {
    if (Math.abs(l.x - home) > 30) body.walk(home, false, 0);
    talk.next = T + 1;
    return;
  }
  const run = talk.motion === 'run';
  if (run && Math.random() < .3 && words.has('hop')) { body.do('hop'); talk.next = T + .5; return; }
  // to the other side of the bubble each time, so every move is plain to see
  const x = l.x < home ? home + R * (.4 + Math.random() * .6) : home - R * (.4 + Math.random() * .6);
  body.walk(clamp(x, 40, innerWidth - 40), run, 0);
  talk.next = T + (run ? .1 : 1.2 + Math.random() * 1.2);
}

/* ---------- typed input: the hover button, or double-click when switched on ---------- */
function openInput() {
  closeMenu();
  if (item && item.kind === 'ask' && !item.answered) return;
  if (item) closeBubble();
  item = { kind: 'input' };
  const expand = prefs.bot?.buttons?.chat
    ? `<button class="b-expand" type="button" aria-label="${esc(t('bubble.expand'))}" title="${esc(t('bubble.expand'))}">${ICONS.expand}</button>`
    : '';
  openBubble('ask', `<button class="b-close" type="button" aria-label="${esc(t('bubble.close'))}">×</button><form class="b-own"><textarea rows="1" maxlength="500" autocomplete="off" placeholder="${esc(t('bubble.typePlaceholder'))}" aria-label="${esc(t('bubble.typeLabel'))}"></textarea>${expand}<button type="submit">${esc(t('bubble.send'))}</button></form>`);
  const form = bubble.querySelector('form'), input = form.querySelector('textarea');
  // Enter sends, Shift+Enter starts a new line; Enter that confirms an input method's text does neither
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  bubble.querySelector('.b-close').addEventListener('click', () => closeBubble());
  // the chat page takes longer text and images; the draft goes with it
  bubble.querySelector('.b-expand')?.addEventListener('click', () => {
    send({ t: 'expand', text: input.value });
    closeBubble();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v) return;
    clearUserActionLock();
    send({ t: 'text', text: v });
    sfx.select(); body?.cue('cheer');
    closeBubble();
    if (prefs.saidBubbles) addLine('type', v);
  });
  host?.focus?.();
  setTimeout(() => input.focus(), 30);
}

/* ---------- listening ---------- */
/** `line` is the episode's bubble in the stack (see below) while it is heard; `text` is settled, `interim` still being heard. */
const listen = { phase: null, line: null, text: '', interim: '' };
function onListen(m) {
  // the quick tap before a talk key is held: Coo perks up, and the hold that follows starts listening
  if (m.phase === 'ready') {
    if (listen.phase) return;
    sfx.tick();
    body?.cue('perk');
    return;
  }
  if (m.phase === 'start') {
    if (!listen.phase) sfx.listenStart();
    listen.phase = 'hearing';
    setBody({ listening: true });
    showHeard();
  } else if (m.phase === 'transcribing') {
    listen.phase = listen.phase || 'hearing';
    showHeard();
  } else if (m.phase === 'partial') {
    listen.text = m.text || '';
    listen.interim = m.interim || '';
    showHeard();
  } else if (m.phase === 'heard') {
    clearUserActionLock();
    const line = listen.line ?? addLine('voice', '', true);
    endListen();
    settleLine(line, m.text || '');
    if (!prefs.saidBubbles) fadeLine(line);
    sfx.listenEnd();
    body?.cue('heard');
  } else if (m.phase === 'none') {
    if (listen.line) dropLine(listen.line);
    endListen();
  }
}
function endListen() {
  listen.phase = null; listen.line = null; listen.text = ''; listen.interim = '';
  setBody({ listening: false });
}
/**
 * Draws what is being heard into the episode's bubble, the newest of the stack. `interim`, greyed, may still change.
 * The bubble is built once and then only updated, so a click on its cancel button is not lost to a redraw.
 */
function showHeard() {
  listen.line ??= addLine('voice', '', true);
  const el = listen.line.el, { text, interim } = listen;
  // the World drops what this bubble shows and closes it; with the talk key off (always) there is no capture to cancel
  el.querySelector('.b-cancel').hidden = prefs.voice.mode === 'always';
  el.querySelector('.fin').textContent = text;
  // a space only before Latin text that follows Latin text or ASCII punctuation; Chinese sentences run on
  el.querySelector('.interim').textContent = text && interim && /[A-Za-z0-9.,!?;:]$/.test(text) && /^[A-Za-z0-9]/.test(interim) ? ' ' + interim : interim;
  el.querySelector('.b-hint').textContent = t(text || interim ? 'heard.more' : 'heard.listening');
}

/*
 * ---------- what the person said: typed in the box, heard, or sent from the chat page ----------
 * Each line stays above Coo as a bubble of the heard kind (grey, no tail), the newest at the bottom. A line is
 * answered by the first speech or question Coo starts after it settled; until that reply's bubble has closed (and,
 * for a line not answered yet, while Coo works or has speech queued) the line and those before it stay, and they
 * fade REPLIED_FADE seconds after it closes. A line Coo does not answer fades UNANSWERED_FADE seconds after it was
 * said. The stack holds at most MAX_LINES bubbles and MAX_ROWS rows of text: past either the oldest fades, answered
 * or not, and the newest always stays. A click fades a settled line at once; one still being heard has its cancel button.
 */
const REPLIED_FADE = 1, UNANSWERED_FADE = 8;
const MAX_LINES = 3, MAX_ROWS = 6;
/** Seconds a line takes to fade out (pet.css `.bubble.said`). */
const LINE_FADE = .4;
/** A settled line's mark, the icon of the way it came: the voice button's microphone, the chat page's arrows; typed in the box, none. */
const MARKS = { voice: ICONS.mic, chat: ICONS.expand };
/**
 * `src`: 'type' | 'voice' | 'chat'; `live` while being heard; `settledAt` on the page clock; `reply`, the item that
 * answers it; `fadeAt` once it fades; `ox`, `oy`, its eased offset from Coo's head; `images` and `cursor`, a chat line's.
 */
const lines = [];

function addLine(src, text, live = false, extra = {}) {
  const el = document.createElement('div');
  el.className = 'bubble heard said pop';
  el.setAttribute('role', 'status');
  document.body.append(el);
  const line = { el, src, text, live, settledAt: live ? null : T, reply: null, fadeAt: null, ox: null, oy: null, images: 0, cursor: null, ...extra };
  el.addEventListener('click', () => { if (!line.live && line.fadeAt === null) { sfx.tick(); fadeLine(line); } });
  if (live) {
    el.innerHTML = '<p class="b-text"><span class="fin"></span><span class="interim"></span><span class="caret" aria-hidden="true"></span></p><div class="b-foot"><span class="b-hint"></span><button class="b-cancel" type="button"></button></div>';
    el.querySelector('.b-cancel').textContent = t('heard.cancel');
    el.querySelector('.b-cancel').addEventListener('click', () => { sfx.tick(); send({ t: 'cancel' }); });
  } else drawLine(line);
  lines.push(line);
  return line;
}
function drawLine(line) {
  const mark = MARKS[line.src] ? `<span class="said-mark" aria-hidden="true">${MARKS[line.src]}</span>` : '';
  const images = line.images ? `<span class="b-hint">${line.text ? '' : mark}${esc(t('said.images', { count: line.images }))}</span>` : '';
  line.el.innerHTML = (line.text || !line.images ? `<p class="b-text">${mark}${esc(line.text)}</p>` : '') + images;
  line.el.classList.add('settled');
  line.el.title = t('bubble.close');
}
function settleLine(line, text) {
  line.live = false; line.text = text; line.settledAt = T;
  drawLine(line);
}
function fadeLine(line) {
  if (line.fadeAt !== null) return;
  line.fadeAt = T;
  line.el.classList.add('fading');
}
function dropLine(line) {
  line.el.remove();
  lines.splice(lines.indexOf(line), 1);
}
/** A chat-page message the person took back before delivery: its line goes. */
function withdrawLine(cursor) {
  const line = lines.find((l) => l.cursor === cursor);
  if (line) fadeLine(line);
}
/** Coo starts speaking or asking (`it`): fade out settled user temporary bubbles smoothly right away. */
function answerLines(it) {
  if (!it || (it.kind !== 'say' && (it.kind !== 'ask' || it.confirm))) return;
  for (const line of lines) {
    if (line.live || line.reply) continue;
    line.reply = it;
    fadeLine(line);
  }
}
/** Rows of text a line shows: its text (pet.css clamps it at MAX_ROWS), plus the image line. */
function rowsOf(line) {
  const p = line.el.querySelector('.b-text');
  const hint = line.images ? 1 : 0;
  if (!p) return Math.max(1, hint);
  const lh = parseFloat(getComputedStyle(p).lineHeight) || 20;
  return Math.max(1, Math.round(p.getBoundingClientRect().height / lh)) + hint;
}
function stepLines() {
  // Unanswered user bubbles stay while Coo is still thinking or has a non-confirm reply queued.
  const busy = !!status.wanted || queue.some((q) => q.kind === 'say' || (q.kind === 'ask' && !q.confirm));
  let held = -1;
  lines.forEach((line, i) => {
    if (line.live || line.fadeAt !== null) return;
    if (!line.reply && busy) held = i;
  });
  lines.forEach((line, i) => {
    if (line.fadeAt !== null || line.live || i <= held) return;
    if (line.reply || T >= line.settledAt + UNANSWERED_FADE) fadeLine(line);
  });
  const up = lines.filter((l) => l.fadeAt === null);
  let rows = up.reduce((n, l) => n + rowsOf(l), 0);
  while (up.length > 1 && (up.length > MAX_LINES || rows > MAX_ROWS)) {
    const line = up.shift();
    rows -= rowsOf(line);
    fadeLine(line);
  }
  for (const line of [...lines]) if (line.fadeAt !== null && T - line.fadeAt >= LINE_FADE) dropLine(line);
}

/* ---------- activity & 0ms touch fallback micro-bubble: conversation always takes priority ---------- */
const status = { wanted: null, since: 0, shown: null, shownAt: 0, fadeAt: null };
let reactionUntil = 0, reactionFadeAt = null, activeReactionKey = '', activeReactionHasVoice = false;
let lastLiveVoiceBusy = false;
let lastLocalTouchVoiceAt = -Infinity;
let dragHadLocalVoice = false;
let lastDragLocalVoiceAt = -Infinity;
const lastReactionIdx = new Map();
function isLiveVoiceBusy() {
  return !!(listen.phase || isE12ClockPlaying() || (item && item.kind === 'say' && !item.sync?.off));
}
function pickTouchReactionCue(d) {
  if (typeof d?.text === 'string' && d.text.trim()) {
    return {
      text: d.text.trim(),
      sound: typeof d.sound === 'string' && d.sound.trim() ? d.sound.trim() : null,
      index: typeof d.soundIndex === 'number' ? d.soundIndex : null,
    };
  }
  const key = typeof d?.key === 'string' ? d.key : '';
  const fallbackKey = key.endsWith('_t2') ? 'sensitive_t2'
    : key.endsWith('_t1') ? 'sensitive_t1'
      : key.endsWith('_pet') ? 'head_pet'
        : 'poke_neutral';
  const pool = touchReactionPool(key) ?? touchReactionPool(fallbackKey);
  if (!pool || !pool.length) return null;
  const prev = lastReactionIdx.get(key) ?? -1;
  let idx = Math.floor(Math.random() * pool.length);
  if (pool.length > 1 && idx === prev) idx = (idx + 1) % pool.length;
  lastReactionIdx.set(key, idx);
  return { text: pool[idx], sound: null, index: idx };
}
function showTouchReactionFallback(d) {
  if (prefs.realtimeTouchVoice) return;
  // Never interrupt live voice / say / ask / dialog / input / listen or queued dialogue.
  if (isLiveVoiceBusy() || item || queue.length || T < quickHintUntil) return;
  if (!bubble.hidden && !bubble.classList.contains('status') && !bubble.classList.contains('reaction')) return;
  const key = typeof d?.key === 'string' ? d.key : '';
  // Do not interrupt an active gentle pet voice/bubble when small mouse jitters re-enter petting.
  if (key && key.endsWith('_pet') && key === activeReactionKey && !bubble.hidden && bubble.classList.contains('reaction') && T < reactionUntil) {
    if (activeReactionHasVoice) lastLocalTouchVoiceAt = performance.now();
    return;
  }
  const cue = pickTouchReactionCue(d);
  if (!cue?.text) return;
  let voiceRes = null;
  if (cue.sound && sfx.hasSound(cue.sound)) {
    voiceRes = sfx.playCue(cue.sound, { kind: 'touch' });
  }
  if ((!voiceRes || voiceRes.state === 'failed') && key && typeof cue.index === 'number') {
    const numberedSlot = `${key}_${String(cue.index + 1).padStart(2, '0')}`;
    if (sfx.hasSound(numberedSlot)) {
      voiceRes = sfx.playCue(numberedSlot, { kind: 'touch' });
    }
  }
  if ((!voiceRes || voiceRes.state === 'failed') && key && sfx.hasSound(key)) {
    voiceRes = sfx.playCue(key, { index: cue.index, kind: 'touch' });
  }
  if ((!voiceRes || voiceRes.state === 'missing' || voiceRes.state === 'failed')
    && Array.isArray(d?.fallbackSoundSlots) && d.fallbackSoundSlots.length) {
    sfx.play(d.fallbackSoundSlots, 'touch', d.combo ?? 1);
  }
  const hasVoice = Boolean(voiceRes?.isVoice && (voiceRes.state === 'played' || voiceRes.state === 'pending'));
  if (hasVoice) {
    const playedAt = performance.now();
    lastLocalTouchVoiceAt = playedAt;
    if (key === 'grab_lift' || key === 'shake_dizzy' || at()?.busy) {
      dragHadLocalVoice = true;
      lastDragLocalVoiceAt = playedAt;
    }
  }
  activeReactionHasVoice = hasVoice;
  const intense = d?.sensitivity === 'high' || (typeof d?.comboTier === 'number' && d.comboTier >= 2);
  bubble.className = intense ? 'bubble reaction intense' : 'bubble reaction';
  bubble.removeAttribute('aria-label');
  delete bubble.dataset.kind; delete bubble.dataset.icon;
  const p = document.createElement('p');
  p.className = 'b-text';
  p.textContent = cue.text;
  bubble.replaceChildren(p);
  bubble.hidden = false;
  void bubble.offsetWidth;
  bubble.classList.add('pop');
  status.shown = null; status.fadeAt = null;
  const baseDwell = intense ? 1.75 : 1.45;
  const audioDwell = voiceRes?.played && voiceRes.durationSec > 0
    ? voiceRes.durationSec + 0.35
    : (voiceRes?.isVoice && voiceRes.state === 'pending' ? 2.6 : 0);
  activeReactionKey = key;
  reactionUntil = T + Math.min(8.0, Math.max(baseDwell, audioDwell));
  reactionFadeAt = null;
}
/** M8: Protects an explicitly previewed Action-Showcase scene from immediate background `status: null` reset. */
let previewSceneLockUntil = 0;
function setStatus(next) {
  setBody({ thinking: next?.kind === 'think' });
  const inferredScene = next?.scene ?? (
    next?.kind === 'think' ? 'think'
      : (next?.kind === 'write' || next?.kind === 'type' || next?.kind === 'save' || next?.kind === 'delete' || next?.kind === 'click') ? 'think'
        : (next?.kind === 'read' || next?.kind === 'search' || next?.kind === 'look' || next?.kind === 'browse' || next?.kind === 'scroll') ? 'inspect'
          : 'idle'
  );
  if (T >= userActionLockUntil && (next || T >= previewSceneLockUntil)) {
    if (next) previewSceneLockUntil = 0;
    body?.setActivityScene?.(inferredScene);
  }
  const prev = status.wanted;
  if (prev?.kind === next?.kind && prev?.text === next?.text && prev?.detail === next?.detail && prev?.count === next?.count) return;
  if (prev?.kind !== next?.kind) status.since = T;
  status.wanted = next;
}
function drawStatus(next, pop) {
  const icon = next.kind;
  if (!bubble.classList.contains('status') || bubble.dataset.icon !== icon) {
    bubble.className = 'bubble status';
    bubble.dataset.icon = icon;
    bubble.innerHTML = `<span class="status-icon">${ICONS[`status_${icon}`] || ICONS.status_work}</span><span class="status-text"></span>`;
  }
  bubble.dataset.kind = next.kind;
  const label = next.text + (next.detail ? ` · ${next.detail}` : '') + (next.count > 1 ? t('status.more', { others: next.count - 1 }) : '');
  bubble.querySelector('.status-text').textContent = label;
  bubble.setAttribute('aria-label', next.kind === 'think' ? t('status.thinking') : label);
  bubble.classList.remove('fading');
  bubble.hidden = false;
  if (pop) { bubble.classList.remove('pop'); void bubble.offsetWidth; bubble.classList.add('pop'); }
}
function stepStatus() {
  // Never replace dialogue with activity or local touch micro-bubbles, including while a queued line waits.
  if (listen.phase || item || queue.length) {
    quickHintUntil = 0;
    reactionUntil = 0; reactionFadeAt = null; activeReactionHasVoice = false; activeReactionKey = '';
    if (bubble.classList.contains('status') || bubble.classList.contains('reaction')) bubble.hidden = true;
    status.shown = null; status.fadeAt = null;
    return;
  }
  if (reactionUntil > 0 || reactionFadeAt !== null) {
    if (reactionFadeAt !== null) {
      if (T - reactionFadeAt >= .2) {
        if (bubble.classList.contains('reaction')) bubble.hidden = true;
        reactionFadeAt = null; reactionUntil = 0; activeReactionHasVoice = false; activeReactionKey = '';
      }
      return;
    }
    if (T >= reactionUntil) {
      reactionFadeAt = T;
      bubble.classList.add('fading');
    }
    return;
  }
  if (T < quickHintUntil) return;
  if (!prefs.statusBubble) {
    if (bubble.classList.contains('status')) bubble.hidden = true;
    status.shown = null; status.fadeAt = null;
    return;
  }
  if (status.fadeAt !== null && T - status.fadeAt >= .2) {
    bubble.hidden = true;
    status.shown = null; status.fadeAt = null;
  }
  const next = status.wanted, shown = status.shown;
  // M8: Brief thinking (<1.6s) is already expressed cleanly by Xi's overhead rotating starry ring (⟳);
  // only show the status text bubble if thinking genuinely lasts >1.6s.
  if (next?.kind === 'think' && T - status.since < 1.6) return;
  if (shown && next && shown.kind === next.kind && shown.text === next.text) {
    if (shown !== next || status.fadeAt !== null) drawStatus(next, false);
    status.shown = next; status.fadeAt = null;
  } else if (!shown || T - status.shownAt >= 1.2) {
    if (next) {
      drawStatus(next, shown?.kind !== next.kind);
      status.shown = next; status.shownAt = T; status.fadeAt = null;
    } else if (shown && status.fadeAt === null) {
      status.fadeAt = T;
      bubble.classList.add('fading');
    }
  }
}

/* ---------- microphone: open while `prefs.mic`, which the World turns on and off with a held talk key in hold mode ---------- */
let mic = null;
async function startMic() {
  if (mic) return;
  const opening = mic = { starting: true };
  // 拿到一半就失败时也要停麦关声卡,否则录音指示灯常亮到页面刷新
  let stream = null, ctx = null;
  try {
    const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (prefs.micDevice) audio.deviceId = { exact: prefs.micDevice };
    stream = await navigator.mediaDevices.getUserMedia({ audio });
    ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.audioWorklet.addModule('/web/mic-worklet.js');
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pet-mic');
    node.port.onmessage = (e) => { if (ws && ws.readyState === 1) ws.send(e.data); };
    src.connect(node);
    // closed, or closed and opened again, while this one was opening
    if (!prefs.mic || mic !== opening) { stream.getTracks().forEach((t) => t.stop()); ctx.close(); if (mic === opening) mic = null; return; }
    mic = { stream, ctx, node };
    send({ t: 'mic', state: 'on', detail: stream.getAudioTracks()[0]?.label || null });
    void reportDevices();
  } catch (err) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (ctx) ctx.close();
    if (mic === opening) mic = null;
    send({ t: 'mic', state: err && err.name === 'NotAllowedError' ? 'denied' : 'error', detail: String(err && err.message || err) });
    // access was granted, so the labels are readable: list the devices, another one may open where this one did not
    if (err?.name !== 'NotAllowedError') void reportDevices();
  }
}
/** Device labels are readable only after microphone access was granted (an open that failed for another reason counts). */
async function reportDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  send({ t: 'devices', list: all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => ({ id: d.deviceId, label: d.label })) });
}
navigator.mediaDevices?.addEventListener('devicechange', () => { if (mic && !mic.starting) void reportDevices(); });
function stopMic() {
  const m = mic;
  mic = null;
  if (!m || m.starting) return;
  m.stream.getTracks().forEach((t) => t.stop());
  m.ctx.close();
  send({ t: 'mic', state: 'off' });
}

/* ---------- actions: the menu's lower zone and the hover buttons draw from one list ---------- */
const ROAM_ORDER = ['off', 'calm', 'free'];
const roamName = (id) => (ROAM_ORDER.includes(id) ? t(`roam.${id}`) : '');
/** The voice button's badge: `auto` when listening all the time, else the talk key (`Alt×2`). */
const micBadge = () => (prefs.voice.mode === 'always' ? 'auto' : prefs.voice.key || 'key');
/** Most hover buttons shown beside the pet. */
const MAX_HOVER = 6;

/**
 * Every button the menu and the hover buttons can show, in the menu's order. `icon`, `state` and
 * `on` read the current prefs: `state` is the line that says what the button does and where it
 * stands, `on` lights a switch that is on (undefined for plain actions). `keep` leaves the menu
 * open after a click, so a switch shows its new state there. `hoverOnly` keeps a button out of the
 * menu.
 */
const ACTIONS = {
  chat: {
    icon: () => ICONS.chat,
    state: () => t(prefs.doubleClickChat ? 'action.chatDoubleClick' : 'action.chat'),
    run: () => openInput(),
  },
  voice: {
    keep: true,
    icon: () => (prefs.voice.enabled ? ICONS.mic : ICONS.micOff),
    badge: () => (prefs.voice.enabled ? micBadge() : ''),
    on: () => prefs.voice.enabled,
    state: () => (!prefs.voice.enabled ? t('action.voiceOff')
      : !prefs.voice.ready ? t('action.voiceNotReady', { detail: prefs.voice.detail || t('action.voiceNoService') })
      : t('action.voiceOn', { mode: t(prefs.voice.mode === 'always' ? 'action.voiceAlways' : 'action.voiceKey'), hint: prefs.voice.hint || '' })),
    run: () => toggleVoice(),
  },
  roam: {
    keep: true, hoverOnly: true,
    icon: () => ICONS[`roam_${prefs.roam}`] ?? ICONS.roam_calm,
    state: () => {
      const next = ROAM_ORDER[(ROAM_ORDER.indexOf(prefs.roam) + 1) % ROAM_ORDER.length];
      return t('action.roam', { name: roamName(prefs.roam), next: roamName(next) });
    },
    run: () => cycleRoam(),
  },
  theme: {
    keep: true,
    icon: () => (prefs.theme === 'dark' ? ICONS.moon : ICONS.sun),
    on: () => prefs.theme === 'dark',
    state: () => t(prefs.theme === 'dark' ? 'action.themeDark' : 'action.themeLight'),
    run: () => toggleTheme(),
  },
  sound: {
    keep: true,
    icon: () => (prefs.sound ? ICONS.sound : ICONS.soundOff),
    on: () => prefs.sound,
    state: () => t(prefs.sound ? 'action.soundOn' : 'action.soundOff'),
    run: () => send({ t: 'prefs', sound: !prefs.sound }),
  },
  hide: {
    icon: () => ICONS.eyeOff, available: () => !!host?.hide,
    state: () => t('action.hide'),
    run: () => host.hide(),
  },
  dress: {
    icon: () => ICONS.shirt, cls: 'dress',
    state: () => t('action.dress'),
    // an embedding app that lends dressing shows its own dress page; otherwise the pet's dress window
    run: () => {
      if (prefs.bot?.buttons?.dress) send({ t: 'control', action: 'dress' });
      else if (host?.openSettings) host.openSettings();
    },
  },
  actions: {
    keep: true,
    icon: () => ICONS.actions, cls: 'actions',
    on: () => actionsOpen,
    state: () => (actionsOpen ? '收起动作展示面板' : '动作展示：分类触发所有动作与表情'),
    run: () => {
      actionsOpen = !actionsOpen;
      if (menu.hidden) {
        const l = at();
        openMenu((l?.side?.x ?? innerWidth * 0.5) + (l?.side?.reach ?? 60) + 16, l?.side?.y ?? innerHeight * 0.6);
      } else {
        renderActionDrawer();
      }
    },
  },
};

/* ---------- categorized action showcase panel (triggered from right-click menu or hover tools) ---------- */
let actionsOpen = false;
let activeActionTab = 'actions';
let lastActionKey = '';
let showcaseWalkSeq = 0;

function runShowcaseWalk(dir, run = false) {
  const l = at();
  const curX = l?.x ?? innerWidth * 0.5;
  const dist = clamp(innerWidth * 0.24, 180, 420);
  let targetX = curX + dir * dist;
  if (dir === 0) {
    targetX = curX < innerWidth * 0.5 ? Math.min(innerWidth - 110, curX + dist) : Math.max(110, curX - dist);
  } else {
    targetX = clamp(targetX, 90, innerWidth - 90);
  }
  body?.walk?.(targetX, false, `showcase-${++showcaseWalkSeq}`);
}

const SHOWCASE_POINT_TARGETS = [
  { x: 28, y: 34 },
  { x: 72, y: 36 },
  { x: 52, y: 46 },
  { x: 32, y: 62 },
  { x: 68, y: 58 },
];
let showcasePointIdx = 0;

const ACTION_CATEGORIES = [
  {
    id: 'actions',
    label: '动作',
    items: [
      { key: 'stand', label: '站立', title: '回到自然站立', run: () => { previewSceneLockUntil = 0; body?.setActivityScene?.(null); body?.do?.('stand'); } },
      { key: 'sit', label: '原地坐下', title: '原地坐下并前后摆腿', run: () => { previewSceneLockUntil = 0; body?.setActivityScene?.(null); body?.do?.('sit'); } },
      { key: 'lie', label: '趴着晃脚', title: '趴下托腮并悠闲交替晃腿', run: () => { previewSceneLockUntil = 0; body?.setActivityScene?.(null); body?.do?.('lie'); } },
      { key: 'sleep', label: '睡觉 Zzz', title: '蜷缩抱水母香甜熟睡并飘出星光 Zzz', run: () => { previewSceneLockUntil = 0; body?.setActivityScene?.(null); body?.do?.('sleep'); } },
      { key: 'jelly-swim', label: '水母游动', title: '原地星光变身星月水母，游向目标窗口坐下或漫游变回', run: () => { previewSceneLockUntil = 0; body?.setActivityScene?.(null); body?.move?.({ to: 'jelly-swim', run: false, params: {} }, `showcase-${++showcaseWalkSeq}`); } },
      { key: 'walk-left', label: '向左走', run: () => runShowcaseWalk(-1, false) },
      { key: 'walk-right', label: '向右走', run: () => runShowcaseWalk(1, false) },
      { key: 'turn', label: '丝滑转身', run: () => body?.do?.('turn') },
      { key: 'jump', label: '高高跳起', run: () => body?.do?.('jump') },
      { key: 'hop', label: '轻快小跳', run: () => body?.do?.('hop') },
      { key: 'wave', label: '挥手', title: '举手左右自然挥动并微笑', run: () => body?.do?.('wave') },
      { key: 'stretch', label: '伸懒腰', title: '双臂张开全身舒展', run: () => body?.do?.('stretch') },
      { key: 'yawn', label: '打哈欠', title: '掩嘴轻打哈欠', run: () => body?.do?.('yawn') },
      { key: 'tidy_hair', label: '整理头发', title: '抬手来回轻捋银白长发', run: () => body?.do?.('tidy_hair') },
      { key: 'cheer', label: '开心加油', title: '啦啦队元气挥舞加油', run: () => body?.do?.('cheer') },
      { key: 'dizzy', label: '摔倒晕眩', title: '坐地摔倒 + 头部画圈晃动 + 发光小水母绕头转', run: () => body?.do?.('dizzy') },
      { key: 'scene:think', label: '托腮思考', title: '托腮思考 + 星月小水母挂件与颜文字', run: () => { previewSceneLockUntil = T + 25; body?.setActivityScene?.('think'); } },
      { key: 'bow', label: '鞠躬', title: '前俯鞠躬致意', run: () => body?.do?.('bow') },
      { key: 'nod', label: '点头', title: '乖巧点头', run: () => body?.do?.('nod') },
      { key: 'shake', label: '摇头', title: '摇头晃脑', run: () => body?.do?.('shake') },
      { key: 'spin', label: '转圈', title: '原地转圈', run: () => body?.do?.('spin') },
      { key: 'dance', label: '跳舞', title: '开心跳舞', run: () => body?.do?.('dance') },
      { key: 'look', label: '东张西望', run: () => body?.do?.('look') },
      { key: 'shiver', label: '发抖', title: '瑟瑟发抖', run: () => body?.do?.('shiver') },
      { key: 'shy_hide', label: '害羞缩肩', title: '害羞低头缩肩', run: () => body?.do?.('shy_hide') },
      { key: 'music_sway', label: '听歌摇摆', title: '跟着节奏轻轻摇摆', run: () => body?.do?.('music_sway') },
      { key: 'heart_pose', label: '比心', title: '切换比心手势并冒爱心', run: () => body?.do?.('heart_pose') },
      { key: 'hold_star', label: '手捧星星', title: '双手捧起星星', run: () => body?.do?.('hold_star') },
      { key: 'play_game', label: '打游戏', title: '拿手柄专注打游戏', run: () => body?.do?.('play_game') },
      { key: 'sing_mic', label: '拿麦唱歌', title: '拿麦克风开心唱歌', run: () => body?.do?.('sing_mic') },
      { key: 'peek', label: '探头查看', title: '侧身好奇探头张望', run: () => body?.do?.('peek') },
      { key: 'applaud', label: '鼓掌', title: '开心轻快拍手鼓掌', run: () => body?.do?.('applaud') },
      { key: 'salute', label: '敬礼', title: '利落立正抬手敬礼', run: () => body?.do?.('salute') },
      { key: 'sigh', label: '轻叹', title: '吸气舒缓轻叹一口气', run: () => body?.do?.('sigh') },
      { key: 'celebrate', label: '欢呼', title: '高举双臂元气欢呼', run: () => body?.do?.('celebrate') },
      { key: 'curtsy', label: '提裙行礼', title: '优雅屈膝提裙致意', run: () => body?.do?.('curtsy') },
      { key: 'point', label: '指人展示', title: '原地展示轻点摆手循环', run: () => { body?.setActivityScene?.(null); body?.do?.('point'); } },
      { key: 'point-at', label: '指向屏幕', title: '每次轮换指向屏幕不同位置', run: () => {
        const pt = SHOWCASE_POINT_TARGETS[showcasePointIdx % SHOWCASE_POINT_TARGETS.length];
        showcasePointIdx += 1;
        body?.setActivityScene?.(null);
        body?.move?.({ to: 'point-at', run: false, params: { x: pt.x, y: pt.y } }, `showcase-${++showcaseWalkSeq}`);
      } },
      { key: 'scene:phone_browse', label: '看手机', title: '星月手机（站姿/坐姿双状态，再次点击切换）', run: () => { previewSceneLockUntil = T + 25; body?.setActivityScene?.('phone_browse'); } },
      { key: 'scene:inspect', label: '凑近看', title: '好奇凑近观察', run: () => { previewSceneLockUntil = T + 25; body?.setActivityScene?.('inspect'); } },
      { key: 'scene:none', label: '清除道具', run: () => { previewSceneLockUntil = 0; body?.setActivityScene?.(null); body?.do?.('stand'); } },
    ],
  },
  {
    id: 'expression',
    label: '表情 (21)',
    items: [
      { key: 'expr:neutral', label: '正常', run: () => body?.do?.('expr:neutral') },
      { key: 'expr:happy', label: '开心', run: () => body?.do?.('expr:happy') },
      { key: 'expr:wink', label: '眨眼', run: () => body?.do?.('expr:wink') },
      { key: 'expr:love', label: '心动', run: () => body?.do?.('expr:love') },
      { key: 'expr:shy', label: '害羞', run: () => body?.do?.('expr:shy') },
      { key: 'expr:surprised', label: '惊讶', run: () => body?.do?.('expr:surprised') },
      { key: 'expr:excited', label: '兴奋', run: () => body?.do?.('expr:excited') },
      { key: 'expr:smug', label: '得意', run: () => body?.do?.('expr:smug') },
      { key: 'expr:tongue', label: '吐舌', run: () => body?.do?.('expr:tongue') },
      { key: 'expr:thinking', label: '思考', run: () => body?.do?.('expr:thinking') },
      { key: 'expr:determined', label: '坚定', run: () => body?.do?.('expr:determined') },
      { key: 'expr:pout', label: '鼓腮', run: () => body?.do?.('expr:pout') },
      { key: 'expr:angry', label: '生气', run: () => body?.do?.('expr:angry') },
      { key: 'expr:flustered', label: '慌张', run: () => body?.do?.('expr:flustered') },
      { key: 'expr:confused', label: '疑惑', run: () => body?.do?.('expr:confused') },
      { key: 'expr:worried', label: '担心', run: () => body?.do?.('expr:worried') },
      { key: 'expr:scared', label: '害怕', run: () => body?.do?.('expr:scared') },
      { key: 'expr:sad', label: '难过', run: () => body?.do?.('expr:sad') },
      { key: 'expr:cry', label: '哭唧唧', run: () => body?.do?.('expr:cry') },
      { key: 'expr:sleepy', label: '困倦', run: () => body?.do?.('expr:sleepy') },
      { key: 'expr:dizzy', label: '转圈眼', title: '眩晕晃动 + 发光小水母绕头转', run: () => body?.do?.('expr:dizzy') },
    ],
  },
];

let menuUserDragged = false;
function repositionMenuInBounds(avoidPet = false) {
  if (menu.hidden) return;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  let left = parseFloat(menu.style.left) || 8;
  let top = parseFloat(menu.style.top) || 8;
  const l = at();
  if (avoidPet && !menuUserDragged && l?.box) {
    const pad = 20;
    const rightSpace = innerWidth - (l.box.x + l.box.w + pad) - 8;
    const leftSpace = (l.box.x - pad) - 8;
    if (rightSpace >= w || rightSpace >= leftSpace) {
      left = l.box.x + l.box.w + pad;
    } else {
      left = l.box.x - w - pad;
    }
    // Keep vertically aligned near upper body/top half so Xi remains completely unobstructed
    top = l.box.y + Math.min(20, l.box.h * 0.1);
  }
  menu.style.left = f(clamp(left, 8, Math.max(8, innerWidth - w - 8))) + 'px';
  menu.style.top = f(clamp(top, 8, Math.max(8, innerHeight - h - 8))) + 'px';
}

function wireMenuDrag(head) {
  if (!head || head.dataset.dragWired) return;
  head.dataset.dragWired = '1';
  head.style.cursor = 'grab';
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    head.style.cursor = 'grabbing';
    head.setPointerCapture(e.pointerId);
    const startX = e.clientX, startY = e.clientY;
    const origL = parseFloat(menu.style.left) || 8;
    const origT = parseFloat(menu.style.top) || 8;
    const onMove = (ev) => {
      menuUserDragged = true;
      const w = menu.offsetWidth, h = menu.offsetHeight;
      menu.style.left = f(clamp(origL + ev.clientX - startX, 8, Math.max(8, innerWidth - w - 8))) + 'px';
      menu.style.top = f(clamp(origT + ev.clientY - startY, 8, Math.max(8, innerHeight - h - 8))) + 'px';
    };
    const onUp = () => {
      head.style.cursor = 'grab';
      head.removeEventListener('pointermove', onMove);
      head.removeEventListener('pointerup', onUp);
      head.removeEventListener('pointercancel', onUp);
    };
    head.addEventListener('pointermove', onMove);
    head.addEventListener('pointerup', onUp);
    head.addEventListener('pointercancel', onUp);
  });
}

function renderActionDrawer() {
  const existing = menu.querySelector('.m-actions');
  if (existing) existing.remove();
  const tile = menu.querySelector('.m-tile[data-action="actions"]');
  if (tile) drawAction(tile, 'actions');
  if (!actionsOpen) {
    menu.classList.remove('has-actions');
    menu.style.width = '';
    menu.style.width = getComputedStyle(menu).width;
    repositionMenuInBounds(false);
    return;
  }
  menu.classList.add('has-actions');
  menu.style.width = '';
  const drawer = document.createElement('div');
  drawer.className = 'm-actions';

  const bar = document.createElement('div');
  bar.className = 'm-act-bar';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'm-act-back';
  backBtn.textContent = '← 返回菜单';
  backBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    sfx.tick();
    actionsOpen = false;
    renderActionDrawer();
  });
  const hint = document.createElement('span');
  hint.className = 'm-act-hint';
  hint.textContent = '拖动顶栏可移动';
  bar.append(backBtn, hint);
  drawer.appendChild(bar);

  const tabs = document.createElement('div');
  tabs.className = 'm-act-tabs';
  for (const cat of ACTION_CATEGORIES) {
    const tb = document.createElement('button');
    tb.type = 'button';
    tb.className = `m-act-tab${cat.id === activeActionTab ? ' active' : ''}`;
    tb.textContent = cat.label;
    tb.addEventListener('click', (e) => {
      e.stopPropagation();
      sfx.tick();
      activeActionTab = cat.id;
      renderActionDrawer();
    });
    tabs.appendChild(tb);
  }
  drawer.appendChild(tabs);

  const list = document.createElement('div');
  list.className = 'm-act-list';
  const currentCat = ACTION_CATEGORIES.find((c) => c.id === activeActionTab) ?? ACTION_CATEGORIES[0];
  for (const item of currentCat.items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `m-act-pill${lastActionKey === item.key ? ' active' : ''}`;
    btn.textContent = item.label;
    if (item.title) btn.title = item.title;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      sfx.tick();
      lastActionKey = item.key;
      lockUserAction(12);
      item.run();
      for (const p of list.querySelectorAll('.m-act-pill')) p.classList.toggle('active', p === btn);
    });
    list.appendChild(btn);
  }
  drawer.appendChild(list);

  const scaleRow = menu.querySelector('.m-scale');
  if (scaleRow) menu.insertBefore(drawer, scaleRow);
  else menu.appendChild(drawer);
  repositionMenuInBounds(true);
}
const available = (id) => ACTIONS[id] && (ACTIONS[id].available?.() ?? true);

/** One action as a button: its icon, the badge, and whether a switch is on. */
function drawAction(b, id) {
  const a = ACTIONS[id], on = a.on?.();
  const badge = a.badge?.() ?? '';
  b.querySelector('.ic').innerHTML = a.icon() + (badge ? `<b class="badge">${badge}</b>` : '');
  b.classList.toggle('on', on === true);
  b.classList.toggle('off', on === false);
  b.title = a.state();
  b.setAttribute('aria-label', b.title);
  if (on !== undefined) b.setAttribute('aria-pressed', String(on));
}

function cycleRoam() {
  const roam = ROAM_ORDER[(ROAM_ORDER.indexOf(prefs.roam) + 1) % ROAM_ORDER.length];
  applyPrefs({ roam });
  send({ t: 'prefs', roam });
}

function toggleTheme() {
  const theme = prefs.theme === 'dark' ? 'light' : 'dark';
  applyPrefs({ theme });
  send({ t: 'prefs', theme });
}

function toggleVoice() {
  const on = !prefs.voice.enabled;
  // shown at once; the World's next prefs confirm it
  prefs.voice = { ...prefs.voice, enabled: on };
  refreshButtons();
  send({ t: 'prefs', mic: on });
}

/* ---------- menu: the bot and its run controls on top, the actions below; every entry is a round icon button ---------- */
function openMenu(x, y) {
  menuUserDragged = false;
  menu.innerHTML = '';
  const head = Object.assign(document.createElement('div'), { className: 'm-head' });
  menu.appendChild(head);
  renderMenuHead();
  wireMenuDrag(head);
  const grid = Object.assign(document.createElement('div'), { className: 'm-grid' });
  for (const id of Object.keys(ACTIONS)) {
    const a = ACTIONS[id];
    if (!available(id) || a.hoverOnly) continue;
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'menuitem');
    b.className = `m-tile${a.cls ? ' ' + a.cls : ''}`;
    b.dataset.action = id;
    b.innerHTML = '<span class="ic"></span>';
    drawAction(b, id);
    b.addEventListener('click', () => {
      sfx.tick();
      if (!a.keep) closeMenu();
      a.run();
      if (a.keep) drawAction(b, id);
    });
    grid.appendChild(b);
  }
  menu.append(grid);
  const scaleRow = Object.assign(document.createElement('div'), { className: 'm-scale' });
  scaleRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 4px 2px;border-top:1px solid var(--line, rgba(128,128,128,.2));margin-top:6px;font-size:12px;';
  const setScaleQuick = (next) => {
    const s = Math.round(clamp(next, 0.5, 10) * 20) / 20;
    applyPrefs({ scale: s });
    send({ t: 'prefs', scale: s });
    valEl.textContent = `${s.toFixed(2).replace(/\.00$/, '')}×`;
  };
  const mkBtn = (label, title, fn) => {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.textContent = label; btn.title = title;
    btn.style.cssText = 'flex:1;padding:4px 6px;border-radius:7px;border:1px solid var(--line, rgba(128,128,128,.25));background:transparent;color:inherit;cursor:pointer;font-size:12px;';
    btn.addEventListener('click', (e) => { e.stopPropagation(); sfx.tick(); fn(); });
    return btn;
  };
  const valEl = Object.assign(document.createElement('span'), { textContent: `${prefs.scale.toFixed(2).replace(/\.00$/, '')}×` });
  valEl.style.cssText = 'min-width:38px;text-align:center;opacity:.8;';
  scaleRow.append(
    mkBtn('−', '缩小 (-0.2×)', () => setScaleQuick(prefs.scale - 0.2)),
    valEl,
    mkBtn('1×', '重置大小 (1.0×)', () => setScaleQuick(1)),
    mkBtn('+', '放大 (+0.2×)', () => setScaleQuick(prefs.scale + 0.2)),
  );
  menu.append(scaleRow);
  menu.style.width = '';
  menu.hidden = false;
  // focused, so a click anywhere else blurs the window and folds the menu
  host?.focus?.();
  if (actionsOpen) {
    renderActionDrawer();
  } else {
    menu.classList.remove('has-actions');
    // held at its opening width: the quit confirmation in the header must not widen the menu
    menu.style.width = getComputedStyle(menu).width;
    // Place menu cleanly beside Xi rather than directly on top of her body
    repositionMenuInBounds(true);
  }
}

/**
 * Avatar and name, then the run controls the embedding app lends, as in the console's rail foot:
 * pause/resume, settings and the power button (which asks first). Without a bot the name is Coo's.
 */
function renderMenuHead(confirmQuit = false) {
  const head = menu.querySelector('.m-head'), bot = prefs.bot || {};
  if (!head) return;
  head.classList.toggle('confirm', confirmQuit);
  head.innerHTML = '<span class="m-avatar"></span><span class="m-name"></span><span class="m-acts"></span>';
  head.querySelector('.m-avatar').innerHTML = bot.avatar
    ? `<img alt="" src="/api/avatar?v=${encodeURIComponent(bot.avatar)}">`
    : `<svg viewBox="18 18 220 220" aria-hidden="true">${mini('neutral', skin)}</svg>`;
  const name = head.querySelector('.m-name');
  name.textContent = name.title = confirmQuit ? bot.quitPrompt : (bot.name || '曦');
  const acts = head.querySelector('.m-acts');
  const act = (iconHtml, label, fn, cls = 'm-act') => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = iconHtml;
    b.addEventListener('click', (e) => { e.stopPropagation(); sfx.tick(); fn(); });
    acts.appendChild(b);
  };
  if (!bot.controls) return;
  if (confirmQuit) {
    act(ICONS.power, bot.quitLabel, () => { closeMenu(); send({ t: 'control', action: 'quit' }); }, 'm-act danger');
    act(`<span>${esc(t('menu.cancel'))}</span>`, t('menu.cancel'), () => renderMenuHead(), 'm-act text');
    return;
  }
  // only the controls the embedding app lent; a server without `buttons` lends all three
  const has = bot.buttons ?? { pause: true, settings: true, quit: true };
  if (has.pause) act(bot.paused ? ICONS.play : ICONS.pause, t(bot.paused ? 'menu.resume' : 'menu.pause'), () => send({ t: 'control', action: bot.paused ? 'resume' : 'pause' }), `m-act run${bot.paused ? ' paused' : ''}`);
  if (has.settings) act(ICONS.settings, t('menu.settings'), () => { closeMenu(); send({ t: 'control', action: 'settings' }); });
  if (has.quit) act(ICONS.power, bot.quitLabel, () => renderMenuHead(true), 'm-act power');
}
function closeMenu() { menu.hidden = true; actionsOpen = false; menu.classList.remove('has-actions'); }

/** Redraws whatever shows an action: the open menu's tiles and the hover buttons. */
function refreshButtons() {
  for (const b of menu.querySelectorAll('.m-tile')) drawAction(b, b.dataset.action);
  renderTools();
}

/* ---------- hover buttons: the actions chosen in settings (chat and voice by default), beside the pet ---------- */
/** Seconds the buttons stay after the pointer leaves both the pet and them. */
const TOOLS_LINGER = .8;
/** Milliseconds the voice button is held before what was heard goes out. */
const HOLD_TO_SEND = 500;
let toolsUntil = 0;
let toolIds = '';

function renderTools() {
  const ids = prefs.hoverButtons.filter(available).slice(0, MAX_HOVER);
  if (ids.join(',') !== toolIds) {
    toolIds = ids.join(',');
    endHold();
    tools.innerHTML = '';
    // up to three in a column, then a second column
    tools.style.gridTemplateRows = `repeat(${Math.min(3, Math.max(1, ids.length))}, auto)`;
    for (const id of ids) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'tool'; b.dataset.action = id;
      b.innerHTML = '<span class="ic"></span>';
      if (id === 'voice') wireVoiceTool(b);
      else b.addEventListener('click', () => { sfx.tick(); if (!ACTIONS[id].keep) toolsUntil = 0; ACTIONS[id].run(); refreshButtons(); });
      tools.appendChild(b);
    }
  }
  for (const b of tools.children) drawAction(b, b.dataset.action);
  const mic = tools.querySelector('[data-action="voice"]');
  if (mic) mic.classList.toggle('waiting', prefs.voice.enabled && !prefs.voice.ready);
}

/** A press shorter than HOLD_TO_SEND switches voice input; a longer one sends what was heard so far. */
const hold = { timer: 0, sent: false, el: null };
function endHold() {
  clearTimeout(hold.timer);
  hold.timer = 0;
  hold.el?.classList.remove('holding');
}
function wireVoiceTool(b) {
  b.style.setProperty('--hold', HOLD_TO_SEND + 'ms');
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    hold.sent = false; hold.el = b;
    if (!prefs.voice.enabled || !prefs.voice.ready) return;
    b.classList.add('holding');
    hold.timer = setTimeout(() => {
      endHold();
      hold.sent = true;
      send({ t: 'commit' });
      sfx.select();
      b.classList.remove('sent'); void b.offsetWidth; b.classList.add('sent');
    }, HOLD_TO_SEND);
  });
  b.addEventListener('pointerup', (e) => {
    if (e.button !== 0) return;
    const sent = hold.sent;
    endHold();
    hold.sent = false;
    if (!sent) { toggleVoice(); sfx.tick(); }
  });
  b.addEventListener('pointerleave', () => { endHold(); hold.sent = true; });
  b.addEventListener('pointercancel', () => { endHold(); hold.sent = true; });
  // the pointer handlers act on mouse and touch; a click with no pointer is the keyboard
  b.addEventListener('click', (e) => { if (e.detail === 0) { toggleVoice(); sfx.tick(); } });
}

/** Where the cursor is, in page pixels, or null when it is off the page. */
const cursor = { at: null };
function overTools(p) {
  if (tools.hidden) return false;
  const r = tools.getBoundingClientRect();
  // the gaps between the buttons and a little margin count too
  return p.x >= r.left - 6 && p.x <= r.right + 6 && p.y >= r.top - 6 && p.y <= r.bottom + 6;
}
function stepTools() {
  // shown while the cursor is on the pet or on the buttons, and a moment after it leaves; decided
  // from where the cursor is now, not from the last move event, which may be stale
  const p = cursor.at;
  const l = at();
  const airborne = l?.mode === 'air' || l?.mode === 'drag';
  if (p && !airborne && (body?.hit(p) || overTools(p))) toolsUntil = T + TOOLS_LINGER;
  const wasHidden = tools.hidden;
  tools.hidden = !(T < toolsUntil && l && !l.pressing && !l.busy && !airborne && menu.hidden && toolIds !== '');
  if (tools.hidden) {
    endHold();
    toolPos.ready = false;
  } else if (wasHidden) {
    toolPos.ready = false;
  }
  tools.querySelector('[data-action="voice"]')?.classList.toggle('live', listen.phase === 'hearing');
}

/* ---------- pointer ---------- */
let pointerSeen = false;
const lastPointer = { x: 0, y: 0 };
/** Whether the page is on screen and drawing; the mouse is not taken while it is not. */
const FRAME_STALL_MS = 1000;
let lastFrameAt = performance.now();
const rendering = () => document.visibilityState === 'visible' && performance.now() - lastFrameAt < FRAME_STALL_MS;
/** How often the wish for the mouse is renewed; the window process's lease is longer. */
const MOUSE_RENEW_MS = 500;
let interactive = null, renewedAt = -Infinity;
/**
 * `by`: which check decided, 'move' (the page's pointermove) or 'poll' (the window's cursor report).
 * `on` is a wish renewed as a lease; see host/mouse-lease.cjs.
 */
function setInteractive(on, by) {
  if (!host) return;
  const now = performance.now();
  const changed = interactive !== on;
  if (!changed && !(on && now - renewedAt >= MOUSE_RENEW_MS)) return;
  interactive = on;
  renewedAt = now;
  host.setInteractive(on);
  if (changed) logPointer('flip', by);
}

/**
 * Pointer diagnostics, one console line `[pointer] {json}` that reaches the run log: each time the
 * window switches between taking the mouse and passing it through, with what both checks last saw
 * (position, hit on the body or the UI, how long ago, and the pointerType of the move), and each
 * time the pointerType of the moves changes.
 */
const diag = { move: null, poll: null, type: '', types: new Set(), skipped: 0, lastAt: -Infinity, timer: 0, held: null };
/**
 * Fewest milliseconds between two lines; the lines in between are counted into the next one, and
 * the last of them is written once the gap has passed. A flickering pointer flips the window at
 * the cursor report rate (10 a second) or faster; one line a second still names the check that
 * flipped it, and an hour of flicker stays under 3600 lines.
 */
const POINTER_LOG_EVERY_MS = 1000;
function logPointer(event, by) {
  const now = performance.now(), wait = POINTER_LOG_EVERY_MS - (now - diag.lastAt);
  diag.held = { event, by };
  if (wait <= 0) { writePointer(now); return; }
  diag.skipped++;
  diag.timer ||= setTimeout(() => { diag.skipped--; writePointer(performance.now()); }, wait);
}
/** What a check last saw, with how many milliseconds ago in place of when. */
function seen(s, now) {
  if (!s) return null;
  const { at, ...rest } = s;
  return { ...rest, ageMs: Math.round(now - at) };
}
function writePointer(now) {
  clearTimeout(diag.timer);
  diag.timer = 0;
  const c = at()?.side ?? { x: 0, y: 0 };
  console.log('[pointer] ' + JSON.stringify({
    ...diag.held, interactive, pressing: !!at()?.pressing,
    move: seen(diag.move, now), poll: seen(diag.poll, now),
    pet: { x: Math.round(c.x), y: Math.round(c.y) },
    types: [...diag.types], skipped: diag.skipped,
  }));
  diag.lastAt = now;
  diag.skipped = 0;
  diag.types.clear();
}

const UI_SELECTOR = '.bubble:not(.status):not(.reaction):not(.fading):not([hidden]), .menu:not([hidden]), .tools:not([hidden])';
const overUi = (e) => e.target.closest && e.target.closest(UI_SELECTOR);
document.addEventListener('pointermove', (e) => {
  pointerSeen = true;
  lastPointer.x = e.clientX; lastPointer.y = e.clientY;
  const p = { x: e.clientX, y: e.clientY };
  cursor.at = p;
  // a move carries the buttons that are really down: a press whose release was missed ends here
  if (pressing && e.buttons === 0) pressing = false;
  // while the window moves to another display, moves may come in either display's coordinates; the drag shifts over once it has moved
  if (!shifting) body?.pointer('move', { ...p, t: e.timeStamp });
  const hit = !!body?.hit(p), ui = !!overUi(e);
  diag.move = { at: performance.now(), type: e.pointerType, x: Math.round(p.x), y: Math.round(p.y), hit, ui };
  diag.types.add(e.pointerType);
  if (e.pointerType !== diag.type) {
    const first = !diag.type;
    diag.type = e.pointerType;
    if (!first) logPointer('type', 'move');
  }
  setInteractive(rendering() && (pressing || hit || ui), 'move');
  followDrag(p);
});
/**
 * The pet window also reports where the cursor is on its own, a few times a second: a click-through
 * window may miss the move that takes the cursor off the pet (onto the taskbar, another screen),
 * and the hover buttons would then stay.
 */
let lastPollCursorKey = null;
host?.onCursor?.((p) => {
  cursor.at = p;
  const key = p ? `${p.x},${p.y}` : 'null';
  if (key !== lastPollCursorKey) {
    lastPollCursorKey = key;
    body?.setCursor?.(p);
  }
  if (!p) {
    diag.poll = { at: performance.now(), off: true };
    if (!pressing) setInteractive(false, 'poll');
    return;
  }
  const hasUi = !bubble.hidden || !menu.hidden || !tools.hidden || lines.length > 0;
  const el = hasUi ? document.elementFromPoint(p.x, p.y) : null;
  const hit = !!body?.hit(p), ui = !!el?.closest?.(UI_SELECTOR);
  diag.poll = { at: performance.now(), x: p.x, y: p.y, hit, ui };
  setInteractive(rendering() && (pressing || hit || ui), 'poll');
});
/** A press that began on the body and has not been let go of: the window keeps the mouse meanwhile. */
let pressing = false;
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  closeMenu();
  const p = { x: e.clientX, y: e.clientY, t: e.timeStamp };
  body?.pointer('down', p);
  if (body?.hit(p)) { pressing = true; stage.setPointerCapture(e.pointerId); e.preventDefault(); }
});
const up = (e) => { pressing = false; body?.pointer('up', { x: e?.clientX ?? lastPointer.x, y: e?.clientY ?? lastPointer.y, t: e?.timeStamp ?? performance.now() }); stage.style.cursor = ''; };
/**
 * Most milliseconds a drop on another display waits for the page to take the window's new size
 * (within a pixel: fractional scales round it). The size normally arrives a frame or two after
 * the move; the cap ends the wait when the window settled at some other size, and the pet then
 * drops inside whatever size the page has.
 */
const RESIZE_WAIT_MS = 1000;
/** Waits until the page has the window size `to` gives, or RESIZE_WAIT_MS has passed, then lays the stage out again. */
async function settleSize(to) {
  const t0 = performance.now();
  while ((Math.abs(innerWidth - to.w) > 1 || Math.abs(innerHeight - to.h) > 1) && performance.now() - t0 < RESIZE_WAIT_MS) {
    await new Promise((r) => requestAnimationFrame(r));
  }
  body?.set({ bounds: bounds() });
}
const outside = (p) => p.x < 0 || p.y < 0 || p.x >= innerWidth || p.y >= innerHeight;
/** A move of the window onto the display under the cursor, while one is under way. */
let following = null;
/** True only while actively shifting coordinates after the window confirmed a move to another display. */
let shifting = false;
/** Cooldown after followCursor() reports we are still on the same display (prevents single-display edge flicks from stalling throws!). */
let followSameDisplayUntil = 0;
/**
 * A drag carried past the window's edge: over another display the window moves there at once, so
 * the held pet stays in sight instead of being cut off at the edge until it is let go of.
 */
function followDrag(p) {
  const now = performance.now();
  if (following || now < followSameDisplayUntil || at()?.mode !== 'drag' || !host?.followCursor || !outside(p)) return;
  following = (async () => {
    const to = await host.followCursor().catch(() => null);
    if (!to) {
      followSameDisplayUntil = performance.now() + 1200;
      return;
    }
    shifting = true;
    try {
      body?.shift(to.dx, to.dy);
      await settleSize(to);
    } finally {
      shifting = false;
    }
  })().finally(() => { following = null; });
}
stage.addEventListener('pointerup', async (e) => {
  const upPoint = { clientX: e.clientX, clientY: e.clientY, timeStamp: e.timeStamp };
  // Never hide or swallow a fast throw if we recently confirmed there is no other display under the edge
  if (following) {
    await following;
    up(upPoint);
    return;
  }
  if (
    performance.now() < followSameDisplayUntil
    || !outside({ x: e.clientX, y: e.clientY })
    || at()?.mode !== 'drag'
    || !host?.followCursor
  ) {
    up(upPoint);
    return;
  }
  // Check whether cursor actually moved onto another display; if still on same display (e.g. flicked past menu bar), throw normally!
  const to = await host.followCursor().catch(() => null);
  if (!to) {
    followSameDisplayUntil = performance.now() + 1200;
    up(upPoint);
    return;
  }
  pressing = false;
  stage.style.cursor = '';
  // Cross-display transfer: wait cleanly for new display size without flashing visibility:hidden on single-display throws
  try {
    await settleSize(to);
    body?.drop({ x: to.x, y: to.y });
  } catch {
    up(upPoint);
  }
});
stage.addEventListener('pointercancel', up);
document.addEventListener('pointerleave', () => { cursor.at = null; body?.pointer('leave', {}); });
stage.addEventListener('dblclick', (e) => { if (prefs.doubleClickChat && body?.hit({ x: e.clientX, y: e.clientY })) openInput(); });
document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (body?.hit({ x: e.clientX, y: e.clientY })) openMenu(e.clientX, e.clientY);
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.menu')) closeMenu(); }, { capture: true });
// clicks off the figure pass through the window to what is underneath; the window losing focus is how they show here
window.addEventListener('blur', () => { closeMenu(); host?.setTyping?.(false); });
document.addEventListener('focusin', (e) => {
  if (e.target.matches?.('input, textarea')) {
    host?.setTyping?.(true);
    host?.focus?.();
  }
});
document.addEventListener('compositionstart', () => host?.setTyping?.(true));
document.addEventListener('focusout', (e) => {
  if (e.target.matches?.('input, textarea')) {
    setTimeout(() => {
      if (!document.activeElement?.matches?.('input, textarea')) host?.setTyping?.(false);
    }, 0);
  }
});
document.addEventListener('keydown', (e) => {
  // Escape and number keys belong to the input method while choosing a candidate.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    closeMenu();
    host?.abortPlayful?.();
    body?.set({ cancelPlayful: true });
    if (item && item.kind === 'ask') dismissAsk();
    else if (item && item.kind === 'input') closeBubble();
    return;
  }
  const typing = e.target.closest && e.target.closest('input, textarea');
  // the digit row or the number pad, whether or not Num Lock is on
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code) || /^([1-9])$/.exec(e.key);
  if (item && item.kind === 'ask' && item.optsShown && !item.answered && !typing && digit && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    const b = bubble.querySelectorAll('.b-opt')[+digit[1] - 1];
    if (b) b.click();
  }
});

/* ---------- layout ---------- */
/**
 * Bubbles up to TAIL_CENTER wide (empty, or a word or two) point their tail from their middle; wider ones
 * move it over to Coo by TAIL_FOLLOW wide (#139). Between the two it slides, so a bubble growing as the line
 * types out carries its tail along with it.
 */
const TAIL_CENTER = 70, TAIL_FOLLOW = 130;
/** Where the tail's tip sits along a bubble `bw` wide whose left edge is `x` left of Coo. */
function tailAt(bw, x) {
  const k = clamp((bw - TAIL_CENTER) / (TAIL_FOLLOW - TAIL_CENTER), 0, 1);
  return bw / 2 + (clamp(x, 22, bw - 22) - bw / 2) * k;
}
/** Coo's bubble above its head, flipping beside the figure when top clearance is tight or climbing a screen edge. */
function place(el, a, extraUp) {
  const bw = el.offsetWidth, bh = el.offsetHeight;
  const l = at();
  const rawTop = a.y - bh - extraUp;
  const preferSide = a.prefer === 'left' || a.prefer === 'right';
  if ((rawTop < 12 || preferSide) && l?.box) {
    let placeRight = preferSide ? a.prefer === 'right' : a.x < innerWidth * 0.5;
    const rightSpace = innerWidth - (l.box.x + l.box.w + 14) - 10;
    const leftSpace = (l.box.x - 14) - 10;
    if (placeRight && rightSpace < bw && leftSpace >= bw) placeRight = false;
    else if (!placeRight && leftSpace < bw && rightSpace >= bw) placeRight = true;
    const sideLeft = placeRight ? l.box.x + l.box.w + 14 : l.box.x - bw - 14;
    const left = clamp(sideLeft, 10, Math.max(10, innerWidth - bw - 10));
    const headAnchorY = a.y + Math.min(48, (l.box.h || 120) * 0.2);
    const top = clamp(headAnchorY - bh * 0.42, 12, Math.max(12, innerHeight - bh - 12));
    el.classList.add('side-bubble');
    el.classList.toggle('side-right', placeRight);
    el.classList.toggle('side-left', !placeRight);
    el.style.left = f(left) + 'px';
    el.style.top = f(top) + 'px';
    el.style.setProperty('--side-tail', f(clamp(headAnchorY - top, 18, Math.max(18, bh - 18))) + 'px');
    el.style.setProperty('--tail', f(tailAt(bw, a.x - left)) + 'px');
    return { left, top, bw, bh };
  }
  el.classList.remove('side-bubble', 'side-left', 'side-right');
  const left = clamp(a.x - bw / 2, 10, Math.max(10, innerWidth - bw - 10));
  const top = Math.max(12, rawTop);
  el.style.left = f(left) + 'px';
  el.style.top = f(top) + 'px';
  el.style.setProperty('--tail', f(tailAt(bw, a.x - left)) + 'px');
  return { left, top, bw, bh };
}
function placeTalk(it, a) {
  const bw = bubble.offsetWidth, bh = bubble.offsetHeight;
  const mode = at()?.mode;
  if (mode === 'drag' || (FLYING.has(mode) && !talk.motion)) it.carried = true;
  if (it.carried) { it.pinX = a.x; it.pinY = a.y; if (!FLYING.has(mode)) it.carried = false; }
  const rawTop = it.pinY - bh - 10 * prefs.bubbleSize;
  const l = at();
  if (rawTop < 12 && l?.box) {
    const placeRight = it.pinX < innerWidth * 0.5;
    const left = clamp(placeRight ? l.box.x + l.box.w + 14 : l.box.x - bw - 14, 10, Math.max(10, innerWidth - bw - 10));
    const headAnchorY = it.pinY + Math.min(48, (l.box.h || 120) * 0.2);
    const top = clamp(headAnchorY - bh * 0.42, 12, Math.max(12, innerHeight - bh - 12));
    bubble.classList.add('side-bubble');
    bubble.classList.toggle('side-right', placeRight);
    bubble.classList.toggle('side-left', !placeRight);
    bubble.style.left = f(left) + 'px';
    bubble.style.top = f(top) + 'px';
    bubble.style.setProperty('--side-tail', f(clamp(headAnchorY - top, 18, Math.max(18, bh - 18))) + 'px');
    bubble.style.setProperty('--tail', f(tailAt(bw, a.x - left)) + 'px');
    return { left, top, bw, bh };
  }
  bubble.classList.remove('side-bubble', 'side-left', 'side-right');
  const left = clamp(it.pinX - bw / 2, 10, Math.max(10, innerWidth - bw - 10));
  const top = Math.max(12, rawTop);
  bubble.style.left = f(left) + 'px';
  bubble.style.top = f(top) + 'px';
  bubble.style.setProperty('--tail', f(tailAt(bw, a.x - left)) + 'px');
  return { left, top, bw, bh };
}

/** Smoothly damped hover-button position so posture changes glide instead of snapping. */
const toolPos = { x: 0, y: 0, ready: false };

/** Beside or above the body, adapting to pose geometry and never overlapping an active speech/status bubble. */
function placeTools(l, dt = 0, avoidBox = null) {
  const c = l.side;
  const isRow = c.layout === 'row';
  tools.classList.toggle('row', isRow);
  const w = tools.offsetWidth, h = tools.offsetHeight;
  let targetLeft, targetTop;
  if (isRow) {
    // Lying/sleeping posture: place buttons in a compact horizontal row clear of the Dock and clear of head bubble
    targetLeft = clamp(c.x - w / 2, 8, Math.max(8, innerWidth - w - 8));
    targetTop = clamp(c.y - h - 6, 8, Math.max(8, innerHeight - h - 8));
  } else {
    const reach = Math.max(c.reach, (l.box?.w ?? 0) * 0.46) + 10;
    const rightX = c.x + reach;
    const leftX = c.x - reach - w;
    const rightFits = rightX + w <= innerWidth - 8;
    const leftFits = leftX >= 8;
    let rawLeft;
    if (c.prefer === 'left') rawLeft = leftFits ? leftX : rightX;
    else rawLeft = rightFits ? rightX : leftX;
    targetLeft = clamp(rawLeft, 8, Math.max(8, innerWidth - w - 8));
    targetTop = clamp(c.y - h / 2, 8, Math.max(8, innerHeight - h - 8));
  }
  // Collision guard: never overlap the active speech / thinking / input bubble
  if (avoidBox) {
    const pad = 10;
    const overlapX = targetLeft < avoidBox.left + avoidBox.bw + pad && targetLeft + w + pad > avoidBox.left;
    const overlapY = targetTop < avoidBox.top + avoidBox.bh + pad && targetTop + h + pad > avoidBox.top;
    if (overlapX && overlapY) {
      const rightAlt = avoidBox.left + avoidBox.bw + pad;
      const leftAlt = avoidBox.left - w - pad;
      if (rightAlt + w <= innerWidth - 8) targetLeft = rightAlt;
      else if (leftAlt >= 8) targetLeft = leftAlt;
      else targetTop = clamp(avoidBox.top - h - pad, 8, Math.max(8, innerHeight - h - 8));
    }
  }
  if (!toolPos.ready || dt <= 0) {
    toolPos.x = targetLeft;
    toolPos.y = targetTop;
    toolPos.ready = true;
  } else {
    const k = Math.min(1, 1 - Math.exp(-16 * dt));
    toolPos.x += (targetLeft - toolPos.x) * k;
    toolPos.y += (targetTop - toolPos.y) * k;
  }
  tools.style.left = f(toolPos.x) + 'px';
  tools.style.top = f(toolPos.y) + 'px';
}
function layout(dt = 0) {
  const l = at();
  if (!l) return;
  stage.style.cursor = l.cursor;
  const a = l.bubble;
  let sayBox = null;
  // choice cards keep their bubble where it was; its tail follows Coo along the bottom edge
  if (!bubble.hidden && item?.kind === 'dialog' && item.pinX !== undefined) sayBox = placeTalk(item, a);
  else if (!bubble.hidden) sayBox = place(bubble, a, 10 * prefs.bubbleSize);
  if (!tools.hidden) placeTools(l, dt, sayBox);
  placeLines(a, sayBox, dt);
}

/** From Coo's head to the newest line's bottom edge, and between lines, in pixels at bubble size 1. */
const LINES_UP = 46, LINES_GAP = 8;
/**
 * The person's lines above Coo: newest at the bottom, older ones above it, centred over Coo's own bubble (`box`)
 * while it is up and over Coo's head otherwise. Each line eases to its place over `dt`, so a new line pushes the
 * others up and a closed one is closed over; a fading line stays where it was.
 */
function placeLines(a, box, dt) {
  if (!lines.length) return;
  const W = innerWidth, size = prefs.bubbleSize, gap = LINES_GAP * size;
  const cx = box ? box.left + box.bw / 2 : a.x;
  let bottom = box ? box.top - gap : a.y - LINES_UP * size;
  const k = dt > 0 ? Math.min(1, dt * 12) : 1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i], el = line.el;
    el.classList.toggle('older', i !== lines.length - 1);
    if (line.fadeAt === null || line.ox === null) {
      const bw = el.offsetWidth, bh = el.offsetHeight;
      const left = clamp(cx - bw / 2, 10, Math.max(10, W - bw - 10));
      const top = Math.max(8, bottom - bh);
      if (line.ox === null) { line.ox = left - a.x; line.oy = top - a.y; }
      else { line.ox += (left - a.x - line.ox) * k; line.oy += (top - a.y - line.oy) * k; }
      bottom = top - gap;
    }
    el.style.left = f(a.x + line.ox) + 'px';
    el.style.top = f(a.y + line.oy) + 'px';
  }
}

/* ---------- backdrop: a light gray halo when the body melts into what is behind it ---------- */
/** Seconds between looks at the screen around the body. */
const BACKDROP_EVERY = .8;
/** OKLab distance under which a backdrop pixel counts as the body's color. */
const SAME_COLOR = .15;
/** Share of such pixels around the body that turns the halo on (most of them), and the share it turns off below. */
const HALO_ON = .6, HALO_OFF = .45;
/** The halo's opacity when fully on. */
const HALO_STRENGTH = .5;
// a window host too old to sample the screen keeps the halo on; a browser tab draws its own wall
const backdrop = { on: !!host && !host.sampleBackdrop, fixed: !!host && !host.sampleBackdrop, k: 0, busy: false, next: 0 };

const lin = (c) => (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
function oklab(r, g, b) {
  r = lin(r / 255); g = lin(g / 255); b = lin(b / 255);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
}
/** The body's color as [r, g, b], from `--skin-ink` (#rgb or #rrggbb). */
function inkRgb() {
  let h = getComputedStyle(document.documentElement).getPropertyValue('--skin-ink').trim().replace('#', '');
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return /^[0-9a-f]{6}$/i.test(h) ? [n >> 16, (n >> 8) & 255, n & 255] : null;
}
const inflate = (r, d) => ({ x: r.x - d, y: r.y - d, width: r.width + 2 * d, height: r.height + 2 * d });
const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
/** A bubble's rect with its shadow (0 8px 22px) and its tail below it, none of which is the screen behind. */
const shadowed = (r) => ({ x: r.x - 14, y: r.y - 14, width: r.width + 28, height: r.height + 14 + 36 });
/** Modes in which the body flies or is carried: a screen copy taken now would be of where it was a moment ago. */
const FLYING = new Set(['air', 'drag', 'land']);

/** Samples a ring around the body (past the halo's reach, minus the page's own bubbles) and flips the halo. */
async function probeBackdrop() {
  const l = at(), ink = inkRgb(), b = l?.box;
  if (!ink || !b || FLYING.has(l.mode)) return;
  const S = bounds().S;
  // the ring starts past the halo, so a wide one (prefs.glow) is not taken for the screen behind
  const near = inflate({ x: b.x, y: b.y, width: b.w, height: b.h }, Math.max(4 + 34 * S, 4 + 2 * prefs.glow)), far = inflate(near, 8 + 40 * S);
  const x = Math.max(0, far.x), y = Math.max(0, far.y);
  const rect = { x, y, width: Math.min(innerWidth, far.x + far.width) - x, height: Math.min(innerHeight, far.y + far.height) - y };
  const covers = [bubble, menu, tools, ...lines.map((l) => l.el)].filter((el) => !el.hidden).map((el) => shadowed(rectOf(el)));
  const px = await host.sampleBackdrop(rect, [near, ...covers]);
  // this platform cannot read the screen cheaply: the halo just stays
  if (px === null) { backdrop.on = true; backdrop.fixed = true; return; }
  const n = px.length / 3;
  if (n < 24) return;
  const [L, A, B] = oklab(...ink);
  let same = 0;
  for (let i = 0; i < px.length; i += 3) {
    const [l, a, b] = oklab(px[i], px[i + 1], px[i + 2]);
    if (Math.hypot(l - L, a - A, b - B) < SAME_COLOR) same++;
  }
  const share = same / n;
  // while the page's own bubbles cover part of the ring the halo may come on, but does not go off
  if (backdrop.on && covers.length) return;
  backdrop.on = backdrop.on ? share >= HALO_OFF : share > HALO_ON;
}
function stepBackdrop(dt) {
  const isUniversalAvatar = !!(shownPack?.model && /\.(model3\.json|vrm)$/i.test(shownPack.model));
  if (isUniversalAvatar) {
    backdrop.k = 0;
    body?.setHalo(0, 0);
    return;
  }
  const now = performance.now() / 1000;
  if (host?.sampleBackdrop && prefs.glow > 0 && !backdrop.fixed && !backdrop.busy && now >= backdrop.next && document.visibilityState === 'visible') {
    backdrop.busy = true;
    probeBackdrop().catch(() => {}).finally(() => { backdrop.busy = false; backdrop.next = performance.now() / 1000 + BACKDROP_EVERY; });
  }
  const k = backdrop.k + ((backdrop.on ? 1 : 0) - backdrop.k) * Math.min(1, dt * 6);
  backdrop.k = k < .005 ? 0 : k;
  // the body is in its own frame: it takes the halo as a CSS filter
  body?.setHalo(backdrop.k * HALO_STRENGTH, prefs.glow);
}

/* ---------- loop ---------- */
/**
 * Frames per second: `prefs.frameRate` while the body moves (its layout's `moving`) and always while `lockFrameRate` is on,
 * RESTING_FPS otherwise; a frame rate of 0, or one above the display's, draws on every display refresh. Each frame
 * redraws the whole figure, so the window's CPU and GPU time grows with this rate.
 */
const RESTING_FPS = 18;
const ACTION_FPS = 30;
const SPEAKING_YIELD_FPS = 12;
const STATIC_POSE_FPS = 10;
const DEEP_IDLE_FPS = 8;
let lastInteractionAt = performance.now();
addEventListener('pointerdown', () => { lastInteractionAt = performance.now(); }, { capture: true, passive: true });
addEventListener('keydown', () => { lastInteractionAt = performance.now(); }, { capture: true, passive: true });
/** When the next frame is due (a rAF timestamp), and the gap between frames at the current rate. */
let last = performance.now(), dueAt = 0, gap = 0;
/** The last error the frame loop logged, so one that keeps recurring is reported once, not per frame. */
let frameErr = null;
/**
 * Frames whose timestamp was not past the one before (a zero or negative dt), and when that was last logged (ms):
 * one such frame used to leave the whale without hair, tail and skirt until restart (#87), and where these
 * timestamps come from is not known yet. Logged at most once a minute, with the count so far. The first frame is
 * left out: `last` starts at the page's clock, which may be ahead of the first frame's timestamp.
 */
let stalls = 0, stallLoggedAt = -Infinity, framed = false;
function frame(now) {
  // Pause rendering completely when the pet window is hidden from tray/menu (re-armed by host.onShown).
  if (host && !windowShown && !overlayOn) {
    loopPaused = true;
    return;
  }
  // frames stop coming while the window is hidden or occluded, which `rendering()` reads
  lastFrameAt = performance.now();
  // a display refresh up to a quarter gap early counts as on time, so the rate averages out over refresh rates it does not divide
  if (now < dueAt - gap / 4) { requestAnimationFrame(frame); return; }
  if (framed && now <= last) {
    stalls++;
    if (performance.now() - stallLoggedAt > 60_000) {
      stallLoggedAt = performance.now();
      console.warn(`[pet] 帧时间戳没有前进(累计 ${stalls} 次):now=${now} 上一帧=${last} 页面=${document.visibilityState} 焦点=${document.hasFocus()} 模式=${at()?.mode ?? '-'}`);
    }
  }
  framed = true;
  const dt = Math.min(.05, (now - last) / 1000); last = now;
  if (!item && isE12ClockPlaying()) pollE12Clock(false, false);
  const liveVoiceBusy = isLiveVoiceBusy();
  if (liveVoiceBusy && !lastLiveVoiceBusy) sfx.stopVoice(0.03);
  lastLiveVoiceBusy = liveVoiceBusy;
  const ttsActiveNow = !prefs.lockFrameRate && (isE12ClockPlaying() || (!!item && item.kind === 'say' && !item.sync?.off));
  try {
    T += dt;
    stepActs();
    stepDialog(dt);
    stepTalkRead();
    stepTalkMotion();
    stepLines();
    stepStatus();
    setBody({ dialogOpen: !!item || !!listen.phase, ttsActive: ttsActiveNow });
    body?.tick(dt);
    guest?.tick(dt);
    stepBackdrop(dt);
    stepTools();
    layout(dt);
    // the frame's own time, so the layer shows frames as far apart as they were drawn
    if (overlayOn) host.overlayFrame(overlayRect(), performance.timeOrigin + now);
  } catch (err) {
    // a throwing step must not take the loop with it: the next frame is only asked for below, and
    // without it the pet freezes for good (a broken figure throws again on every frame it draws)
    const msg = err?.message ?? String(err);
    if (msg !== frameErr) { frameErr = msg; console.error(err); }
  }
  const curLayout = at();
  const moving = !!curLayout?.moving;
  const activeAction = !!curLayout?.activeAction;
  const staticPose = !!curLayout?.staticPose;
  if (moving || activeAction || item || listen.phase) lastInteractionAt = performance.now();
  const full = prefs.lockFrameRate || moving;
  // Tiered FPS ladder & MLX TTS GPU yield:
  // moving -> prefs.frameRate (60); active one-shot action -> ACTION_FPS (30); MLX TTS -> SPEAKING_YIELD_FPS (12); static poses -> STATIC_POSE_FPS (10); deepIdle (>8s) -> DEEP_IDLE_FPS (8); standing idle -> RESTING_FPS (18).
  const ttsActive = !moving && ttsActiveNow;
  const deepIdle = !moving && !activeAction && !item && !listen.phase && (performance.now() - lastInteractionAt > 8000);
  let targetFps = RESTING_FPS;
  if (ttsActive) targetFps = SPEAKING_YIELD_FPS;
  else if (activeAction) targetFps = ACTION_FPS;
  else if (deepIdle) targetFps = DEEP_IDLE_FPS;
  else if (staticPose) targetFps = STATIC_POSE_FPS;
  // a moving rate of 0 draws on every display refresh
  gap = full
    ? (prefs.frameRate > 0 ? 1000 / prefs.frameRate : 0)
    : (1000 / targetFps);
  // a frame more than a gap late starts the count again instead of drawing the missed ones back to back
  dueAt = now - dueAt > gap ? now + gap : dueAt + gap;
  // moving frames wait on display refreshes: a timer can wake late, which a body at rest hides and a moving one shows as stutter
  if (full) requestAnimationFrame(frame);
  else setTimeout(() => requestAnimationFrame(frame), Math.max(0, dueAt - gap / 4 - performance.now()));
}
addEventListener('pagehide', reportPosition);
requestAnimationFrame(frame);
