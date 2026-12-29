/**
 * The app's language (`config.language`) and the language of the text the bot reads.
 * Supported app languages are `zh` and `en`; any legacy or unknown value falls back to `zh`.
 */
import type { Language } from 'cortico/core/language.ts';

export type ModelLanguage = 'zh' | 'en';
export const SUPPORTED_LANGUAGES = ['zh', 'en'] as const;

/** The app language a stored value stands for (unknown/legacy languages fall back to `zh`). */
export const appLanguage = (value: unknown): Language => (value === 'en' ? 'en' : 'zh');

/** Only `zh` and `en` are supported; no extra reply-language instruction is needed. */
export function replyLanguage(_language: unknown): string | null {
  return null;
}

export function modelLanguage(language: unknown): ModelLanguage {
  return language === 'en' ? 'en' : 'zh';
}
