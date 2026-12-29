/**
 * Multi-Format Satori Graphic Design Templates (`card-templates.ts` — Step 5A.2).
 *
 * Implements 9 parameterized templates across 4 `slotKind`s:
 * - `ai_photo`: `photo_magazine_cover`, `photo_polaroid_film`, `photo_cinema_subtitle`, `photo_minimal_corner`
 * - `styled_card`: `card_journal_note`, `card_manifesto_quote`
 * - `infographic`: `info_dual_compare`, `info_checklist_steps`
 * - `collage`: `collage_editorial_grid` (2/3/4-photo local image grid)
 *
 * Every template consumes `design-tokens.ts` themes and platform safe-zone paddings, uses explicit
 * `boxSizing: 'border-box'` on all padded/bordered containers, and wraps non-full-bleed layouts
 * in a zero-padding viewport root so Satori never clips right or bottom edges.
 */
import type { CreatorPlatform } from './post-store.ts';
import {
  adaptPhotoOverlayTone,
  computeScaledSafeZone,
  resolveCreatorVisualTheme,
  type CreatorCardData,
  type CreatorSlotKind,
  type CreatorTemplateId,
  type CreatorVisualTheme,
  type CreatorVisualThemeId,
} from './design-tokens.ts';

export interface CreatorTemplateMeta {
  id: CreatorTemplateId;
  slotKind: Exclude<CreatorSlotKind, 'creative_canvas'>;
  labelZh: string;
  usageZh: string;
  requiresBaseImage: boolean;
  requiresCollageImages?: boolean;
}

export const CREATOR_TEMPLATE_CATALOG: Record<CreatorTemplateId, CreatorTemplateMeta> = {
  photo_magazine_cover: {
    id: 'photo_magazine_cover',
    slotKind: 'ai_photo',
    labelZh: '杂志感封面',
    usageZh: 'AI 底图 + 编辑部细线、亮色角标与主副标题',
    requiresBaseImage: true,
  },
  photo_polaroid_film: {
    id: 'photo_polaroid_film',
    slotKind: 'ai_photo',
    labelZh: '拍立得胶片框',
    usageZh: '纸质宽白/暖边相框 + 底部手记短句与日期印记',
    requiresBaseImage: true,
  },
  photo_cinema_subtitle: {
    id: 'photo_cinema_subtitle',
    slotKind: 'ai_photo',
    labelZh: '电影感底部字幕',
    usageZh: '抖音安全区上沿柔雾字幕，推进内心戏',
    requiresBaseImage: true,
  },
  photo_minimal_corner: {
    id: 'photo_minimal_corner',
    slotKind: 'ai_photo',
    labelZh: '极简角标留白',
    usageZh: '仅在角落放极轻标签与短句，保留 85%+ 完整画面',
    requiresBaseImage: true,
  },
  card_journal_note: {
    id: 'card_journal_note',
    slotKind: 'styled_card',
    labelZh: '手账质感日记卡',
    usageZh: '0 生图配额的克制纸感日记/清单卡',
    requiresBaseImage: false,
  },
  card_manifesto_quote: {
    id: 'card_manifesto_quote',
    slotKind: 'styled_card',
    labelZh: '大字金句宣言卡',
    usageZh: '高情绪张力的单句金句/思考海报',
    requiresBaseImage: false,
  },
  info_dual_compare: {
    id: 'info_dual_compare',
    slotKind: 'infographic',
    labelZh: '双栏对比信息卡',
    usageZh: '左右两栏对比（A vs B / 踩坑 vs 建议）',
    requiresBaseImage: false,
  },
  info_checklist_steps: {
    id: 'info_checklist_steps',
    slotKind: 'infographic',
    labelZh: '编号步骤清单卡',
    usageZh: '1–5 步编号流程或要点复盘信息图',
    requiresBaseImage: false,
  },
  collage_editorial_grid: {
    id: 'collage_editorial_grid',
    slotKind: 'collage',
    labelZh: '杂志拼图网格',
    usageZh: '2/3/4 张本地图片混排网格 + 顶部眉标与底部短记',
    requiresBaseImage: false,
    requiresCollageImages: true,
  },
};

export function defaultTemplateForSlotKind(slotKind: CreatorSlotKind): CreatorTemplateId {
  switch (slotKind) {
    case 'ai_photo':
      return 'photo_magazine_cover';
    case 'styled_card':
      return 'card_journal_note';
    case 'infographic':
      return 'info_checklist_steps';
    case 'collage':
      return 'collage_editorial_grid';
    case 'creative_canvas':
      return 'card_manifesto_quote';
  }
}

export interface BuildTemplateNodeInput {
  templateId: CreatorTemplateId;
  themeId?: CreatorVisualThemeId;
  platform: CreatorPlatform;
  width: number;
  height: number;
  fontFamily: string;
  baseImageDataUri?: string;
  collageImageDataUris?: string[];
  sampledLuminance?: number | null;
  position?: 'top' | 'bottom';
  cardData: CreatorCardData;
}

export type SatoriNode = {
  type: string;
  props: Record<string, unknown>;
};

const SUBTITLE_BREAK_PUNCTUATION = /[，。、；！？—：,.;!?]/;

