import { createRequire } from 'node:module';
// @ts-expect-error This checkout ships jsdom without its optional declaration package.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const { SelectorCache, resolveElementPoint } = createRequire(import.meta.url)('../app/browser-selector-cache.cjs');

function page(html: string) {
  const dom = new JSDOM(html, { url: 'https://editor.example.test/form', runScripts: 'outside-only' });
  const w = dom.window;
  Object.defineProperty(w.HTMLElement.prototype, 'getBoundingClientRect', { value() {
    return this.hasAttribute('data-zero') ? { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 }
      : { x: 10, y: 20, left: 10, top: 20, width: 200, height: 40 };
  } });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  return { dom, win: { webContents: { getURL: () => w.location.href, executeJavaScript: async (s: string) => w.eval(s) } } };
}

describe('selector cache', () => {
  it('expires at 30 minutes and invalidates only the named origin entry', () => {
    const c = new SelectorCache();
    c.set('a', 'title', '#one', 'selector', 0);
    c.set('b', 'title', '#two', 'selector', 0);
    expect(c.get('a', 'title', 30 * 60_000 - 1)?.selector).toBe('#one');
    expect(c.get('a', 'title', 30 * 60_000 + 1)).toBeNull();
    expect(c.get('b', 'title', 1)?.selector).toBe('#two');
    c.invalidate('b', 'title');
    expect(c.get('b', 'title', 1)).toBeNull();
  });

  it('uses the primary selector, then cache, then heals a renamed control by its placeholder', async () => {
    const { dom, win } = page('<input class="old" placeholder="Title">');
    try {
      const c = new SelectorCache();
      const spec = { selectors: ['.old'], a11yRoles: ['textbox'], placeholderPattern: 'title' };
      expect(await resolveElementPoint(win, 'title', spec, c)).toMatchObject({ via: 'selector', x: 110, y: 40 });
      expect(await resolveElementPoint(win, 'title', spec, c)).toMatchObject({ via: 'cache' });
      dom.window.document.querySelector('input')!.className = 'new';
      expect(await resolveElementPoint(win, 'title', spec, c)).toMatchObject({ via: 'a11y-healed', selector: 'input[placeholder="Title"]' });
      expect(await resolveElementPoint(win, 'title', spec, c)).toMatchObject({ via: 'cache' });
    } finally { dom.window.close(); }
  });

  it('ignores hidden, zero-size, disabled and aria-disabled controls', async () => {
    const { dom, win } = page('<button style="display:none">Save</button><button data-zero>Save</button><button disabled>Save</button><button aria-disabled="true">Save</button><button aria-label="Save">OK</button>');
    try {
      const c = new SelectorCache();
      expect(await resolveElementPoint(win, 'save', { selectors: ['button'], a11yRoles: ['button'], namePattern: '^Save$' }, c))
        .toMatchObject({ text: 'Save', via: 'selector' });
      dom.window.document.querySelector('[aria-label]')!.remove();
      expect(await resolveElementPoint(win, 'save', { selectors: ['button'], namePattern: '^Save$' }, c)).toBeNull();
      expect(c.snapshot().size).toBe(0);
    } finally { dom.window.close(); }
  });

  it('uses visual fallback only when DOM resolution fails and rejects non-finite coordinates', async () => {
    const { dom, win } = page('');
    const wc = { ...win.webContents, capturePage: async () => ({ toPNG: () => Buffer.from('fixture') }) };
    try {
      expect(await resolveElementPoint({ webContents: wc }, 'save', {}, new SelectorCache(), { visualLocate: async () => ({ x: 9.2, y: 20.6 }) })).toMatchObject({ via: 'visual-fallback', x: 9, y: 21 });
      expect(await resolveElementPoint({ webContents: wc }, 'save', {}, new SelectorCache(), { visualLocate: async () => ({ x: NaN, y: 20 }) })).toBeNull();
    } finally { dom.window.close(); }
  });
});
