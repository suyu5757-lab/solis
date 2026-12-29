/**
 * Stagehand-style Selector Cache + A11y Self-Healing Locator for Electron `webContents`.
 *
 * Lookup order for every critical UI element (title input, body editor, music picker, publish button):
 *   Path 1 (Cached Fast Path): reuse the last verified CSS selector if still visible & enabled.
 *   Path 2 (Primary Selector Chain): probe curated DOM selectors and cache the winning selector.
 *   Path 3 (A11y Tree Self-Healing): fall back to semantic ARIA roles, labels, placeholders, and
 *          accessible names, synthesize a stable CSS selector, and update the cache for future runs.
 */

const DEFAULT_TTL_MS = 30 * 60_000;

class SelectorCache {
  constructor(ttlMs = DEFAULT_TTL_MS) {
    this.ttlMs = ttlMs;
    this.entries = new Map();
    this.stats = { cacheHits: 0, selectorHits: 0, healedHits: 0, misses: 0 };
  }

  _key(origin, name) {
    return `${String(origin || 'default')}::${String(name)}`;
  }

  get(origin, name, now = Date.now()) {
    const key = this._key(origin, name);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (now - entry.updatedAt > this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  set(origin, name, selector, source = 'selector', now = Date.now()) {
    if (!selector || typeof selector !== 'string') return;
    const key = this._key(origin, name);
    const prev = this.entries.get(key);
    this.entries.set(key, {
      selector,
      source,
      hits: (prev?.hits || 0) + 1,
      updatedAt: now,
    });
  }

  invalidate(origin, name) {
    this.entries.delete(this._key(origin, name));
  }

  snapshot() {
    return {
      size: this.entries.size,
      ...this.stats,
    };
  }
}

/**
 * Generates an inline browser script that resolves one interactive target via:
 *   1. cachedSelector (fast path)
 *   2. selectors[] (primary selector chain)
 *   3. a11y spec (role + accessible name / placeholder / contenteditable self-healing)
 *
 * Returns `{ x, y, text, selector, via }` or `null`.
 */
function buildResolveScript(spec, cachedSelector) {
  const payload = JSON.stringify({
    cachedSelector: cachedSelector || '',
    selectors: Array.isArray(spec.selectors) ? spec.selectors : [],
    a11yRoles: Array.isArray(spec.a11yRoles) ? spec.a11yRoles : [],
    namePattern: spec.namePattern || '',
    placeholderPattern: spec.placeholderPattern || '',
    contentEditable: spec.contentEditable === true,
    minWidth: Number.isFinite(spec.minWidth) ? spec.minWidth : 20,
    minHeight: Number.isFinite(spec.minHeight) ? spec.minHeight : 12,
    preferLast: spec.preferLast === true,
    clickOffsetXRatio: Number.isFinite(spec.clickOffsetXRatio) ? spec.clickOffsetXRatio : 0.5,
    clickOffsetYRatio: Number.isFinite(spec.clickOffsetYRatio) ? spec.clickOffsetYRatio : 0.5,
    maxOffsetX: Number.isFinite(spec.maxOffsetX) ? spec.maxOffsetX : 0,
    maxOffsetY: Number.isFinite(spec.maxOffsetY) ? spec.maxOffsetY : 0,
  });

  return `(() => {
    const cfg = ${payload};
    const nameRe = cfg.namePattern ? new RegExp(cfg.namePattern, 'i') : null;
    const phRe = cfg.placeholderPattern ? new RegExp(cfg.placeholderPattern, 'i') : null;

    const isUsable = (el) => {
      if (!el || el.disabled || el.getAttribute?.('aria-disabled') === 'true') return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width >= cfg.minWidth && r.height >= cfg.minHeight;
    };

    const readableText = (el) => {
      return String(
        el.getAttribute?.('aria-label')
        || el.innerText
        || el.textContent
        || el.getAttribute?.('placeholder')
        || el.getAttribute?.('data-placeholder')
        || '',
      ).replace(/\\s+/g, ' ').trim();
    };

    const matchesSpec = (el) => {
      if (cfg.contentEditable && el.getAttribute?.('contenteditable') !== 'true' && !(el instanceof HTMLTextAreaElement)) {
        return false;
      }
      if (nameRe) {
        const txt = readableText(el);
        if (!txt || !nameRe.test(txt)) return false;
      }
      if (phRe) {
        const ph = String(
          el.getAttribute?.('placeholder')
          || el.getAttribute?.('data-placeholder')
          || el.getAttribute?.('aria-label')
          || el.getAttribute?.('aria-placeholder')
          || '',
        ).trim();
        if (!ph || !phRe.test(ph)) return false;
      }
      return true;
    };

    const escapeAttr = (v) => String(v).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');

    const synthesizeSelector = (el) => {
      const tag = (el.tagName || '').toLowerCase();
      if (!tag) return '';
      const dataE2e = el.getAttribute?.('data-e2e');
      if (dataE2e) return tag + '[data-e2e="' + escapeAttr(dataE2e) + '"]';
      const ariaLabel = el.getAttribute?.('aria-label');
      if (ariaLabel && ariaLabel.length <= 40) return tag + '[aria-label="' + escapeAttr(ariaLabel) + '"]';
      const ph = el.getAttribute?.('placeholder');
      if (ph && ph.length <= 40) return tag + '[placeholder="' + escapeAttr(ph) + '"]';
      const dph = el.getAttribute?.('data-placeholder');
      if (dph && dph.length <= 40) return tag + '[data-placeholder="' + escapeAttr(dph) + '"]';
      const name = el.getAttribute?.('name');
      if (name) return tag + '[name="' + escapeAttr(name) + '"]';
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]{1,40}$/.test(el.id) && !/\\d{5,}/.test(el.id)) return '#' + el.id;
      if (el.getAttribute?.('contenteditable') === 'true') return tag + '[contenteditable="true"]';
      return '';
    };

    const toPoint = (el, via, selector) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      if (r.width < cfg.minWidth || r.height < cfg.minHeight) return null;
      const dx = cfg.maxOffsetX > 0 ? Math.min(r.width * cfg.clickOffsetXRatio, cfg.maxOffsetX) : r.width * cfg.clickOffsetXRatio;
      const dy = cfg.maxOffsetY > 0 ? Math.min(r.height * cfg.clickOffsetYRatio, cfg.maxOffsetY) : r.height * cfg.clickOffsetYRatio;
      return {
        x: Math.round(r.left + dx),
        y: Math.round(r.top + dy),
        text: readableText(el).slice(0, 80),
        selector: selector || synthesizeSelector(el),
        via,
      };
    };

    // Path 1: Cached selector fast path
    if (cfg.cachedSelector) {
      try {
        const cached = document.querySelector(cfg.cachedSelector);
        if (cached && isUsable(cached) && matchesSpec(cached)) {
          const pt = toPoint(cached, 'cache', cfg.cachedSelector);
          if (pt) return pt;
        }
      } catch { /* stale or invalid cached selector */ }
    }

    // Path 2: Primary DOM selector chain
    for (const sel of cfg.selectors) {
      try {
        const nodes = Array.from(document.querySelectorAll(sel)).filter((el) => isUsable(el) && matchesSpec(el));
        if (nodes.length > 0) {
          const picked = cfg.preferLast ? nodes[nodes.length - 1] : nodes[0];
          const pt = toPoint(picked, 'selector', sel);
          if (pt) return pt;
        }
      } catch { /* skip malformed selector */ }
    }

    // Path 3: A11y semantic self-healing fallback
    const roleTagMap = {
      button: 'button, [role="button"], span[tabindex], div[tabindex]',
      textbox: 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, [role="textbox"], [contenteditable="true"]',
      checkbox: 'input[type="checkbox"], [role="checkbox"], [role="switch"]',
      combobox: 'select, [role="combobox"]',
      tab: '[role="tab"]',
    };
    const roleQuery = cfg.a11yRoles.length
      ? cfg.a11yRoles.map((r) => roleTagMap[r] || '[role="' + escapeAttr(r) + '"]').join(', ')
      : 'button, [role="button"], input, textarea, [role="textbox"], [contenteditable="true"]';
    const candidates = Array.from(document.querySelectorAll(roleQuery)).filter((el) => isUsable(el) && matchesSpec(el));
    if (candidates.length > 0) {
      const picked = cfg.preferLast ? candidates[candidates.length - 1] : candidates[0];
      const pt = toPoint(picked, 'a11y-healed', synthesizeSelector(picked));
      if (pt) return pt;
    }

    return null;
  })()`;
}

/**
 * Resolves a live interactive point in `win.webContents` using:
 *   Path 1: Cached selector fast path
 *   Path 2: Primary DOM selector chain
 *   Path 3: A11y semantic self-healing
 *   Path 4: Optional Midscene-style visual coordinate fallback (`opts.visualLocate`)
 */
async function resolveElementPoint(win, name, spec, cache, opts = {}) {
  let origin = 'default';
  try {
    origin = new URL(win.webContents.getURL()).origin;
  } catch { /* ignore */ }
  const cached = cache?.get(origin, name);
  const script = buildResolveScript(spec, cached?.selector || '');
  const hit = await win.webContents.executeJavaScript(script, true);
  if (hit) {
    if (cache) {
      if (hit.via === 'cache') cache.stats.cacheHits += 1;
      else if (hit.via === 'selector') cache.stats.selectorHits += 1;
      else if (hit.via === 'a11y-healed') cache.stats.healedHits += 1;
      if (hit.selector) cache.set(origin, name, hit.selector, hit.via);
    }
    return hit;
  }

  // Path 4: Optional visual coordinate grounding fallback
  if (typeof opts.visualLocate === 'function' && typeof win.webContents.capturePage === 'function') {
    try {
      const img = await win.webContents.capturePage();
      const pngBuffer = img?.toPNG?.();
      if (pngBuffer && pngBuffer.length > 0) {
        const visualPt = await opts.visualLocate(pngBuffer, spec.visualHint || name);
        if (visualPt && Number.isFinite(visualPt.x) && Number.isFinite(visualPt.y)) {
          if (cache) cache.stats.healedHits += 1;
          return {
            x: Math.round(visualPt.x),
            y: Math.round(visualPt.y),
            text: String(visualPt.text || spec.visualHint || name),
            selector: '',
            via: 'visual-fallback',
          };
        }
      }
    } catch { /* visual fallback is best-effort */ }
  }

  cache?.invalidate(origin, name);
  if (cache) cache.stats.misses += 1;
  return null;
}

module.exports = { SelectorCache, buildResolveScript, resolveElementPoint };
