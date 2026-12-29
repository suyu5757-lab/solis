/**
 * 把流式进来的台词清成能读的句子：
 * - `MarkerFilter` 保持原样前置：先提取情绪剧本标记（`【happy】`/`<微笑>`）并剥离；
 * - `extractSpeakable` 委托给主仓库 SSOT `speech-sanitizer.ts`，彻底废弃旧版破坏下划线 `_` 的 `MARKS` 正则，
 *   并完整产出 `skippedSpans`、`strippedCategories`、`shouldSpeak`、`skipReason` 与 `hasSemanticReplacement`。
 */
import {
  extractCleanSpans,
  type SkippedSpan,
  type SpeechSanitizerConfig,
  type StrippedCategory,
} from './speech-sanitizer.ts';
export { MarkerFilter } from './streaming-tts-guard.ts';

/** 一次最多读这么长；超出的留在屏幕上。 */
export const SPEAK_MAX = 600;

export type SkippedSpanKind = StrippedCategory;
export type { SkippedSpan };

export interface SpeakableExtraction {
  spoken: string;
  skippedSpans: SkippedSpan[];
  truncated: boolean;
  shouldSpeak: boolean;
  skipReason?: 'empty' | 'below_min_chars' | 'pure_technical';
  strippedCategories: StrippedCategory[];
  hasSemanticReplacement: boolean;
}

/** 显式标注不可朗读区间并返回可朗读文本（委托给 4 层 Speech Sanitizer Gate）。 */
export function extractSpeakable(
  text: string,
  baseOffset = 0,
  sanitizerCfg?: Partial<SpeechSanitizerConfig>,
): SpeakableExtraction {
  const res = extractCleanSpans(text, baseOffset, sanitizerCfg);
  if (!res.shouldSpeak || !res.spokenText) {
    return {
      spoken: '',
      skippedSpans: res.skippedSpans,
      truncated: false,
      shouldSpeak: false,
      skipReason: res.skipReason,
      strippedCategories: res.strippedCategories,
      hasSemanticReplacement: res.hasSemanticReplacement,
    };
  }
  const truncated = res.spokenText.length > SPEAK_MAX;
  return {
    spoken: truncated ? `${res.spokenText.slice(0, SPEAK_MAX)}……` : res.spokenText,
    skippedSpans: res.skippedSpans,
    truncated,
    shouldSpeak: true,
    strippedCategories: res.strippedCategories,
    hasSemanticReplacement: res.hasSemanticReplacement,
  };
}

/** 一段文本里真正要念的部分；没有可念的字时返回空串。 */
export function speakable(text: string, sanitizerCfg?: Partial<SpeechSanitizerConfig>): string {
  return extractSpeakable(text, 0, sanitizerCfg).spoken;
}
