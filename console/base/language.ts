/**
 * The settings window's language (`zh` and `en`).
 */
import type { Language } from 'cortico/core/language.ts';
import { LANGUAGE_HEADER, LANGUAGE_QUERY } from './protocol.ts';

export type { Language };

const STORAGE_KEY = 'cortico.console.language';
const LANGUAGES: readonly Language[] = ['zh', 'en'];

type BaseLanguage = 'zh' | 'en';
type Translation<T> = T extends (...args: never[]) => unknown ? T
  : T extends readonly unknown[] ? T
  : T extends Record<string, unknown> ? Partial<T>
  : T;
/** One value per supported language (`zh` and `en`). */
export type LanguageTable<T> =
  & { readonly [L in BaseLanguage]: T }
  & { readonly [L in Exclude<Language, BaseLanguage>]?: Translation<NoInfer<T>> };

function isLanguage(value: unknown): value is Language {
  return (LANGUAGES as readonly unknown[]).includes(value);
}

export function baseLanguage(language: Language): BaseLanguage {
  return language === 'en' ? 'en' : 'zh';
}

function languageOfLocale(tag: string | null | undefined): Language | undefined {
  const t = (tag ?? '').trim().toLowerCase();
  if (!t) return undefined;
  const [primary] = t.split(/[-_]/);
  return primary === 'zh' ? 'zh' : 'en';
}

function readLanguage(): Language {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch { /* no storage: the browser's language */ }
  if (isLanguage(stored)) return stored;
  try {
    return languageOfLocale(navigator.language) ?? 'zh';
  } catch {
    return 'zh';
  }
}

export const LANGUAGE: Language = readLanguage();
if (typeof document !== 'undefined') document.documentElement.lang = LANGUAGE === 'zh' ? 'zh-CN' : 'en';

export function pick<T>(table: LanguageTable<T>): T {
  return table[baseLanguage(LANGUAGE)];
}

export function languageHeaders(): Record<string, string> {
  return { [LANGUAGE_HEADER]: LANGUAGE };
}

export function withLanguage(path: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${LANGUAGE_QUERY}=${LANGUAGE}`;
}
