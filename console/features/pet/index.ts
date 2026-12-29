/**
 * 「习惯」: the everyday settings of the desktop pet, in sections: 通用 (language, what 曦 calls you, 曦's
 * name), 行为与互动 (including 自我成长 and browser permissions), 显示, 电脑操作 (features/cua) and 其他 (the OBS
 * overlay, the Chat page's context ring). Every row names its
 * setting in the label column, except one that only refines the row above it. In each row the setting
 * comes first and what it means under it. An on/off setting is a switch; picks among several
 * are checkboxes. Most are written to the desktop-pet World's config group through `/api/config` (only the keys shown here are sent). The pet's own menu
 * changes some of the same values, so they are read again every few seconds. The hover buttons are picked from the pet menu's own actions, drawn with the
 * pet page's icons.
 *
 * The first row is the app language (`language` in the `companion` group), listed by the names the
 * Core gives (`/api/config/options/coopanion.language`). A change applies at once: the Core tells the
 * app, which reloads this window in the new language.
 *
 * 「曦 的名字」 is `displayName` in Core's config, the name the rail shows and renames.
 *
 * 「回应模式」 (`touch.wakeOn`) and 「自主配置权限」 (`selfAdjust`) are read from the pet panel's state,
 * which gives values written by earlier versions as they now read. Their 「自定义…」 opens a popup whose
 * picks (a list, a map) `/api/config` cannot write; they are saved through the pet panel's
 * `setWakeKinds` and `setSelfAdjustCustom`, which set the mode to `custom` in the same write.
 *
 * 「打字键」 (`typeKey`) is read from the same state and saved through the pet panel's `setTypeKey`; its
 * keys are set as the talk key's on the 语音输入 page (key-capture.ts), and how they are pressed is
 * picked beside them. The state names the keys in the app language and says why they cannot be read.
 */
import { ICONS } from 'cortico-world-desktop-pet/web/ui.js';
import { captureKey, PRESSES, splitTaps, withTaps } from 'cortico-world-desktop-pet/webui/key-capture.ts';
import { get, invokePanel, setConfig } from '../../base/api.ts';
import type { Page, PageContext } from '../../base/page.ts';
import { intro } from '../intro.ts';
import { CUA_GROUP, cuaSection } from '../cua/index.ts';
import { announceName } from '../bot-name.ts';
import { scaleSlider } from './scale-slider.ts';
import { S } from './strings.ts';

const GROUP = 'world:desktop-pet';
const STATS_GROUP = 'companion';
/** Whether the Chat page shows its context ring (features/chat/context.ts), in the `companion` group; off by default. */
const RING_KEY = 'companion.contextRing';
/** The app language: a key of the `companion` group, its choices from the Core. */
const LANGUAGE_KEY = 'language';
const LANGUAGE_OPTIONS = '/api/config/options/coopanion.language';
/** The bot's name: a key of Core's own group; cleared, it is Coopanion's default (DISPLAY_NAME in core/seed.ts). */
const NAME_GROUP = 'core';
const NAME_KEY = 'displayName';
const DEFAULT_NAME = '曦';
/** The pet panel's page: its `state` gives the default name for the person in the app language and the two rows below. */
const PET_PAGE = 'world:desktop-pet';
const K = 'worlds.desktop-pet';
const KEYS = {
  user: `${K}.user`,
  roam: `${K}.roam`,
  scale: `${K}.window.scale`,
  bubbleSize: `${K}.window.bubbleSize`,
  fontSize: `${K}.window.fontSize`,
  bubbleSpeed: `${K}.window.bubbleSpeed`,
  glow: `${K}.window.glow`,
  lockFps: `${K}.window.lockFrameRate`,
  frameRate: `${K}.window.frameRate`,
  hideFullscreen: `${K}.window.hideWhenFullscreen`,
  overlay: `${K}.window.exportOverlay`,
  remember: `${K}.rememberPosition`,
  hover: `${K}.hoverButtons`,
  dblclick: `${K}.doubleClickChat`,
  statusBubble: `${K}.statusBubble`,
  saidBubbles: `${K}.saidBubbles`,
  wakeOn: `${K}.touch.wakeOn`,
  selfAdjust: `${K}.selfAdjust`,
  browserActions: 'permissions.browser.actions',
  browserImageGeneration: 'permissions.browser.imageGeneration',
  browserImageSaving: 'permissions.browser.imageSaving',
  browserMediaUpload: 'permissions.browser.mediaUpload',
  browserMediaDownload: 'permissions.browser.mediaDownload',
  growth: 'companion.growth.enabled',
  growthDays: 'companion.growth.everyDays',
} as const;

