import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LANGUAGES, systemLanguage } = require('../app/i18n/index.cjs') as {
  LANGUAGES: string[];
  systemLanguage(app: { getPreferredSystemLanguages(): string[]; getLocale(): string }): string;
};
const system = (preferred: string[], locale = '') => systemLanguage({ getPreferredSystemLanguages: () => preferred, getLocale: () => locale });

describe('the language a new install starts in', () => {
  it('supports Chinese and English', () => {
    expect(LANGUAGES).toEqual(['zh', 'en']);
  });

  it('maps any Chinese locale tag to zh', () => {
    expect(['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant-CN', 'zh-CN', 'zh-SG', 'zh-Hans-HK', 'zh'].map((tag) => system([tag])))
      .toEqual(['zh', 'zh', 'zh', 'zh', 'zh', 'zh', 'zh', 'zh']);
  });

  it('takes the first supported preferred language, then the locale, then English', () => {
    expect(system(['nl-NL', 'zh-CN', 'en-US'])).toBe('zh');
    expect(system(['nl-NL', 'en-US'])).toBe('en');
    expect(system(['nl-NL'], 'zh-CN')).toBe('zh');
    expect(system(['nl-NL'], 'sv')).toBe('en');
  });
});