/**
 * Splits a cinema subtitle into 1 or 2 visually balanced lines, avoiding 1–2 char orphan tails.
 * Prefers breaking after Chinese/common punctuation near the midpoint; otherwise splits evenly.
 */
export function formatBalancedSubtitleLines(text: string, maxCharsPerLine = 16): string[] {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [];

  const limit = Math.max(6, Math.floor(maxCharsPerLine));
  let chars = [...normalized];
  if (chars.length <= limit) return [normalized];

  const maxTotal = limit * 2;
  if (chars.length > maxTotal) {
    chars = [...chars.slice(0, maxTotal - 1), '…'];
  }

  const total = chars.length;
  const mid = Math.ceil(total / 2);
  const minLine2 = Math.min(3, Math.floor(total / 2));
  const minSplit = Math.max(4, total - limit);
  const maxSplit = Math.min(limit, total - minLine2);

  let bestSplit = -1;
  let bestDist = Infinity;
  for (let i = minSplit - 1; i <= maxSplit - 1; i++) {
    const ch = chars[i];
    if (ch && SUBTITLE_BREAK_PUNCTUATION.test(ch)) {
      const splitAt = i + 1;
      const dist = Math.abs(splitAt - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestSplit = splitAt;
      }
    }
  }

  if (bestSplit < minSplit || bestSplit > maxSplit) {
    bestSplit = Math.max(minSplit, Math.min(maxSplit, mid));
  }

  const line1 = chars.slice(0, bestSplit).join('').trim();
  const line2 = chars.slice(bestSplit).join('').trim();
  return [line1, line2].filter(Boolean);
}

function clampLines(lines: readonly string[] | undefined, maxCount = 8): string[] {
  return (lines ?? [])
    .map((l) => String(l ?? '').trim())
    .filter(Boolean)
    .slice(0, maxCount);
}

/**
 * Wraps a card/infographic/collage layout inside a zero-padding, overflow-hidden viewport root
 * with an explicitly positioned safe-zone inner container so Satori's default `content-box`
 * can never push content past the right or bottom edge of the canvas.
 */
function wrapSafeCanvasFrame(opts: {
  width: number;
  height: number;
  backgroundColor: string;
  fontFamily: string;
  inset: { top: number; right: number; bottom: number; left: number };
  justifyContent?: string;
  alignItems?: string;
  gap?: number;
  children: SatoriNode[];
}): SatoriNode {
  const innerW = Math.max(100, opts.width - opts.inset.left - opts.inset.right);
  const innerH = Math.max(100, opts.height - opts.inset.top - opts.inset.bottom);
  return {
    type: 'div',
    props: {
      style: {
        width: `${opts.width}px`,
        height: `${opts.height}px`,
        display: 'flex',
        position: 'relative',
        overflow: 'hidden',
        boxSizing: 'border-box',
        backgroundColor: opts.backgroundColor,
        fontFamily: opts.fontFamily,
      },
      children: [
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              top: `${opts.inset.top}px`,
              left: `${opts.inset.left}px`,
              width: `${innerW}px`,
              height: `${innerH}px`,
              display: 'flex',
              flexDirection: 'column',
              boxSizing: 'border-box',
              ...(opts.justifyContent ? { justifyContent: opts.justifyContent } : {}),
              ...(opts.alignItems ? { alignItems: opts.alignItems } : {}),
              ...(opts.gap !== undefined ? { gap: `${opts.gap}px` } : {}),
            },
            children: opts.children,
          },
        },
      ],
    },
  };
}