/** `touch.wakeOn` in the row's order, and the touches 「自定义…」 picks from (the World's TOUCH_KINDS). */
const WAKE_MODES = ['none', 'poke', 'all', 'custom'] as const;
const TOUCH_KINDS = ['poke', 'pet', 'pinch', 'throw', 'drop', 'shake'] as const;
/** `selfAdjust` in the row's order, and `pet_set`'s items in the World's order (SELF_KEYS), the first four direct by default. */
const SELF_MODES = ['off', 'default', 'any', 'custom'] as const;
const SELF_KEYS = ['figure', 'scheme', 'roam', 'snoreSeconds', 'sound', 'scale', 'bubbleSize', 'fontSize', 'theme', 'hoverButtons', 'user'] as const;
const SELF_DEFAULT: readonly string[] = ['figure', 'scheme', 'roam', 'snoreSeconds'];

/** What the pet panel's state says of the two rows and of the typing key. */
interface HabitState {
  wake?: { wakeOn: string; wakeKinds: string[] };
  selfAdjust?: { mode: string; custom: Record<string, boolean> };
  typeKey?: TypeKeyState;
}
type Habits = Required<Pick<HabitState, 'wake' | 'selfAdjust'>>;
interface TypeKeyState { enabled: boolean; hotkey: string; keyLabel: string; problem: string | null }

/** The pet's actions in the menu's order (the World's PET_ACTIONS), with the icon each shows. */
const ACTIONS: ReadonlyArray<[id: string, icon: string]> = [
  ['chat', 'chat'], ['voice', 'mic'], ['roam', 'roam_calm'], ['theme', 'moon'], ['sound', 'sound'], ['hide', 'eyeOff'],
];
/** Most hover buttons (the World's MAX_HOVER_BUTTONS). */
const MAX_HOVER = 6;

interface ConfigEntry { group: { id: string }; values?: Record<string, unknown> }

/** The size range (as SCALE_MIN, SCALE_MAX in the World's config.ts) and where the slider's short stretch starts; the frame-rate choices, 0 following the display. */
const SCALE_MIN = .5, SCALE_SOFT_MAX = 2, SCALE_MAX = 10;
/** The halo's reach in pixels, as GLOW_MAX and GLOW_DEFAULT in the World's config.ts: 0 turns it off. */
const GLOW_MAX = 16, GLOW_DEFAULT = 7;
/** The range of the bubble and text sizes, as BUBBLE_SIZE_MIN and BUBBLE_SIZE_MAX in the World's config.ts; 1 is the bubbles as they were drawn. */
const BUBBLE_SIZE_MIN = .8, BUBBLE_SIZE_MAX = 1.6;
/** The range of Coo's bubble speed, as BUBBLE_SPEED_MIN and BUBBLE_SPEED_MAX in the World's config.ts; at 1 a bubble types 20 characters a second. */
const BUBBLE_SPEED_MIN = .5, BUBBLE_SPEED_MAX = 2;
const FRAME_RATES = [60, 120, 144, 0];

