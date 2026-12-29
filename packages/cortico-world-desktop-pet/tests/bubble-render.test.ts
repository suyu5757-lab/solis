import { describe, expect, it } from 'vitest';
// @ts-expect-error untyped browser ESM module
import { renderBubbleContent } from '../web/ui.js';

interface FakeNode {
  kind: 'text' | 'element' | 'fragment';
  tag?: string;
  text: string;
  href?: string;
  target?: string;
  rel?: string;
  children: FakeNode[];
}

function makeFakeDoc() {
  let innerHtmlWrites = 0;

  const createNode = (kind: FakeNode['kind'], tag?: string): FakeNode & {
    textContent: string;
    innerHTML: string;
    append: (...items: Array<string | FakeNode>) => void;
  } => {
    const node: FakeNode & {
      textContent: string;
      innerHTML: string;
      append: (...items: Array<string | FakeNode>) => void;
    } = {
      kind,
      tag,
      text: '',
      children: [],
      get textContent() {
        return this.kind === 'text' ? this.text : this.children.map((c) => c.text).join('') || this.text;
      },
      set textContent(v: string) {
        this.text = String(v);
        this.children = [];
      },
      get innerHTML() {
        return '';
      },
      set innerHTML(_v: string) {
        innerHtmlWrites++;
      },
      append(...items: Array<string | FakeNode>) {
        for (const item of items) {
          if (typeof item === 'string') {
            if (item.length > 0) this.children.push({ kind: 'text', text: item, children: [] });
          } else if (item.kind === 'fragment') {
            this.children.push(...item.children);
          } else {
            this.children.push(item);
          }
        }
      },
    };
    return node;
  };

  return {
    get innerHtmlWrites() {
      return innerHtmlWrites;
    },
    createDocumentFragment() {
      return createNode('fragment');
    },
    createElement(tag: string) {
      return createNode('element', tag.toLowerCase());
    },
  };
}

function flattenText(frag: { children: FakeNode[] }): string {
  return frag.children.map((n) => n.text).join('');
}

describe('renderBubbleContent', () => {
  it('renders paired **...** spans as <strong> elements without innerHTML', () => {
    const doc = makeFakeDoc();
    const text = '一共 3 个：**第一项**正常，**第二项**完成。';
    const frag = renderBubbleContent(text, text.length, { doc: doc as unknown as Document }) as unknown as { children: FakeNode[] };

    expect(doc.innerHtmlWrites).toBe(0);
    expect(frag.children.map((c) => ({ kind: c.kind, tag: c.tag, text: c.text }))).toEqual([
      { kind: 'text', tag: undefined, text: '一共 3 个：' },
      { kind: 'element', tag: 'strong', text: '第一项' },
      { kind: 'text', tag: undefined, text: '正常，' },
      { kind: 'element', tag: 'strong', text: '第二项' },
      { kind: 'text', tag: undefined, text: '完成。' },
    ]);
  });

  it('streams through paired **...** flicker-free without ever exposing raw **', () => {
    const text = '结论：**全部通过**！';
    let prevText = '';

    for (let shown = 0; shown <= text.length; shown++) {
      const doc = makeFakeDoc();
      const frag = renderBubbleContent(text, shown, { doc: doc as unknown as Document }) as unknown as { children: FakeNode[] };
      const rendered = flattenText(frag);

      expect(doc.innerHtmlWrites).toBe(0);
      expect(rendered).not.toContain('*');
      expect(rendered.length).toBeGreaterThanOrEqual(prevText.length);
      prevText = rendered;
    }

    expect(prevText).toBe('结论：全部通过！');
  });

  it('preserves full http(s) URLs as clickable <a> links alongside bold text', () => {
    const doc = makeFakeDoc();
    const text = '**文档**：https://example.com/docs/guide 见详情';
    const frag = renderBubbleContent(text, text.length, { doc: doc as unknown as Document }) as unknown as { children: FakeNode[] };

    expect(doc.innerHtmlWrites).toBe(0);
    const strong = frag.children.find((c) => c.tag === 'strong');
    const link = frag.children.find((c) => c.tag === 'a');
    expect(strong?.text).toBe('文档');
    expect(link?.href).toBe('https://example.com/docs/guide');
    expect(link?.target).toBe('_blank');
    expect(link?.rel).toBe('noopener noreferrer');
  });

  it('waits until a full URL after bold text is revealed before creating an <a> element', () => {
    const text = '**文档**：https://example.com/docs/guide 见详情';
    const urlStart = text.indexOf('https://');
    const urlEnd = text.indexOf(' 见详情');

    // Halfway through the URL: must remain plain text, never a truncated broken href
    const midDoc = makeFakeDoc();
    const midFrag = renderBubbleContent(text, urlStart + 14, { doc: midDoc as unknown as Document }) as unknown as { children: FakeNode[] };
    expect(midFrag.children.find((c) => c.tag === 'a')).toBeUndefined();
    expect(flattenText(midFrag)).toBe('文档：https://exampl');

    // Once the full URL is revealed: turns into a complete clickable link
    const fullDoc = makeFakeDoc();
    const fullFrag = renderBubbleContent(text, urlEnd, { doc: fullDoc as unknown as Document }) as unknown as { children: FakeNode[] };
    const link = fullFrag.children.find((c) => c.tag === 'a');
    expect(link?.href).toBe('https://example.com/docs/guide');
  });

  it('escapes HTML/XSS payloads safely as literal text nodes (never creating script/img elements)', () => {
    const doc = makeFakeDoc();
    const payload = '**<script>alert(1)</script>** <img src=x onerror=alert(2)>';
    const frag = renderBubbleContent(payload, payload.length, { doc: doc as unknown as Document }) as unknown as { children: FakeNode[] };

    expect(doc.innerHtmlWrites).toBe(0);
    const tags = frag.children.filter((c) => c.kind === 'element').map((c) => c.tag);
    expect(tags).toEqual(['strong']);
    expect(frag.children[0]!.text).toBe('<script>alert(1)</script>');
    expect(frag.children[1]!.text).toBe(' <img src=x onerror=alert(2)>');
  });
});