function buildPhotoMagazineCover(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, baseImageDataUri, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const position = input.position === 'bottom' ? 'bottom' : 'top';
  const tone = adaptPhotoOverlayTone(theme, position, input.sampledLuminance ?? null);
  const scale = width / 1080;
  const headline = (cardData.headline || cardData.caption || '').trim();
  const subtitle = (cardData.subtitle || '').trim();
  const badgeText = (cardData.badgeText || cardData.eyebrow || '').trim();
  const dateLabel = (cardData.dateLabel || '').trim();
  const headlineChars = [...headline].length;
  const headlineSize = Math.round((headlineChars > 14 ? 54 : headlineChars > 10 ? 64 : 74) * scale);
  const subtitleSize = Math.round(30 * scale);

  return {
    type: 'div',
    props: {
      style: {
        width: `${width}px`,
        height: `${height}px`,
        display: 'flex',
        position: 'relative',
        overflow: 'hidden',
        boxSizing: 'border-box',
        backgroundColor: theme.canvasBg,
        fontFamily,
      },
      children: [
        ...(baseImageDataUri
          ? [{
              type: 'img',
              props: {
                src: baseImageDataUri,
                width,
                height,
                style: { position: 'absolute', top: 0, left: 0, width: `${width}px`, height: `${height}px`, objectFit: 'cover' },
              },
            }]
          : []),
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              left: 0,
              right: 0,
              width: `${width}px`,
              boxSizing: 'border-box',
              ...(position === 'top' ? { top: 0, height: `${Math.round(height * 0.44)}px` } : { bottom: 0, height: `${Math.round(height * 0.48)}px` }),
              display: 'flex',
              flexDirection: 'column',
              justifyContent: position === 'top' ? 'flex-start' : 'flex-end',
              paddingTop: `${position === 'top' ? safe.top : Math.round(36 * scale)}px`,
              paddingBottom: `${position === 'bottom' ? safe.bottom : Math.round(44 * scale)}px`,
              paddingLeft: `${safe.left}px`,
              paddingRight: `${safe.right}px`,
              background: tone.scrimBackground,
              gap: `${Math.round(16 * scale)}px`,
            },
            children: [
              ...(badgeText || dateLabel
                ? [{
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        width: '100%',
                        boxSizing: 'border-box',
                      },
                      children: [
                        badgeText
                          ? {
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  boxSizing: 'border-box',
                                  padding: `${Math.round(8 * scale)}px ${Math.round(20 * scale)}px`,
                                  borderRadius: `${Math.round(999 * scale)}px`,
                                  backgroundColor: theme.photoBadgeBg,
                                  color: theme.photoBadgeInk,
                                  fontSize: `${Math.round(24 * scale)}px`,
                                  fontWeight: 700,
                                  letterSpacing: '0.06em',
                                },
                                children: badgeText,
                              },
                            }
                          : { type: 'div', props: { style: { display: 'flex' } } },
                        ...(dateLabel
                          ? [{
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  color: tone.subtextColor,
                                  fontSize: `${Math.round(22 * scale)}px`,
                                  fontWeight: 400,
                                  letterSpacing: '0.08em',
                                },
                                children: dateLabel,
                              },
                            }]
                          : []),
                      ],
                    },
                  }]
                : []),
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    width: `${Math.round(52 * scale)}px`,
                    height: `${Math.max(2, Math.round(3 * scale))}px`,
                    backgroundColor: theme.accent,
                    borderRadius: '2px',
                  },
                },
              },
              ...(headline
                ? [{
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: tone.textColor,
                        fontSize: `${headlineSize}px`,
                        fontWeight: 700,
                        lineHeight: 1.18,
                        letterSpacing: '0.02em',
                        textShadow: tone.textShadow,
                      },
                      children: headline,
                    },
                  }]
                : []),
              ...(subtitle
                ? [{
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: tone.subtextColor,
                        fontSize: `${subtitleSize}px`,
                        fontWeight: 400,
                        lineHeight: 1.45,
                        textShadow: tone.textShadow,
                      },
                      children: subtitle,
                    },
                  }]
                : []),
            ],
          },
        },
      ],
    },
  };
}

function buildPhotoPolaroidFilm(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, baseImageDataUri, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const insetLeft = Math.max(Math.round(52 * scale), Math.round(safe.left * 0.85));
  const insetRight = Math.max(Math.round(52 * scale), Math.round(safe.right * 0.65));
  const insetTop = Math.max(Math.round(72 * scale), Math.round(safe.top * 0.78));
  const insetBottom = Math.max(Math.round(140 * scale), Math.round(safe.bottom * 0.78));
  const cardWidth = width - insetLeft - insetRight;
  const cardHeight = height - insetTop - insetBottom;
  const framePad = Math.round(28 * scale);
  const borderPx = 2;
  const photoW = Math.max(100, cardWidth - framePad * 2 - borderPx * 2);
  const photoH = Math.round(cardHeight * 0.72);
  const caption = (cardData.caption || cardData.subtitle || cardData.headline || '').trim();
  const stamp = (cardData.filmStamp || cardData.dateLabel || cardData.badgeText || '').trim();

  return wrapSafeCanvasFrame({
    width,
    height,
    backgroundColor: theme.canvasBg,
    fontFamily,
    inset: { top: insetTop, right: insetRight, bottom: insetBottom, left: insetLeft },
    alignItems: 'center',
    justifyContent: 'flex-start',
    children: [
      {
        type: 'div',
        props: {
          style: {
            width: `${cardWidth}px`,
            height: `${cardHeight}px`,
            display: 'flex',
            flexDirection: 'column',
            boxSizing: 'border-box',
            backgroundColor: theme.polaroidFrameBg,
            border: `${borderPx}px solid ${theme.borderSubtle}`,
            borderRadius: `${Math.round(14 * scale)}px`,
            padding: `${framePad}px`,
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.14)',
            justifyContent: 'space-between',
          },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  width: `${photoW}px`,
                  height: `${photoH}px`,
                  display: 'flex',
                  boxSizing: 'border-box',
                  overflow: 'hidden',
                  borderRadius: `${Math.round(6 * scale)}px`,
                  backgroundColor: theme.surfaceAltBg,
                  border: `1px solid ${theme.borderSubtle}`,
                },
                children: baseImageDataUri
                  ? [{
                      type: 'img',
                      props: {
                        src: baseImageDataUri,
                        width: photoW,
                        height: photoH,
                        style: { width: `${photoW}px`, height: `${photoH}px`, objectFit: 'cover' },
                      },
                    }]
                  : [],
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  boxSizing: 'border-box',
                  gap: `${Math.round(10 * scale)}px`,
                  paddingTop: `${Math.round(18 * scale)}px`,
                  paddingLeft: `${Math.round(8 * scale)}px`,
                  paddingRight: `${Math.round(8 * scale)}px`,
                },
                children: [
                  ...(caption
                    ? [{
                        type: 'div',
                        props: {
                          style: {
                            display: 'flex',
                            color: theme.polaroidInk,
                            fontSize: `${Math.round(34 * scale)}px`,
                            fontWeight: 700,
                            lineHeight: 1.32,
                          },
                          children: caption,
                        },
                      }]
                    : []),
                  ...(stamp
                    ? [{
                        type: 'div',
                        props: {
                          style: {
                            display: 'flex',
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            color: theme.inkMuted,
                            fontSize: `${Math.round(22 * scale)}px`,
                            fontWeight: 400,
                            letterSpacing: '0.08em',
                          },
                          children: [
                            { type: 'div', props: { style: { display: 'flex' }, children: stamp } },
                            {
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  width: `${Math.round(36 * scale)}px`,
                                  height: '2px',
                                  backgroundColor: theme.accent,
                                },
                              },
                            },
                          ],
                        },
                      }]
                    : []),
                ],
              },
            },
          ],
        },
      },
    ],
  });
}

