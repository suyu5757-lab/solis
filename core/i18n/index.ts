/**
 * The Core process's text for people, one file per language named for its code. `zh.ts` and `en.ts`
 * have every key; another language's file has the top-level keys translated so far, each group in it
 * whole, and the keys it leaves out read `zh.ts` for `zh-Hant` and `en.ts` for the rest (Cortico's `pick`).
 */
import { pick, type Language, type LanguageTable } from 'cortico/core/language.ts';
import zh from './zh.ts';
import en from './en.ts';

export type CoreText = typeof zh;

const CORE_TEXT: LanguageTable<CoreText> = { zh, en };

export const coreText = (language: Language): CoreText => pick(language, CORE_TEXT);
