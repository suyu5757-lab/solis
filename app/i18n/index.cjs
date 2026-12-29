/**
 * The main process's text, and the language a new install starts in (`zh` and `en`).
 */
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const LANGUAGES = ['zh', 'en'];

/** Maps a BCP 47 locale tag to `zh` or `en`, or null if neither. */
function languageOfLocale(tag) {
  const [base] = String(tag ?? '').toLowerCase().replaceAll('_', '-').split('-');
  if (base === 'zh') return 'zh';
  if (base === 'en') return 'en';
  return null;
}

/** The first of the system's preferred languages the app supports, else its UI locale, else English. */
function systemLanguage(app) {
  for (const tag of [...app.getPreferredSystemLanguages(), app.getLocale()]) {
    const language = languageOfLocale(tag);
    if (language) return language;
  }
  return 'en';
}

/** `language` in `<home>/companion/config.json`, or null before first start (unsupported values fall back to `zh`). */
function configuredLanguage(home) {
  const file = join(home, 'companion', 'config.json');
  if (!existsSync(file)) return null;
  try {
    const language = JSON.parse(readFileSync(file, 'utf8')).language;
    return language === 'en' ? 'en' : 'zh';
  } catch {
    return null;
  }
}

const TABLES = {
  zh: require('./zh.cjs'),
  en: require('./en.cjs'),
};

/** The text table of `language` (`en` or `zh`, defaulting to `zh` for legacy values). */
function textOf(language) {
  return language === 'en' ? { ...TABLES.en } : { ...TABLES.en, ...TABLES.zh };
}

module.exports = { LANGUAGES, systemLanguage, configuredLanguage, textOf };