function buildPhotoCinemaSubtitle(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, baseImageDataUri, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const tone = adaptPhotoOverlayTone(theme, 'bottom', input.sampledLuminance ?? null);
  const mainLine = (cardData.subtitle || cardData.caption || cardData.headline || '').trim();
  const eyebrow = (cardData.eyebrow || cardData.badgeText || '').trim();
  const balancedLines = formatBalancedSubtitleLines(mainLine, 16);

  return {
    type: 'div',
    props: {
      style: {
        width: `${width}px`,
        height: `${height}px`,
        display: 'flex',
        position: 'relative',
        overflow: 'hidden',
        boxSizing: 'border-box',
        backgroundColor: '#111111',
        fontFamily,
      },
      children: [
        ...(baseImageDataUri
          ? [{
              type: 'img',
              props: {
                src: baseImageDataUri,
                width,
                height,
                style: { position: 'absolute', top: 0, left: 0, width: `${width}px`, height: `${height}px`, objectFit: 'cover' },
              },
            }]
          : []),
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              width: `${width}px`,
              height: `${Math.round(height * 0.36)}px`,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'flex-end',
              boxSizing: 'border-box',
              paddingLeft: `${safe.left}px`,
              paddingRight: `${safe.right}px`,
              paddingBottom: `${safe.bottom}px`,
              background: tone.scrimBackground,
              gap: `${Math.round(12 * scale)}px`,
            },
            children: [
              ...(eyebrow
                ? [{
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: theme.accent,
                        fontSize: `${Math.round(22 * scale)}px`,
                        fontWeight: 700,
                        letterSpacing: '0.14em',
                      },
                      children: eyebrow,
                    },
                  }]
                : []),
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: `${Math.round(4 * scale)}px`,
                    width: '100%',
                    boxSizing: 'border-box',
                  },
                  children: balancedLines.map((line, idx) => ({
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: tone.textColor,
                        fontSize: `${Math.round(40 * scale)}px`,
                        fontWeight: 700,
                        lineHeight: 1.38,
                        letterSpacing: '0.04em',
                        textAlign: 'center',
                        textShadow: tone.textShadow,
                      },
                      children: line,
                    },
                    key: idx,
                  })),
                },
              },
            ],
          },
        },
      ],
    },
  };
}

function buildPhotoMinimalCorner(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, baseImageDataUri, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const position = input.position === 'bottom' ? 'bottom' : 'top';
  const badge = (cardData.badgeText || cardData.eyebrow || '').trim();
  const caption = (cardData.caption || cardData.headline || cardData.subtitle || '').trim();

  return {
    type: 'div',
    props: {
      style: {
        width: `${width}px`,
        height: `${height}px`,
        display: 'flex',
        position: 'relative',
        overflow: 'hidden',
        boxSizing: 'border-box',
        backgroundColor: theme.canvasBg,
        fontFamily,
      },
      children: [
        ...(baseImageDataUri
          ? [{
              type: 'img',
              props: {
                src: baseImageDataUri,
                width,
                height,
                style: { position: 'absolute', top: 0, left: 0, width: `${width}px`, height: `${height}px`, objectFit: 'cover' },
              },
            }]
          : []),
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              left: `${safe.left}px`,
              ...(position === 'top' ? { top: `${safe.top}px` } : { bottom: `${safe.bottom}px` }),
              maxWidth: `${Math.round((width - safe.left - safe.right) * 0.82)}px`,
              display: 'flex',
              flexDirection: 'column',
              boxSizing: 'border-box',
              gap: `${Math.round(10 * scale)}px`,
              padding: `${Math.round(16 * scale)}px ${Math.round(24 * scale)}px`,
              borderRadius: `${Math.round(16 * scale)}px`,
              backgroundColor: theme.isDark ? 'rgba(21,23,29,0.72)' : 'rgba(255,253,248,0.82)',
              border: `1px solid ${theme.borderSubtle}`,
            },
            children: [
              ...(badge
                ? [{
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: theme.accent,
                        fontSize: `${Math.round(22 * scale)}px`,
                        fontWeight: 700,
                        letterSpacing: '0.08em',
                      },
                      children: badge,
                    },
                  }]
                : []),
              ...(caption
                ? [{
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: theme.inkPrimary,
                        fontSize: `${Math.round(30 * scale)}px`,
                        fontWeight: 700,
                        lineHeight: 1.35,
                      },
                      children: caption,
                    },
                  }]
                : []),
            ],
          },
        },
      ],
    },
  };
}

