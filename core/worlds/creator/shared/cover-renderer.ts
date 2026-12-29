/**
 * Deterministic local cover typography renderer powered by `vercel/satori` + `@resvg/resvg-js` (Plan A).
 *
 * Upgraded in Phase C0-v3:
 * - Loads dual-weight CJK fonts (`regularPath` for weight 400 + `boldPath` for weight 700) from
 *   `workspace/creator-ops/assets/fonts/` (e.g. SourceHanSansSC-Regular.otf + SourceHanSansSC-Bold.otf),
 *   fixing fake-bold rendering when falling back to single-weight `Arial Unicode.ttf`.
 * - Softens Xiaohongshu top gradient scrim (`0.34 -> 0.12 -> 0`) and refines badge/headline spacing
 *   so forest daylight negative space stays airy and legible in dual-column feeds.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import satori from 'satori';
import type { CreatorPlatform } from './post-store.ts';
import { readImageDimensions } from './upscaler.ts';
import {
  CREATOR_TEMPLATE_CATALOG,
  buildCreatorTemplateNode,
} from './card-templates.ts';
import {
  estimateImageRegionLuminance,
  type CreatorCardData,
  type CreatorTemplateId,
  type CreatorVisualThemeId,
} from './design-tokens.ts';

export const FALLBACK_MACOS_CJK_FONT = '/System/Library/Fonts/Supplemental/Arial Unicode.ttf';

export interface ResolvedCoverFont {
  name: string;
  /** Primary regular font path (backward-compatible alias of `regularPath`). */
  path: string;
  regularPath: string;
  boldPath: string;
  isFallback: boolean;
  singleWeightFallback: boolean;
}

export type CreatorRenderMode = 'cover' | 'douyin_subtitle' | 'douyin_note_card' | 'template';

export interface RenderCoverOptions {
  /** Required for `'cover'`, `'douyin_subtitle'`, and photo templates; optional/omitted for `'douyin_note_card'` and card/infographic/collage templates. */
  inputImagePath?: string;
  outputPath: string;
  platform: CreatorPlatform;
  /** Rendering mode: `'cover'` (default), `'douyin_subtitle'`, `'douyin_note_card'`, or `'template'` (auto-selected when `templateId` is set). */
  renderMode?: CreatorRenderMode;
  /** Optional parameterized design template from `card-templates.ts` (9 built-in templates). */
  templateId?: CreatorTemplateId;
  /** Optional visual theme from `design-tokens.ts` (5 built-in Chinese themes). */
  themeId?: CreatorVisualThemeId;
  /** Structured card payload for styled cards, infographics, collages, and photo overlays. */
  cardData?: CreatorCardData;
  /** Local image paths (2..4) for `collage_editorial_grid`. */
  collageImagePaths?: string[];
  headline: string;
  subtitle?: string;
  badgeText?: string;
  /** Optional multi-line note entries for `douyin_note_card`. */
  noteLines?: string[];
  /** Optional date/tag footer for `douyin_note_card`. */
  dateLabel?: string;
  /** Optional canvas dimensions for card/infographic/collage templates (defaults 1080x1440 3:4). */
  width?: number;
  height?: number;
  position?: 'top' | 'bottom';
  /** Optional custom fonts directory (e.g. `workspace/creator-ops/assets/fonts`). */
  fontsDir?: string;
  /** Optional explicit font file path override (.ttf/.otf/.woff). */
  fontPath?: string;
  /** Optional explicit bold font file path override (.ttf/.otf/.woff). */
  boldFontPath?: string;
  /** Optional output width override; defaults to source image width (capped to 2400px for memory safety). */
  maxRenderWidth?: number;
}

export interface RenderCoverResult {
  ok: boolean;
  outputPath: string;
  width?: number;
  height?: number;
  font?: ResolvedCoverFont;
  templateId?: CreatorTemplateId;
  themeId?: CreatorVisualThemeId;
  sampledLuminance?: number | null;
  warning?: 'single_weight_font_fallback';
  error?: string;
}

const PREFERRED_FONT_PATTERNS = [
  /SourceHanSans|NotoSansSC|NotoSansCJK|AlibabaPuHuiTi|HarmonyOS/i,
  /SourceHanSerif|NotoSerifSC|LXGWWenKai|SmileySans/i,
];

const REGULAR_WEIGHT_RE = /(?:^|[-_\s])(regular|normal|book|medium)(?:[-_\s.]|$)/i;
const BOLD_WEIGHT_RE = /(?:^|[-_\s])(bold|heavy|semibold|demibold|black)(?:[-_\s.]|$)/i;

function isSupportedFontFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext === '.ttf' || ext === '.otf' || ext === '.woff';
}

/**
 * Resolves the best standalone `.ttf`/`.otf`/`.woff` CJK font pair (Regular + Bold, never `.ttc`).
 */