/** While the size slider moves, at most one save per this many milliseconds. */
const SCALE_SEND_MS = 80;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  const opts = { signal };
  root.classList.add('home');

  /* ---------- habits ---------- */
  const habits = ui.sheet({ title: S.groupGeneral });
  const msg = ui.msgline('');
  // a failure shows at the bottom of its own section
  const behaviorMsg = ui.msgline(''), displayMsg = ui.msgline('');

  const language = ui.select({ onChange: (v) => void save(LANGUAGE_KEY, v, STATS_GROUP) });
  void get<{ options?: Array<{ value: string; label: string }> }>(LANGUAGE_OPTIONS, opts).then((d) => {
    const current = language.value;
    language.replaceChildren(...(d.options ?? []).map((o) => { const el = ui.h('option', null, o.label); el.value = o.value; return el; }));
    if (current) language.value = current;
  }).catch(() => {});
  const user = ui.input();
  void invokePanel<{ defaultUser?: string }>(PET_PAGE, 'pet', 'state', [], opts).then((s) => { if (s?.defaultUser) user.placeholder = s.defaultUser; }).catch(() => {});
  const botName = ui.input();
  botName.placeholder = DEFAULT_NAME;
  const roam = ui.segmented([
    { value: 'free', label: S.roamFree }, { value: 'calm', label: S.roamCalm }, { value: 'off', label: S.roamOff },
  ], { size: 'sm', onSelect: (v) => void save(KEYS.roam, v, GROUP, behaviorMsg) });
  const minutesBox = (min: number, max: number, key: string, initial: number, unit = S.selfTimeMinutes) => {
    const input = ui.input({ type: 'number' });
    input.min = String(min); input.max = String(max); input.step = '1';
    input.value = input.dataset.saved = String(initial);
    const box = ui.h('div', 'companion-rangebox');
    box.append(input, ui.h('span', 'companion-rangeval', unit));
    input.addEventListener('change', () => {
      const n = Math.round(Number(input.value));
      if (input.value === '' || !Number.isFinite(n) || n < min || n > max) { input.value = input.dataset.saved ?? String(min); return; }
      input.value = String(n);
      if (input.value !== input.dataset.saved) { input.dataset.saved = input.value; void save(key, n, STATS_GROUP, behaviorMsg); }
    }, { signal });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); }, { signal });
    return { input, box };
  };
  const browserActions = ui.checkbox(S.selfTimeActions, { onChange: (on) => void save(KEYS.browserActions, on, STATS_GROUP, behaviorMsg) });
  browserActions.setChecked(false);
  const browserImageGeneration = ui.checkbox(S.selfTimeImageGeneration, { onChange: (on) => void save(KEYS.browserImageGeneration, on, STATS_GROUP, behaviorMsg) });
  browserImageGeneration.setChecked(false);
  const browserImageSaving = ui.checkbox(S.selfTimeImageSaving, { onChange: (on) => void save(KEYS.browserImageSaving, on, STATS_GROUP, behaviorMsg) });
  browserImageSaving.setChecked(false);
  const browserMediaUpload = ui.checkbox(S.selfTimeMediaUpload, { onChange: (on) => void save(KEYS.browserMediaUpload, on, STATS_GROUP, behaviorMsg) });
  browserMediaUpload.setChecked(false);
  const browserMediaDownload = ui.checkbox(S.selfTimeMediaDownload, { onChange: (on) => void save(KEYS.browserMediaDownload, on, STATS_GROUP, behaviorMsg) });
  browserMediaDownload.setChecked(false);
  const growth = ui.checkbox(S.growth, { onChange: (on) => { renderGrowth(); void save(KEYS.growth, on, STATS_GROUP, behaviorMsg); } });
  growth.setChecked(true);
  const growthDays = minutesBox(1, 60, KEYS.growthDays, 7, S.growthDays);
  const scaleText = ui.h('span', 'companion-rangeval');
  const scaleBox = ui.h('div', 'companion-rangebox');
  const scale = scaleSlider(root.ownerDocument, {
    min: SCALE_MIN, soft: SCALE_SOFT_MAX, max: SCALE_MAX, label: S.scale,
    room: () => scaleBox.clientWidth - scaleText.offsetWidth - 12,
    onInput: () => { showScale(); scaleTimer ??= setTimeout(sendScale, SCALE_SEND_MS); },
    onChange: () => { if (scaleTimer) clearTimeout(scaleTimer); sendScale(); },
  });
  scaleBox.append(scale.el, scaleText);
  new ResizeObserver(() => scale.relayout()).observe(scaleBox);
  // 外发光: the same slider in whole pixels, 0 (off) to GLOW_MAX; saved once a drag or a key press ends
  const glowLabel = (v: number) => (v > 0 ? S.glowPx(v) : S.glowOff);
  const glowText = ui.h('span', 'companion-rangeval');
  const glowBox = ui.h('div', 'companion-rangebox');
  const glow = scaleSlider(root.ownerDocument, {
    min: 0, soft: GLOW_MAX, max: GLOW_MAX, step: 1, label: S.glow, format: glowLabel,
    room: () => glowBox.clientWidth - glowText.offsetWidth - 12,
    onInput: () => showGlow(),
    onChange: () => { showGlow(); void save(KEYS.glow, glow.value, GROUP, displayMsg); },
  });
  glowBox.append(glow.el, glowText);
  new ResizeObserver(() => glow.relayout()).observe(glowBox);
  const showGlow = () => { glowText.textContent = glowLabel(glow.value); };
  // 气泡尺寸, 字体尺寸 and 气泡速度: the same slider in steps of 5%, saved once a drag or a key press ends
  const percentSlider = (label: string, key: string, min: number, max: number) => {
    const text = ui.h('span', 'companion-rangeval');
    const box = ui.h('div', 'companion-rangebox');
    const show = () => { text.textContent = `${Math.round(slider.value * 100)}%`; };
    const slider = scaleSlider(root.ownerDocument, {
      min, soft: max, max, step: .05, label,
      room: () => box.clientWidth - text.offsetWidth - 12,
      onInput: () => show(),
      onChange: () => { show(); void save(key, slider.value, GROUP, displayMsg); },
    });
    box.append(slider.el, text);
    new ResizeObserver(() => slider.relayout()).observe(box);
    return { box, slider, show };
  };
  const bubbleSize = percentSlider(S.bubbleSize, KEYS.bubbleSize, BUBBLE_SIZE_MIN, BUBBLE_SIZE_MAX);
  const fontSize = percentSlider(S.fontSize, KEYS.fontSize, BUBBLE_SIZE_MIN, BUBBLE_SIZE_MAX);
  const bubbleSpeed = percentSlider(S.bubbleSpeed, KEYS.bubbleSpeed, BUBBLE_SPEED_MIN, BUBBLE_SPEED_MAX);
  const frameRate = ui.segmented(FRAME_RATES.map((n) => ({ value: String(n), label: n ? String(n) : S.frameUnlimited })),
    { size: 'sm', onSelect: (v) => void save(KEYS.frameRate, Number(v), GROUP, displayMsg) });
  const lockFps = ui.checkbox(S.lockFps, { onChange: (on) => void save(KEYS.lockFps, on, GROUP, displayMsg) });
  const hideFullscreen = ui.checkbox(S.hideFullscreen, { onChange: (on) => void save(KEYS.hideFullscreen, on, GROUP, displayMsg) });
  const remember = ui.checkbox(S.remember, { onChange: (on) => void save(KEYS.remember, on, GROUP, displayMsg) });
  const dblclick = ui.checkbox(S.dblclick, { onChange: (on) => void save(KEYS.dblclick, on, GROUP, behaviorMsg) });
  const statusBubble = ui.checkbox(S.statusBubble, { onChange: (on) => void save(KEYS.statusBubble, on, GROUP, behaviorMsg) });
  const saidBubbles = ui.checkbox(S.saidBubble, { onChange: (on) => void save(KEYS.saidBubbles, on, GROUP, behaviorMsg) });
  // the two rows below follow the pet panel's state; 「自定义…」 is picked by saving its popup
  let habit: Habits = { wake: { wakeOn: 'poke', wakeKinds: ['poke'] }, selfAdjust: { mode: 'default', custom: {} } };
  const wakeHint = ui.h('p', 'home-note');
  const wake = ui.segmented(WAKE_MODES.map((v) => ({ value: v, label: S.wakeModes[v] ?? v })), {
    size: 'sm',
    onSelect: (v) => {
      if (v === 'custom') return;
      habit.wake.wakeOn = v;
      renderHabits();
      void save(KEYS.wakeOn, v, GROUP, behaviorMsg);
    },
  });
  const selfHint = ui.h('p', 'home-note');
  const selfMode = ui.segmented(SELF_MODES.map((v) => ({ value: v, label: S.selfModes[v] ?? v })), {
    size: 'sm',
    onSelect: (v) => {
      if (v === 'custom') return;
      habit.selfAdjust.mode = v;
      renderHabits();
      void save(KEYS.selfAdjust, v, GROUP, behaviorMsg);
    },
  });
  // 「自定义…」 opens its popup each time, picked or not; the row shows it picked once the popup is saved
  wake.el.lastElementChild?.addEventListener('click', () => { renderHabits(); openWakePopup(); }, { signal });
  selfMode.el.lastElementChild?.addEventListener('click', () => { renderHabits(); openSelfPopup(); }, { signal });
  const directOf = (h: Habits) => (h.selfAdjust.mode === 'any' ? [...SELF_KEYS]
    : h.selfAdjust.mode === 'default' ? SELF_KEYS.filter((k) => SELF_DEFAULT.includes(k))
    : SELF_KEYS.filter((k) => h.selfAdjust.custom[k] ?? SELF_DEFAULT.includes(k)));
  function renderHabits(): void {
    const { wakeOn, wakeKinds } = habit.wake;
    wake.setValue(wakeOn);
    const kinds = TOUCH_KINDS.filter((k) => wakeKinds.includes(k)).map((k) => S.wakeKinds[k] ?? k);
    wakeHint.textContent = wakeOn !== 'custom' ? S.wakeHints[wakeOn] ?? '' : kinds.length ? S.wakeCustomHint(kinds) : S.wakeHints.none ?? '';
    const mode = habit.selfAdjust.mode;
    selfMode.setValue(mode);
    const direct = directOf(habit);
    const name = (k: string) => S.selfItems[k] ?? k;
    selfHint.textContent = mode !== 'custom' ? S.selfHints[mode] ?? ''
      : direct.length === SELF_KEYS.length ? S.selfHints.any ?? ''
      : S.selfCustomHint(direct.map(name), SELF_KEYS.filter((k) => !direct.includes(k)).map(name));
  }
  /** A popup of checkboxes; `onSave` gets the keys left checked. */
  function popup(title: string, note: string | null, items: ReadonlyArray<[key: string, label: string, on: boolean]>, onSave: (keys: string[]) => void): void {
    const body = ui.h('div', 'companion-popup');
    if (note) body.append(ui.h('p', 'home-note', note));
    const list = ui.h('div', 'companion-checks');
    const boxes = items.map(([key, label, on]) => {
      const c = ui.checkbox(label, { checked: on });
      list.append(c.el);
      return [key, c] as const;
    });
    const bar = ui.actions();
    const cancel = ui.button(S.popupCancel);
    const ok = ui.button(S.popupSave, { variant: 'primary' });
    bar.append(ui.h('span', 'grow'), cancel, ok);
    body.append(list, bar);
    const drawer = ui.drawer(title, body);
    cancel.addEventListener('click', () => drawer.dispose(), { signal });
    ok.addEventListener('click', () => {
      drawer.dispose();
      onSave(boxes.filter(([, c]) => c.checked).map(([key]) => key));
    }, { signal });
    boxes[0]?.[1].input.focus();
  }
  function openWakePopup(): void {
    const { wakeKinds } = habit.wake;
    popup(S.wakeTitle, null, TOUCH_KINDS.map((k) => [k, S.wakeKinds[k] ?? k, wakeKinds.includes(k)]), (kinds) => {
      habit.wake = { wakeOn: 'custom', wakeKinds: kinds };
      renderHabits();
      void callPet('setWakeKinds', [kinds]);
    });
  }
  function openSelfPopup(): void {
    // starts from what the mode in force lets Coo change directly; from `off`, from the custom picks
    const direct = habit.selfAdjust.mode === 'off' ? directOf({ ...habit, selfAdjust: { ...habit.selfAdjust, mode: 'custom' } }) : directOf(habit);
    popup(S.selfTitle, S.selfNote, SELF_KEYS.map((k) => [k, S.selfItems[k] ?? k, direct.includes(k)]), (keys) => {
      const custom = Object.fromEntries(SELF_KEYS.map((k) => [k, keys.includes(k)]));
      habit.selfAdjust = { mode: 'custom', custom };
      renderHabits();
      void callPet('setSelfAdjustCustom', [custom]);
    });
  }
  // 打字键: the switch, and while it is on the keys, a button to set others and how they are pressed
  let typeKey: TypeKeyState = { enabled: false, hotkey: '', keyLabel: '', problem: null };
  const typeSwitch = ui.checkbox(S.typeKey, { onChange: (on) => void callPet('setTypeKey', [{ enabled: on }]) });
  const typeKeyName = ui.h('span', 'companion-rangeval');
  const typeKeyBtn = ui.button(S.typeKeyChange, { size: 'sm' });
  const typePress = ui.select({ onChange: (v) => void callPet('setTypeKey', [{ hotkey: withTaps(splitTaps(typeKey.hotkey).combo, Number(v)) }]) });
  const typeKeyBox = ui.h('div', 'companion-rangebox');
  typeKeyBox.append(typeKeyName, typeKeyBtn, typePress);
  const typeBox = ui.h('div', 'companion-switchbox');
  typeBox.append(typeSwitch.el, typeKeyBox);
  const typeHint = ui.h('p', 'home-note');
  let capture: { stop(): void } | null = null;
  typeKeyBtn.addEventListener('click', () => {
    if (capture) { capture.stop(); return; }
    typeKeyName.textContent = '…';
    typeKeyBtn.textContent = S.popupCancel;
    typeHint.textContent = S.typeKeyCapture;
    typeHint.classList.remove('bad');
    capture = captureKey(window, (combo) => {
      capture = null;
      typeKeyBtn.textContent = S.typeKeyChange;
      // how the keys are pressed stays as picked
      if (combo) void callPet('setTypeKey', [{ hotkey: withTaps(combo, splitTaps(typeKey.hotkey).taps) }]);
      else renderTypeKey();
    });
  }, { signal });
  signal.addEventListener('abort', () => capture?.stop());
  function renderTypeKey(): void {
    typeSwitch.setChecked(typeKey.enabled);
    typeKeyBox.hidden = !typeKey.enabled;
    if (capture) return;
    typeKeyName.textContent = typeKey.keyLabel;
    // a key set to three presses in config.json keeps its choice; the row offers two or one
    const { taps } = splitTaps(typeKey.hotkey);
    const presses = PRESSES.filter((n) => n < 3 || n === taps);
    if (typePress.dataset.list !== presses.join()) {
      typePress.dataset.list = presses.join();
      typePress.replaceChildren(...presses.map((n) => { const o = ui.h('option', null, S.typeKeyPresses[n] ?? String(n)); o.value = String(n); return o; }));
    }
    if (document.activeElement !== typePress) typePress.value = String(taps);
    const problem = typeKey.enabled ? typeKey.problem : null;
    typeHint.textContent = problem ?? S.typeKeyHint;
    typeHint.classList.toggle('bad', !!problem);
  }

  // hover buttons: one round toggle per action, in the menu's order; picked ones are lit
  let picked: string[] = [];
  const hoverBox = ui.h('div', 'companion-hoverpick');
  const hoverBtns = ACTIONS.map(([id, iconName]) => {
    const b = ui.h('button', 'companion-hoverbtn');
    b.type = 'button';
    b.title = S.actions[id] ?? id;
    b.setAttribute('aria-label', b.title);
    b.innerHTML = ICONS[iconName] ?? '';
    b.append(ui.h('span', 'companion-hoverlbl', S.actions[id] ?? id));
    b.addEventListener('click', () => {
      const on = picked.includes(id);
      if (!on && picked.length >= MAX_HOVER) return;
      // kept in the menu's order, whatever order they were picked in
      picked = ACTIONS.map(([a]) => a).filter((a) => (a === id ? !on : picked.includes(a)));
      renderHover();
      void save(KEYS.hover, picked.join(','), GROUP, behaviorMsg);
    });
    hoverBox.append(b);
    return [id, b] as const;
  });
  const renderHover = () => {
    for (const [id, b] of hoverBtns) {
      const on = picked.includes(id);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = !on && picked.length >= MAX_HOVER;
    }
  };

  const row = (label: string, control: HTMLElement, hint?: string | HTMLElement) => {
    const r = ui.h('div', 'companion-row');
    const l = ui.h('div', 'companion-label', label);
    const c = ui.h('div', 'companion-control');
    // the setting first, what it means under it
    c.append(control);
    if (hint) c.append(typeof hint === 'string' ? ui.h('p', 'home-note', hint) : hint);
    r.append(l, c);
    return r;
  };
  // the World declares this setting on Windows only; elsewhere its value never arrives and the row stays hidden
  const hideFullscreenRow = row(S.hideFullscreenLabel, hideFullscreen.el, S.hideFullscreenHint);
  hideFullscreenRow.hidden = true;

  // sections: general, how Coo behaves and is reached, how it shows on the screen, sounds, computer use;
  // every row names its setting on the left, except one that only refines the row above it
  habits.body.append(
    row(S.language, language, S.languageHint),
    row(S.user, user, S.userHint),
    row(S.botName, botName, S.botNameHint),
    msg,
  );
  const behavior = ui.sheet({ title: S.groupBehavior });
  const browserActionsRow = row(S.selfTimeActions, browserActions.el, S.selfTimeActionsHint);
  const browserImageGenerationRow = row(S.selfTimeImageGeneration, browserImageGeneration.el, S.selfTimeImageGenerationHint);
  const browserImageSavingRow = row(S.selfTimeImageSaving, browserImageSaving.el, S.selfTimeImageSavingHint);
  const browserMediaUploadRow = row(S.selfTimeMediaUpload, browserMediaUpload.el, S.selfTimeMediaUploadHint);
  const browserMediaDownloadRow = row(S.selfTimeMediaDownload, browserMediaDownload.el, S.selfTimeMediaDownloadHint);
  const growthDaysRow = row(S.growthEvery, growthDays.box);
  const renderGrowth = () => {
    growthDaysRow.hidden = !growth.checked;
    growthDays.input.disabled = !growth.checked;
  };
  behavior.body.append(
    row(S.roam, roam.el),
    browserActionsRow,
    browserImageGenerationRow,
    browserImageSavingRow,
    browserMediaUploadRow,
    browserMediaDownloadRow,
    row(S.growth, growth.el, S.growthHint),
    growthDaysRow,
    row(S.wake, wake.el, wakeHint),
    row(S.self, selfMode.el, selfHint),
    row(S.hover, hoverBox, S.hoverHint(MAX_HOVER)),
    row(S.dblclickLabel, dblclick.el),
    row(S.typeKeyLabel, typeBox, typeHint),
    row(S.statusBubbleLabel, statusBubble.el, S.statusBubbleHint),
    row(S.saidBubbleLabel, saidBubbles.el, S.saidBubbleHint),
    behaviorMsg,
  );
  renderGrowth();
  const display = ui.sheet({ title: S.groupDisplay });
  display.body.append(
    row(S.scale, scaleBox),
    row(S.bubbleSize, bubbleSize.box, S.bubbleSizeHint),
    row(S.fontSize, fontSize.box, S.fontSizeHint),
    row(S.bubbleSpeed, bubbleSpeed.box, S.bubbleSpeedHint),
    row(S.glow, glowBox, S.glowHint),
    row(S.frameRate, frameRate.el, S.frameRateHint),
    row('', lockFps.el, S.lockFpsHint),
    hideFullscreenRow,
    row(S.rememberLabel, remember.el, S.rememberHint),
    displayMsg,
  );
  root.append(intro(ui, S.nav), habits.el, behavior.el, display.el);

  const cua = cuaSection(ctx, row);
  root.append(cua.el);

  /* ---------- other: the OBS overlay, the context ring ---------- */
  const other = ui.sheet({ title: S.groupOther });
  const otherMsg = ui.msgline('');
  const overlay = ui.checkbox(S.overlay, { onChange: (on) => { overlayUrlBox.hidden = !on || !overlayUrl.value; void save(KEYS.overlay, on, GROUP, otherMsg); } });
  // the address to paste into OBS, while the overlay is exported
  const overlayUrl = ui.input();
  overlayUrl.readOnly = true;
  const overlayUrlBox = ui.h('div', 'companion-rangebox');
  overlayUrlBox.append(overlayUrl, ui.copyButton(() => overlayUrl.value));
  overlayUrlBox.hidden = true;
  const overlayBox = ui.h('div', 'companion-switchbox');
  overlayBox.append(overlay.el, overlayUrlBox);
  const ring = ui.checkbox(S.ring, { onChange: (on) => void save(RING_KEY, on, STATS_GROUP, otherMsg) });
  other.body.append(row(S.overlayLabel, overlayBox, S.overlayHint), row(S.ringLabel, ring.el, S.ringHint), otherMsg);
  root.append(other.el);

  /* ---------- behaviour ---------- */
  const save = (key: string, value: string | number | boolean, group = GROUP, line = msg) => saveAll({ [key]: value }, group, line);
  /** Whether the values were saved. */
  async function saveAll(values: Record<string, string | number | boolean>, group = GROUP, line = msg): Promise<boolean> {
    try {
      await setConfig(group, values, opts);
      // everything saves as it changes: only a failure is worth a line
      line.textContent = '';
      line.classList.remove('bad');
      return true;
    } catch (err) {
      if (signal.aborted) return false;
      line.textContent = S.saveFailed(errText(err));
      line.classList.add('bad');
      return false;
    }
  }
  /** Calls a pet panel method (回应模式, 自主配置权限, 打字键); a failure shows under 行为与互动, and the rows follow the state it returns. */
  const callPet = async (method: string, args: unknown[]) => {
    try {
      const state = await invokePanel<HabitState>(PET_PAGE, 'pet', method, args, opts);
      takeHabits(state);
      behaviorMsg.textContent = '';
      behaviorMsg.classList.remove('bad');
    } catch (err) {
      if (signal.aborted) return;
      behaviorMsg.textContent = S.saveFailed(errText(err));
      behaviorMsg.classList.add('bad');
    }
  };
  function takeHabits(state: HabitState | null | undefined): void {
    if (state?.typeKey) { typeKey = state.typeKey; renderTypeKey(); }
    if (!state?.wake || !state.selfAdjust) return;
    habit = { wake: state.wake, selfAdjust: state.selfAdjust };
    renderHabits();
  }
  function showScale(): void { scaleText.textContent = `${Math.round(scale.value * 100)}%`; }
  // saved while the slider moves, so the pet on the desktop grows and shrinks with it
  let scaleTimer: ReturnType<typeof setTimeout> | null = null;
  let scaleSent = NaN;
  function sendScale(): void {
    scaleTimer = null;
    if (scale.value === scaleSent) return;
    scaleSent = scale.value;
    void save(KEYS.scale, scale.value, GROUP, displayMsg);
  }
  signal.addEventListener('abort', () => { if (scaleTimer) clearTimeout(scaleTimer); });
  const saveUser = () => {
    const name = user.value.trim();
    if (name && name !== user.dataset.saved) { user.dataset.saved = name; void save(KEYS.user, name); }
  };
  user.addEventListener('change', saveUser);
  user.addEventListener('keydown', (e) => { if (e.key === 'Enter') user.blur(); });
  botName.addEventListener('change', () => {
    const name = botName.value.trim() || DEFAULT_NAME;
    botName.value = name;
    if (name === botName.dataset.saved) return;
    botName.dataset.saved = name;
    void save(NAME_KEY, name, NAME_GROUP).then((saved) => { if (saved) announceName(name); });
  });
  botName.addEventListener('keydown', (e) => { if (e.key === 'Enter') botName.blur(); });

  const refreshValues = async () => {
    // with the OBS overlay page while it is exported
    const habitState = invokePanel<HabitState & { overlayUrl?: string | null }>(PET_PAGE, 'pet', 'state', [], opts).catch(() => null);
    let values: Record<string, unknown> = {};
    let statsValues: Record<string, unknown> = {};
    let nameValues: Record<string, unknown> = {};
    try {
      const d = await get<{ groups?: ConfigEntry[] }>('/api/config', opts);
      values = d.groups?.find((g) => g.group.id === GROUP)?.values ?? {};
      statsValues = d.groups?.find((g) => g.group.id === STATS_GROUP)?.values ?? {};
      nameValues = d.groups?.find((g) => g.group.id === NAME_GROUP)?.values ?? {};
      cua.sync(d.groups?.find((g) => g.group.id === CUA_GROUP)?.values ?? {});
    } catch { return; }
    const active = document.activeElement;
    ring.setChecked(statsValues[RING_KEY] === true);
    const readPerm = (primary: string, legacy: string): boolean =>
      typeof statsValues[primary] === 'boolean' ? statsValues[primary] as boolean : statsValues[legacy] === true;
    browserActions.setChecked(readPerm(KEYS.browserActions, 'companion.selfTime.actions'));
    browserImageGeneration.setChecked(readPerm(KEYS.browserImageGeneration, 'companion.selfTime.imageGeneration'));
    browserImageSaving.setChecked(readPerm(KEYS.browserImageSaving, 'companion.selfTime.imageSaving'));
    browserMediaUpload.setChecked(readPerm(KEYS.browserMediaUpload, 'companion.selfTime.mediaUpload'));
    browserMediaDownload.setChecked(readPerm(KEYS.browserMediaDownload, 'companion.selfTime.mediaDownload'));
    if (typeof statsValues[KEYS.growth] === 'boolean') growth.setChecked(statsValues[KEYS.growth] as boolean);
    renderGrowth();
    const growthDaysValue = statsValues[KEYS.growthDays];
    if (typeof growthDaysValue === 'number' && growthDaysValue >= 1 && active !== growthDays.input) {
      growthDays.input.value = growthDays.input.dataset.saved = String(growthDaysValue);
    }
    if (typeof statsValues[LANGUAGE_KEY] === 'string' && document.activeElement !== language) {
      // before the choices arrive the select keeps the value as a lone option
      if (![...language.options].some((o) => o.value === statsValues[LANGUAGE_KEY])) language.append(Object.assign(ui.h('option', null, statsValues[LANGUAGE_KEY] as string), { value: statsValues[LANGUAGE_KEY] as string }));
      language.value = statsValues[LANGUAGE_KEY] as string;
    }
    if (typeof values[KEYS.user] === 'string' && active !== user) {
      user.value = values[KEYS.user] as string;
      user.dataset.saved = user.value;
    }
    if (typeof nameValues[NAME_KEY] === 'string' && active !== botName) {
      botName.value = nameValues[NAME_KEY] as string;
      botName.dataset.saved = botName.value;
    }
    if (typeof values[KEYS.roam] === 'string') roam.setValue(values[KEYS.roam] as string);
    if (typeof values[KEYS.scale] === 'number' && !scale.active && active !== scale.el) { scale.set(values[KEYS.scale] as number); showScale(); }
    if (!glow.active && active !== glow.el) { glow.set(typeof values[KEYS.glow] === 'number' ? values[KEYS.glow] as number : GLOW_DEFAULT); showGlow(); }
    for (const [s, key] of [[bubbleSize, KEYS.bubbleSize], [fontSize, KEYS.fontSize], [bubbleSpeed, KEYS.bubbleSpeed]] as const) {
      if (!s.slider.active && active !== s.slider.el) { s.slider.set(typeof values[key] === 'number' ? values[key] as number : 1); s.show(); }
    }
    if (typeof values[KEYS.frameRate] === 'number') frameRate.setValue(String(values[KEYS.frameRate]));
    if (typeof values[KEYS.lockFps] === 'boolean') lockFps.setChecked(values[KEYS.lockFps] as boolean);
    if (typeof values[KEYS.hideFullscreen] === 'boolean') { hideFullscreen.setChecked(values[KEYS.hideFullscreen] as boolean); hideFullscreenRow.hidden = false; }
    if (typeof values[KEYS.remember] === 'boolean') remember.setChecked(values[KEYS.remember] as boolean);
    if (typeof values[KEYS.dblclick] === 'boolean') dblclick.setChecked(values[KEYS.dblclick] as boolean);
    if (typeof values[KEYS.statusBubble] === 'boolean') statusBubble.setChecked(values[KEYS.statusBubble] as boolean);
    if (typeof values[KEYS.saidBubbles] === 'boolean') saidBubbles.setChecked(values[KEYS.saidBubbles] as boolean);
    if (typeof values[KEYS.overlay] === 'boolean') overlay.setChecked(values[KEYS.overlay] as boolean);
    // a popup open over the page keeps the rows as they are until it is saved or closed
    const state = await habitState;
    if (!root.ownerDocument.querySelector('.companion-popup')) takeHabits(state);
    overlayUrl.value = state?.overlayUrl ?? '';
    overlayUrlBox.hidden = !overlay.checked || !overlayUrl.value;
    if (typeof values[KEYS.hover] === 'string') {
      picked = (values[KEYS.hover] as string).split(',').map((x) => x.trim()).filter((x) => ACTIONS.some(([a]) => a === x));
      renderHover();
    }
  };

  await refreshValues();
  ctx.lifecycle.interval(() => void refreshValues(), 3000);
}

export const petPage: Page = {
  route: 'pet',
  label: S.nav,
  icon: 'bot',
  mount,
};
