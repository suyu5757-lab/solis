/**
 * V7 Google Flow (`labs.google/fx/tools/flow` & `flow.google.com`) 4-stage state machine.
 *
 * Stages:
 * 1. `ensureProjectSession`: 1 taskSlug = 1 isolated Flow project; configures 智能体设置 once.
 * 2. `ensureProjectAssets`: live-scans `flow-add-menu-popover-content` (`上传的内容`) + session registry;
 *    uploads ONLY genuinely missing reference files (hard zero-reupload invariant).
 * 3. `attachAssetsToComposer`: selects each requested reference inside `flow-add-menu-popover-content`
 *    -> clicks `添加到提示` -> asserts composer thumbnail chip count === requested reference count.
 * 4. `submitAndTrack` & `flowTaskStatus` / `saveFlowMedia`: realClick composer & submit, verifies clear,
 *    filters uploaded reference URLs & mismatched orientation, and blocks saving reference-image SHA-256.
 *
 * Hard invariants:
 * - Never clicks Google sign-out / logout controls.
 * - Never attempts to solve or bypass human verification challenges (pauses with `NEEDS_HUMAN_VERIFICATION`).
 * - Always checks Flow Library before declaring a generation timeout.
 * - Never re-uploads a reference asset already present in the current Flow project.
 * - Refuses to submit if any requested reference image failed to attach to the prompt composer.
 */
const { createHash, randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const { sanitizeSegment } = require('./browser-image-download.cjs');
const {
  DEFAULT_FLOW_ISOLATED_PARTITIONS,
  earliestFlowCooldownResetIso,
  isExcludedGeminiAccount,
  loadGeminiAccountPool,
  markFlowAccountCooldown,
  normalizeEmail,
  pickNextFlowAccount,
  pruneExcludedAccounts,
  recordFlowAccountSeen,
  recordFlowAccountSuccess,
  saveGeminiAccountPool,
} = require('./browser-gemini-accounts.cjs');

const FLOW_HOME_URL = 'https://flow.google.com/';
const DEFAULT_FLOW_IMAGE_MODEL = 'Nano Banana 3';
const DEFAULT_FLOW_IMAGE_THINKING_LEVEL = 'High';

function normalizeFlowImageModel(rawModel) {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed || /^nano\s*banana\s*pro$/i.test(trimmed)) return DEFAULT_FLOW_IMAGE_MODEL;
  return trimmed;
}

function normalizeFlowThinkingLevel(rawLevel) {
  const s = typeof rawLevel === 'string' ? rawLevel.trim().toLowerCase() : '';
  if (s === 'low' || s === '低') return 'Low';
  if (s === 'medium' || s === '中') return 'Medium';
  if (s === 'high' || s === '高') return 'High';
  return DEFAULT_FLOW_IMAGE_THINKING_LEVEL;
}
const FLOW_TASK_MAX = 32;
const FLOW_IMAGE_TIMEOUT_MS = 180_000;
const FLOW_VIDEO_TIMEOUT_MS = 420_000;
const MAX_FLOW_VIDEO_BYTES = 120 * 1024 * 1024;
const MAX_FLOW_IMAGE_BYTES = 40 * 1024 * 1024;

function isFlowPageUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const host = u.hostname.toLowerCase();
    if (host === 'flow.google.com') return true;
    return host === 'labs.google' && /^\/fx\/(?:[a-z-]+\/)?tools\/flow(?:\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

function canonicalProjectUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (!isFlowPageUrl(u.href)) return '';
    if (!/\/project\/[^/]+/i.test(u.pathname)) return '';
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

function normalizeFlowAssetKey(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return `${u.origin}${u.pathname.replace(/=[^/]*$/, '').replace(/\/+$/, '')}`;
  } catch {
    return String(rawUrl || '').split('?')[0].replace(/=[^/]*$/, '').replace(/\/+$/, '');
  }
}

function buildFlowSlotUrl(slotIndex) {
  const idx = Number.isInteger(slotIndex) && slotIndex >= 0 ? slotIndex : 0;
  return `${FLOW_HOME_URL}?authuser=${idx}`;
}

function resolveMediaType(mediaType, mode) {
  if (mediaType === 'image' || mediaType === 'video') return mediaType;
  if (mode === 't2i' || mode === 'i2i') return 'image';
  return 'video';
}

function resolveMode(mode, mediaType, hasReferences) {
  if (['t2i', 'i2i', 't2v', 'i2v', 'r2v'].includes(mode)) return mode;
  if (mediaType === 'image') return hasReferences ? 'i2i' : 't2i';
  return hasReferences ? 'i2v' : 't2v';
}

function extForMime(mime, mediaType) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('webm')) return 'webm';
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  return mediaType === 'video' ? 'mp4' : 'png';
}

