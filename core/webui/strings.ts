/**
 * Text of the coopanion World's panels, read by the panel bundle (client.ts) and by the World for
 * the panel's title. Imports nothing at run time outside this folder, so it bundles for the browser.
 * A language without a key reads `zh`'s for `zh-Hant` and `en`'s for the rest.
 */
import type { Language } from 'cortico/core/language.ts';

const zh = {
  title: '闹钟',
  desc: '曦 设的闹钟。在这里删除后，曦 会收到通知。',
  head: ['时间', '内容', '设定于', ''] as readonly string[],
  daily: '每天',
  empty: '曦 现在没有设闹钟。',
  remove: '删除',
  confirmTitle: (when: string) => `删除 ${when} 的闹钟？`,
  removed: '已删除',
  failed: (msg: string) => `删除失败：${msg}`,
  loadFailed: (msg: string) => `读取失败：${msg}`,
};

export const en: typeof zh = {
  title: 'Alarms',
  desc: 'Alarms Xi has set. Xi is told when you delete one here.',
  head: ['Time', 'Note', 'Set at', ''],
  daily: 'Daily',
  empty: 'Xi has no alarms set.',
  remove: 'Delete',
  confirmTitle: (when) => `Delete the alarm at ${when}?`,
  removed: 'Deleted',
  failed: (msg) => `Could not delete: ${msg}`,
  loadFailed: (msg) => `Could not load: ${msg}`,
};

export type PanelText = typeof en;

export function panelText(language: Language = 'zh'): PanelText {
  return language === 'en' ? en : zh;
}