export function resolveCoverFont(opts: { fontsDir?: string; fontPath?: string; boldFontPath?: string } = {}): ResolvedCoverFont | null {
  if (opts.fontPath && existsSync(opts.fontPath) && isSupportedFontFile(opts.fontPath)) {
    const regularPath = resolve(opts.fontPath);
    const hasExplicitBold = Boolean(opts.boldFontPath && existsSync(opts.boldFontPath) && isSupportedFontFile(opts.boldFontPath));
    const boldPath = hasExplicitBold ? resolve(opts.boldFontPath!) : regularPath;
    return {
      name: 'CreatorCoverFont',
      path: regularPath,
      regularPath,
      boldPath,
      isFallback: false,
      singleWeightFallback: regularPath === boldPath,
    };
  }
  if (opts.fontsDir && existsSync(opts.fontsDir)) {
    try {
      const files = readdirSync(opts.fontsDir)
        .filter((f) => isSupportedFontFile(f))
        .map((f) => join(opts.fontsDir!, f))
        .sort();
      if (files.length > 0) {
        const pickPair = (candidates: string[]): { regular: string; bold: string } => {
          const regular = candidates.find((f) => REGULAR_WEIGHT_RE.test(basename(f)))
            ?? candidates.find((f) => !BOLD_WEIGHT_RE.test(basename(f)))
            ?? candidates[0]!;
          const bold = candidates.find((f) => BOLD_WEIGHT_RE.test(basename(f)))
            ?? candidates.find((f) => f !== regular)
            ?? regular;
          return { regular: resolve(regular), bold: resolve(bold) };
        };

        for (const pat of PREFERRED_FONT_PATTERNS) {
          const matched = files.filter((f) => pat.test(f));
          if (matched.length > 0) {
            const pair = pickPair(matched);
            return {
              name: 'CreatorCoverFont',
              path: pair.regular,
              regularPath: pair.regular,
              boldPath: pair.bold,
              isFallback: false,
              singleWeightFallback: pair.regular === pair.bold,
            };
          }
        }
        const pair = pickPair(files);
        return {
          name: 'CreatorCoverFont',
          path: pair.regular,
          regularPath: pair.regular,
          boldPath: pair.bold,
          isFallback: false,
          singleWeightFallback: pair.regular === pair.bold,
        };
      }
    } catch { /* fall through */ }
  }
  if (existsSync(FALLBACK_MACOS_CJK_FONT)) {
    return {
      name: 'CreatorCoverFont',
      path: FALLBACK_MACOS_CJK_FONT,
      regularPath: FALLBACK_MACOS_CJK_FONT,
      boldPath: FALLBACK_MACOS_CJK_FONT,
      isFallback: true,
      singleWeightFallback: true,
    };
  }
  return null;
}

export function sniffImageMime(bytes: Buffer, filePath: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

function buildSatoriCoverTree(params: {
  bgDataUrl: string;
  width: number;
  height: number;
  platform: CreatorPlatform;
  headline: string;
  subtitle?: string;
  badgeText?: string;
  position: 'top' | 'bottom';
  fontName: string;
}): Record<string, unknown> {
  const { bgDataUrl, width, height, platform, headline, subtitle, badgeText, position, fontName } = params;
  const isDouyin = platform === 'douyin';
  const padX = Math.round(width * (isDouyin ? 0.065 : 0.08));
  const padY = Math.round(height * (isDouyin ? 0.045 : 0.068));
  const headlineSize = Math.round(
    width * (isDouyin
      ? ([...headline].length <= 8 ? 0.084 : 0.072)
      : ([...headline].length <= 12 ? 0.072 : 0.058)),
  );
  const subtitleSize = Math.round(width * (isDouyin ? 0.034 : 0.03));
  const badgeSize = Math.round(width * 0.024);

  // Softened Xiaohongshu scrim (0.34 -> 0.12 -> 0) preserves airy daylight negative space.
  const gradient = position === 'top'
    ? (isDouyin
      ? 'linear-gradient(180deg, rgba(12,16,28,0.68) 0%, rgba(12,16,28,0.28) 58%, rgba(12,16,28,0) 100%)'
      : 'linear-gradient(180deg, rgba(18,22,32,0.34) 0%, rgba(18,22,32,0.12) 56%, rgba(18,22,32,0) 100%)')
    : (isDouyin
      ? 'linear-gradient(0deg, rgba(12,16,28,0.72) 0%, rgba(12,16,28,0.28) 58%, rgba(12,16,28,0) 100%)'
      : 'linear-gradient(0deg, rgba(18,22,32,0.38) 0%, rgba(18,22,32,0.12) 56%, rgba(18,22,32,0) 100%)');

  const overlayChildren: Array<Record<string, unknown>> = [];

  if (badgeText?.trim()) {
    overlayChildren.push({
      type: 'div',
      props: {
        style: {
          display: 'flex',
          alignSelf: isDouyin ? 'center' : 'flex-start',
          padding: `${Math.round(badgeSize * 0.32)}px ${Math.round(badgeSize * 0.85)}px`,
          borderRadius: 999,
          backgroundColor: isDouyin ? 'rgba(255, 224, 102, 0.94)' : 'rgba(255, 255, 255, 0.88)',
          color: '#1b2030',
          fontSize: badgeSize,
          fontWeight: 700,
          letterSpacing: '0.07em',
          marginBottom: Math.round(headlineSize * 0.3),
        },
        children: badgeText.trim(),
      },
    });
  }

  overlayChildren.push({
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: isDouyin ? 'center' : 'flex-start',
        width: '100%',
        color: isDouyin ? '#FFFDF5' : '#FFFFFF',
        fontSize: headlineSize,
        fontWeight: 700,
        lineHeight: isDouyin ? 1.16 : 1.32,
        letterSpacing: isDouyin ? '0.02em' : '0.05em',
        textAlign: isDouyin ? 'center' : 'left',
        textShadow: isDouyin
          ? '0 4px 18px rgba(0,0,0,0.72), 0 1px 3px rgba(0,0,0,0.9)'
          : '0 2px 14px rgba(15,20,30,0.48), 0 1px 3px rgba(15,20,30,0.35)',
      },
      children: headline,
    },
  });

  if (subtitle?.trim()) {
    overlayChildren.push({
      type: 'div',
      props: {
        style: {
          display: 'flex',
          width: '100%',
          marginTop: Math.round(headlineSize * 0.18),
          color: isDouyin ? 'rgba(255,244,210,0.95)' : 'rgba(245,248,255,0.92)',
          fontSize: subtitleSize,
          fontWeight: 400,
          lineHeight: 1.42,
          letterSpacing: '0.05em',
          justifyContent: isDouyin ? 'center' : 'flex-start',
          textAlign: isDouyin ? 'center' : 'left',
          textShadow: '0 2px 10px rgba(0,0,0,0.45)',
        },
        children: subtitle.trim(),
      },
    });
  }

  return {
    type: 'div',
    props: {
      style: {
        position: 'relative',
        display: 'flex',
        width: `${width}px`,
        height: `${height}px`,
        overflow: 'hidden',
        fontFamily: fontName,
        backgroundColor: '#121620',
      },
      children: [
        {
          type: 'img',
          props: {
            src: bgDataUrl,
            width,
            height,
            style: {
              position: 'absolute',
              top: 0,
              left: 0,
              width: `${width}px`,
              height: `${height}px`,
              objectFit: 'cover',
            },
          },
        },
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              left: 0,
              right: 0,
              ...(position === 'top' ? { top: 0 } : { bottom: 0 }),
              display: 'flex',
              flexDirection: 'column',
              alignItems: isDouyin ? 'center' : 'flex-start',
              paddingTop: position === 'top' ? padY : Math.round(padY * 1.45),
              paddingBottom: position === 'bottom' ? padY : Math.round(padY * 1.45),
              paddingLeft: padX,
              paddingRight: padX,
              backgroundImage: gradient,
            },
            children: overlayChildren,
          },
        },
      ],
    },
  };
}

