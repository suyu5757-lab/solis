/**
 * Speech scripts for the pet's bubble. Markers name expressions and motions:
 *
 * - `【a, b】` blocking: runs the words, then starts a new bubble with the text after it.
 * - `<a, b>` inline: runs the words when typing reaches that point, without a new bubble.
 *
 * The words are the vocabulary of the body on screen (its pack's `vocab`, src/packs.ts), by id or
 * by any of their names; unknown words are dropped and reported back. An inline marker longer than
 * `INLINE_TAG_MAX` or spanning a line is text.
 */
import type { ModelLanguage } from './model-text.ts';

/** One word of a body's vocabulary. */
export interface VocabWord {
  id: string;
  kind: 'expression' | 'motion';
  /** Names the bot may write it by, by language; the id always works. */
  names: Record<string, string[]>;
  /** What it looks like on this body, by language. */
  about: Record<string, string>;
  /** When the bot should pick it, by language; shown in the vocabulary table. */
  when?: Record<string, string>;
  /** Seconds the page waits after it before the next word in a row. */
  seconds: number;
  /** Held until the next word (sitting, sleeping). */
  lasting?: boolean;
}

const lookups = new WeakMap<readonly VocabWord[], Map<string, VocabWord>>();
function lookup(vocab: readonly VocabWord[]): Map<string, VocabWord> {
  let m = lookups.get(vocab);
  if (!m) {
    m = new Map();
    for (const v of vocab) {
      m.set(v.id, v);
      for (const n of Object.values(v.names).flat()) m.set(n, v);
    }
    lookups.set(vocab, m);
  }
  return m;
}

/** The id of a word of `vocab` (its id or one of its names), or null. */
export function vocabId(word: string, vocab: readonly VocabWord[]): string | null {
  const m = lookup(vocab);
  return m.get(word.trim().toLowerCase())?.id ?? m.get(word.trim())?.id ?? null;
}

export interface Anchor {
  /** Character offset in the beat's text. */
  at: number;
  actions: string[];
}

export interface Beat {
  actions: string[];
  text: string;
  anchors: Anchor[];
}

export interface BeatSpan {
  /** UTF-16 start offset in the marker-stripped script (same coordinate space as StreamVoice chunker). */
  scriptStart: number;
  /** UTF-16 end offset in the marker-stripped script (exclusive). */
  scriptEnd: number;
}

export interface ParsedScript {
  beats: Beat[];
  dropped: string[];
}

export interface ParsedScriptWithSpans extends ParsedScript {
  spans: BeatSpan[];
}

export const INLINE_TAG_MAX = 32;
export const TONE_TAG_MAX = 64;

const TONE_MARKER_RE = /^\s*(?:tone|语气)\s*[:：]\s*\S/i;
const TRAILING_TONE_SEGMENT_RE = /(?:^|[,，、])\s*(?:tone|语气)\s*[:：][\s\S]*$/i;

/** Returns true when marker inner text is an inline vocal direction (`tone: ...` / `语气: ...`). */
export function isToneMarker(inner: string): boolean {
  return TONE_MARKER_RE.test(inner);
}

function words(inner: string, dropped: string[], vocab: readonly VocabWord[]): string[] {
  const out: string[] = [];
  for (const w of inner.split(/[,，、\s]+/)) {
    if (!w) continue;
    const id = vocabId(w, vocab);
    if (id) out.push(id);
    else dropped.push(w);
  }
  return out;
}

const BROKEN_UNICODE = /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LEAKED_THINKING_BLOCK = /<(?:thinking|thought)>[\s\S]*?<\/(?:thinking|thought)>/gi;
const LEAKED_THINKING_TAG = /<\/?(?:thinking|thought)>/gi;

/** Removes upstream-corrupted UTF-8 replacement characters (U+FFFD), lone surrogates, and leaked `<thinking>` tags from visible bubble text. */
export function sanitizeBubbleText(text: string): string {
  return text
    .replace(LEAKED_THINKING_BLOCK, '')
    .replace(LEAKED_THINKING_TAG, '')
    .replace(BROKEN_UNICODE, '');
}

