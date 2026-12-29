/**
 * 模板语法：
 * {{name}}：已声明变量为空时展开为空串。
 * {{name | 缺省文案}}：已声明变量为空时使用缺省文案。
 * 未在值表声明的占位符原样保留。
 */
import { digestText } from './evidence.ts';
import type { SourceMapSpan } from './types.ts';

/** `{{名字}}` 或 `{{名字 | 缺省文案}}`。名字限 `[\w.]`,缺省文案吃到 `}}` 为止。 */
const TEMPLATE_PLACEHOLDER = /\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g;

/** 模板里出现过的占位符名(按出现序,去重)。编辑器用它标"已用/未使用"。 */
export function templateVarNames(template: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const m of template.matchAll(TEMPLATE_PLACEHOLDER)) {
    const name = m[1];
    if (!seen.has(name)) { seen.add(name); names.push(name); }
  }
  return names;
}

/**
 * 渲染模板，vars 中缺席的占位符原样保留，默认值与空串规则见文件头。
 */
export function renderTemplate(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(TEMPLATE_PLACEHOLDER, (whole, name: string, fallback?: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return whole;
    const value = vars[name] ?? '';
    if (value !== '') return value;
    return fallback === undefined ? '' : fallback.trim();
  });
}

export interface TemplateTextValue {
  text: string;
  sourceMapSpans?: SourceMapSpan[];
}

export interface RenderedTemplate {
  text: string;
  sourceMapSpans: SourceMapSpan[];
}

function unknownTextSpans(text: string, origin: 'unknown-derived' | 'unverified-derived' = 'unknown-derived'): SourceMapSpan[] {
  const spans: SourceMapSpan[] = [];
  let start = -1;
  for (let at = 0; at <= text.length; at++) {
    const missing = at < text.length && !/\s/u.test(text[at]!);
    if (missing && start < 0) start = at;
    if (!missing && start >= 0) {
      const end = at;
      spans.push({ start, end, digest: digestText(text.slice(start, end)), origin });
      start = -1;
    }
  }
  return spans;
}