const WRAP_NO_SPLIT_PATTERNS: readonly RegExp[] = [
  /(?:[A-Za-z][A-Za-z0-9._+-]{1,24}|\d+(?:\.\d+)?[A-Za-z]{1,8}|\d{2}后)/g,
  /\d+(?:\.\d+)?%?/g,
  /(?:[初高大][一二三四](?:学生|生|年级)?|第[〇零一二两三四五六七八九十百千万\d]+(?:名|个|次|天|年|集|步|种|位)?)/g,
];
const WRAP_LEADING_PUNCT_RE = /^[，,。！？!?;；：:、）】》」』]/;
const WRAP_BREAK_AFTER_PUNCT_RE = /[，,。！？!?;；：:、]$/;
const WRAP_ZH_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null;

/**
 * Softly wraps long CJK/mixed lines at word and protected-token boundaries so Satori never clips,
 * overflows, or splits English/alphanumeric tokens (e.g. `ChatGPT`, `GPT-4o`) or CJK words mid-token.
 */
export function wrapTextForSatori(
  text: string,
  maxCharsPerLine: number,
  highlightTerms: readonly string[] = [],
): string[] {
  const maxChars = Math.max(4, Math.floor(maxCharsPerLine));
  const rawLines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const result: string[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const chars = [...trimmed];
    if (chars.length <= maxChars) {
      result.push(trimmed);
      continue;
    }

    const utf16ToCp = new Map<number, number>();
    let u16 = 0;
    for (let cp = 0; cp < chars.length; cp++) {
      utf16ToCp.set(u16, cp);
      u16 += chars[cp]!.length;
    }
    utf16ToCp.set(u16, chars.length);

    const protectedSpans: Array<[number, number]> = [];
    for (const term of highlightTerms) {
      const cleanTerm = String(term ?? '').trim();
      if (!cleanTerm || [...cleanTerm].length < 2) continue;
      let from = 0;
      while (from < trimmed.length) {
        const idx = trimmed.indexOf(cleanTerm, from);
        if (idx === -1) break;
        const s = utf16ToCp.get(idx);
        const e = utf16ToCp.get(idx + cleanTerm.length);
        if (s !== undefined && e !== undefined) protectedSpans.push([s, e]);
        from = idx + cleanTerm.length;
      }
    }
    for (const re of WRAP_NO_SPLIT_PATTERNS) {
      for (const m of trimmed.matchAll(re)) {
        if (m.index === undefined || !m[0] || [...m[0]].length < 2) continue;
        const s = utf16ToCp.get(m.index);
        const e = utf16ToCp.get(m.index + m[0].length);
        if (s !== undefined && e !== undefined) protectedSpans.push([s, e]);
      }
    }

    const wordBoundaries = new Set<number>();
    const wordSpans: Array<[number, number]> = [];
    if (WRAP_ZH_SEGMENTER) {
      for (const seg of WRAP_ZH_SEGMENTER.segment(trimmed)) {
        const s = utf16ToCp.get(seg.index);
        const e = utf16ToCp.get(seg.index + seg.segment.length);
        if (s === undefined || e === undefined) continue;
        wordBoundaries.add(s);
        wordBoundaries.add(e);
        if (seg.isWordLike && e - s >= 2) wordSpans.push([s, e]);
      }
    }

    let pos = 0;
    while (pos < chars.length) {
      const remaining = chars.length - pos;
      if (remaining <= maxChars) {
        const tail = chars.slice(pos).join('').trim();
        if (tail) result.push(tail);
        break;
      }
      const remLines = Math.ceil(remaining / maxChars);
      const targetLen = Math.ceil(remaining / remLines);
      const minLen = Math.max(2, remaining - maxChars * (remLines - 1));
      const maxLen = Math.min(maxChars, remaining - 1);

      let bestLen = Math.min(maxLen, Math.max(minLen, targetLen));
      let bestScore = -Infinity;
      for (let len = minLen; len <= maxLen; len++) {
        const cut = pos + len;
        const leftStr = chars.slice(pos, cut).join('');
        const rightStr = chars.slice(cut).join('');
        let score = -Math.abs(len - targetLen) * 3;

        for (const [s, e] of protectedSpans) {
          if (cut > s && cut < e) {
            score -= 1000;
            break;
          }
        }
        if (WRAP_LEADING_PUNCT_RE.test(rightStr)) score -= 350;
        if (WRAP_BREAK_AFTER_PUNCT_RE.test(leftStr)) score += 60;
        if (wordBoundaries.size > 0) {
          let insideWord = false;
          for (const [ws, we] of wordSpans) {
            if (cut > ws && cut < we) {
              insideWord = true;
              break;
            }
          }
          if (insideWord) score -= 120;
          else if (wordBoundaries.has(cut)) score += 28;
        }
        if (score > bestScore) {
          bestScore = score;
          bestLen = len;
        }
      }

      const part = chars.slice(pos, pos + bestLen).join('').trim();
      if (part) result.push(part);
      pos += bestLen;
    }
  }
  return result;
}

