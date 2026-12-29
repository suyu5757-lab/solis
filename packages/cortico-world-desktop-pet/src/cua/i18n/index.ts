/**
 * The text computer use shows people, one file per language named for its code. `zh.ts` and `en.ts`
 * have every key; another language's file has the top-level keys translated so far, each group in it
 * whole, and the keys it leaves out read `zh.ts` for `zh-Hant` and `en.ts` for the rest (Cortico's `pick`).
 */
import { pick, type Language, type LanguageTable } from 'cortico/core/language.ts';
import zh from './zh.ts';
import en from './en.ts';

export type CuaText = typeof zh;

const CUA_TEXT: LanguageTable<CuaText> = { zh, en };

/** The table of `language`, the app's or the console request's; `zh` when absent. */
export function cuaText(language: Language = 'zh'): CuaText {
  return pick(language, CUA_TEXT);
}
