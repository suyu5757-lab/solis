// The only surface the pet page gets from the window process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petHost', {
  /**
   * true: the window takes the mouse; false: clicks pass through to what is underneath.
   * The wish is a lease the window process keeps for itself (`host/mouse-lease.cjs`).
   */
  setInteractive: (on) => ipcRenderer.send('pet:interactive', !!on),
  focus: () => ipcRenderer.send('pet:focus'),
  /** On macOS, temporarily yields pet window below IME candidate bars while typing in a bubble, then restores above Dock. */
  setTyping: (on) => ipcRenderer.send('pet:typing', !!on),
  /** Takes the keyboard from whatever window has it (a question's number keys), and gives it back. */
  grabFocus: () => ipcRenderer.send('pet:grabFocus'),
  releaseFocus: () => ipcRenderer.send('pet:releaseFocus'),
  hide: () => ipcRenderer.send('pet:hide'),
  /** Whether the window is shown, each time it is shown or hidden (by the menu, the tray or a fullscreen window). */
  onShown: (cb) => ipcRenderer.on('pet:shown', (_e, shown) => cb(!!shown)),
  /** Whether the window hides itself while a fullscreen window covers its display. */
  hideWhenFullscreen: (on) => ipcRenderer.send('pet:hideWhenFullscreen', !!on),
  openDress: () => ipcRenderer.send('pet:openDress'),
  /** The app language the page shows, for the window process's own words (the tray menu). */
  setLanguage: (code) => ipcRenderer.send('pet:language', String(code)),
  /** How far the window reaches below the floor (over a taskbar), in page pixels, each time it is placed. */
  onFloor: (cb) => ipcRenderer.on('pet:floor', (_e, below) => cb(Number(below) || 0)),
  /** Whether the window reads the other windows on its display: on only while the body on screen's pack asks for them. */
  watchWindows: (on) => ipcRenderer.send('pet:watchWindows', !!on),
  /** Those windows while they are read, each time they change: `{ ledges, windows }` in page pixels as web/figure-frame.js describes them, or null when they cannot be read. */
  onWindows: (cb) => ipcRenderer.on('pet:windows', (_e, desk) => cb(Array.isArray(desk?.ledges) && Array.isArray(desk?.windows) ? desk : null)),
  /** Whether the host reads macOS Dock & Finder desktop icon geometry. */
  watchDesktopMap: (on) => ipcRenderer.send('pet:watchDesktopMap', !!on),
  /** macOS Dock & Finder desktop folder/file rects in page coordinates. */
  onDesktopMap: (cb) => ipcRenderer.on('pet:desktopMap', (_e, map) => cb(map ?? null)),
  /** Adaptive power/fullscreen/lock state for vivid/balanced/eco auto-throttling. */
  onSystemState: (cb) => ipcRenderer.on('pet:systemState', (_e, sys) => cb(sys ?? null)),
  /** <5ms foreground app switch signal pushed from native Swift NSWorkspace bridge. */
  onFrontApp: (cb) => ipcRenderer.on('pet:frontApp', (_e, app) => cb(app ?? null)),
  /** Guarded optional playful interaction nudge (window nudge / mouse tug; strictly blocked in fullscreen/private apps). */
  playfulNudge: (req) => ipcRenderer.invoke('pet:playfulNudge', req ?? {}),
  /** 0ms abort for any active mouse tug or playful interaction. */
  abortPlayful: () => ipcRenderer.send('pet:abortPlayful'),
  /** Where the cursor is, in page pixels, or null off the window: called a few times a second. */
  onCursor: (cb) => ipcRenderer.on('pet:cursor', (_e, p) => cb(p)),
  /** Screen pixels behind `rect`, minus `skip` rects (page coordinates), as a flat [r, g, b, …]; null where the screen cannot be read. */
  sampleBackdrop: (rect, skip) => ipcRenderer.invoke('pet:sampleBackdrop', { rect, skip }),
  /** Moves the window to the display under the cursor: { x, y } the cursor and { w, h } the new size in page pixels, or null when it stays. */
  followCursor: () => ipcRenderer.invoke('pet:followCursor'),
  /** Whether the window streams to the World's OBS overlay; while it does, the page reports each frame with `overlayFrame`. */
  onOverlay: (cb) => ipcRenderer.on('pet:overlay', (_e, on) => cb(!!on)),
  /** A frame drawn: the part of the page the overlay shows (the pet and its bubbles) in page pixels or null, and when it was drawn (ms since the epoch). */
  overlayFrame: (rect, at) => ipcRenderer.send('pet:overlayFrame', rect, at),
});