const MAX_DOUYIN_SUBTITLE_LINES = 2;

function buildSatoriDouyinSubtitleTree(params: {
  bgDataUrl: string;
  width: number;
  height: number;
  subtitleText: string;
  fontName: string;
}): Record<string, unknown> {
  const { bgDataUrl, width, height, subtitleText, fontName } = params;
  const charCount = [...subtitleText.replace(/\s+/g, '')].length;
  const fontSize = Math.round(width * (charCount <= 14 ? 0.044 : charCount <= 22 ? 0.038 : 0.033));
  const maxCharsPerLine = charCount <= 16 ? 16 : 14;
  const wrapped = wrapTextForSatori(subtitleText, maxCharsPerLine);
  const lines = wrapped.length > MAX_DOUYIN_SUBTITLE_LINES
    ? [
        wrapped[0]!,
        `${[...wrapped[1]!].slice(0, Math.max(1, maxCharsPerLine - 1)).join('')}…`,
      ]
    : wrapped;
  const padX = Math.round(width * 0.085);
  const padBottom = Math.round(height * 0.055);
  const padTop = Math.round(height * 0.09);

  return {
    type: 'div',
    props: {
      style: {
        position: 'relative',
        display: 'flex',
        width: `${width}px`,
        height: `${height}px`,
        overflow: 'hidden',
        fontFamily: fontName,
        backgroundColor: '#121620',
      },
      children: [
        {
          type: 'img',
          props: {
            src: bgDataUrl,
            width,
            height,
            style: {
              position: 'absolute',
              top: 0,
              left: 0,
              width: `${width}px`,
              height: `${height}px`,
              objectFit: 'cover',
            },
          },
        },
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'flex-end',
              paddingTop: padTop,
              paddingBottom: padBottom,
              paddingLeft: padX,
              paddingRight: padX,
              backgroundImage: 'linear-gradient(0deg, rgba(10,14,24,0.66) 0%, rgba(10,14,24,0.28) 58%, rgba(10,14,24,0) 100%)',
            },
            children: lines.map((line, idx) => ({
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  justifyContent: 'center',
                  width: '100%',
                  color: '#FFFDF7',
                  fontSize,
                  fontWeight: 400,
                  lineHeight: 1.48,
                  letterSpacing: '0.06em',
                  textAlign: 'center',
                  marginTop: idx === 0 ? 0 : Math.round(fontSize * 0.14),
                  textShadow: '0 2px 12px rgba(0,0,0,0.82), 0 1px 3px rgba(0,0,0,0.92)',
                },
                children: line,
              },
            })),
          },
        },
      ],
    },
  };
}

