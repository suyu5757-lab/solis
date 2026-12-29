/**
 * Runtime loader & lightweight retriever for desensitized real-group style exemplars.
 * Reads `<socialDataDir>/style-exemplars.json` when present (gracefully no-ops when absent),
 * hot-reloads on mtime change, and selects the most contextually relevant short banter turns.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { WeChatIntentMode } from '../worlds/wechat/context-window.ts';

export interface WeChatStyleExemplar {
  category: 'care' | 'question' | 'share' | 'banter' | 'chitchat' | 'neutral' | 'pushback' | string;
  context: string;
  reply: string;
  bubbles?: number;
}

export interface WeChatStyleExemplarBundle {
  naturalShortPhrases: string[];
  exemplars: Array<{ context: string; reply: string }>;
}

interface StoredStyleExemplarFile {
  v?: number;
  naturalShortPhrases?: unknown;
  exemplars?: unknown;
}

function charBigrams(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/[\s，。！？、；：,.!?;:（）()\[\]【】「」"'~～…]/g, '');
  const out = new Set<string>();
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    out.add(cleaned.slice(i, i + 2));
  }
  return out;
}

function targetCategoriesForIntent(intent: WeChatIntentMode): Set<string> {
  if (intent === 'serious') return new Set(['care']);
  if (intent === 'question') return new Set(['question', 'chitchat', 'neutral']);
  if (intent === 'share') return new Set(['share', 'banter', 'neutral', 'pushback']);
  return new Set(['banter', 'chitchat', 'neutral', 'pushback']);
}

export class WeChatStyleExemplarStore {
  private readonly filePath: string;
  private cachedMtimeMs = -1;
  private phrases: string[] = [];
  private exemplars: WeChatStyleExemplar[] = [];

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private reloadIfNeeded(): void {
    if (!existsSync(this.filePath)) {
      this.cachedMtimeMs = -1;
      this.phrases = [];
      this.exemplars = [];
      return;
    }
    try {
      const mtime = statSync(this.filePath).mtimeMs;
      if (mtime === this.cachedMtimeMs) return;
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as StoredStyleExemplarFile;
      this.phrases = Array.isArray(raw.naturalShortPhrases)
        ? raw.naturalShortPhrases.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 30)
        : [];
      this.exemplars = Array.isArray(raw.exemplars)
        ? raw.exemplars.filter(
            (x): x is WeChatStyleExemplar =>
              Boolean(x) && typeof x === 'object'
              && typeof (x as WeChatStyleExemplar).context === 'string'
              && typeof (x as WeChatStyleExemplar).reply === 'string'
              && (x as WeChatStyleExemplar).reply.trim().length > 0,
          )
        : [];
      this.cachedMtimeMs = mtime;
    } catch {
      // Malformed local exemplar file must never break WeChat replies
      this.phrases = [];
      this.exemplars = [];
    }
  }

  recall(queryText: string, intent: WeChatIntentMode, limit = 5): WeChatStyleExemplarBundle | null {
    this.reloadIfNeeded();
    if (this.exemplars.length === 0 && this.phrases.length === 0) return null;

    const preferredCats = targetCategoriesForIntent(intent);
    const queryBigrams = charBigrams(queryText);

    const scored = this.exemplars.map((ex, idx) => {
      let score = preferredCats.has(ex.category) ? 3.0 : 0.4;
      if (intent === 'serious' && ex.category !== 'care') score -= 2.5;
      if (queryBigrams.size > 0) {
        const exBigrams = charBigrams(`${ex.context}${ex.reply}`);
        let overlap = 0;
        for (const bg of queryBigrams) {
          if (exBigrams.has(bg)) overlap += 1;
        }
        score += Math.min(4.0, overlap * 0.7);
      }
      // Mild deterministic tie-break favoring concise 1-3 bubble turns
      const bubbles = ex.bubbles ?? ex.reply.split('\n').length;
      if (bubbles >= 1 && bubbles <= 3) score += 0.3;
      // Rotate lightly using query hash so repeated turns don't always get identical static rows
      const jitter = ((idx * 31 + queryText.length * 17) % 13) * 0.02;
      return { ex, score: score + jitter };
    });

    scored.sort((a, b) => b.score - a.score);
    const picked = scored
      .slice(0, Math.max(1, Math.min(8, limit)))
      .map(({ ex }) => ({ context: ex.context, reply: ex.reply }));

    return {
      naturalShortPhrases: intent === 'serious' ? [] : this.phrases.slice(0, 18),
      exemplars: picked,
    };
  }
}