function buildCardJournalNote(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const eyebrow = (cardData.eyebrow || cardData.badgeText || '日常碎片').trim();
  const dateLabel = (cardData.dateLabel || '').trim();
  const headline = (cardData.headline || '今日小记').trim();
  const subtitle = (cardData.subtitle || '').trim();
  const lines = clampLines(cardData.bodyLines, 7);
  const footerNote = (cardData.footerNote || '').trim();

  return wrapSafeCanvasFrame({
    width,
    height,
    backgroundColor: theme.canvasBg,
    fontFamily,
    inset: safe,
    children: [
      {
        type: 'div',
        props: {
          style: {
            width: '100%',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            boxSizing: 'border-box',
            backgroundColor: theme.surfaceBg,
            border: `2px solid ${theme.borderSubtle}`,
            borderRadius: `${Math.round(28 * scale)}px`,
            padding: `${Math.round(52 * scale)}px ${Math.round(48 * scale)}px`,
          },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: `${Math.round(24 * scale)}px`,
                },
                children: [
                  {
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        width: '100%',
                      },
                      children: [
                        {
                          type: 'div',
                          props: {
                            style: {
                              display: 'flex',
                              boxSizing: 'border-box',
                              padding: `${Math.round(8 * scale)}px ${Math.round(20 * scale)}px`,
                              borderRadius: `${Math.round(999 * scale)}px`,
                              backgroundColor: theme.accentSoft,
                              color: theme.accent,
                              fontSize: `${Math.round(24 * scale)}px`,
                              fontWeight: 700,
                              letterSpacing: '0.06em',
                            },
                            children: eyebrow,
                          },
                        },
                        ...(dateLabel
                          ? [{
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  color: theme.inkMuted,
                                  fontSize: `${Math.round(22 * scale)}px`,
                                  fontWeight: 400,
                                },
                                children: dateLabel,
                              },
                            }]
                          : []),
                      ],
                    },
                  },
                  {
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        color: theme.inkPrimary,
                        fontSize: `${Math.round(52 * scale)}px`,
                        fontWeight: 700,
                        lineHeight: 1.24,
                      },
                      children: headline,
                    },
                  },
                  ...(subtitle
                    ? [{
                        type: 'div',
                        props: {
                          style: {
                            display: 'flex',
                            color: theme.inkSecondary,
                            fontSize: `${Math.round(28 * scale)}px`,
                            fontWeight: 400,
                            lineHeight: 1.5,
                          },
                          children: subtitle,
                        },
                      }]
                    : []),
                  {
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        width: '100%',
                        height: '2px',
                        backgroundColor: theme.hairline,
                      },
                    },
                  },
                  {
                    type: 'div',
                    props: {
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        gap: `${Math.round(22 * scale)}px`,
                      },
                      children: lines.map((line, idx) => ({
                        type: 'div',
                        props: {
                          style: {
                            display: 'flex',
                            flexDirection: 'row',
                            alignItems: 'flex-start',
                            gap: `${Math.round(16 * scale)}px`,
                          },
                          children: [
                            {
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  width: `${Math.round(10 * scale)}px`,
                                  height: `${Math.round(10 * scale)}px`,
                                  borderRadius: '999px',
                                  backgroundColor: theme.accent,
                                  marginTop: `${Math.round(15 * scale)}px`,
                                  flexShrink: 0,
                                },
                              },
                            },
                            {
                              type: 'div',
                              props: {
                                style: {
                                  display: 'flex',
                                  flex: 1,
                                  color: theme.inkPrimary,
                                  fontSize: `${Math.round(30 * scale)}px`,
                                  fontWeight: 400,
                                  lineHeight: 1.5,
                                },
                                children: line,
                              },
                            },
                          ],
                        },
                        key: idx,
                      })),
                    },
                  },
                ],
              },
            },
            ...(footerNote
              ? [{
                  type: 'div',
                  props: {
                    style: {
                      display: 'flex',
                      boxSizing: 'border-box',
                      paddingTop: `${Math.round(20 * scale)}px`,
                      borderTop: `1px solid ${theme.borderSubtle}`,
                      color: theme.inkMuted,
                      fontSize: `${Math.round(22 * scale)}px`,
                      fontWeight: 400,
                    },
                    children: footerNote,
                  },
                }]
              : []),
          ],
        },
      },
    ],
  });
}