function buildSatoriDouyinNoteCardTree(params: {
  width: number;
  height: number;
  headline: string;
  lines: string[];
  badgeText?: string;
  dateLabel?: string;
  fontName: string;
}): Record<string, unknown> {
  const { width, height, headline, lines, badgeText, dateLabel, fontName } = params;
  const outerPad = Math.round(width * 0.08);
  const cardPadX = Math.round(width * 0.085);
  const cardPadY = Math.round(height * 0.075);
  const badgeSize = Math.round(width * 0.026);
  const titleSize = Math.round(width * ([...headline].length <= 12 ? 0.064 : 0.052));
  const bodySize = Math.round(width * 0.036);
  const footerSize = Math.round(width * 0.024);
  const wrappedBody = lines.flatMap((line) => wrapTextForSatori(line, 18));

  const cardChildren: Array<Record<string, unknown>> = [];
  if (badgeText?.trim()) {
    cardChildren.push({
      type: 'div',
      props: {
        style: {
          display: 'flex',
          alignSelf: 'flex-start',
          padding: `${Math.round(badgeSize * 0.34)}px ${Math.round(badgeSize * 0.9)}px`,
          borderRadius: 999,
          backgroundColor: '#FFE066',
          color: '#232634',
          fontSize: badgeSize,
          fontWeight: 700,
          letterSpacing: '0.08em',
          marginBottom: Math.round(titleSize * 0.48),
        },
        children: badgeText.trim(),
      },
    });
  }

  cardChildren.push({
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        color: '#232634',
        fontSize: titleSize,
        fontWeight: 700,
        lineHeight: 1.32,
        letterSpacing: '0.03em',
        marginBottom: Math.round(bodySize * 0.9),
      },
      children: headline,
    },
  });

  cardChildren.push({
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        flexGrow: 1,
        gap: `${Math.round(bodySize * 0.42)}px`,
      },
      children: wrappedBody.map((line) => ({
        type: 'div',
        props: {
          style: {
            display: 'flex',
            width: '100%',
            color: '#3A3F52',
            fontSize: bodySize,
            fontWeight: 400,
            lineHeight: 1.68,
            letterSpacing: '0.04em',
          },
          children: line,
        },
      })),
    },
  });

  cardChildren.push({
    type: 'div',
    props: {
      style: {
        display: 'flex',
        width: '100%',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingTop: Math.round(footerSize * 1.1),
        borderTop: '2px solid rgba(58,63,82,0.12)',
        color: '#7A8094',
        fontSize: footerSize,
        fontWeight: 400,
        letterSpacing: '0.06em',
      },
      children: [
        { type: 'div', props: { children: dateLabel?.trim() || '曦的日常手账' } },
        { type: 'div', props: { children: 'Xi · Daily Note' } },
      ],
    },
  });

  return {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        width: `${width}px`,
        height: `${height}px`,
        padding: `${outerPad}px`,
        backgroundImage: 'linear-gradient(155deg, #F6EFE2 0%, #EFE6D5 100%)',
        fontFamily: fontName,
      },
      children: [
        {
          type: 'div',
          props: {
            style: {
              display: 'flex',
              flexDirection: 'column',
              width: '100%',
              height: '100%',
              backgroundColor: '#FFFDF8',
              borderRadius: Math.round(width * 0.036),
              border: '2px solid rgba(164,142,110,0.24)',
              paddingTop: cardPadY,
              paddingBottom: cardPadY,
              paddingLeft: cardPadX,
              paddingRight: cardPadX,
              boxShadow: '0 16px 42px rgba(48,38,24,0.08)',
            },
            children: cardChildren,
          },
        },
      ],
    },
  };
}

/** Process-level font Buffer cache keyed by resolved path + mtimeMs to avoid re-reading 32MB OTFs. */
const fontBufferCache = new Map<string, { mtimeMs: number; buffer: Buffer }>();
let fontBufferCacheHits = 0;
let fontBufferCacheMisses = 0;

function loadCachedFontBuffer(fontPath: string): Buffer {
  const abs = resolve(fontPath);
  const mtimeMs = statSync(abs).mtimeMs;
  const cached = fontBufferCache.get(abs);
  if (cached && cached.mtimeMs === mtimeMs) {
    fontBufferCacheHits += 1;
    return cached.buffer;
  }
  fontBufferCacheMisses += 1;
  const buffer = readFileSync(abs);
  fontBufferCache.set(abs, { mtimeMs, buffer });
  return buffer;
}

export function getCoverFontCacheStats(): { entries: number; hits: number; misses: number } {
  return { entries: fontBufferCache.size, hits: fontBufferCacheHits, misses: fontBufferCacheMisses };
}

/**
 * Renders a deterministic PNG cover, bottom Douyin subtitle, or 0-quota journal note card
 * using `satori` + `@resvg/resvg-js` with dual-weight CJK fonts.
 */