function fileSha256(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function resolveFlowProjectSlot(taskSlug) {
  const s = String(taskSlug || '').trim().toLowerCase();
  return s ? `slug:${s}` : '';
}

function createFlowOpsHandlers({
  getWin,
  openUrl,
  ensureAgent,
  agentCall,
  setFileInputFiles,
  mediaDir,
  sleep,
  state,
  partition = 'persist:coo-browser',
}) {
  const flowTasks = new Map();
  /** Per-project session state keyed by canonical project URL (or fallback key). */
  const projectSessionState = new Map();
  /** Maps persistent project slot (e.g. track:xhs-coffee, track:douyin-companion, slug:...) -> canonical project URL. */
  const projectUrlByTaskSlug = new Map();
  /** Session-wide SHA-256 registry of uploaded references and saved stepA base images (blocks blind save without taskId). */
  const recentUploadedRefDigests = new Set();
  const recentSavedStepADigests = new Set();
  let registryLoadedDir = '';

  const registryFilePath = () => {
    const dir = typeof mediaDir === 'function' ? mediaDir() : '';
    return typeof dir === 'string' && dir.trim() ? join(dir.trim(), 'flow-projects.json') : '';
  };

  const loadProjectRegistry = () => {
    const file = registryFilePath();
    if (!file || registryLoadedDir === file) return;
    registryLoadedDir = file;
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const slots = parsed?.projectsBySlot && typeof parsed.projectsBySlot === 'object' ? parsed.projectsBySlot : {};
      for (const [slot, url] of Object.entries(slots)) {
        const cleanUrl = canonicalProjectUrl(url);
        if (slot && cleanUrl) projectUrlByTaskSlug.set(slot, cleanUrl);
      }
      const projects = parsed?.projects && typeof parsed.projects === 'object' ? parsed.projects : {};
      for (const [rawKey, p] of Object.entries(projects)) {
        const key = canonicalProjectUrl(rawKey) || rawKey;
        if (!key || !p || typeof p !== 'object') continue;
        const assets = new Map();
        if (p.assets && typeof p.assets === 'object') {
          for (const [digest, meta] of Object.entries(p.assets)) {
            if (!digest || !meta || typeof meta !== 'object') continue;
            assets.set(digest, {
              path: typeof meta.path === 'string' ? meta.path : '',
              filename: typeof meta.filename === 'string' ? meta.filename : '',
              stem: typeof meta.stem === 'string' ? meta.stem : '',
              normalizedUrls: Array.isArray(meta.normalizedUrls) ? meta.normalizedUrls.filter(Boolean) : [],
              uploadedAt: Number(meta.uploadedAt || 0),
            });
          }
        }
        projectSessionState.set(key, {
          taskSlug: typeof p.taskSlug === 'string' ? p.taskSlug : '',
          settingsInitializedKey: typeof p.settingsInitializedKey === 'string' ? p.settingsInitializedKey : '',
          projectAssets: assets,
          uploadedLibraryUrls: new Set(Array.isArray(p.uploadedLibraryUrls) ? p.uploadedLibraryUrls.filter(Boolean) : []),
        });
      }
    } catch {
      // Ignore corrupt registry; will rebuild cleanly.
    }
  };

  const saveProjectRegistry = () => {
    const file = registryFilePath();
    if (!file) return;
    try {
      const projectsBySlot = {};
      for (const [slot, url] of projectUrlByTaskSlug.entries()) {
        if (slot && url) projectsBySlot[slot] = url;
      }
      const projects = {};
      for (const [key, session] of projectSessionState.entries()) {
        if (!canonicalProjectUrl(key)) continue;
        const assets = {};
        for (const [digest, meta] of session.projectAssets.entries()) {
          assets[digest] = {
            path: meta.path || '',
            filename: meta.filename || '',
            stem: meta.stem || '',
            normalizedUrls: Array.isArray(meta.normalizedUrls) ? meta.normalizedUrls.slice(0, 8) : [],
            uploadedAt: meta.uploadedAt || Date.now(),
          };
        }
        projects[key] = {
          taskSlug: session.taskSlug || '',
          settingsInitializedKey: session.settingsInitializedKey || '',
          assets,
          uploadedLibraryUrls: [...session.uploadedLibraryUrls].slice(-200),
        };
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), projectsBySlot, projects }, null, 2) + '\n', 'utf8');
    } catch {
      // Non-fatal persistence error.
    }
  };

  const getOrCreateProjectSession = (projectKey, projectSlot = '') => {
    loadProjectRegistry();
    const key = projectKey || '__flow_default__';
    let session = projectSessionState.get(key);
    if (!session) {
      session = {
        taskSlug: projectSlot || '',
        settingsInitializedKey: '',
        /** Map<sha256, { path, filename, stem, normalizedUrls: string[], uploadedAt: number }> */
        projectAssets: new Map(),
        /** All library URLs belonging to uploaded references (excluded from generation polling). */
        uploadedLibraryUrls: new Set(),
      };
      projectSessionState.set(key, session);
    } else if (projectSlot && !session.taskSlug) {
      session.taskSlug = projectSlot;
    }
    return session;
  };

  const publicTask = (task) => ({
    taskId: task.taskId,
    promptDigest: task.promptDigest,
    mediaType: task.mediaType,
    mode: task.mode,
    status: task.status,
    accountEmail: task.accountEmail || '',
    creditsRemaining: task.creditsRemaining ?? null,
    items: Array.isArray(task.items) ? task.items : [],
    ...(task.failureKind ? { failureKind: task.failureKind } : {}),
    ...(task.reason ? { reason: task.reason } : {}),
  });

  // --- Real Electron input primitives ---

  const realClick = async (win, x, y) => {
    const rx = Math.round(x);
    const ry = Math.round(y);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: rx, y: ry });
    await sleep(60);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: rx, y: ry, button: 'left', clickCount: 1 });
    await sleep(50);
    win.webContents.sendInputEvent({ type: 'mouseUp', x: rx, y: ry, button: 'left', clickCount: 1 });
  };

  const pressKey = async (win, keyCode) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };

  const findBtnRectInWin = async (win, predicateJs) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return null;
    return win.webContents.executeJavaScript(`(() => {
      const els = Array.from(document.querySelectorAll('button, [role="button"], [role="radio"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="combobox"], label')).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const st = window.getComputedStyle(el);
        return st.pointerEvents !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0.2;
      });
      const labelOf = (el) => {
        const parts = [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText || el.textContent]
          .map((s) => (s || '').replace(/\\s+/g, ' ').trim())
          .filter(Boolean);
        return [...new Set(parts)].join(' ');
      };
      const hit = els.find((el) => (${predicateJs})(labelOf(el), el));
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label: labelOf(hit).slice(0, 80) };
    })()`, true).catch(() => null);
  };

  const getComposerChipState = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') {
      return { count: 0, urlKeys: [], clearBtn: null };
    }
    return win.webContents.executeJavaScript(`(() => {
      const vh = window.innerHeight || 800;
      const normKey = (raw) => {
        try {
          const u = new URL(String(raw || ''));
          return u.origin + u.pathname.replace(/=[^/]*$/, '').replace(/\\/+$/, '');
        } catch {
          return String(raw || '').split('?')[0].replace(/=[^/]*$/, '').replace(/\\/+$/, '');
        }
      };
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const st = window.getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0.2;
      };
      // Locate the exact bottom composer container (flow-base-prompt-box when present).
      let composerRoot = document.querySelector('flow-base-prompt-box') || document.querySelector('flow-creative-agent-prompt-box');
      if (!composerRoot) {
        const textbox = Array.from(document.querySelectorAll('[contenteditable="true"], [role="textbox"], textarea')).find((el) => {
          if (!isVisible(el)) return false;
          const r = el.getBoundingClientRect();
          return r.top > vh - 320 && r.left > 80 && r.width > 120;
        });
        if (textbox) {
          let cur = textbox.parentElement;
          while (cur && cur !== document.body) {
            const r = cur.getBoundingClientRect();
            if (r.width >= 380 && r.width <= 960 && r.height >= 80 && r.height <= 360 && r.top > vh - 380) {
              composerRoot = cur;
            }
            cur = cur.parentElement;
          }
        }
      }
      const scope = composerRoot || document;
      const popover = document.querySelector('flow-add-menu-popover-content');
      const chips = Array.from(scope.querySelectorAll('img')).filter((img) => {
        if (popover && popover.contains(img)) return false;
        if (!isVisible(img)) return false;
        const r = img.getBoundingClientRect();
        if (r.width < 28 || r.width > 110 || r.height < 28 || r.height > 110) return false;
        if (r.left <= 100 || r.top <= vh - 310) return false;
        // Must have a real media src (not a tiny UI icon).
        const src = img.currentSrc || img.getAttribute('src') || '';
        return Boolean(src) && !src.startsWith('data:image/svg');
      });
      const urlKeys = chips.map((img) => normKey(img.currentSrc || img.getAttribute('src') || '')).filter(Boolean);
      const labels = chips.map((img) => [
        img.getAttribute('alt'),
        img.getAttribute('title'),
        img.getAttribute('aria-label'),
        img.parentElement?.getAttribute('aria-label'),
        img.parentElement?.getAttribute('title'),
      ].filter(Boolean).join(' ').toLowerCase()).filter(Boolean);
      let clearBtn = null;
      if (chips.length > 0 && composerRoot) {
        const cr = composerRoot.getBoundingClientRect();
        const btns = Array.from(composerRoot.querySelectorAll('button, [role="button"]')).filter((el) => {
          if (popover && popover.contains(el)) return false;
          if (!isVisible(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width > 48 || r.height > 48) return false;
          const l = [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
            .filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
          if (/(?:清除|移除|删除|关闭|clear|remove|close|dismiss|delete|×|✕)/i.test(l)) return true;
          // Top-right corner small icon button inside composer chip header strip.
          return r.right >= cr.right - 64 && r.top <= cr.top + 64;
        });
        const hit = btns[0];
        if (hit) {
          const r = hit.getBoundingClientRect();
          clearBtn = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }
      return { count: chips.length, urlKeys, labels, clearBtn };
    })()`, true).catch(() => ({ count: 0, urlKeys: [], labels: [], clearBtn: null }));
  };

  const countComposerRefChips = async (win) => (await getComposerChipState(win)).count;

  const hasActiveUploadProgress = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return false;
    return win.webContents.executeJavaScript(`(() => {
      return Array.from(document.querySelectorAll('div, span, p')).some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.top > window.innerHeight - 200) return false;
        const t = (el.innerText || '').trim();
        return /^\\d{1,3}%$/.test(t);
      });
    })()`, true).catch(() => false);
  };

  const countUploadErrorCards = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return 0;
    return win.webContents.executeJavaScript(`(() => {
      const popover = document.querySelector('flow-add-menu-popover-content');
      return Array.from(document.querySelectorAll('div, article, section')).filter((el) => {
        if (popover && popover.contains(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 80 || r.width > 760 || r.height > 460) return false;
        const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (!t || t.length > 160) return false;
        return /(?:失败.*(?:使用人数过多|请稍后重试|重试)|failed.*(?:try again|too many|error))/i.test(t);
      }).length;
    })()`, true).catch(() => 0);
  };

  const dismissAccountPopupIfOpen = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return;
    const closeBtn = await win.webContents.executeJavaScript(`(() => {
      const hasAccountDialog = Array.from(document.querySelectorAll('div, section, [role="dialog"]')).some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 220 || r.height < 220) return false;
        const t = (el.innerText || '');
        return /(?:退出所有账号|管理订阅|sign out|manage subscription)/i.test(t);
      });
      if (!hasAccountDialog) return null;
      const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 16 && r.width < 60 && r.height > 16 && r.height < 60 && r.top < 140 && r.right > window.innerWidth - 120;
      });
      const hit = btns.find((el) => /(?:关闭|close|×|✕)/i.test([el.getAttribute('aria-label'), el.innerText].join(' '))) || btns[0];
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, true).catch(() => null);
    if (closeBtn) {
      await realClick(win, closeBtn.x, closeBtn.y);
      await sleep(350);
    }
  };

  const isAssetPickerOpen = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return false;
    return win.webContents.executeJavaScript(`(() => {
      const p = document.querySelector('flow-add-menu-popover-content');
      if (p) {
        const r = p.getBoundingClientRect();
        if (r.width > 100 && r.height > 100) return true;
      }
      return Array.from(document.querySelectorAll('button, [role="button"]')).some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.left <= 120) return false;
        const l = [el.getAttribute('aria-label'), el.innerText, el.textContent].filter(Boolean).join(' ');
        return /(?:上传媒体|upload\\s*media)/i.test(l);
      });
    })()`, true).catch(() => false);
  };

  const openAssetPicker = async (win) => {
    const waitForPickerHydration = async () => {
      for (let h = 0; h < 6; h++) {
        const hasRows = await win.webContents.executeJavaScript(`(() => {
          const root = document.querySelector('flow-add-menu-popover-content');
          if (!root) return false;
          return Array.from(root.querySelectorAll('img')).some((img) => {
            const r = img.getBoundingClientRect();
            return r.width >= 24 && r.width <= 96 && r.height >= 24 && r.height <= 96;
          });
        })()`, true).catch(() => false);
        if (hasRows) {
          await sleep(150);
          return;
        }
        await sleep(200);
      }
    };
    if (await isAssetPickerOpen(win)) {
      await waitForPickerHydration();
      return true;
    }
    await dismissAccountPopupIfOpen(win);
    await pressKey(win, 'Escape');
    await sleep(180);
    for (let attempt = 0; attempt < 2; attempt++) {
      const addBtn = await findBtnRectInWin(
        win,
        `(l, el) => el.getBoundingClientRect().top > 250 && /(?:在提示框中添加素材|add.*asset|add.*media)/i.test(l)`,
      );
      if (!addBtn) return false;
      await realClick(win, addBtn.x, addBtn.y);
      for (let i = 0; i < 8; i++) {
        await sleep(200);
        if (await isAssetPickerOpen(win)) {
          await waitForPickerHydration();
          return true;
        }
      }
      // First click may have been swallowed by a stray modal backdrop; retry once.
      await dismissAccountPopupIfOpen(win);
    }
    return false;
  };

  const closeAssetPicker = async (win) => {
    if (!(await isAssetPickerOpen(win))) return;
    await pressKey(win, 'Escape');
    await sleep(250);
    if (!(await isAssetPickerOpen(win))) return;
    // Fallback: click the composer's "+" / "×" toggle button at bottom-left of composer to close the popover.
    const toggleBtn = await findBtnRectInWin(
      win,
      `(l, el) => { const r = el.getBoundingClientRect(); return r.top > window.innerHeight - 160 && r.left > 150 && r.width < 52 && r.height < 52 && /(?:关闭|取消|添加|close|add|×|✕)/i.test(l); }`,
    );
    if (toggleBtn) {
      await realClick(win, toggleBtn.x, toggleBtn.y);
      await sleep(250);
    }
  };

  const switchPickerToUploadsTab = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return false;
    const rect = await win.webContents.executeJavaScript(`(() => {
      const root = document.querySelector('flow-add-menu-popover-content');
      if (!root) return null;
      const tab = Array.from(root.querySelectorAll('button, [role="button"], [role="tab"]')).find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 30 || r.height < 18 || r.height > 64) return false;
        const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return /(?:上传的内容|uploads?|uploaded)$/i.test(t);
      });
      if (!tab) return null;
      const r = tab.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, true).catch(() => null);
    if (!rect) return false;
    await realClick(win, rect.x, rect.y);
    await sleep(500);
    return true;
  };

  const findPickerAssetRow = async (win, stem, normalizedUrls = []) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return null;
    const prefix = stem ? stem.slice(0, 14).toLowerCase() : '';
    const urlKeys = Array.isArray(normalizedUrls)
      ? normalizedUrls.map((u) => normalizeFlowAssetKey(u)).filter(Boolean)
      : [];
    return win.webContents.executeJavaScript(`(() => {
      const prefix = ${JSON.stringify(prefix)};
      const urlKeys = new Set(${JSON.stringify(urlKeys)});
      const normKey = (raw) => {
        try {
          const u = new URL(String(raw || ''));
          return u.origin + u.pathname.replace(/=[^/]*$/, '').replace(/\\/+$/, '');
        } catch {
          return String(raw || '').split('?')[0].replace(/=[^/]*$/, '').replace(/\\/+$/, '');
        }
      };

      let pickerRoot = document.querySelector('flow-add-menu-popover-content');
      if (!pickerRoot) {
        const uploadBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.left <= 120) return false;
          const l = [el.getAttribute('aria-label'), el.innerText, el.textContent].filter(Boolean).join(' ');
          return /(?:上传媒体|upload\\s*media)/i.test(l);
        });
        if (!uploadBtn) return null;
        let cur = uploadBtn.parentElement;
        while (cur && cur !== document.body) {
          const cr = cur.getBoundingClientRect();
          if (cr.width >= 500 && cr.height >= 350) {
            pickerRoot = cur;
            break;
          }
          cur = cur.parentElement;
        }
      }
      if (!pickerRoot) return null;

      // Priority 1: Exact normalized /asb/<token> URL match on the 40x40 picker thumbnail row.
      if (urlKeys.size > 0) {
        const imgs = Array.from(pickerRoot.querySelectorAll('img')).filter((img) => {
          const r = img.getBoundingClientRect();
          return r.width >= 24 && r.width <= 96 && r.height >= 24 && r.height <= 96;
        });
        for (const img of imgs) {
          const k1 = normKey(img.currentSrc || '');
          const k2 = normKey(img.getAttribute('src') || '');
          if ((k1 && urlKeys.has(k1)) || (k2 && urlKeys.has(k2))) {
            img.scrollIntoView({ block: 'center', inline: 'nearest' });
            const r = img.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2 + 50), y: Math.round(r.top + r.height / 2), matchedBy: 'url', urlKey: k1 || k2 };
          }
        }
      }

      // Priority 2: Filename stem prefix match inside picker list rows.
      if (!prefix) return null;
      const candidates = Array.from(pickerRoot.querySelectorAll('button, [role="button"], [role="option"], [role="listitem"], div, li'));
      let bestEl = null;
      let bestArea = Infinity;
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.height < 24 || r.height > 110) continue;
        const txt = [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
          .filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        if (!txt || !txt.includes(prefix)) continue;
        const area = r.width * r.height;
        if (area < bestArea) {
          bestArea = area;
          bestEl = el;
        }
      }
      if (!bestEl) return null;
      bestEl.scrollIntoView({ block: 'center', inline: 'nearest' });
      const br = bestEl.getBoundingClientRect();
      const rowImg = bestEl.querySelector('img');
      const urlKey = rowImg ? normKey(rowImg.currentSrc || rowImg.getAttribute('src') || '') : '';
      return { x: Math.round(br.left + Math.min(br.width / 2, 80)), y: Math.round(br.top + br.height / 2), matchedBy: 'text', urlKey };
    })()`, true).catch(() => null);
  };

  const findAddToPromptBtnInPicker = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return null;
    return win.webContents.executeJavaScript(`(() => {
      const root = document.querySelector('flow-add-menu-popover-content') || document;
      const btn = Array.from(root.querySelectorAll('button, [role="button"]')).find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.left <= 150 || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const st = window.getComputedStyle(el);
        if (st.pointerEvents === 'none' || st.visibility === 'hidden' || Number(st.opacity || '1') <= 0.2) return false;
        const l = (el.innerText || el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return /^(?:添加到提示|添加到提示词|add to prompt)$/i.test(l);
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, true).catch(() => null);
  };

  // --- Stage 1: Project Session & Agent Settings ---

  const initFlowAgentSettingsReal = async (win, { mediaType, model, aspectRatio, thinkingLevel }) => {
    const setBtn = await findBtnRectInWin(win, `(l) => /(?:智能体设置|agent\\s*settings)/i.test(l)`);
    if (!setBtn) return false;
    await realClick(win, setBtn.x, setBtn.y);
    await sleep(700);

    const neverBtn = await findBtnRectInWin(win, `(l) => /^(?:永不|never)$/i.test(l)`);
    if (neverBtn) {
      await realClick(win, neverBtn.x, neverBtn.y);
      await sleep(450);
    }

    const defaultsPred = mediaType === 'video'
      ? `(l) => /(?:视频默认设置|video\\s*defaults)/i.test(l)`
      : `(l) => /(?:图片默认设置|image\\s*defaults)/i.test(l)`;
    const defaultsBtn = await findBtnRectInWin(win, defaultsPred);
    if (defaultsBtn) {
      await realClick(win, defaultsBtn.x, defaultsBtn.y);
      await sleep(650);

      if (model) {
        const escapedModel = model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const directModelOpt = await findBtnRectInWin(
          win,
          `(l, el) => el.getBoundingClientRect().left > (window.innerWidth || 1280) * 0.45 && new RegExp(${JSON.stringify(escapedModel)}, 'i').test(l)`,
        );
        if (directModelOpt) {
          await realClick(win, directModelOpt.x, directModelOpt.y);
          await sleep(450);
        }
      }

      if (mediaType === 'image') {
        const countOneBtn = await findBtnRectInWin(
          win,
          `(l, el) => el.getBoundingClientRect().left > (window.innerWidth || 1280) * 0.45 && /^x1$/i.test(l)`,
        );
        if (countOneBtn) {
          await realClick(win, countOneBtn.x, countOneBtn.y);
          await sleep(300);
        }
      }

      if (aspectRatio && /^(?:9:16|16:9|1:1|3:4|4:3)$/.test(aspectRatio)) {
        const ratioCombo = await findBtnRectInWin(
          win,
          `(l, el) => (el.getAttribute('role') === 'combobox' || el.tagName === 'BUTTON') && /\\b(?:16:9|9:16|1:1|3:4|4:3)\\b/.test(l)`,
        );
        if (ratioCombo && !ratioCombo.label.includes(aspectRatio)) {
          await realClick(win, ratioCombo.x, ratioCombo.y);
          await sleep(450);
          const ratioOpt = await findBtnRectInWin(win, `(l) => l.includes(${JSON.stringify(aspectRatio)})`);
          if (ratioOpt) {
            await realClick(win, ratioOpt.x, ratioOpt.y);
            await sleep(450);
          }
        }
      }

      if (mediaType === 'image' && thinkingLevel) {
        const normThinking = normalizeFlowThinkingLevel(thinkingLevel);
        const thinkingRegex = normThinking === 'Low'
          ? '^(?:low|低)$'
          : normThinking === 'Medium'
            ? '^(?:medium|中)$'
            : '^(?:high|高|extra\\s*thorough|超级详尽)$';
        const thinkingBtn = typeof win.webContents?.executeJavaScript === 'function'
          ? await win.webContents.executeJavaScript(`(() => {
              const re = new RegExp(${JSON.stringify(thinkingRegex)}, 'i');
              const els = Array.from(document.querySelectorAll('button, [role="button"], [role="radio"], [role="tab"]')).filter((el) => {
                if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
                const st = window.getComputedStyle(el);
                return st.pointerEvents !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0.2;
              });
              const labelOf = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText || el.textContent]
                .map((s) => (s || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).join(' ');
              const hit = els.find((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.left > (window.innerWidth || 1280) * 0.45 && re.test(labelOf(el));
              });
              if (!hit) return null;
              hit.scrollIntoView({ block: 'center', inline: 'nearest' });
              const r = hit.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label: labelOf(hit) };
            })()`, true).catch(() => null)
          : null;
        if (thinkingBtn) {
          await realClick(win, thinkingBtn.x, thinkingBtn.y);
          await sleep(350);
        }
      }
    }

    for (let b = 0; b < 2; b++) {
      const backBtn = await findBtnRectInWin(win, `(l) => /(?:arrow_back|返回|back)/i.test(l)`);
      if (!backBtn) break;
      await realClick(win, backBtn.x, backBtn.y);
      await sleep(450);
    }
    return true;
  };

  const waitForFlowReady = async (timeoutMs = 15_000, opts = {}) => {
    const deadline = Date.now() + Math.max(400, timeoutMs);
    let attempts = 0;
    while (true) {
      attempts += 1;
      const win = getWin();
      const liveUrl = win && !win.isDestroyed() ? String(win.webContents.getURL() || '') : '';
      if (isFlowPageUrl(liveUrl)) {
        await ensureAgent();
        const ready = await agentCall('flowReadyState').catch(() => null);
        if (!ready || typeof ready !== 'object') return true;
        if (opts.requireProject) {
          if (ready.inProject && ready.hasComposer) return true;
        } else if (ready.hasComposer || ready.hasNewProjectBtn) {
          return true;
        }
      }
      if (Date.now() >= deadline || attempts >= 40) return false;
      await sleep(400);
    }
  };

  const ensureProjectSession = async (taskSlug, { mediaType, model, aspectRatio, thinkingLevel }) => {
    loadProjectRegistry();
    const projectSlot = resolveFlowProjectSlot(taskSlug);
    const liveWinNav = getWin();
    const rawNavUrl = liveWinNav && !liveWinNav.isDestroyed() ? String(liveWinNav.webContents.getURL() || '') : '';
    let currentProjectUrl = canonicalProjectUrl(rawNavUrl);

    if (currentProjectUrl && /\/edit\//i.test(rawNavUrl)) {
      await openUrl(currentProjectUrl);
      await waitForFlowReady(15_000, { requireProject: true });
    }

    if (projectSlot) {
      const mappedUrl = projectUrlByTaskSlug.get(projectSlot) || '';
      const currentSession = currentProjectUrl ? projectSessionState.get(currentProjectUrl) : null;
      if (mappedUrl && currentProjectUrl !== mappedUrl) {
        await openUrl(mappedUrl);
        await waitForFlowReady(15_000, { requireProject: true });
      } else if (!mappedUrl && currentProjectUrl && currentSession?.taskSlug && currentSession.taskSlug !== projectSlot) {
        await openUrl(FLOW_HOME_URL);
        await waitForFlowReady(15_000);
      }
    }

    const liveWinPre = getWin();
    currentProjectUrl = liveWinPre && !liveWinPre.isDestroyed()
      ? canonicalProjectUrl(liveWinPre.webContents.getURL())
      : '';
    if (liveWinPre && !liveWinPre.isDestroyed() && !currentProjectUrl) {
      const entered = await agentCall('flowEnterProject').catch(() => null);
      if (entered?.clickedNewProject) {
        await waitForFlowReady(15_000, { requireProject: true });
        await ensureAgent();
      }
    }

    const liveWinProject = getWin();
    currentProjectUrl = liveWinProject && !liveWinProject.isDestroyed()
      ? canonicalProjectUrl(liveWinProject.webContents.getURL())
      : '';
    const sessionKey = currentProjectUrl || (projectSlot ? projectSlot : '__flow_default__');
    const session = getOrCreateProjectSession(sessionKey, projectSlot);
    if (projectSlot && currentProjectUrl) {
      projectUrlByTaskSlug.set(projectSlot, currentProjectUrl);
      saveProjectRegistry();
    }

    const normalizedModel = mediaType === 'image' ? normalizeFlowImageModel(model) : (model || '');
    const normalizedThinkingLevel = mediaType === 'image' ? normalizeFlowThinkingLevel(thinkingLevel) : '';
    const settingsKey = `${mediaType}|${normalizedModel}|${aspectRatio}|${normalizedThinkingLevel}`;
    let skipSettingsInit = Boolean(session.settingsInitializedKey && session.settingsInitializedKey === settingsKey);
    const hasRealInput = Boolean(
      liveWinProject && !liveWinProject.isDestroyed()
      && typeof liveWinProject.webContents?.sendInputEvent === 'function',
    );
    if (!skipSettingsInit && hasRealInput && typeof liveWinProject.webContents?.executeJavaScript === 'function' && (normalizedModel || aspectRatio)) {
      const alreadyMatched = await liveWinProject.webContents.executeJavaScript(`(() => {
        const composer = document.querySelector('flow-base-prompt-box') || document.querySelector('flow-creative-agent-prompt-box') || document.body;
        const text = (composer?.innerText || '').replace(/\\s+/g, ' ');
        const wantModel = ${JSON.stringify(normalizedModel)};
        const wantRatio = ${JSON.stringify(aspectRatio)};
        const wantOne = ${JSON.stringify(mediaType === 'image')};
        const wantThinking = ${JSON.stringify(normalizedThinkingLevel)};
        if (wantModel && !text.toLowerCase().includes(wantModel.toLowerCase())) return false;
        if (wantRatio && !text.includes(wantRatio)) return false;
        if (wantOne && !/\\bx1\\b/i.test(text)) return false;
        if (wantThinking) {
          const thinkingMatch = wantThinking === 'Low'
            ? /(?:\\blow\\b|低)/i
            : wantThinking === 'Medium'
              ? /(?:\\bmedium\\b|中)/i
              : /(?:\\bhigh\\b|extra\\s*thorough|超级详尽|高)/i;
          if (!thinkingMatch.test(text)) return false;
        }
        return Boolean(wantModel || wantRatio);
      })()`, true).catch(() => false);
      if (alreadyMatched) {
        session.settingsInitializedKey = settingsKey;
        saveProjectRegistry();
        skipSettingsInit = true;
      }
    }
    if (!skipSettingsInit && hasRealInput && (normalizedModel || aspectRatio || normalizedThinkingLevel)) {
      const didRealSettings = await initFlowAgentSettingsReal(liveWinProject, {
        mediaType,
        model: normalizedModel,
        aspectRatio,
        thinkingLevel: normalizedThinkingLevel,
      });
      if (didRealSettings) {
        session.settingsInitializedKey = settingsKey;
        saveProjectRegistry();
        skipSettingsInit = true;
      }
    }
    return { session, sessionKey, settingsKey, skipSettingsInit };
  };

  const detectComposerErrorBanner = async (win) => {
    if (!win || win.isDestroyed() || typeof win.webContents?.executeJavaScript !== 'function') return null;
    return win.webContents.executeJavaScript(`(() => {
      const vh = window.innerHeight || 800;
      const hasErrorText = Array.from(document.querySelectorAll('div, span, p')).some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.top < vh - 340) return false;
        const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        return t.length <= 120 && /(?:出了点问题|请重试|something went wrong|please try again)/i.test(t);
      });
      if (!hasErrorText) return null;
      const retryBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.top < vh - 340 || el.disabled) return false;
        const l = [el.getAttribute('aria-label'), el.innerText, el.textContent].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
        return /(?:重试|retry)/i.test(l);
      });
      const r = retryBtn ? retryBtn.getBoundingClientRect() : null;
      return {
        hasError: true,
        retryBtn: r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null,
      };
    })()`, true).catch(() => null);
  };

  // --- Stage 2 & 3: Task-Start Batch Asset Preload + Zero-Reupload Attachment ---

  const ensureTaskAssetsPreloaded = async (win, session, preloadEntries) => {
    const dbgLog = (...args) => {
      if (process.env.COO_FLOW_DEBUG === '1') console.log('[flow-v7-preload]', ...args);
    };
    const dbg = win.webContents.debugger;
    const pickerUploadPred = `(l, el) => el.getBoundingClientRect().left > 120 && /(?:上传媒体|upload\\s*media)/i.test(l)`;
    let preloadedCount = 0;

    for (const entry of preloadEntries) {
      if (!entry?.path || !existsSync(entry.path)) continue;
      const cached = entry.digest ? session.projectAssets.get(entry.digest) : null;
      const knownUrls = cached?.normalizedUrls ?? [];

      const opened = await openAssetPicker(win);
      if (!opened) break;

      let existingRow = await findPickerAssetRow(win, entry.stem, knownUrls);
      if (!existingRow) {
        const switched = await switchPickerToUploadsTab(win);
        if (switched) {
          existingRow = await findPickerAssetRow(win, entry.stem, knownUrls);
        }
      }
      if (existingRow) {
        dbgLog(entry.filename, `already in project (${existingRow.matchedBy}); skipping preload upload`);
        if (entry.digest) {
          const mergedUrls = [...new Set([...knownUrls, ...(existingRow.urlKey ? [existingRow.urlKey] : [])])];
          session.projectAssets.set(entry.digest, {
            path: entry.path,
            filename: entry.filename,
            stem: entry.stem,
            normalizedUrls: mergedUrls,
            uploadedAt: cached?.uploadedAt ?? Date.now(),
          });
          saveProjectRegistry();
        }
        continue;
      }

      // Upload this missing asset ONCE into the project's asset library (without submitting any prompt yet).
      const discoveredUrlKeys = new Set();
      let completedInLibrary = false;
      for (let uploadAttempt = 0; uploadAttempt < 2 && !completedInLibrary; uploadAttempt++) {
        if (uploadAttempt > 0) {
          await sleep(3000);
          if (!(await openAssetPicker(win))) break;
        }
        const preUploadLib = await agentCall('flowListLibrary').catch(() => []);
        const preUploadUrls = new Set(Array.isArray(preUploadLib) ? preUploadLib.map((x) => x?.url).filter(Boolean) : []);
        const errCardsBefore = await countUploadErrorCards(win);

        let hitTransientErrorCard = false;
        const attachedHere = !dbg.isAttached();
        if (attachedHere) dbg.attach('1.3');
        try {
        await dbg.sendCommand('Page.enable').catch(() => {});
        await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
        let chooserHandled = false;
        const onChooser = async (_ev, method, params) => {
          if (method === 'Page.fileChooserOpened' && !chooserHandled) {
            chooserHandled = true;
            await dbg.sendCommand('DOM.setFileInputFiles', { backendNodeId: params.backendNodeId, files: [entry.path] }).catch(() => {});
          }
        };
        dbg.on('message', onChooser);

        try {
          const uploadBtn = await findBtnRectInWin(win, pickerUploadPred);
          if (uploadBtn) await realClick(win, uploadBtn.x, uploadBtn.y);
          await sleep(1600);

          const agreeBtn = await findBtnRectInWin(win, `(l) => /^(?:我同意|同意|i agree|agree)$/i.test(l)`);
          if (agreeBtn) {
            await realClick(win, agreeBtn.x, agreeBtn.y);
            await sleep(1400);
          }
          if (!chooserHandled) {
            const retryUploadBtn = await findBtnRectInWin(win, pickerUploadPred);
            if (retryUploadBtn) {
              await realClick(win, retryUploadBtn.x, retryUploadBtn.y);
              await sleep(1500);
            }
          }

          let newLibCount = 0;
          for (let w = 0; w < 60; w++) {
            const postLib = await agentCall('flowListLibrary').catch(() => []);
            if (Array.isArray(postLib)) {
              for (const item of postLib) {
                if (item?.url && !preUploadUrls.has(item.url)) {
                  session.uploadedLibraryUrls.add(item.url);
                  discoveredUrlKeys.add(normalizeFlowAssetKey(item.url));
                  newLibCount += 1;
                }
              }
            }
            const stillUploadingPct = await hasActiveUploadProgress(win);
            if (newLibCount > 0 && !stillUploadingPct && w >= 2) {
              completedInLibrary = true;
              break;
            }
            if (newLibCount === 0 && !stillUploadingPct && w >= 3) {
              const errCardsNow = await countUploadErrorCards(win);
              if (errCardsNow > errCardsBefore) {
                dbgLog(entry.filename, `transient Flow error card (attempt=${uploadAttempt + 1}); retrying`);
                hitTransientErrorCard = true;
                break;
              }
            }
            await sleep(1000);
          }
        } finally {
          dbg.removeListener('message', onChooser);
          await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
        }
        } finally {
          if (attachedHere && dbg.isAttached()) {
            try { dbg.detach(); } catch {}
          }
        }
        await closeAssetPicker(win);
        if (!hitTransientErrorCard) break;
      }

      if (completedInLibrary) {
        preloadedCount += 1;
        dbgLog(entry.filename, `preloaded into project library (urls=${discoveredUrlKeys.size})`);
        if (entry.digest) {
          session.projectAssets.set(entry.digest, {
            path: entry.path,
            filename: entry.filename,
            stem: entry.stem,
            normalizedUrls: [...discoveredUrlKeys],
            uploadedAt: Date.now(),
          });
          saveProjectRegistry();
        }
      }
    }

    await closeAssetPicker(win);
    // Clear any chips Flow auto-attached during upfront batch preload so Frame 1 starts with an exact clean composer.
    let chips = await getComposerChipState(win);
    for (let c = 0; c < 4 && chips.count > 0 && chips.clearBtn; c++) {
      await realClick(win, chips.clearBtn.x, chips.clearBtn.y);
      await sleep(450);
      chips = await getComposerChipState(win);
    }
    return { preloadedCount };
  };

  const ensureAndAttachAssetsReal = async (win, session, refEntries) => {
    const dbgLog = (...args) => {
      if (process.env.COO_FLOW_DEBUG === '1') console.log('[flow-v7]', ...args);
    };
    const dbg = win.webContents.debugger;
    const pickerUploadPred = `(l, el) => el.getBoundingClientRect().left > 120 && /(?:上传媒体|upload\\s*media)/i.test(l)`;
    let attachedCount = 0;
    let uploadedCount = 0;
    let reusedCount = 0;
    const missingNames = [];

    // Pre-check composer for stale auto-attached chips (e.g. Flow auto-attaches the previous generated image).
    const desiredKnownKeys = new Set();
    for (const entry of refEntries) {
      const cached = entry.digest ? session.projectAssets.get(entry.digest) : null;
      for (const u of cached?.normalizedUrls ?? []) desiredKnownKeys.add(normalizeFlowAssetKey(u));
    }
    let initialChips = await getComposerChipState(win);
    if (initialChips.count > 0) {
      const hasUnexpectedChip = initialChips.urlKeys.some((k) => !desiredKnownKeys.has(k));
      if (hasUnexpectedChip && initialChips.clearBtn) {
        for (let c = 0; c < 4 && initialChips.count > 0; c++) {
          await realClick(win, initialChips.clearBtn.x, initialChips.clearBtn.y);
          await sleep(450);
          initialChips = await getComposerChipState(win);
          if (!initialChips.clearBtn) break;
        }
      }
    }

    const attachFromPickerByRow = async (entry, knownUrls, chipsBefore) => {
      const opened = await openAssetPicker(win);
      if (!opened) return { ok: false, row: null };
      let row = await findPickerAssetRow(win, entry.stem, knownUrls);
      if (!row) {
        const switched = await switchPickerToUploadsTab(win);
        if (switched) {
          row = await findPickerAssetRow(win, entry.stem, knownUrls);
        }
      }
      if (!row) return { ok: false, row: null };
      await realClick(win, row.x, row.y);
      await sleep(550);
      let attached = (await countComposerRefChips(win)) > chipsBefore;
      if (!attached) {
        const addToPrompt = await findAddToPromptBtnInPicker(win);
        if (addToPrompt) {
          await realClick(win, addToPrompt.x, addToPrompt.y);
          await sleep(800);
          attached = (await countComposerRefChips(win)) > chipsBefore;
        }
      }
      await closeAssetPicker(win);
      return { ok: attached, row };
    };

    for (const entry of refEntries) {
      const chipStateBefore = await getComposerChipState(win);
      const chipsBefore = chipStateBefore.count;
      const cached = entry.digest ? session.projectAssets.get(entry.digest) : null;
      const knownUrls = cached?.normalizedUrls ?? [];

      // Fast path: Flow already pre-attached this exact desired asset as a composer chip (e.g., Step A output -> Step B baseImagePath).
      const stemPrefix = entry.stem ? entry.stem.slice(0, 14).toLowerCase() : '';
      const alreadyInComposer = (knownUrls.length > 0 && chipStateBefore.urlKeys.some((k) => knownUrls.includes(k)))
        || (Boolean(stemPrefix) && Array.isArray(chipStateBefore.labels) && chipStateBefore.labels.some((lbl) => lbl.includes(stemPrefix)));
      if (alreadyInComposer) {
        dbgLog(entry.filename, 'fast-path already attached in composer');
        attachedCount += 1;
        reusedCount += 1;
        continue;
      }

      const opened = await openAssetPicker(win);
      if (!opened) {
        missingNames.push(entry.filename);
        continue;
      }

      // Stage 2 check: is this exact reference already present in this project's asset pool or live picker?
      let existingRow = await findPickerAssetRow(win, entry.stem, knownUrls);
      if (!existingRow) {
        const switched = await switchPickerToUploadsTab(win);
        if (switched) {
          existingRow = await findPickerAssetRow(win, entry.stem, knownUrls);
        }
      }

      let reuseFallbackToUpload = false;
      if (existingRow) {
        // Primary reuse path: select existing asset in picker -> poll/click "添加到提示" (up to 2 tries) -> verify chip count increased.
        await realClick(win, existingRow.x, existingRow.y);
        await sleep(550);
        let attached = (await countComposerRefChips(win)) > chipsBefore;
        for (let addTry = 0; addTry < 2 && !attached; addTry++) {
          const addToPrompt = await findAddToPromptBtnInPicker(win);
          if (addToPrompt) {
            await realClick(win, addToPrompt.x, addToPrompt.y);
            await sleep(800);
            attached = (await countComposerRefChips(win)) > chipsBefore;
          } else if (addTry === 0) {
            await sleep(500);
          }
        }
        await closeAssetPicker(win);
        if (attached) {
          dbgLog(entry.filename, `reused via picker (${existingRow.matchedBy}) chips=${chipsBefore}->${await countComposerRefChips(win)}`);
          attachedCount += 1;
          reusedCount += 1;
          if (entry.digest) {
            const mergedUrls = [...new Set([...knownUrls, ...(existingRow.urlKey ? [existingRow.urlKey] : [])])];
            session.projectAssets.set(entry.digest, {
              path: entry.path,
              filename: entry.filename,
              stem: entry.stem,
              normalizedUrls: mergedUrls,
              uploadedAt: cached?.uploadedAt ?? Date.now(),
            });
            saveProjectRegistry();
          }
          continue;
        }
        // Stale picker row failed to attach: fall through ONCE into the single-file CDP upload path so 2-ref stories do not fail 0/2.
        dbgLog(entry.filename, 'reuse_click_failed_falling_back_to_upload', JSON.stringify({ existingRow, chipsBefore, chipsAfter: await countComposerRefChips(win) }));
        reuseFallbackToUpload = true;
        const reopenedForFallback = await openAssetPicker(win);
        if (!reopenedForFallback) {
          missingNames.push(`${entry.filename}(reuse_click_failed)`);
          continue;
        }
      }

      // Genuinely missing from this Flow project: upload ONCE via CDP FileChooser -> wait for 100% completion -> verify composer chip.
      // Retry ONCE if Google Flow returns a transient server-load error card ("Flow 目前的使用人数过多，请稍后重试").
      const discoveredUrlKeys = new Set();
      let uploadAttached = false;
      let uploadCompletedInLibrary = false;

      for (let uploadAttempt = 0; uploadAttempt < 2 && !uploadAttached; uploadAttempt++) {
        if (uploadAttempt > 0) {
          await sleep(3000);
          const reopened = await openAssetPicker(win);
          if (!reopened) break;
        }
        const preUploadLib = await agentCall('flowListLibrary').catch(() => []);
        const preUploadUrls = new Set(Array.isArray(preUploadLib) ? preUploadLib.map((x) => x?.url).filter(Boolean) : []);
        const errCardsBefore = await countUploadErrorCards(win);

        let hitTransientErrorCard = false;
        const attachedHere = !dbg.isAttached();
        if (attachedHere) dbg.attach('1.3');
        try {
        await dbg.sendCommand('Page.enable').catch(() => {});
        await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
        let chooserHandled = false;
        const onChooser = async (_ev, method, params) => {
          if (method === 'Page.fileChooserOpened' && !chooserHandled) {
            chooserHandled = true;
            await dbg.sendCommand('DOM.setFileInputFiles', { backendNodeId: params.backendNodeId, files: [entry.path] }).catch(() => {});
          }
        };
        dbg.on('message', onChooser);

        try {
          const uploadBtn = await findBtnRectInWin(win, pickerUploadPred);
          if (uploadBtn) await realClick(win, uploadBtn.x, uploadBtn.y);
          await sleep(1600);

          const agreeBtn = await findBtnRectInWin(win, `(l) => /^(?:我同意|同意|i agree|agree)$/i.test(l)`);
          if (agreeBtn) {
            await realClick(win, agreeBtn.x, agreeBtn.y);
            await sleep(1400);
          }
          if (!chooserHandled) {
            const retryUploadBtn = await findBtnRectInWin(win, pickerUploadPred);
            if (retryUploadBtn) {
              await realClick(win, retryUploadBtn.x, retryUploadBtn.y);
              await sleep(1500);
            }
          }

          let newLibCount = 0;
          let matchedOwnRow = false;
          for (let w = 0; w < 60; w++) {
            const postLib = await agentCall('flowListLibrary').catch(() => []);
            if (Array.isArray(postLib)) {
              for (const item of postLib) {
                if (item?.url && !preUploadUrls.has(item.url)) {
                  session.uploadedLibraryUrls.add(item.url);
                  discoveredUrlKeys.add(normalizeFlowAssetKey(item.url));
                  newLibCount += 1;
                }
              }
            }

            if ((await countComposerRefChips(win)) > chipsBefore) {
              uploadAttached = true;
              uploadCompletedInLibrary = true;
              break;
            }

            const pickerStillOpen = await isAssetPickerOpen(win);
            const stillUploadingPct = await hasActiveUploadProgress(win);

            if (pickerStillOpen) {
              // Only select and click "添加到提示" once THIS entry's own filename/URL row appears in the picker.
              const uploadedRow = await findPickerAssetRow(win, entry.stem, [...discoveredUrlKeys]);
              if (uploadedRow) {
                matchedOwnRow = true;
                if (uploadedRow.urlKey) discoveredUrlKeys.add(uploadedRow.urlKey);
                await realClick(win, uploadedRow.x, uploadedRow.y);
                await sleep(500);
                if ((await countComposerRefChips(win)) > chipsBefore) {
                  uploadAttached = true;
                  uploadCompletedInLibrary = true;
                  break;
                }
                const addToPrompt = await findAddToPromptBtnInPicker(win);
                if (addToPrompt) {
                  await realClick(win, addToPrompt.x, addToPrompt.y);
                  await sleep(800);
                  if ((await countComposerRefChips(win)) > chipsBefore) {
                    uploadAttached = true;
                    uploadCompletedInLibrary = true;
                    break;
                  }
                }
              } else if (newLibCount > 0 && !stillUploadingPct && w >= 4) {
                // Upload completed on the canvas while the open picker list stayed stale; close & reopen fresh picker to attach!
                dbgLog(entry.filename, `upload completed in library (w=${w}s, stale picker open); reopening fresh picker to attach`);
                uploadCompletedInLibrary = true;
                break;
              }
            } else if (newLibCount > 0 && !stillUploadingPct && w >= 2) {
              // Upload finished in the library while Flow auto-closed the picker; break out and explicitly attach via picker!
              dbgLog(entry.filename, `upload completed in library (w=${w}s, picker closed); attaching via picker`);
              uploadCompletedInLibrary = true;
              break;
            }

            if (newLibCount === 0 && !matchedOwnRow && !stillUploadingPct && w >= 3) {
              const errCardsNow = await countUploadErrorCards(win);
              if (errCardsNow > errCardsBefore) {
                dbgLog(entry.filename, `transient Flow error card detected (w=${w}s, attempt=${uploadAttempt + 1}); retrying`);
                hitTransientErrorCard = true;
                break;
              }
            }
            await sleep(1000);
          }

          if (!hitTransientErrorCard) {
            // Capture any late-rendering thumbnail URL of this uploaded reference so polling excludes it and future frames reuse it.
            for (let s = 0; s < 3; s++) {
              const postLib = await agentCall('flowListLibrary').catch(() => []);
              if (Array.isArray(postLib)) {
                for (const item of postLib) {
                  if (item?.url && !preUploadUrls.has(item.url)) {
                    session.uploadedLibraryUrls.add(item.url);
                    discoveredUrlKeys.add(normalizeFlowAssetKey(item.url));
                  }
                }
              }
              if (s < 2) await sleep(500);
            }
          }
        } finally {
          dbg.removeListener('message', onChooser);
          await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
        }
        } finally {
          if (attachedHere && dbg.isAttached()) {
            try { dbg.detach(); } catch {}
          }
        }

        await closeAssetPicker(win);
        if (!hitTransientErrorCard) break;
      }

      // If upload landed in Flow's library without auto-attaching a composer chip, attach it explicitly from the picker now!
      if (!uploadAttached && (uploadCompletedInLibrary || discoveredUrlKeys.size > 0)) {
        const picked = await attachFromPickerByRow(entry, [...discoveredUrlKeys], chipsBefore);
        if (picked.ok) {
          uploadAttached = true;
          if (picked.row?.urlKey) discoveredUrlKeys.add(picked.row.urlKey);
        }
      }

      if (uploadAttached) {
        dbgLog(entry.filename, `uploaded & attached (urls=${discoveredUrlKeys.size}) chips=${chipsBefore}->${await countComposerRefChips(win)}`);
        attachedCount += 1;
        uploadedCount += 1;
        if (entry.digest) {
          session.projectAssets.set(entry.digest, {
            path: entry.path,
            filename: entry.filename,
            stem: entry.stem,
            normalizedUrls: [...discoveredUrlKeys],
            uploadedAt: Date.now(),
          });
          saveProjectRegistry();
        }
      } else {
        missingNames.push(reuseFallbackToUpload ? `${entry.filename}(reuse_click_failed)` : entry.filename);
      }
    }

    const finalChips = await countComposerRefChips(win);
    return {
      ok: attachedCount === refEntries.length && finalChips >= refEntries.length,
      attachedCount,
      uploadedCount,
      reusedCount,
      finalChips,
      missingNames,
    };
  };

  const inspectCurrentFlow = async (expectedEmail = '') => {
    const win = getWin();
    if (!win || win.isDestroyed() || !isFlowPageUrl(win.webContents.getURL())) return null;
    await ensureAgent();
    return agentCall('flowInspect', [expectedEmail]).catch(() => null);
  };

  const switchFlowAccount = async (message = {}) => {
    const dir = mediaDir();
    const excludedAccounts = Array.isArray(message.excludedAccounts)
      ? message.excludedAccounts.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : [];
    const partitionMode = message.partitionMode === 'isolated' ? 'isolated' : 'shared';
    const pool = loadGeminiAccountPool(dir);
    const nowMs = Date.now();

    const win = getWin();
    if (!win || win.isDestroyed() || !isFlowPageUrl(win.webContents.getURL())) {
      await openUrl(FLOW_HOME_URL);
      await waitForFlowReady(15_000);
    }

    const beforeInspect = await inspectCurrentFlow();
    const fromEmail = normalizeEmail(beforeInspect?.account?.email || '');
    if (fromEmail && !isExcludedGeminiAccount(fromEmail, excludedAccounts)) {
      recordFlowAccountSeen(pool, {
        email: fromEmail,
        authUserIndex: beforeInspect?.account?.slotIndex ?? 0,
        creditsRemaining: beforeInspect?.creditsRemaining ?? null,
        partition,
      }, nowMs);
      if (message.markCurrentCooldown) {
        markFlowAccountCooldown(pool, { email: fromEmail }, {
          cooldownMs: Number.isFinite(message.cooldownMs) ? Number(message.cooldownMs) : undefined,
          reason: typeof message.reason === 'string' ? message.reason : 'flow_quota_or_credits',
        }, nowMs);
      }
    }

    const targetEmail = normalizeEmail(message.targetEmail || '');
    const picked = targetEmail
      ? {
          email: targetEmail,
          authUserIndex: pool.accounts?.[targetEmail]?.authUserIndex ?? 0,
          flowPartition: pool.accounts?.[targetEmail]?.flowPartition || partition,
        }
      : pickNextFlowAccount(pool, {
          excludedAccounts,
          currentEmail: fromEmail,
          excludeCurrent: Boolean(message.markCurrentCooldown || message.forceRotate || isExcludedGeminiAccount(fromEmail, excludedAccounts)),
          nowMs,
        });

    if (!picked) {
      pruneExcludedAccounts(pool, excludedAccounts);
      saveGeminiAccountPool(dir, pool, excludedAccounts);
      return {
        switched: false,
        allExhausted: true,
        fromEmail,
        partitionMode,
        earliestResetAt: earliestFlowCooldownResetIso(pool, excludedAccounts, nowMs),
        ...(partitionMode === 'isolated' ? { recommendedPartitions: DEFAULT_FLOW_ISOLATED_PARTITIONS } : {}),
      };
    }

    if (isExcludedGeminiAccount(picked.email, excludedAccounts)) {
      return {
        switched: false,
        reason: `target account ${picked.email} is in excludedAccounts`,
        fromEmail,
        partitionMode,
      };
    }

    await ensureAgent();
    const menuRes = await agentCall('flowSwitchAccountMenu', [picked.email]).catch(() => null);
    if (!menuRes?.ok && Number.isInteger(picked.authUserIndex)) {
      await openUrl(buildFlowSlotUrl(picked.authUserIndex));
      await waitForFlowReady(15_000);
    } else if (menuRes?.clicked) {
      await waitForFlowReady(15_000);
    }

    const afterInspect = await inspectCurrentFlow(picked.email);
    const activeEmail = normalizeEmail(afterInspect?.account?.email || '');
    if (activeEmail && !isExcludedGeminiAccount(activeEmail, excludedAccounts)) {
      recordFlowAccountSeen(pool, {
        email: activeEmail,
        authUserIndex: afterInspect?.account?.slotIndex ?? picked.authUserIndex ?? 0,
        creditsRemaining: afterInspect?.creditsRemaining ?? null,
        partition: partitionMode === 'isolated' ? (picked.flowPartition || DEFAULT_FLOW_ISOLATED_PARTITIONS[0]) : partition,
      }, Date.now());
    }
    pruneExcludedAccounts(pool, excludedAccounts);
    saveGeminiAccountPool(dir, pool, excludedAccounts);

    const page = await state().catch(() => null);
    if (!activeEmail) {
      return {
        switched: false,
        reason: 'unable_to_verify_active_account',
        fromEmail,
        email: '',
        targetEmail: picked.email,
        authUserIndex: afterInspect?.account?.slotIndex ?? null,
        creditsRemaining: afterInspect?.creditsRemaining ?? null,
        partitionMode,
        ...(partitionMode === 'isolated' ? { recommendedPartition: picked.flowPartition || DEFAULT_FLOW_ISOLATED_PARTITIONS[0] } : {}),
        state: page,
      };
    }
    if (activeEmail === fromEmail && fromEmail && targetEmail !== fromEmail) {
      return {
        switched: false,
        reason: 'account_unchanged_after_switch',
        fromEmail,
        email: activeEmail,
        targetEmail: picked.email,
        authUserIndex: afterInspect?.account?.slotIndex ?? picked.authUserIndex ?? 0,
        creditsRemaining: afterInspect?.creditsRemaining ?? null,
        partitionMode,
        state: page,
      };
    }
    const switched = Boolean(
      !isExcludedGeminiAccount(activeEmail, excludedAccounts)
      && (activeEmail === picked.email || activeEmail !== fromEmail),
    );
    return {
      switched,
      fromEmail,
      email: activeEmail,
      authUserIndex: afterInspect?.account?.slotIndex ?? picked.authUserIndex ?? 0,
      creditsRemaining: afterInspect?.creditsRemaining ?? null,
      partitionMode,
      state: page,
    };
  };

  const generateFlowMedia = async (message = {}) => {
    const prompt = typeof message.prompt === 'string' ? message.prompt.trim() : '';
    if (!prompt || prompt.length > 4000) throw new Error('prompt must be 1 to 4000 characters');

    const refImages = Array.isArray(message.referenceImages)
      ? message.referenceImages.filter((p) => typeof p === 'string' && p.trim() && existsSync(p.trim())).map((p) => p.trim()).slice(0, 8)
      : [];
    const refEntries = refImages.map((path) => {
      const filename = basename(path);
      return {
        path,
        filename,
        stem: filename.replace(/\.[^.]+$/, ''),
        digest: fileSha256(path),
      };
    });
    const taskRefDigests = new Set(refEntries.map((r) => r.digest).filter(Boolean));
    for (const d of taskRefDigests) recentUploadedRefDigests.add(d);

    const mediaType = resolveMediaType(message.mediaType, message.mode);
    const mode = resolveMode(message.mode, mediaType, refImages.length > 0);
    const taskId = typeof message.taskId === 'string' && message.taskId.trim() ? message.taskId.trim() : randomUUID();
    const promptDigest = typeof message.promptDigest === 'string' && /^[a-f0-9]{64}$/.test(message.promptDigest)
      ? message.promptDigest
      : createHash('sha256').update(prompt).digest('hex');
    const excludedAccounts = Array.isArray(message.excludedAccounts)
      ? message.excludedAccounts.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : [];
    const autoSwitchOnQuota = message.autoSwitchOnQuota !== false;
    const partitionMode = message.partitionMode === 'isolated' ? 'isolated' : 'shared';
    const taskSlug = sanitizeSegment(message.taskSlug || '', '');

    const win = getWin();
    if (!win || win.isDestroyed() || !isFlowPageUrl(win.webContents.getURL())) {
      await openUrl(FLOW_HOME_URL);
      await waitForFlowReady(15_000);
    }

    const maxAttempts = autoSwitchOnQuota ? 4 : 1;
    let switchedFromEmail = '';
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await ensureAgent();
      const inspected = await inspectCurrentFlow();
      const activeEmail = normalizeEmail(inspected?.account?.email || '');

      if (activeEmail && isExcludedGeminiAccount(activeEmail, excludedAccounts)) {
        const sw = await switchFlowAccount({ excludedAccounts, forceRotate: true, partitionMode, reason: 'excluded_account' });
        if (!sw.switched) {
          return {
            submitted: false,
            waitingQuota: true,
            allAccountsExhausted: true,
            reason: `active account ${activeEmail} is excluded and no eligible Flow account is available`,
            task: { taskId, promptDigest, mediaType, mode, status: 'failed' },
          };
        }
        switchedFromEmail = switchedFromEmail || activeEmail;
        continue;
      }

      if (inspected?.errors?.needsHumanVerification) {
        return {
          submitted: false,
          status: 'NEEDS_HUMAN_VERIFICATION',
          reason: inspected.errors.reason || 'Human verification required on Google Flow',
          signals: inspected.errors.signals,
          accountEmail: activeEmail,
          task: { taskId, promptDigest, mediaType, mode, status: 'NEEDS_HUMAN_VERIFICATION' },
        };
      }

      const isQuotaOrCredits = Array.isArray(inspected?.errors?.signals)
        && inspected.errors.signals.some((s) => s === 'credits_exhausted' || s === 'quota_exhausted' || s === 'permission_denied');
      if (isQuotaOrCredits) {
        if (autoSwitchOnQuota && attempt + 1 < maxAttempts) {
          const sw = await switchFlowAccount({
            excludedAccounts,
            markCurrentCooldown: true,
            partitionMode,
            reason: inspected.errors.reason || 'flow_pre_submit_quota',
          });
          if (sw.switched) {
            switchedFromEmail = switchedFromEmail || activeEmail;
            continue;
          }
          return {
            submitted: false,
            waitingQuota: true,
            allAccountsExhausted: true,
            earliestResetAt: sw.earliestResetAt,
            reason: inspected.errors.reason || 'all Flow accounts are on cooldown or out of credits',
            task: { taskId, promptDigest, mediaType, mode, status: 'waiting_quota' },
          };
        }
        return {
          submitted: false,
          waitingQuota: true,
          reason: inspected.errors.reason || 'Flow credits or quota exhausted',
          task: { taskId, promptDigest, mediaType, mode, status: 'waiting_quota' },
        };
      }

      const requestedModel = mediaType === 'image'
        ? normalizeFlowImageModel(message.model)
        : (typeof message.model === 'string' && message.model.trim() ? message.model.trim() : '');
      const requestedThinkingLevel = mediaType === 'image'
        ? normalizeFlowThinkingLevel(message.thinkingLevel)
        : '';
      const aspectRatio = typeof message.aspectRatio === 'string' ? message.aspectRatio.trim() : '';

      // Stage 1: Project Session & Agent Settings
      const { session, sessionKey, settingsKey, skipSettingsInit } = await ensureProjectSession(taskSlug, {
        mediaType,
        model: requestedModel,
        aspectRatio,
        thinkingLevel: requestedThinkingLevel,
      });

      // Stage 2 & 3: Task-Start Batch Asset Preload + Zero-Reupload Composer Attachment
      const preloadPaths = Array.isArray(message.preloadReferenceImages)
        ? message.preloadReferenceImages.filter((p) => typeof p === 'string' && p.trim() && existsSync(p.trim())).map((p) => p.trim()).slice(0, 10)
        : [];
      const preloadEntries = preloadPaths.map((path) => {
        const filename = basename(path);
        const digest = fileSha256(path);
        if (digest) recentUploadedRefDigests.add(digest);
        return {
          path,
          filename,
          stem: filename.replace(/\.[^.]+$/, ''),
          digest,
        };
      });

      let preloadedReferencesCount = 0;
      let attachedReferencesCount = 0;
      let uploadedReferencesCount = 0;
      let reusedReferencesCount = 0;
      let attachedReferenceDigests = [];

      if (refEntries.length > 0 || preloadEntries.length > 0) {
        const liveWin = getWin();
        const canRealInput = Boolean(
          liveWin && !liveWin.isDestroyed()
          && typeof liveWin.webContents?.sendInputEvent === 'function'
          && liveWin.webContents?.debugger,
        );

        if (canRealInput) {
          if (preloadEntries.length > 0) {
            const preloadRes = await ensureTaskAssetsPreloaded(liveWin, session, preloadEntries);
            preloadedReferencesCount = preloadRes.preloadedCount;
          }
          if (refEntries.length > 0) {
            const attachRes = await ensureAndAttachAssetsReal(liveWin, session, refEntries);
            attachedReferencesCount = attachRes.attachedCount;
            uploadedReferencesCount = attachRes.uploadedCount;
            reusedReferencesCount = attachRes.reusedCount;
            if (!attachRes.ok) {
              return {
                submitted: false,
                failureKind: 'ui_control_error',
                reason: `Google Flow attached ${attachRes.attachedCount}/${refEntries.length} referenceImages (chips=${attachRes.finalChips}; missing: ${attachRes.missingNames.join(', ') || 'unknown'})`,
                task: { taskId, promptDigest, mediaType, mode, status: 'failed' },
              };
            }
            attachedReferenceDigests = refEntries.map((entry) => entry.digest).filter(Boolean);
          }
        } else if (refEntries.length > 0) {
          // Headless unit-test fallback (no sendInputEvent): attach via direct file input with SHA-256 tracking.
          const pendingPaths = refEntries.map((entry) => entry.path);
          const preUploadLib = await agentCall('flowListLibrary').catch(() => []);
          const preUploadUrls = new Set(Array.isArray(preUploadLib) ? preUploadLib.map((x) => x?.url).filter(Boolean) : []);
          const uploadToken = `coo-flow-upload-${randomUUID()}`;
          const marked = liveWin && !liveWin.isDestroyed() && typeof liveWin.webContents?.executeJavaScript === 'function'
            ? await liveWin.webContents.executeJavaScript(`(() => {
                const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((el) => el.isConnected && !el.disabled);
                const pick = inputs.find((el) => /image/i.test(el.accept || '')) || inputs[0];
                if (!pick) return false;
                pick.setAttribute('data-coo-upload-token', ${JSON.stringify(uploadToken)});
                return true;
              })()`, true).catch(() => false)
            : false;
          if (!marked) {
            return {
              submitted: false,
              failureKind: 'ui_control_error',
              reason: 'could not locate Google Flow file input for referenceImages',
              task: { taskId, promptDigest, mediaType, mode, status: 'failed' },
            };
          }
          try {
            await setFileInputFiles(liveWin.webContents.debugger, uploadToken, pendingPaths, { webContents: liveWin.webContents });
            await sleep(2000);
          } finally {
            await liveWin.webContents.executeJavaScript(`document.querySelector('input[type="file"][data-coo-upload-token="${uploadToken}"]')?.removeAttribute('data-coo-upload-token')`, true).catch(() => undefined);
          }
          const postUploadLib = await agentCall('flowListLibrary').catch(() => []);
          if (Array.isArray(postUploadLib)) {
            for (const item of postUploadLib) {
              if (item?.url && !preUploadUrls.has(item.url)) {
                session.uploadedLibraryUrls.add(item.url);
              }
            }
          }
          for (const entry of refEntries) {
            if (entry.digest) {
              const prev = session.projectAssets.get(entry.digest);
              if (prev) reusedReferencesCount += 1;
              else {
                uploadedReferencesCount += 1;
                session.projectAssets.set(entry.digest, {
                  path: entry.path,
                  filename: entry.filename,
                  stem: entry.stem,
                  normalizedUrls: [],
                  uploadedAt: Date.now(),
                });
                saveProjectRegistry();
              }
            }
          }
          attachedReferencesCount = refEntries.length;
          attachedReferenceDigests = refEntries.map((entry) => entry.digest).filter(Boolean);
        }
      }

      // Stage 4: Compose & Submit
      const effectivePrompt = mediaType === 'image' && !/^(?:generate|create|please\s+generate|请立刻生成|请生成|生成)/i.test(prompt)
        ? `Generate 1 ${aspectRatio || '3:4'} image${refEntries.length ? ' using the attached reference images' : ''} (do not ask follow-up questions; generate immediately):\n${prompt}`.slice(0, 4000)
        : prompt;

      const prep = await agentCall('flowPreparePrompt', [effectivePrompt, {
        mediaType,
        mode,
        model: requestedModel,
        aspectRatio,
        ...(requestedThinkingLevel ? { thinkingLevel: requestedThinkingLevel } : {}),
        skipSettingsInit,
      }]);
      if (prep?.status === 'NEEDS_HUMAN_VERIFICATION') {
        return {
          submitted: false,
          status: 'NEEDS_HUMAN_VERIFICATION',
          reason: prep.reason || 'Human verification required',
          signals: prep.signals || ['needs_human_verification'],
          accountEmail: activeEmail,
          task: { taskId, promptDigest, mediaType, mode, status: 'NEEDS_HUMAN_VERIFICATION' },
        };
      }
      if (!prep?.ok) {
        return {
          submitted: false,
          failureKind: 'ui_control_error',
          reason: prep?.reason || 'could not prepare Google Flow prompt',
          task: { taskId, promptDigest, mediaType, mode, status: 'failed' },
        };
      }

      const liveWinSubmit = getWin();
      let usedRealClick = false;
      let preSubmitBaselineUrls = null;
      let preSubmitPolicyFailureCount = null;
      const hasRealInput = Boolean(
        liveWinSubmit && !liveWinSubmit.isDestroyed()
        && typeof liveWinSubmit.webContents?.sendInputEvent === 'function',
      );
      if (hasRealInput) {
        const cx = typeof prep.composerX === 'number' ? prep.composerX : prep.x;
        const cy = typeof prep.composerY === 'number' ? prep.composerY : prep.y;
        if (typeof cx === 'number' && typeof cy === 'number' && typeof liveWinSubmit.webContents?.executeJavaScript === 'function') {
          await realClick(liveWinSubmit, cx, cy);
          await sleep(150);
          await liveWinSubmit.webContents.executeJavaScript(`((text) => {
            document.execCommand('selectAll', false);
            document.execCommand('insertText', false, text);
          })(${JSON.stringify(effectivePrompt)})`, true).catch(() => {});
          await sleep(400);
        }

        let submitX = typeof prep?.submitX === 'number' ? prep.submitX : null;
        let submitY = typeof prep?.submitY === 'number' ? prep.submitY : null;
        if (submitX === null || submitY === null) {
          const freshSubmit = await agentCall('flowFindSubmitRect').catch(() => null);
          if (typeof freshSubmit?.submitX === 'number' && typeof freshSubmit?.submitY === 'number') {
            submitX = freshSubmit.submitX;
            submitY = freshSubmit.submitY;
          }
        }

        if (submitX !== null && submitY !== null) {
          const preLib = await agentCall('flowListLibrary').catch(() => null);
          if (Array.isArray(preLib)) {
            preSubmitBaselineUrls = preLib.map((x) => x?.url).filter((u) => typeof u === 'string' && u);
          }
          const prePolicyCount = await agentCall('flowCountPolicyFailureCards').catch(() => null);
          if (typeof prePolicyCount === 'number' && Number.isFinite(prePolicyCount)) {
            preSubmitPolicyFailureCount = prePolicyCount;
          }
          await realClick(liveWinSubmit, submitX, submitY);
          usedRealClick = true;

          await sleep(2000);
          const remainingLen = await agentCall('flowComposerTextLength').catch(() => 0);
          if (typeof remainingLen === 'number' && remainingLen > 30) {
            await pressKey(liveWinSubmit, 'Return');
            await sleep(1500);
            const remainingAfterEnter = await agentCall('flowComposerTextLength').catch(() => 0);
            if (typeof remainingAfterEnter === 'number' && remainingAfterEnter > 30) {
              return {
                submitted: false,
                failureKind: 'ui_control_error',
                reason: `Google Flow prompt composer did not clear after submit (${remainingAfterEnter} chars remaining)`,
                task: { taskId, promptDigest, mediaType, mode, status: 'failed' },
              };
            }
          }
        }
      }

      const submitted = await agentCall('flowSubmitTask', [taskId, {
        mediaType,
        mode,
        prompt: effectivePrompt,
        ...(aspectRatio ? { aspectRatio } : {}),
        expectedEmail: activeEmail,
        ...(usedRealClick ? { alreadyClicked: true } : {}),
        ...(Array.isArray(preSubmitBaselineUrls) ? { baselineUrls: preSubmitBaselineUrls } : {}),
        ...(typeof preSubmitPolicyFailureCount === 'number' ? { baselinePolicyFailureCount: preSubmitPolicyFailureCount } : {}),
        ...(session.uploadedLibraryUrls.size > 0 ? { excludedUrls: [...session.uploadedLibraryUrls] } : {}),
      }]);

      if (submitted?.status === 'NEEDS_HUMAN_VERIFICATION') {
        return {
          submitted: false,
          status: 'NEEDS_HUMAN_VERIFICATION',
          reason: submitted.reason || 'Human verification required',
          signals: submitted.signals || ['needs_human_verification'],
          accountEmail: activeEmail,
          task: { taskId, promptDigest, mediaType, mode, status: 'NEEDS_HUMAN_VERIFICATION' },
        };
      }

      if (submitted?.submitted === true) {
        if (session.settingsInitializedKey !== settingsKey) {
          session.settingsInitializedKey = settingsKey;
          saveProjectRegistry();
        }
        const nowMs = Date.now();
        if (activeEmail) {
          const pool = loadGeminiAccountPool(mediaDir());
          recordFlowAccountSeen(pool, {
            email: activeEmail,
            authUserIndex: inspected?.account?.slotIndex ?? 0,
            creditsRemaining: submitted.creditsRemaining ?? inspected?.creditsRemaining ?? null,
            partition,
          }, nowMs);
          pruneExcludedAccounts(pool, excludedAccounts);
          saveGeminiAccountPool(mediaDir(), pool, excludedAccounts);
        }
        const liveWin = getWin();
        const pageUrl = liveWin && !liveWin.isDestroyed() ? liveWin.webContents.getURL() : FLOW_HOME_URL;
        const record = {
          taskId,
          promptDigest,
          mediaType,
          mode,
          status: 'prompt_submitted',
          accountEmail: activeEmail,
          creditsRemaining: submitted.creditsRemaining ?? inspected?.creditsRemaining ?? null,
          items: [],
          taskSlug,
          projectKey: sessionKey,
          refDigests: taskRefDigests,
          pageUrl,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        flowTasks.set(taskId, record);
        while (flowTasks.size > FLOW_TASK_MAX) {
          flowTasks.delete(flowTasks.keys().next().value);
        }
        return {
          submitted: true,
          task: publicTask(record),
          accountEmail: activeEmail,
          preloadedReferencesCount,
          attachedReferencesCount,
          uploadedReferencesCount,
          reusedReferencesCount,
          ...(attachedReferenceDigests.length ? { attachedReferenceDigests } : {}),
          ...(switchedFromEmail ? { switchedFromEmail } : {}),
        };
      }

      const postQuota = Array.isArray(submitted?.signals)
        && submitted.signals.some((s) => s === 'credits_exhausted' || s === 'quota_exhausted' || s === 'permission_denied');
      if (postQuota && autoSwitchOnQuota && attempt + 1 < maxAttempts) {
        const sw = await switchFlowAccount({
          excludedAccounts,
          markCurrentCooldown: true,
          partitionMode,
          reason: submitted.reason || 'flow_post_submit_quota',
        });
        if (sw.switched) {
          switchedFromEmail = switchedFromEmail || activeEmail;
          continue;
        }
      }
      return {
        submitted: false,
        failureKind: postQuota ? 'quota_exhausted' : 'ui_control_error',
        ...(postQuota ? { waitingQuota: true } : {}),
        reason: submitted?.reason || 'Google Flow submission did not confirm',
        task: { taskId, promptDigest, mediaType, mode, status: postQuota ? 'waiting_quota' : 'failed' },
      };
    }

    return {
      submitted: false,
      waitingQuota: true,
      allAccountsExhausted: true,
      task: { taskId, promptDigest, mediaType, mode, status: 'waiting_quota' },
    };
  };

  const flowTaskStatus = async (message = {}) => {
    const taskId = typeof message.taskId === 'string' ? message.taskId.trim() : '';
    const task = flowTasks.get(taskId);
    if (!task) {
      return { taskId, status: 'unknown', reason: 'Flow task not found in current session', items: [] };
    }
    if (['media_available', 'failed', 'NEEDS_HUMAN_VERIFICATION'].includes(task.status)) {
      return publicTask(task);
    }

    await ensureAgent();
    const polled = await agentCall('flowPollTask', [taskId, task.accountEmail || '']).catch(() => null);
    if (!polled) {
      return publicTask(task);
    }

    if (polled.confirmRect && typeof polled.confirmRect.x === 'number' && typeof polled.confirmRect.y === 'number') {
      const liveWinConfirm = getWin();
      if (liveWinConfirm && !liveWinConfirm.isDestroyed() && typeof liveWinConfirm.webContents?.sendInputEvent === 'function') {
        await realClick(liveWinConfirm, polled.confirmRect.x, polled.confirmRect.y);
      }
    }

    if (polled.status === 'NEEDS_HUMAN_VERIFICATION') {
      task.status = 'NEEDS_HUMAN_VERIFICATION';
      task.reason = polled.reason || 'Human verification required';
      task.updatedAt = Date.now();
      return { ...publicTask(task), signals: polled.signals || ['needs_human_verification'] };
    }

    if (polled.status === 'media_available' && Array.isArray(polled.items) && polled.items.length > 0) {
      task.status = 'media_available';
      task.items = polled.items;
      task.creditsRemaining = polled.creditsRemaining ?? task.creditsRemaining;
      task.updatedAt = Date.now();
      if (task.accountEmail) {
        const pool = loadGeminiAccountPool(mediaDir());
        recordFlowAccountSuccess(pool, task.accountEmail, { creditsRemaining: task.creditsRemaining }, Date.now());
        saveGeminiAccountPool(mediaDir(), pool);
      }
      return publicTask(task);
    }

    if (polled.status === 'failed') {
      task.status = 'failed';
      task.failureKind = typeof polled.failureKind === 'string' && polled.failureKind ? polled.failureKind : undefined;
      task.reason = polled.reason || 'Flow generation failed';
      task.updatedAt = Date.now();
      const signals = Array.isArray(polled.signals) ? polled.signals : [];
      const shouldSwitchAccount = signals.some((s) => s === 'credits_exhausted' || s === 'quota_exhausted' || s === 'permission_denied');
      if (shouldSwitchAccount && task.accountEmail) {
        const pool = loadGeminiAccountPool(mediaDir());
        markFlowAccountCooldown(pool, { email: task.accountEmail }, { reason: task.reason }, Date.now());
        saveGeminiAccountPool(mediaDir(), pool);
      }
      return { ...publicTask(task), signals, shouldSwitchAccount };
    }

    // Detect transient Flow composer error banner ("出了点问题，请重试。") and click Retry once instead of hanging until timeout.
    const liveWinErr = getWin();
    if (liveWinErr && !liveWinErr.isDestroyed() && typeof liveWinErr.webContents?.sendInputEvent === 'function') {
      const errBanner = await detectComposerErrorBanner(liveWinErr);
      if (errBanner?.hasError) {
        if (!task.autoRetried && errBanner.retryBtn) {
          task.autoRetried = true;
          task.createdAt = Date.now();
          await realClick(liveWinErr, errBanner.retryBtn.x, errBanner.retryBtn.y);
          await sleep(1500);
          task.status = 'generating';
          task.updatedAt = Date.now();
          return publicTask(task);
        }
        task.status = 'failed';
        task.reason = 'Google Flow composer reported "出了点问题，请重试" (retry exhausted)';
        task.updatedAt = Date.now();
        return publicTask(task);
      }
    }

    const timeoutMs = task.mediaType === 'video' ? FLOW_VIDEO_TIMEOUT_MS : FLOW_IMAGE_TIMEOUT_MS;
    const elapsedMs = Date.now() - task.createdAt;
    if (elapsedMs >= timeoutMs) {
      const session = task.projectKey ? projectSessionState.get(task.projectKey) : null;
      const excluded = session?.uploadedLibraryUrls ?? new Set();
      const library = await agentCall('flowListLibrary').catch(() => []);
      const matching = Array.isArray(library)
        ? library.filter((item) => item && item.mediaType === task.mediaType && item.completed && !excluded.has(item.url))
        : [];
      if (matching.length > 0) {
        task.status = 'media_available';
        task.items = matching.slice(-2);
        task.updatedAt = Date.now();
        return { ...publicTask(task), recoveredFromLibrary: true };
      }
      task.status = 'failed';
      task.reason = `flow_generation_timeout (>${Math.round(elapsedMs / 1000)}s; verified Flow Library empty)`;
      task.updatedAt = Date.now();
      return publicTask(task);
    }

    task.status = polled.status === 'generating' ? 'generating' : task.status;
    task.creditsRemaining = polled.creditsRemaining ?? task.creditsRemaining;
    task.updatedAt = Date.now();
    return publicTask(task);
  };

  const saveFlowMedia = async (message = {}) => {
    const dir = mediaDir();
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('the media directory is unavailable');
    await ensureAgent();

    const taskId = typeof message.taskId === 'string' ? message.taskId.trim() : '';
    const task = taskId ? flowTasks.get(taskId) : null;
    const session = task?.projectKey ? projectSessionState.get(task.projectKey) : null;
    const excludedUrls = session?.uploadedLibraryUrls ?? new Set();
    let items = Array.isArray(task?.items) && task.items.length > 0 ? task.items : [];
    if (items.length === 0) {
      const library = await agentCall('flowListLibrary').catch(() => []);
      if (Array.isArray(library)) {
        const wantType = task?.mediaType || (message.mediaType === 'image' ? 'image' : '');
        items = library.filter((item) => item && item.completed && !excludedUrls.has(item.url) && (!wantType || item.mediaType === wantType));
      }
    }
    if (items.length === 0) {
      throw new Error('no completed Google Flow media item is available to save');
    }

    const idx = Number.isInteger(message.index) && message.index >= 0 ? Math.min(message.index, items.length - 1) : 0;
    const chosen = items[idx];
    const maxBytes = chosen.mediaType === 'video' ? MAX_FLOW_VIDEO_BYTES : MAX_FLOW_IMAGE_BYTES;
    // Upgrade Google Flow grid thumbnail URLs (=s512-rw) to full-resolution (=s0) when downloading images.
    const fullSizeUrl = chosen.mediaType === 'image' && /\/asb\/[^?]+=[a-z0-9_-]+$/i.test(chosen.url)
      ? chosen.url.replace(/=[a-z0-9_-]+$/i, '=s0')
      : chosen.url;
    let fetched = await agentCall('flowFetchMediaBytes', [fullSizeUrl, maxBytes]);
    if ((!fetched?.ok || typeof fetched.base64 !== 'string' || !fetched.base64) && fullSizeUrl !== chosen.url) {
      fetched = await agentCall('flowFetchMediaBytes', [chosen.url, maxBytes]);
    }
    if (!fetched?.ok || typeof fetched.base64 !== 'string' || !fetched.base64) {
      throw new Error(fetched?.reason || 'failed to fetch Google Flow media bytes');
    }
    const bytes = Buffer.from(fetched.base64, 'base64');
    if (bytes.length === 0 || bytes.length > maxBytes) {
      throw new Error(`downloaded Flow media size out of range (${bytes.length} bytes)`);
    }

    const digest = createHash('sha256').update(bytes).digest('hex');
    const knownRefDigests = new Set([
      ...(task?.refDigests ? [...task.refDigests] : []),
      ...(session?.projectAssets ? [...session.projectAssets.keys()] : []),
      ...recentUploadedRefDigests,
      ...recentSavedStepADigests,
      ...(Array.isArray(message.blockedDigests) ? message.blockedDigests.filter((d) => typeof d === 'string' && d) : []),
    ]);
    for (const proj of projectSessionState.values()) {
      if (proj?.projectAssets) {
        for (const d of proj.projectAssets.keys()) knownRefDigests.add(d);
      }
    }
    if (knownRefDigests.has(digest)) {
      throw new Error(`refused to save uploaded reference image as generated output (${digest.slice(0, 12)})`);
    }

    const ext = extForMime(fetched.mime, chosen.mediaType);
    const taskSlug = sanitizeSegment(message.taskSlug || task?.taskSlug || '', '');
    const stage = message.stage === 'final' ? 'final' : 'versions';
    const rawName = sanitizeSegment(message.versionName || message.label || '', '');
    const fileName = rawName ? `${rawName}.${ext}` : `flow-${chosen.mediaType}-${Date.now()}-${digest.slice(0, 8)}.${ext}`;
    if (message.isStepA === true || /stepA/i.test(rawName)) {
      recentSavedStepADigests.add(digest);
    }

    const targetDir = taskSlug ? join(dir, 'tasks', taskSlug, stage) : dir;
    mkdirSync(targetDir, { recursive: true });
    const fullPath = join(targetDir, fileName);
    writeFileSync(fullPath, bytes);
    const relPath = taskSlug ? join('tasks', taskSlug, stage, fileName) : fileName;

    // Register the saved generated output in this Flow project's asset pool so two-step Step B (baseImagePath) reuses it directly with 0 re-upload.
    if (session && chosen.url) {
      const urlKey = normalizeFlowAssetKey(chosen.url);
      if (urlKey) {
        session.projectAssets.set(digest, {
          path: fullPath,
          filename: fileName,
          stem: fileName.replace(/\.[^.]+$/, ''),
          normalizedUrls: [urlKey],
          uploadedAt: Date.now(),
        });
        saveProjectRegistry();
      }
    }

    return {
      ok: true,
      file: relPath,
      path: fullPath,
      mediaType: chosen.mediaType,
      mime: fetched.mime || (chosen.mediaType === 'video' ? 'video/mp4' : 'image/png'),
      bytes: bytes.length,
      digest,
      width: chosen.width || 0,
      height: chosen.height || 0,
    };
  };

  return {
    generateFlowMedia,
    flowTaskStatus,
    saveFlowMedia,
    switchFlowAccount,
  };
}

module.exports = {
  FLOW_HOME_URL,
  DEFAULT_FLOW_IMAGE_MODEL,
  DEFAULT_FLOW_IMAGE_THINKING_LEVEL,
  createFlowOpsHandlers,
  isFlowPageUrl,
  canonicalProjectUrl,
  normalizeFlowAssetKey,
  resolveFlowProjectSlot,
};