function buildCardManifestoQuote(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const quote = (cardData.quote || cardData.headline || '').trim();
  const eyebrow = (cardData.eyebrow || cardData.badgeText || '').trim();
  const attribution = (cardData.attribution || cardData.footerNote || cardData.dateLabel || '').trim();
  const quoteLen = [...quote].length;
  const quoteFontSize = Math.round((quoteLen > 42 ? 44 : quoteLen > 24 ? 54 : 64) * scale);

  return wrapSafeCanvasFrame({
    width,
    height,
    backgroundColor: theme.canvasBg,
    fontFamily,
    inset: safe,
    justifyContent: 'space-between',
    children: [
      {
        type: 'div',
        props: {
          style: {
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
          },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.accent,
                  fontSize: `${Math.round(24 * scale)}px`,
                  fontWeight: 700,
                  letterSpacing: '0.12em',
                },
                children: eyebrow || '片刻灵感',
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  width: `${Math.round(48 * scale)}px`,
                  height: '2px',
                  backgroundColor: theme.hairline,
                },
              },
            },
          ],
        },
      },
      {
        type: 'div',
        props: {
          style: {
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            boxSizing: 'border-box',
            gap: `${Math.round(28 * scale)}px`,
            backgroundColor: theme.surfaceBg,
            border: `2px solid ${theme.borderSubtle}`,
            borderRadius: `${Math.round(28 * scale)}px`,
            padding: `${Math.round(64 * scale)}px ${Math.round(52 * scale)}px`,
          },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.accent,
                  fontSize: `${Math.round(76 * scale)}px`,
                  fontWeight: 700,
                  lineHeight: 0.9,
                },
                children: '“',
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.inkPrimary,
                  fontSize: `${quoteFontSize}px`,
                  fontWeight: 700,
                  lineHeight: 1.38,
                  letterSpacing: '0.02em',
                },
                children: quote,
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  width: `${Math.round(64 * scale)}px`,
                  height: `${Math.max(3, Math.round(4 * scale))}px`,
                  backgroundColor: theme.accent,
                },
              },
            },
            ...(cardData.subtitle
              ? [{
                  type: 'div',
                  props: {
                    style: {
                      display: 'flex',
                      color: theme.inkSecondary,
                      fontSize: `${Math.round(28 * scale)}px`,
                      fontWeight: 400,
                      lineHeight: 1.5,
                    },
                    children: cardData.subtitle,
                  },
                }]
              : []),
          ],
        },
      },
      {
        type: 'div',
        props: {
          style: {
            display: 'flex',
            color: theme.inkMuted,
            fontSize: `${Math.round(24 * scale)}px`,
            fontWeight: 400,
            letterSpacing: '0.06em',
          },
          children: attribution || '— 曦的日常切片',
        },
      },
    ],
  });
}

function buildInfoDualCompare(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const headline = (cardData.headline || '对比小记').trim();
  const eyebrow = (cardData.eyebrow || cardData.badgeText || '对照观察').trim();
  const left = cardData.leftColumn ?? { title: '方案 A', items: clampLines(cardData.bodyLines?.slice(0, 3), 4) };
  const right = cardData.rightColumn ?? { title: '方案 B', items: clampLines(cardData.bodyLines?.slice(3, 6), 4) };
  const footerNote = (cardData.footerNote || cardData.subtitle || '').trim();

  const gap = Math.round(20 * scale);
  const innerW = width - safe.left - safe.right;
  const colW = Math.floor((innerW - gap) / 2);

  const renderColumn = (col: { title: string; items: string[] }, highlighted: boolean): SatoriNode => ({
    type: 'div',
    props: {
      style: {
        width: `${colW}px`,
        display: 'flex',
        flexDirection: 'column',
        boxSizing: 'border-box',
        gap: `${Math.round(20 * scale)}px`,
        backgroundColor: highlighted ? theme.surfaceBg : theme.surfaceAltBg,
        border: `2px solid ${highlighted ? theme.accent : theme.borderSubtle}`,
        borderRadius: `${Math.round(22 * scale)}px`,
        padding: `${Math.round(32 * scale)}px ${Math.round(26 * scale)}px`,
      },
      children: [
        {
          type: 'div',
          props: {
            style: {
              display: 'flex',
              boxSizing: 'border-box',
              padding: `${Math.round(8 * scale)}px ${Math.round(16 * scale)}px`,
              borderRadius: `${Math.round(10 * scale)}px`,
              backgroundColor: highlighted ? theme.accent : theme.borderSubtle,
              color: highlighted ? theme.accentInk : theme.inkPrimary,
              fontSize: `${Math.round(26 * scale)}px`,
              fontWeight: 700,
            },
            children: col.title,
          },
        },
        ...clampLines(col.items, 5).map((item) => ({
          type: 'div',
          props: {
            style: {
              display: 'flex',
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: `${Math.round(12 * scale)}px`,
              color: theme.inkPrimary,
              fontSize: `${Math.round(26 * scale)}px`,
              fontWeight: 400,
              lineHeight: 1.48,
            },
            children: [
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    color: highlighted ? theme.accent : theme.inkMuted,
                    fontWeight: 700,
                  },
                  children: highlighted ? '✓' : '·',
                },
              },
              { type: 'div', props: { style: { display: 'flex', flex: 1 }, children: item } },
            ],
          },
        })),
      ],
    },
  });

  return wrapSafeCanvasFrame({
    width,
    height,
    backgroundColor: theme.canvasBg,
    fontFamily,
    inset: safe,
    justifyContent: 'space-between',
    gap: Math.round(28 * scale),
    children: [
      {
        type: 'div',
        props: {
          style: { display: 'flex', flexDirection: 'column', gap: `${Math.round(14 * scale)}px` },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.accent,
                  fontSize: `${Math.round(24 * scale)}px`,
                  fontWeight: 700,
                  letterSpacing: '0.08em',
                },
                children: eyebrow,
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.inkPrimary,
                  fontSize: `${Math.round(52 * scale)}px`,
                  fontWeight: 700,
                  lineHeight: 1.2,
                },
                children: headline,
              },
            },
          ],
        },
      },
      {
        type: 'div',
        props: {
          style: {
            width: '100%',
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'stretch',
            boxSizing: 'border-box',
            gap: `${gap}px`,
          },
          children: [renderColumn(left, false), renderColumn(right, true)],
        },
      },
      ...(footerNote
        ? [{
            type: 'div',
            props: {
              style: {
                display: 'flex',
                boxSizing: 'border-box',
                paddingTop: `${Math.round(12 * scale)}px`,
                borderTop: `1px solid ${theme.borderSubtle}`,
                color: theme.inkSecondary,
                fontSize: `${Math.round(24 * scale)}px`,
                fontWeight: 400,
              },
              children: footerNote,
            },
          }]
        : []),
    ],
  });
}