function isBrokenCodeUnit(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 0xFFFD) return true;
  if (code >= 0xD800 && code <= 0xDBFF) {
    const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
    return next < 0xDC00 || next > 0xDFFF;
  }
  if (code >= 0xDC00 && code <= 0xDFFF) {
    const prev = index > 0 ? text.charCodeAt(index - 1) : 0;
    return prev < 0xD800 || prev > 0xDBFF;
  }
  return false;
}

export function parseScriptWithSpans(rawScript: string, vocab: readonly VocabWord[]): ParsedScriptWithSpans {
  const script = rawScript.replace(LEAKED_THINKING_BLOCK, '').replace(LEAKED_THINKING_TAG, '');
  const dropped: string[] = [];
  const entries: Array<{ beat: Beat; rawStart: number; rawEnd: number }> = [];
  let cur: Beat = { actions: [], text: '', anchors: [] };
  let curRawStart = 0;
  let strippedOffset = 0;
  let i = 0;
  while (i < script.length) {
    const ch = script[i];
    if (ch === '【') {
      const end = script.indexOf('】', i + 1);
      const nextOpen = script.indexOf('【', i + 1);
      const halfClose = script.indexOf(']', i + 1);
      let closeIdx = end;
      if (
        halfClose > i &&
        (end < 0 || halfClose < end) &&
        (nextOpen < 0 || halfClose < nextOpen)
      ) {
        const candidate = script.slice(i + 1, halfClose);
        if (
          !candidate.includes('\n') &&
          (isToneMarker(candidate) ? candidate.length <= TONE_TAG_MAX : candidate.length <= INLINE_TAG_MAX)
        ) {
          closeIdx = halfClose;
        }
      }
      if (closeIdx === end && nextOpen > i && (end < 0 || nextOpen < end)) {
        cur.text += ch;
        strippedOffset++;
        i++;
        continue;
      }
      if (closeIdx < 0) {
        const tail = script.slice(i);
        cur.text += sanitizeBubbleText(tail);
        strippedOffset += tail.length;
        break;
      }
      const rawInner = script.slice(i + 1, closeIdx);
      if (isToneMarker(rawInner)) {
        i = closeIdx + 1;
        continue;
      }
      const actionInner = rawInner.replace(TRAILING_TONE_SEGMENT_RE, '').trim();
      const acts = words(actionInner, dropped, vocab);
      if (cur.text.trim() || cur.actions.length || cur.anchors.length) entries.push({ beat: cur, rawStart: curRawStart, rawEnd: strippedOffset });
      cur = { actions: acts, text: '', anchors: [] };
      curRawStart = strippedOffset;
      i = closeIdx + 1;
      continue;
    }
    if (ch === '<' || ch === '＜') {
      const close = ch === '<' ? '>' : '＞';
      const end = script.indexOf(close, i + 1);
      const inner = end < 0 ? '' : script.slice(i + 1, end);
      if (end >= 0 && !/\n/.test(inner) && isToneMarker(inner) && inner.length <= TONE_TAG_MAX) {
        i = end + 1;
        continue;
      }
      if (end < 0 || inner.length > INLINE_TAG_MAX || /\n/.test(inner)) { cur.text += ch; strippedOffset++; i++; continue; }
      const acts = words(inner, dropped, vocab);
      if (acts.length) cur.anchors.push({ at: cur.text.length, actions: acts });
      i = end + 1;
      continue;
    }
    if (!isBrokenCodeUnit(script, i)) cur.text += ch;
    strippedOffset++;
    i++;
  }
  if (cur.text.trim() || cur.actions.length || cur.anchors.length) entries.push({ beat: cur, rawStart: curRawStart, rawEnd: strippedOffset });
  const spans: BeatSpan[] = [];
  for (const entry of entries) {
    const b = entry.beat;
    const lead = b.text.length - b.text.trimStart().length;
    const trail = b.text.length - b.text.trimEnd().length;
    b.text = b.text.trim();
    const scriptStart = entry.rawStart + lead;
    const scriptEnd = Math.max(scriptStart, entry.rawEnd - trail);
    spans.push({ scriptStart, scriptEnd });
    for (const a of b.anchors) a.at = Math.max(0, Math.min(b.text.length, a.at - lead));
  }
  // A marker like 【look】 before the sentence's own 。 creates a second beat whose text is only
  // punctuation. Merge that punctuation into the previous balloon instead of showing a lone 。 bubble.
  const punctuationOnly = (text: string): boolean => !/[^\s，。！？；：、…—·,.!?;:]/u.test(text);
  const mergedBeats: Beat[] = [];
  const mergedSpans: BeatSpan[] = [];
  for (let idx = 0; idx < entries.length; idx++) {
    const b = entries[idx]!.beat;
    const sp = spans[idx]!;
    if (b.text && punctuationOnly(b.text)) {
      const prev = mergedBeats[mergedBeats.length - 1];
      const prevSpan = mergedSpans[mergedSpans.length - 1];
      if (prev && prevSpan) {
        prev.text += b.text;
        prevSpan.scriptEnd = Math.max(prevSpan.scriptEnd, sp.scriptEnd);
      }
      continue;
    }
    mergedBeats.push(b);
    mergedSpans.push(sp);
  }
  return { beats: mergedBeats, spans: mergedSpans, dropped };
}