function variableSpans(text: string, spans: readonly SourceMapSpan[] | undefined): SourceMapSpan[] {
  if (!Array.isArray(spans) || !spans.length) return unknownTextSpans(text);
  const valid: SourceMapSpan[] = [];
  let previousEnd = 0;
  for (const span of spans) {
    if (!span || !Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < previousEnd
      || span.start < 0 || span.end <= span.start || span.end > text.length
      || span.digest !== digestText(text.slice(span.start, span.end))) return unknownTextSpans(text, 'unverified-derived');
    valid.push(structuredClone(span));
    previousEnd = span.end;
  }
  const covered = new Uint8Array(text.length);
  for (const span of valid) for (let at = span.start; at < span.end; at++) covered[at] = 1;
  const missing: SourceMapSpan[] = [];
  let start = -1;
  for (let at = 0; at <= text.length; at++) {
    const uncovered = at < text.length && covered[at] !== 1 && !/\s/u.test(text[at]!);
    if (uncovered && start < 0) start = at;
    if (!uncovered && start >= 0) {
      const end = at;
      missing.push({ start, end, digest: digestText(text.slice(start, end)), origin: 'unknown-derived' });
      start = -1;
    }
  }
  return [...valid, ...missing].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Render a template and carry verified variable spans through repeated placeholders. */
export function renderTemplateWithSourceMap(
  template: string,
  vars: Readonly<Record<string, string | TemplateTextValue>>,
  literalOrigin: SourceMapSpan['origin'] = 'unknown-derived',
): RenderedTemplate {
  const chunks: string[] = [];
  const sourceMapSpans: SourceMapSpan[] = [];
  let offset = 0;
  const append = (text: string, spans: readonly SourceMapSpan[] = []): void => {
    chunks.push(text);
    for (const span of spans) sourceMapSpans.push({ ...structuredClone(span), start: span.start + offset, end: span.end + offset });
    offset += text.length;
  };
  const appendLiteral = (text: string): void => {
    const spans = text.length ? [{ start: 0, end: text.length, digest: digestText(text), origin: literalOrigin }] : [];
    append(text, spans);
  };

  let cursor = 0;
  for (const match of template.matchAll(TEMPLATE_PLACEHOLDER)) {
    const start = match.index ?? 0;
    appendLiteral(template.slice(cursor, start));
    const whole = match[0];
    const name = match[1]!;
    const fallback = match[2];
    if (!Object.prototype.hasOwnProperty.call(vars, name)) {
      appendLiteral(whole);
    } else {
      const raw = vars[name]!;
      const value = typeof raw === 'string' ? { text: raw } : raw ?? { text: '' };
      const text = value.text ?? '';
      if (text !== '') append(text, variableSpans(text, value.sourceMapSpans));
      else if (fallback !== undefined) appendLiteral(fallback.trim());
    }
    cursor = start + whole.length;
  }
  appendLiteral(template.slice(cursor));
  return { text: chunks.join(''), sourceMapSpans };
}

export function trimRenderedTemplate(rendered: RenderedTemplate, mode: 'both' | 'end'): RenderedTemplate {
  const left = mode === 'both' ? rendered.text.length - rendered.text.trimStart().length : 0;
  const right = rendered.text.trimEnd().length;
  const end = Math.max(left, right);
  const text = rendered.text.slice(left, end);
  const sourceMapSpans = variableSpans(rendered.text, rendered.sourceMapSpans).flatMap((span) => {
    const start = Math.max(span.start, left);
    const finish = Math.min(span.end, end);
    if (finish <= start) return [];
    const nextStart = start - left;
    const nextEnd = finish - left;
    const sourceProof = span.sourceProof && {
      ...span.sourceProof,
      startUtf16: span.sourceProof.startUtf16 + start - span.start,
      endUtf16: span.sourceProof.startUtf16 + finish - span.start,
    };
    const generationProof = span.generationProof && {
      ...span.generationProof,
      startUtf16: span.generationProof.startUtf16 + start - span.start,
      endUtf16: span.generationProof.startUtf16 + finish - span.start,
    };
    return [{ ...structuredClone(span), start: nextStart, end: nextEnd, digest: digestText(text.slice(nextStart, nextEnd)),
      ...(sourceProof ? { sourceProof } : {}), ...(generationProof ? { generationProof } : {}) }];
  });
  return { text, sourceMapSpans };
}

/** 未在值表声明的占位符；WebUI 据此提示，仍允许保存。 */
export function unknownVarNames(
  template: string,
  declared: readonly string[],
): string[] {
  const known = new Set(declared);
  return templateVarNames(template).filter((name) => !known.has(name));
}

/** 顶层模板切出来的一段:`name` 是那个占位符,`text` 是它连同前面的字面文本。 */
export interface RenderedSection {
  name: string;
  text: string;
  valueRange?: { start: number; end: number };
}

/**
 * 按占位符切分，满足 sections.map(s => s.text).join('') === text。
 * 每段包含占位符前的字面文本，末尾文本归最后一段。
 * 没有占位符时返回一段完整文本，name 为空串。
 */
export function renderSections(
  template: string,
  vars: Readonly<Record<string, string>>,
  includeValueRanges = false,
): { text: string; sections: RenderedSection[] } {
  const sections: RenderedSection[] = [];
  let cursor = 0;
  for (const m of template.matchAll(TEMPLATE_PLACEHOLDER)) {
    const start = m.index ?? 0;
    const lead = template.slice(cursor, start);
    const value = renderTemplate(m[0], vars);
    sections.push({
      name: m[1],
      text: lead + value,
      ...(includeValueRanges ? { valueRange: { start: lead.length, end: lead.length + value.length } } : {}),
    });
    cursor = start + m[0].length;
  }
  const tail = template.slice(cursor);
  if (sections.length === 0) return { text: tail, sections: [{ name: '', text: tail }] };
  if (tail) sections[sections.length - 1].text += tail;
  return { text: sections.map((s) => s.text).join(''), sections };
}