export async function renderCreatorCover(opts: RenderCoverOptions): Promise<RenderCoverResult> {
  const templateId = opts.templateId && opts.templateId in CREATOR_TEMPLATE_CATALOG ? opts.templateId : undefined;
  const renderMode: CreatorRenderMode = templateId ? 'template' : (opts.renderMode ?? 'cover');
  const outputPath = resolve(opts.outputPath);
  const headline = String(opts.headline ?? '').trim();
  const subtitle = String(opts.subtitle ?? '').trim();

  if (renderMode === 'douyin_subtitle') {
    if (!subtitle && !headline) {
      return { ok: false, outputPath, error: 'subtitle text (subtitle or headline) is required for douyin_subtitle' };
    }
  } else if (renderMode !== 'template' && !headline) {
    return { ok: false, outputPath, error: 'cover headline is required' };
  }

  const templateMeta = templateId ? CREATOR_TEMPLATE_CATALOG[templateId] : undefined;
  const needsBaseImage = renderMode === 'template'
    ? Boolean(templateMeta?.requiresBaseImage)
    : renderMode !== 'douyin_note_card';

  let inputPath = '';
  let renderW = Math.max(480, Math.min(2400, opts.width ?? 1080));
  let renderH = Math.max(480, Math.min(3200, opts.height ?? 1440));

  if (needsBaseImage) {
    if (!opts.inputImagePath?.trim()) {
      return { ok: false, outputPath, error: `inputImagePath is required for ${templateId || `renderMode=${renderMode}`}` };
    }
    inputPath = resolve(opts.inputImagePath);
    if (!existsSync(inputPath)) {
      return { ok: false, outputPath, error: `input image not found: ${inputPath}` };
    }
    const dims = readImageDimensions(inputPath);
    if (!dims) {
      return { ok: false, outputPath, error: `unable to read input image dimensions: ${inputPath}` };
    }
    const maxW = Math.max(480, Math.min(2400, opts.maxRenderWidth ?? 1800));
    renderW = dims.width;
    renderH = dims.height;
    if (renderW > maxW) {
      const ratio = maxW / renderW;
      renderW = Math.round(renderW * ratio);
      renderH = Math.round(renderH * ratio);
    }
  }

  const collageDataUris: string[] = [];
  if (templateMeta?.requiresCollageImages) {
    const paths = (opts.collageImagePaths ?? []).filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 4);
    if (paths.length < 2) {
      return { ok: false, outputPath, error: 'collage_editorial_grid requires 2 to 4 valid local collageImagePaths' };
    }
    for (const rawPath of paths) {
      const absPath = resolve(rawPath);
      if (!existsSync(absPath)) {
        return { ok: false, outputPath, error: `collage image not found: ${absPath}` };
      }
      const bytes = readFileSync(absPath);
      const mime = sniffImageMime(bytes, absPath);
      collageDataUris.push(`data:${mime};base64,${bytes.toString('base64')}`);
    }
  }

  const font = resolveCoverFont({
    fontsDir: opts.fontsDir,
    fontPath: opts.fontPath,
    boldFontPath: opts.boldFontPath,
  });
  if (!font) {
    return {
      ok: false,
      outputPath,
      error: `no standalone .ttf/.otf/.woff CJK font found in ${opts.fontsDir || '(none)'} or ${FALLBACK_MACOS_CJK_FONT}`,
    };
  }

  try {
    const regularBuffer = loadCachedFontBuffer(font.regularPath);
    const boldBuffer = font.boldPath === font.regularPath ? regularBuffer : loadCachedFontBuffer(font.boldPath);

    let tree: Record<string, unknown>;
    let sampledLuminance: number | null | undefined;

    if (renderMode === 'template' && templateId) {
      let baseImageDataUri: string | undefined;
      if (needsBaseImage && inputPath) {
        const inputBytes = readFileSync(inputPath);
        const bgMime = sniffImageMime(inputBytes, inputPath);
        baseImageDataUri = `data:${bgMime};base64,${inputBytes.toString('base64')}`;
        const sampleRegion = templateId === 'photo_cinema_subtitle' || opts.position === 'bottom' ? 'bottom' : 'top';
        sampledLuminance = estimateImageRegionLuminance(inputPath, sampleRegion);
      }
      const mergedCardData: CreatorCardData = {
        ...(headline ? { headline } : {}),
        ...(subtitle ? { subtitle } : {}),
        ...(opts.badgeText ? { badgeText: opts.badgeText } : {}),
        ...(opts.dateLabel ? { dateLabel: opts.dateLabel } : {}),
        ...(opts.noteLines?.length ? { bodyLines: opts.noteLines } : {}),
        ...(opts.cardData ?? {}),
      };
      tree = buildCreatorTemplateNode({
        templateId,
        themeId: opts.themeId,
        platform: opts.platform,
        width: renderW,
        height: renderH,
        fontFamily: font.name,
        baseImageDataUri,
        collageImageDataUris: collageDataUris.length ? collageDataUris : undefined,
        sampledLuminance,
        position: opts.position,
        cardData: mergedCardData,
      }) as unknown as Record<string, unknown>;
    } else if (renderMode === 'douyin_note_card') {
      const bodyLines = opts.noteLines?.length
        ? opts.noteLines.filter((l) => typeof l === 'string' && l.trim())
        : subtitle.split(/\r?\n+/).map((l) => l.trim()).filter(Boolean);
      tree = buildSatoriDouyinNoteCardTree({
        width: renderW,
        height: renderH,
        headline,
        lines: bodyLines,
        badgeText: opts.badgeText,
        dateLabel: opts.dateLabel,
        fontName: font.name,
      });
    } else {
      const inputBytes = readFileSync(inputPath);
      const bgMime = sniffImageMime(inputBytes, inputPath);
      const bgDataUrl = `data:${bgMime};base64,${inputBytes.toString('base64')}`;
      tree = renderMode === 'douyin_subtitle'
        ? buildSatoriDouyinSubtitleTree({
            bgDataUrl,
            width: renderW,
            height: renderH,
            subtitleText: subtitle || headline,
            fontName: font.name,
          })
        : buildSatoriCoverTree({
            bgDataUrl,
            width: renderW,
            height: renderH,
            platform: opts.platform,
            headline,
            subtitle: opts.subtitle,
            badgeText: opts.badgeText,
            position: opts.position ?? 'top',
            fontName: font.name,
          });
    }

    const svg = await satori(tree as unknown as Parameters<typeof satori>[0], {
      width: renderW,
      height: renderH,
      fonts: [
        {
          name: font.name,
          data: regularBuffer,
          weight: 400,
          style: 'normal',
        },
        {
          name: font.name,
          data: boldBuffer,
          weight: 700,
          style: 'normal',
        },
      ],
    });

    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: renderW },
    });
    const pngData = resvg.render().asPng();

    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, pngData);

    return {
      ok: true,
      outputPath,
      width: renderW,
      height: renderH,
      font,
      ...(templateId ? { templateId } : {}),
      ...(opts.themeId ? { themeId: opts.themeId } : {}),
      ...(sampledLuminance !== undefined ? { sampledLuminance } : {}),
      ...(font.singleWeightFallback ? { warning: 'single_weight_font_fallback' as const } : {}),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, outputPath, error: `cover render failed: ${msg}` };
  }
}

/** Convenience typed wrapper for rendering any of the 9 parameterized Step 5 templates. */
export async function renderCreatorTemplate(
  opts: Omit<RenderCoverOptions, 'renderMode' | 'headline'> & {
    templateId: CreatorTemplateId;
    headline?: string;
  },
): Promise<RenderCoverResult> {
  return renderCreatorCover({
    ...opts,
    renderMode: 'template',
    headline: opts.headline ?? opts.cardData?.headline ?? opts.cardData?.quote ?? '',
  });
}