export function parseScript(script: string, vocab: readonly VocabWord[]): ParsedScript {
  const { beats, dropped } = parseScriptWithSpans(script, vocab);
  return { beats, dropped };
}

/**
 * Seconds a script stays on screen: typing at ~20 × `speed` chars/s, plus reading time per bubble divided by `speed`
 * (`window.bubbleSpeed`). `steps` gives each character's typing steps (1/20 s) when they are not one each (the pet's
 * speech, src/speech).
 */
export function estimateSeconds(beats: readonly Beat[], speed: number, steps?: (ch: string) => number): number {
  let s = 0;
  for (const b of beats) {
    if (b.actions.length) s += .5;
    const typed = steps ? [...b.text].reduce((n, ch) => n + steps(ch), 0) : b.text.length;
    if (b.text) s += (typed / 20 + 1.6 + b.text.length * .07) / speed;
  }
  return Math.round(s * 10) / 10;
}

/** Validates an action list for `pet_act`, splitting known ids from unknown words. */
export function parseActions(list: readonly unknown[], vocab: readonly VocabWord[]): { actions: string[]; dropped: string[] } {
  const actions: string[] = [];
  const dropped: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') { dropped.push(String(raw)); continue; }
    const id = vocabId(raw, vocab);
    if (id) actions.push(id);
    else dropped.push(raw);
  }
  return { actions, dropped };
}

/**
 * Fallback text-to-expression matcher used ONLY when the model omits explicit `【…】` / `<…>` expression
 * markers on a spoken bubble. High-precision rules keep neutral/factual lines unannotated (`null`),
 * and every rule resolves against the active figure's actual `vocab` expressions.
 */
