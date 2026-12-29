import { pick } from '../../base/language.ts';

const zh = { nav: '语音输入' };

export const en: typeof zh = { nav: 'Voice input' };

export const S = pick({
  zh, en,
});
