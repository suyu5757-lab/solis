import { createRequire } from 'node:module';
// @ts-expect-error This checkout ships jsdom without its optional declaration package.
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { createDouyinOpsHandlers, accountMatches } = createRequire(import.meta.url)('../app/browser-douyin-ops.cjs');
const pages: JSDOM[] = [];
afterEach(() => { for (const p of pages.splice(0)) p.window.close(); vi.useRealTimers(); });

function editor(html: string, url = 'https://creator.douyin.com/creator-micro/content/post/image') {
  const dom = new JSDOM('<header><span class="name">Test Author</span></header>' + html,
    { url, runScripts: 'outside-only' });
  pages.push(dom);
  const w = dom.window;
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; }, set(v) { this.textContent = v; } });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(w.HTMLElement.prototype, 'getBoundingClientRect', { value() {
    const top = Number(this.getAttribute('data-y') || 10);
    return { left: 10, top, x: 10, y: top, width: 300, height: 40 };
  } });
  const clicks: string[] = [];
  const keys: string[] = [];
  const win = { isDestroyed: () => false, webContents: {
    getURL: () => w.location.href,
    executeJavaScript: async (s: string) => w.eval(s),
    sendInputEvent: (e: { type: string; x?: number; y?: number; keyCode?: string }) => {
      if (e.type === 'mouseDown') {
        const target = [...w.document.querySelectorAll('input,textarea,button,[contenteditable],[role="option"],li')].find(el => {
          const r = el.getBoundingClientRect(); return e.y! >= r.top && e.y! <= r.top + r.height;
        }) as HTMLElement | undefined;
        target?.focus();
        if (target && (target.tagName === 'BUTTON' || target.getAttribute('role') === 'option' || target.tagName === 'LI')) {
          clicks.push((target.textContent || '').trim());
          target.click();
        }
      }
      if (e.type === 'keyDown' && e.keyCode) {
        keys.push(e.keyCode);
      }
      if (e.type === 'keyDown' && ['Backspace', 'Delete'].includes(e.keyCode || '')) {
        const el = w.document.activeElement as HTMLElement;
        if ('value' in el) (el as HTMLInputElement).value = ''; else el.textContent = '';
      }
    },
    insertText: (text: string) => {
      const el = w.document.activeElement as HTMLElement;
      if ('value' in el) (el as HTMLInputElement).value += text; else el.textContent += text;
    },
  } };
  const handlers = createDouyinOpsHandlers({ getWin: () => win, openUrl: async () => {}, uploadMedia: async () => ({ imageCount: 1 }), settle: async () => {}, capture: async () => ({}) });
  return { handlers, dom, clicks, keys };
}

describe('creator editor contracts', () => {
  it('rejects account mismatch and logged-out identity', () => {
    expect(accountMatches('Test Author', { accountName: 'Other Author', loggedIn: true })).toBe(false);
    expect(accountMatches('Test Author', { accountName: 'Test Author', loggedIn: false })).toBe(false);
  });

  it('fills title and body via live DOM and verifies idempotent readback without any publish click', async () => {
    vi.useFakeTimers();
    const { handlers, dom, clicks } = editor('<input aria-label="Title" data-y="100"><div contenteditable="true" tabindex="0" data-y="200"></div><button data-y="300">发布</button>');
    const call = handlers.fillPost({ expectedAccount: 'Test Author', title: 'Test title', body: 'Draft body' });
    await vi.runAllTimersAsync();
    expect(await call).toMatchObject({ titleFilled: true, bodyFilled: true, titleExact: true, bodyExact: true });
    expect(dom.window.document.querySelector('input')!.value).toBe('Test title');
    expect(dom.window.document.querySelector('[contenteditable]')!.textContent).toBe('Draft body');
    expect(clicks).toEqual([]);
    await expect(handlers.fillPost({ title: 'Test title', body: 'Draft body' })).resolves.toMatchObject({ already_applied: true });
  });

  it('blocks publishing when required music has not been verified', async () => {
    const { handlers, clicks } = editor('<button data-y="100">发布</button>');
    await expect(handlers.publishPost({ expectedAccount: 'Test Author', requireMusic: true })).rejects.toThrow(/requireMusic/);
    expect(clicks).toEqual([]);
  });

  it('fails safely when the music picker cannot be found', async () => {
    const { handlers, clicks } = editor('<button data-y="100">发布</button>');
    await expect(handlers.selectMusic({ expectedAccount: 'Test Author', query: 'Test track' })).rejects.toThrow(/music picker trigger/);
    expect(clicks).toEqual([]);
  });

  it('allows publishing and saving draft on the Douyin /content/post/video editor page', async () => {
    vi.useFakeTimers();
    const videoUrl = 'https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page';
    const { handlers, dom, clicks } = editor(
      '<button data-y="100">发布</button><button data-y="180">存草稿</button><div role="status"></div>',
      videoUrl,
    );
    const statusEl = dom.window.document.querySelector('[role="status"]')!;
    dom.window.document.querySelectorAll('button')[0]!.addEventListener('click', () => { statusEl.textContent = '发布成功'; });
    dom.window.document.querySelectorAll('button')[1]!.addEventListener('click', () => { statusEl.textContent = '草稿已保存'; });

    const draftCall = handlers.saveDraft({});
    await vi.runAllTimersAsync();
    expect(await draftCall).toMatchObject({ ok: true, saved: true });

    const pubCall = handlers.publishPost({ expectedAccount: 'Test Author', title: 'Video title', body: 'Video body', requireMusic: false });
    await vi.runAllTimersAsync();
    expect(await pubCall).toMatchObject({ ok: true, clicked: true, status: 'PUBLISHED' });
    expect(clicks).toEqual(['存草稿', '发布']);
  });

  it('only clicks exact topic dropdown matches and dismisses fuzzy suggestions by blur without Space/Enter', async () => {
    vi.useFakeTimers();
    const { handlers, dom, clicks, keys } = editor(
      '<input aria-label="Title" data-y="100">'
      + '<div contenteditable="true" tabindex="0" data-y="200"></div>'
      + '<ul class="topic-suggest-list">'
      + '<li role="option" data-y="320">#曦丽日记 12.3万次播放</li>'
      + '<li role="option" data-y="380">#日常陪伴孩子 98万次播放</li>'
      + '<li role="option" data-y="440">#书桌日常 4.2万次播放</li>'
      + '</ul>',
    );
    const inputEvents: string[] = [];
    dom.window.document.querySelector('input')!.addEventListener('input', () => inputEvents.push('input'));

    const call = handlers.fillPost({
      expectedAccount: 'Test Author',
      title: 'Title',
      body: '第一行\n第二行',
      tags: ['曦', '日常陪伴', '书桌日常'],
    });
    await vi.runAllTimersAsync();
    await call;
    // Title input receives React-syncing input event, multi-line body uses Return keys instead of raw newlines.
    expect(inputEvents.length).toBeGreaterThanOrEqual(1);
    expect(keys.filter((k) => k === 'Return')).toHaveLength(1);
    // Only exact match '#书桌日常' is clicked; fuzzy items '#曦丽日记' and '#日常陪伴孩子' are never clicked or Enter/Space-confirmed.
    expect(clicks).toEqual(['#书桌日常 4.2万次播放']);
    expect(keys).not.toContain('Enter');
    expect(dom.window.document.querySelector('[contenteditable]')!.textContent).toContain('#曦');
    expect(dom.window.document.querySelector('[contenteditable]')!.textContent).toContain('#日常陪伴');
  });
});