const FALLBACK_EXPRESSION_RULES: ReadonlyArray<{ pattern: RegExp; candidates: readonly string[] }> = [
  { pattern: /喜欢你|爱你|最喜欢|比心|么么|抱抱|贴贴|心动|好爱|\blove you\b|\badore\b/i, candidates: ['love', 'happy'] },
  { pattern: /呜呜|嘤嘤|哭死|想哭|破防|委屈死|T_T|QAQ|〒_〒/i, candidates: ['cry', 'sad'] },
  { pattern: /晚安|好困|困死|困了|想睡|睡觉去|打哈欠|睡午觉|\bsleepy\b|\bgood night\b/i, candidates: ['sleepy'] },
  { pattern: /害羞|脸红|不好意思|讨厌啦|别夸了|手忙脚乱|慌了|\bblush\b|\bembarrassed\b/i, candidates: ['shy', 'flustered'] },
  { pattern: /变态|手拿开|别乱碰|滚蛋|滚开|找打|闭嘴|离我远点/, candidates: ['furious', 'angry', 'pout'] },
  { pattern: /真下头|嫌弃|有病|少来这套|懒得理|烦不烦|恶心/, candidates: ['disgust', 'angry', 'pout'] },
  { pattern: /无语|服了|离谱|认真的吗|行吧算了|拉倒吧|爱咋咋地/, candidates: ['deadpan', 'speechless', 'pout'] },
  { pattern: /好无聊|无聊死了|没劲|发呆|随便吧/, candidates: ['bored', 'sleepy', 'deadpan'] },
  { pattern: /嘿嘿嘿|活该|看戏|抓到了吧|露馅了/, candidates: ['tease', 'smug', 'happy'] },
  { pattern: /哼[！!~～，。]|才不是|不理你|坏蛋|欺负人|讨厌你|气鼓鼓/, candidates: ['pout', 'angry'] },
  { pattern: /生气了|气死|太过分|可恶|烦死了|别闹了/, candidates: ['angry', 'pout'] },
  { pattern: /好可怕|吓死|吓我一跳|救命|不敢看|\bscary\b|\bfreaked out\b/i, candidates: ['scared', 'surprised'] },
  { pattern: /担心|没事吧|还好吗|别累着|辛苦了|小心点|别着凉|注意休息|别熬夜/, candidates: ['worried', 'sad'] },
  { pattern: /对不起|抱歉|难过|伤心|失落|遗憾|可惜|\bsorry\b|\bsad\b/i, candidates: ['sad', 'worried'] },
  { pattern: /厉害吧|小意思|包在我身上|那当然|轻松搞定|夸我|\beasy peasy\b/i, candidates: ['smug', 'happy'] },
  { pattern: /太棒了|好耶|太好了|超赞|绝了|万岁|冲呀|冲鸭|耶[！!~～]|\bawesome\b|\byay\b/i, candidates: ['excited', 'happy'] },
  { pattern: /居然|竟然|天哪|不会吧|真的假的|哇塞|哇[！!~～]|\bwhoa\b|\bno way\b/i, candidates: ['surprised', 'excited'] },
  { pattern: /哈哈|嘿嘿|嘻嘻|开心|高兴|快乐|恭喜|谢谢|多谢|太感谢|早安|早上好|加油|真棒|厉害了|\bhaha\b|\bhehe\b|\bcongrats\b|\bthank you\b/i, candidates: ['happy'] },
  { pattern: /怎么回事|为什么|为啥|啥意思|搞不懂|奇怪|咦[？?！!]?|真的吗|(?:吗|呢)[？?]\s*$|[？?]{2,}/, candidates: ['confused', 'thinking', 'surprised'] },
  { pattern: /让我想想|我想一下|琢磨一下|思考一下|应该怎么|\bhmm+\b|\blet me think\b/i, candidates: ['thinking', 'confused'] },
];

function firstExpressionInVocab(candidates: readonly string[], vocab: readonly VocabWord[]): string | null {
  for (const id of candidates) {
    const found = vocab.find((v) => v.kind === 'expression' && v.id === id);
    if (found) return found.id;
  }
  return null;
}

function expressionInActions(actions: readonly string[], vocab: readonly VocabWord[]): string | null {
  for (const a of actions) {
    const found = vocab.find((v) => v.id === a && v.kind === 'expression');
    if (found) return found.id;
  }
  return null;
}

/** Infers a fallback expression id from spoken text against `vocab`, or `null` for neutral/low-confidence text. */
export function inferFallbackExpression(text: string, vocab: readonly VocabWord[]): string | null {
  const cleaned = typeof text === 'string' ? text.trim() : '';
  if (!cleaned) return null;
  for (const rule of FALLBACK_EXPRESSION_RULES) {
    if (rule.pattern.test(cleaned)) {
      return firstExpressionInVocab(rule.candidates, vocab);
    }
  }
  return null;
}

/**
 * Fallback enrichment for `pet_say` beats: attaches an inferred expression only to beats that carry no
 * explicit expression marker in `actions` or `anchors`, skipping consecutive duplicate fallback expressions.
 */
export function attachFallbackExpressions(beats: readonly Beat[], vocab: readonly VocabWord[]): Beat[] {
  let prevExpr: string | null = null;
  return beats.map((beat) => {
    const explicit = expressionInActions(beat.actions, vocab)
      ?? beat.anchors.map((a) => expressionInActions(a.actions, vocab)).find((e) => e !== null)
      ?? null;
    if (explicit) {
      prevExpr = explicit;
      return beat;
    }
    const inferred = inferFallbackExpression(beat.text, vocab);
    if (!inferred || inferred === prevExpr) return beat;
    prevExpr = inferred;
    return {
      ...beat,
      actions: [inferred, ...beat.actions],
    };
  });
}

const pickIn = <T>(by: Record<string, T>, language: string): T | undefined => by[language] ?? by.zh ?? Object.values(by)[0];