function buildInfoChecklistSteps(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const headline = (cardData.headline || '实用清单').trim();
  const eyebrow = (cardData.eyebrow || cardData.badgeText || '步骤清单').trim();
  const footerNote = (cardData.footerNote || cardData.subtitle || '').trim();
  const steps: Array<{ title: string; detail?: string }> = cardData.steps?.length
    ? cardData.steps.slice(0, 5)
    : clampLines(cardData.bodyLines, 5).map((line) => ({ title: line }));

  return wrapSafeCanvasFrame({
    width,
    height,
    backgroundColor: theme.canvasBg,
    fontFamily,
    inset: safe,
    justifyContent: 'space-between',
    gap: Math.round(24 * scale),
    children: [
      {
        type: 'div',
        props: {
          style: { display: 'flex', flexDirection: 'column', gap: `${Math.round(12 * scale)}px` },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.accent,
                  fontSize: `${Math.round(24 * scale)}px`,
                  fontWeight: 700,
                  letterSpacing: '0.08em',
                },
                children: eyebrow,
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.inkPrimary,
                  fontSize: `${Math.round(52 * scale)}px`,
                  fontWeight: 700,
                  lineHeight: 1.2,
                },
                children: headline,
              },
            },
          ],
        },
      },
      {
        type: 'div',
        props: {
          style: {
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: `${Math.round(18 * scale)}px`,
            justifyContent: 'center',
            boxSizing: 'border-box',
          },
          children: steps.map((step, idx) => ({
            type: 'div',
            props: {
              style: {
                width: '100%',
                display: 'flex',
                flexDirection: 'row',
                alignItems: 'flex-start',
                boxSizing: 'border-box',
                gap: `${Math.round(20 * scale)}px`,
                backgroundColor: theme.surfaceBg,
                border: `1.5px solid ${theme.borderSubtle}`,
                borderRadius: `${Math.round(20 * scale)}px`,
                padding: `${Math.round(24 * scale)}px ${Math.round(26 * scale)}px`,
              },
              children: [
                {
                  type: 'div',
                  props: {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: `${Math.round(44 * scale)}px`,
                      height: `${Math.round(44 * scale)}px`,
                      borderRadius: '999px',
                      backgroundColor: theme.accent,
                      color: theme.accentInk,
                      fontSize: `${Math.round(24 * scale)}px`,
                      fontWeight: 700,
                      flexShrink: 0,
                    },
                    children: String(idx + 1).padStart(2, '0'),
                  },
                },
                {
                  type: 'div',
                  props: {
                    style: {
                      display: 'flex',
                      flex: 1,
                      flexDirection: 'column',
                      gap: `${Math.round(6 * scale)}px`,
                    },
                    children: [
                      {
                        type: 'div',
                        props: {
                          style: {
                            display: 'flex',
                            color: theme.inkPrimary,
                            fontSize: `${Math.round(30 * scale)}px`,
                            fontWeight: 700,
                            lineHeight: 1.32,
                          },
                          children: step.title,
                        },
                      },
                      ...(step.detail
                        ? [{
                            type: 'div',
                            props: {
                              style: {
                                display: 'flex',
                                color: theme.inkSecondary,
                                fontSize: `${Math.round(24 * scale)}px`,
                                fontWeight: 400,
                                lineHeight: 1.45,
                              },
                              children: step.detail,
                            },
                          }]
                        : []),
                    ],
                  },
                },
              ],
            },
          })),
        },
      },
      ...(footerNote
        ? [{
            type: 'div',
            props: {
              style: {
                display: 'flex',
                boxSizing: 'border-box',
                paddingTop: `${Math.round(12 * scale)}px`,
                borderTop: `1px solid ${theme.borderSubtle}`,
                color: theme.inkMuted,
                fontSize: `${Math.round(24 * scale)}px`,
                fontWeight: 400,
              },
              children: footerNote,
            },
          }]
        : []),
    ],
  });
}