export interface RenderSubtitleStripOptions {
  text: string;
  outputPath: string;
  width?: number;
  height?: number;
  /** Optional explicit bottom safe margin in px (default: Math.round(height * 0.19), ~365px on 1080x1920). */
  bottomMarginPx?: number;
  highlightTerms?: readonly string[];
  /** Optional 0..1 progress bar ratio drawn subtly along the top edge. */
  progressRatio?: number;
  fontsDir?: string;
  fontPath?: string;
  boldFontPath?: string;
}

export interface RenderSubtitleStripResult {
  ok: boolean;
  outputPath: string;
  width?: number;
  height?: number;
  safeBottomPx?: number;
  padXPx?: number;
  error?: string;
}

function splitHighlightedSegments(
  line: string,
  highlightTerms: readonly string[],
): Array<{ text: string; highlight: boolean }> {
  const cleanTerms = [...new Set(highlightTerms.map((t) => t.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (!cleanTerms.length) return [{ text: line, highlight: false }];
  const escaped = cleanTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'g');
  const parts = line.split(re).filter((p) => p.length > 0);
  const termSet = new Set(cleanTerms);
  return parts.map((part) => ({ text: part, highlight: termSet.has(part) }));
}

/**
 * Renders a transparent 9:16 (or custom WxH) subtitle overlay PNG via Satori + Resvg
 * with warm-gold (`#F7D070`) keyword highlights in the bottom 22% safe zone.
 * Used by `narrated-video.ts` to burn crisp CJK subtitles via FFmpeg `overlay`
 * without requiring libass/freetype (`drawtext`/`subtitles`).
 */
export async function renderSubtitleStripPng(
  opts: RenderSubtitleStripOptions,
): Promise<RenderSubtitleStripResult> {
  const outputPath = resolve(opts.outputPath);
  const text = String(opts.text ?? '').trim();
  if (!text) return { ok: false, outputPath, error: 'subtitle text is required' };
  const width = Math.max(480, Math.min(2400, opts.width ?? 1080));
  const height = Math.max(480, Math.min(3200, opts.height ?? 1920));
  const font = resolveCoverFont({
    fontsDir: opts.fontsDir,
    fontPath: opts.fontPath,
    boldFontPath: opts.boldFontPath,
  });
  if (!font) {
    return {
      ok: false,
      outputPath,
      error: `no standalone .ttf/.otf/.woff CJK font found in ${opts.fontsDir || '(none)'} or ${FALLBACK_MACOS_CJK_FONT}`,
    };
  }

  try {
    const regularBuffer = loadCachedFontBuffer(font.regularPath);
    const boldBuffer = font.boldPath === font.regularPath ? regularBuffer : loadCachedFontBuffer(font.boldPath);
    const charCount = [...text.replace(/\s+/g, '')].length;
    const fontSize = Math.round(width * (charCount <= 12 ? 0.05 : charCount <= 16 ? 0.045 : 0.04));
    const terms = opts.highlightTerms ?? [];
    const wrapped = wrapTextForSatori(text, 14, terms).slice(0, 2);
    // Keep subtitles cleanly clear of Douyin's right-side action buttons (padX ~119px on 1080w)
    // and bottom caption/author chrome (safeBottom ~499px on 1920h, v5.0 26% safe zone).
    const padX = Math.round(width * 0.11);
    const safeBottom = typeof opts.bottomMarginPx === 'number' && Number.isFinite(opts.bottomMarginPx)
      ? Math.max(40, Math.round(opts.bottomMarginPx))
      : Math.round(height * 0.26);
    const ratio = typeof opts.progressRatio === 'number' && Number.isFinite(opts.progressRatio)
      ? Math.max(0, Math.min(1, opts.progressRatio))
      : null;

    const children: Array<Record<string, unknown>> = [];
    if (ratio !== null && ratio > 0) {
      children.push({
        type: 'div',
        props: {
          style: {
            position: 'absolute',
            top: 0,
            left: 0,
            width: `${width}px`,
            height: '6px',
            display: 'flex',
            backgroundColor: 'rgba(255,255,255,0.16)',
          },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  width: `${Math.round(width * ratio)}px`,
                  height: '6px',
                  backgroundColor: '#F7D070',
                },
              },
            },
          ],
        },
      });
    }

    const outlineShadow = [
      '-2px -2px 0 rgba(0,0,0,0.96)',
      '2px -2px 0 rgba(0,0,0,0.96)',
      '-2px 2px 0 rgba(0,0,0,0.96)',
      '2px 2px 0 rgba(0,0,0,0.96)',
      '0 -3px 0 rgba(0,0,0,0.96)',
      '0 3px 0 rgba(0,0,0,0.96)',
      '-3px 0 0 rgba(0,0,0,0.96)',
      '3px 0 0 rgba(0,0,0,0.96)',
      '0 4px 10px rgba(0,0,0,0.88)',
    ].join(', ');

    children.push({
      type: 'div',
      props: {
        style: {
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: `${safeBottom}px`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          paddingLeft: padX,
          paddingRight: padX,
          backgroundColor: 'transparent',
        },
        children: wrapped.map((line, idx) => {
          const segs = splitHighlightedSegments(line, terms);
          return {
            type: 'div',
            props: {
              style: {
                display: 'flex',
                flexDirection: 'row',
                flexWrap: 'nowrap',
                alignItems: 'baseline',
                justifyContent: 'center',
                fontSize,
                fontWeight: 700,
                lineHeight: 1.38,
                letterSpacing: '0.04em',
                marginTop: idx === 0 ? 0 : Math.round(fontSize * 0.14),
                backgroundColor: 'transparent',
                textShadow: outlineShadow,
              },
              children: segs.map((seg) => ({
                type: 'span',
                props: {
                  style: {
                    color: seg.highlight ? '#F7D070' : '#FFFFFF',
                    fontWeight: 700,
                    textShadow: outlineShadow,
                  },
                  children: seg.text,
                },
              })),
            },
          };
        }),
      },
    });

    const tree = {
      type: 'div',
      props: {
        style: {
          position: 'relative',
          display: 'flex',
          width: `${width}px`,
          height: `${height}px`,
          backgroundColor: 'transparent',
          fontFamily: font.name,
        },
        children,
      },
    };

    const svg = await satori(tree as unknown as Parameters<typeof satori>[0], {
      width,
      height,
      fonts: [
        { name: font.name, data: regularBuffer, weight: 400, style: 'normal' },
        { name: font.name, data: boldBuffer, weight: 700, style: 'normal' },
      ],
    });
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
    const pngData = resvg.render().asPng();
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, pngData);
    return { ok: true, outputPath, width, height, safeBottomPx: safeBottom, padXPx: padX };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, outputPath, error: `subtitle strip render failed: ${msg}` };
  }
}