/**
 * The vocabulary as the bot reads it, by model-text language. A row gives what a word is called and
 * what it looks like. The Chinese table lists every word's Chinese names; the English one only the
 * English names a pack gives, so the bot writes ids or English words in English bubbles. A look
 * without English text is given in the pack's own language.
 */
const VOCAB_TEXT = {
  zh: {
    row: (v: VocabWord, withWhen: boolean) => `| ${v.id} | ${(pickIn(v.names, 'zh') ?? []).join(' / ')} | ${pickIn(v.about, 'zh') ?? ''}${v.lasting ? ',保持到下一个动作' : ''} |${withWhen ? ` ${pickIn(v.when ?? {}, 'zh') ?? ''} |` : ''}`,
    head: (withWhen: boolean) => `| 词 | 中文 | 样子 |${withWhen ? ' 什么时候用 |' : ''}\n|---|---|---|${withWhen ? '---|' : ''}\n`,
    expressions: '表情(持续几秒后回到平常的脸):',
    motions: '动作:',
    changed: '词表变了。',
    gone: (words: readonly VocabWord[]) => `这些词用不了了:${words.map((v) => `${v.id}(${pickIn(v.names, 'zh')?.[0] ?? v.id})`).join('、')}。`,
    fresh: '新增或样子变了的:',
    kinds: { expression: '表情', motion: '动作' } as Record<VocabWord['kind'], string>,
  },
  en: {
    row: (v: VocabWord, withWhen: boolean) => `| ${[v.id, ...v.names.en ?? []].join(' / ')} | ${pickIn(v.about, 'en') ?? ''}${v.lasting ? '; held until the next action' : ''} |${withWhen ? ` ${pickIn(v.when ?? {}, 'en') ?? ''} |` : ''}`,
    head: (withWhen: boolean) => `| word | looks like |${withWhen ? ' use it when |' : ''}\n|---|---|${withWhen ? '---|' : ''}\n`,
    expressions: 'Expressions (they last a few seconds, then the face goes back to normal):',
    motions: 'Motions:',
    changed: 'The vocabulary changed.',
    gone: (words: readonly VocabWord[]) => ` These words no longer work: ${words.map((v) => v.id).join(', ')}.`,
    fresh: ' New or changed:',
    kinds: { expression: 'Expressions', motion: 'Motions' } as Record<VocabWord['kind'], string>,
  },
} satisfies Record<ModelLanguage, unknown>;

/** The vocabulary as the bot's prompt shows it: expressions, then motions. */
export function vocabTable(vocab: readonly VocabWord[], language: ModelLanguage = 'zh'): string {
  const t = VOCAB_TEXT[language];
  const withWhen = vocab.some((v) => !!v.when);
  const rows = (kind: VocabWord['kind']) => vocab.filter((v) => v.kind === kind).map((v) => t.row(v, withWhen)).join('\n');
  return `${t.expressions}\n\n${t.head(withWhen)}${rows('expression')}\n\n`
    + `${t.motions}\n\n${t.head(withWhen)}${rows('motion')}`;
}

/**
 * How the vocabulary went from `before` to `after`, for the bot: the words gone, then the rows of the words
 * new or told differently (kind, names, look). Empty when the bot would see the same table.
 */
export function vocabChange(before: readonly VocabWord[], after: readonly VocabWord[], language: ModelLanguage = 'zh'): string {
  const t = VOCAB_TEXT[language];
  const withWhen = before.some((v) => !!v.when) || after.some((v) => !!v.when);
  const told = new Map(before.map((v) => [v.id, `${v.kind}${t.row(v, withWhen)}`]));
  const gone = before.filter((v) => !after.some((w) => w.id === v.id));
  const fresh = after.filter((v) => told.get(v.id) !== `${v.kind}${t.row(v, withWhen)}`);
  if (!gone.length && !fresh.length) return '';
  const lines = [t.changed];
  if (gone.length) lines[0] += t.gone(gone);
  if (fresh.length) {
    lines[0] += t.fresh;
    for (const kind of ['expression', 'motion'] as const) {
      const rows = fresh.filter((v) => v.kind === kind);
      if (rows.length) lines.push(`${t.kinds[kind]}:\n\n${t.head(withWhen)}${rows.map((v) => t.row(v, withWhen)).join('\n')}`);
    }
  }
  return lines.join('\n\n');
}