function buildCollageEditorialGrid(input: BuildTemplateNodeInput, theme: CreatorVisualTheme): SatoriNode {
  const { width, height, platform, fontFamily, cardData } = input;
  const safe = computeScaledSafeZone(platform, width, height);
  const scale = width / 1080;
  const uris = (input.collageImageDataUris ?? []).filter(Boolean).slice(0, 4);
  const headline = (cardData.headline || cardData.caption || '生活切片拼图').trim();
  const eyebrow = (cardData.eyebrow || cardData.badgeText || 'VISUAL LOG').trim();
  const footerNote = (cardData.footerNote || cardData.dateLabel || '').trim();
  const gap = Math.round(16 * scale);
  const innerW = width - safe.left - safe.right;
  const innerH = height - safe.top - safe.bottom;
  const gridH = Math.max(240, Math.round(innerH - 190 * scale));

  const imgBox = (src: string, boxW: number, boxH: number): SatoriNode => ({
    type: 'div',
    props: {
      style: {
        width: `${boxW}px`,
        height: `${boxH}px`,
        display: 'flex',
        boxSizing: 'border-box',
        overflow: 'hidden',
        borderRadius: `${Math.round(14 * scale)}px`,
        backgroundColor: theme.surfaceAltBg,
        border: `1.5px solid ${theme.borderSubtle}`,
      },
      children: [{
        type: 'img',
        props: {
          src,
          width: boxW,
          height: boxH,
          style: { width: `${boxW}px`, height: `${boxH}px`, objectFit: 'cover' },
        },
      }],
    },
  });

  let gridNode: SatoriNode;
  if (uris.length <= 2) {
    const cellH = Math.floor((gridH - gap) / 2);
    gridNode = {
      type: 'div',
      props: {
        style: { display: 'flex', flexDirection: 'column', gap: `${gap}px`, width: `${innerW}px`, height: `${gridH}px`, boxSizing: 'border-box' },
        children: uris.map((u) => imgBox(u, innerW, uris.length === 1 ? gridH : cellH)),
      },
    };
  } else if (uris.length === 3) {
    const topH = Math.floor(gridH * 0.56);
    const botH = gridH - topH - gap;
    const halfW = Math.floor((innerW - gap) / 2);
    gridNode = {
      type: 'div',
      props: {
        style: { display: 'flex', flexDirection: 'column', gap: `${gap}px`, width: `${innerW}px`, height: `${gridH}px`, boxSizing: 'border-box' },
        children: [
          imgBox(uris[0]!, innerW, topH),
          {
            type: 'div',
            props: {
              style: { display: 'flex', flexDirection: 'row', gap: `${gap}px`, boxSizing: 'border-box' },
              children: [imgBox(uris[1]!, halfW, botH), imgBox(uris[2]!, innerW - halfW - gap, botH)],
            },
          },
        ],
      },
    };
  } else {
    const halfW = Math.floor((innerW - gap) / 2);
    const halfH = Math.floor((gridH - gap) / 2);
    gridNode = {
      type: 'div',
      props: {
        style: { display: 'flex', flexDirection: 'column', gap: `${gap}px`, width: `${innerW}px`, height: `${gridH}px`, boxSizing: 'border-box' },
        children: [
          {
            type: 'div',
            props: {
              style: { display: 'flex', flexDirection: 'row', gap: `${gap}px`, boxSizing: 'border-box' },
              children: [imgBox(uris[0]!, halfW, halfH), imgBox(uris[1]!, innerW - halfW - gap, halfH)],
            },
          },
          {
            type: 'div',
            props: {
              style: { display: 'flex', flexDirection: 'row', gap: `${gap}px`, boxSizing: 'border-box' },
              children: [imgBox(uris[2]!, halfW, gridH - halfH - gap), imgBox(uris[3]!, innerW - halfW - gap, gridH - halfH - gap)],
            },
          },
        ],
      },
    };
  }

  return wrapSafeCanvasFrame({
    width,
    height,
    backgroundColor: theme.canvasBg,
    fontFamily,
    inset: safe,
    justifyContent: 'space-between',
    gap: Math.round(18 * scale),
    children: [
      {
        type: 'div',
        props: {
          style: { display: 'flex', flexDirection: 'column', gap: `${Math.round(8 * scale)}px` },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.accent,
                  fontSize: `${Math.round(22 * scale)}px`,
                  fontWeight: 700,
                  letterSpacing: '0.10em',
                },
                children: eyebrow,
              },
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  color: theme.inkPrimary,
                  fontSize: `${Math.round(42 * scale)}px`,
                  fontWeight: 700,
                  lineHeight: 1.24,
                },
                children: headline,
              },
            },
          ],
        },
      },
      gridNode,
      ...(footerNote
        ? [{
            type: 'div',
            props: {
              style: {
                display: 'flex',
                boxSizing: 'border-box',
                paddingTop: `${Math.round(8 * scale)}px`,
                borderTop: `1px solid ${theme.borderSubtle}`,
                color: theme.inkMuted,
                fontSize: `${Math.round(22 * scale)}px`,
                fontWeight: 400,
              },
              children: footerNote,
            },
          }]
        : []),
    ],
  });
}

export function buildCreatorTemplateNode(input: BuildTemplateNodeInput): SatoriNode {
  const theme = resolveCreatorVisualTheme(input.themeId);
  switch (input.templateId) {
    case 'photo_magazine_cover':
      return buildPhotoMagazineCover(input, theme);
    case 'photo_polaroid_film':
      return buildPhotoPolaroidFilm(input, theme);
    case 'photo_cinema_subtitle':
      return buildPhotoCinemaSubtitle(input, theme);
    case 'photo_minimal_corner':
      return buildPhotoMinimalCorner(input, theme);
    case 'card_journal_note':
      return buildCardJournalNote(input, theme);
    case 'card_manifesto_quote':
      return buildCardManifestoQuote(input, theme);
    case 'info_dual_compare':
      return buildInfoDualCompare(input, theme);
    case 'info_checklist_steps':
      return buildInfoChecklistSteps(input, theme);
    case 'collage_editorial_grid':
      return buildCollageEditorialGrid(input, theme);
  }
}