export interface RenderTopTitleOverlayOptions {
  title: string;
  outputPath: string;
  width?: number;
  height?: number;
  fontsDir?: string;
  fontPath?: string;
  boldFontPath?: string;
}

export interface RenderTopTitleOverlayResult {
  ok: boolean;
  outputPath: string;
  width?: number;
  height?: number;
  topOffsetPx?: number;
  error?: string;
}

/**
 * v5.0 Direction A: Renders a transparent top-banner hook title PNG placed in the top 12%-18%
 * safe zone (below status bar, above character faces) using flat matte geometric graphic styling
 * (warm off-white badge, crisp deep charcoal ink border + hard offset shadow, vermilion accent bar).
 */
export async function renderTopTitleOverlayPng(
  opts: RenderTopTitleOverlayOptions,
): Promise<RenderTopTitleOverlayResult> {
  const outputPath = resolve(opts.outputPath);
  const title = String(opts.title ?? '').trim().slice(0, 16);
  if (!title) return { ok: false, outputPath, error: 'top hook title is required' };
  const width = Math.max(480, Math.min(2400, opts.width ?? 1080));
  const height = Math.max(480, Math.min(3200, opts.height ?? 1920));
  const font = resolveCoverFont({
    fontsDir: opts.fontsDir,
    fontPath: opts.fontPath,
    boldFontPath: opts.boldFontPath,
  });
  if (!font) {
    return {
      ok: false,
      outputPath,
      error: `no standalone .ttf/.otf/.woff CJK font found in ${opts.fontsDir || '(none)'} or ${FALLBACK_MACOS_CJK_FONT}`,
    };
  }

  try {
    const regularBuffer = loadCachedFontBuffer(font.regularPath);
    const boldBuffer = font.boldPath === font.regularPath ? regularBuffer : loadCachedFontBuffer(font.boldPath);
    const charCount = [...title].length;
    const fontSize = Math.round(width * (charCount <= 8 ? 0.052 : charCount <= 12 ? 0.044 : 0.038));
    const topOffsetPx = Math.round(height * 0.105);
    const padX = Math.round(width * 0.08);
    const badgePadX = Math.round(fontSize * 0.72);
    const badgePadY = Math.round(fontSize * 0.36);

    const tree = {
      type: 'div',
      props: {
        style: {
          position: 'relative',
          display: 'flex',
          width: `${width}px`,
          height: `${height}px`,
          backgroundColor: 'transparent',
          fontFamily: font.name,
        },
        children: [
          {
            type: 'div',
            props: {
              style: {
                position: 'absolute',
                top: `${topOffsetPx}px`,
                left: 0,
                right: 0,
                display: 'flex',
                justifyContent: 'center',
                alignItems: 'center',
                paddingLeft: `${padX}px`,
                paddingRight: `${padX}px`,
                backgroundColor: 'transparent',
              },
              children: [
                {
                  type: 'div',
                  props: {
                    style: {
                      display: 'flex',
                      flexDirection: 'row',
                      alignItems: 'center',
                      backgroundColor: '#F7F5F0',
                      border: '4px solid #1E242B',
                      boxShadow: '8px 8px 0px #1E242B',
                      paddingTop: `${badgePadY}px`,
                      paddingBottom: `${badgePadY}px`,
                      paddingLeft: `${badgePadX}px`,
                      paddingRight: `${badgePadX}px`,
                      borderRadius: '6px',
                    },
                    children: [
                      {
                        type: 'div',
                        props: {
                          style: {
                            width: `${Math.max(8, Math.round(fontSize * 0.22))}px`,
                            height: `${Math.round(fontSize * 1.15)}px`,
                            backgroundColor: '#E84A27',
                            marginRight: `${Math.round(fontSize * 0.42)}px`,
                            borderRadius: '2px',
                          },
                        },
                      },
                      {
                        type: 'div',
                        props: {
                          style: {
                            display: 'flex',
                            color: '#1E242B',
                            fontSize,
                            fontWeight: 700,
                            lineHeight: 1.2,
                            letterSpacing: '0.04em',
                          },
                          children: title,
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    };

    const svg = await satori(tree as unknown as Parameters<typeof satori>[0], {
      width,
      height,
      fonts: [
        { name: font.name, data: regularBuffer, weight: 400, style: 'normal' },
        { name: font.name, data: boldBuffer, weight: 700, style: 'normal' },
      ],
    });
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
    const pngData = resvg.render().asPng();
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, pngData);
    return { ok: true, outputPath, width, height, topOffsetPx };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, outputPath, error: `top title overlay render failed: ${msg}` };
  }
}
