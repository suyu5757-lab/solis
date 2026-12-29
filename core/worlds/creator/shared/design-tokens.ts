/**
 * Visual Design System Tokens for Creator Ops (`design-tokens.ts` — Step 5A.1).
 *
 * Core philosophy:
 * - Bake restrained Chinese editorial aesthetics into generation defaults rather than
 *   tightening post-hoc QA thresholds.
 * - Share identical palette, typography scale, safe-zone padding, and CSS variable exports
 *   between Tier 1 (Satori deterministic templates) and Tier 2 (Electron Creative Canvas).
 */
import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import type { CreatorPlatform } from './post-store.ts';

export type CreatorVisualThemeId =
  | 'editorial_cream'
  | 'film_warm'
  | 'minimal_slate'
  | 'forest_morning'
  | 'midnight_amber';

export type CreatorSlotKind =
  | 'ai_photo'
  | 'styled_card'
  | 'infographic'
  | 'collage'
  | 'creative_canvas';

export type CreatorTemplateId =
  | 'photo_magazine_cover'
  | 'photo_polaroid_film'
  | 'photo_cinema_subtitle'
  | 'photo_minimal_corner'
  | 'card_journal_note'
  | 'card_manifesto_quote'
  | 'info_dual_compare'
  | 'info_checklist_steps'
  | 'collage_editorial_grid';

export interface CreatorArtDirectionBrief {
  styleFamily: string;
  visualPhilosophy: string;
  rhythmNote?: string;
  adoptedRecipeIds?: string[];
}

export interface CreatorCardColumn {
  title: string;
  items: string[];
}

export interface CreatorCardStep {
  title: string;
  detail?: string;
}

export interface CreatorCardData {
  headline?: string;
  subtitle?: string;
  badgeText?: string;
  dateLabel?: string;
  eyebrow?: string;
  quote?: string;
  attribution?: string;
  bodyLines?: string[];
  leftColumn?: CreatorCardColumn;
  rightColumn?: CreatorCardColumn;
  steps?: CreatorCardStep[];
  footerNote?: string;
  caption?: string;
  filmStamp?: string;
}

export interface CreatorSlotRenderSpec {
  slotKind: CreatorSlotKind;
  templateId?: CreatorTemplateId;
  themeId?: CreatorVisualThemeId;
  position?: 'top' | 'bottom';
  cardData?: CreatorCardData;
  collageImagePaths?: string[];
  creativeHtml?: string;
  renderTier?: 'tier1_satori' | 'tier2_electron';
}

export interface CreatorVisualTheme {
  id: CreatorVisualThemeId;
  labelZh: string;
  moodZh: string;
  isDark: boolean;
  canvasBg: string;
  surfaceBg: string;
  surfaceAltBg: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  accent: string;
  accentSoft: string;
  accentInk: string;
  borderSubtle: string;
  hairline: string;
  photoOverlayScrimTop: string;
  photoOverlayScrimBottom: string;
  photoTextLight: string;
  photoTextMutedLight: string;
  photoBadgeBg: string;
  photoBadgeInk: string;
  polaroidFrameBg: string;
  polaroidInk: string;
}

export const CREATOR_VISUAL_THEMES: Record<CreatorVisualThemeId, CreatorVisualTheme> = {
  editorial_cream: {
    id: 'editorial_cream',
    labelZh: '编辑部米白',
    moodZh: '杂志感、温润留白、日常叙事',
    isDark: false,
    canvasBg: '#F6F2EA',
    surfaceBg: '#FFFDF8',
    surfaceAltBg: '#EFE8DB',
    inkPrimary: '#231F1B',
    inkSecondary: '#544B41',
    inkMuted: '#867B6E',
    accent: '#C96A3B',
    accentSoft: '#F3E1D4',
    accentInk: '#FFFDF9',
    borderSubtle: '#E3D9C8',
    hairline: '#D4C7B2',
    photoOverlayScrimTop: 'linear-gradient(180deg, rgba(22,18,14,0.62) 0%, rgba(22,18,14,0.18) 68%, rgba(22,18,14,0) 100%)',
    photoOverlayScrimBottom: 'linear-gradient(0deg, rgba(22,18,14,0.72) 0%, rgba(22,18,14,0.22) 68%, rgba(22,18,14,0) 100%)',
    photoTextLight: '#FFFDF8',
    photoTextMutedLight: '#EFE7DA',
    photoBadgeBg: '#F4C95D',
    photoBadgeInk: '#1F1A14',
    polaroidFrameBg: '#FAF6EE',
    polaroidInk: '#3A3229',
  },
  film_warm: {
    id: 'film_warm',
    labelZh: '胶片暖调',
    moodZh: '午后暖阳、复古日系、松弛切片',
    isDark: false,
    canvasBg: '#F4ECE1',
    surfaceBg: '#FBF7F0',
    surfaceAltBg: '#ECE0CE',
    inkPrimary: '#2B2118',
    inkSecondary: '#614F3E',
    inkMuted: '#8F7B66',
    accent: '#B85D32',
    accentSoft: '#EED9C7',
    accentInk: '#FFFDF9',
    borderSubtle: '#DECDB7',
    hairline: '#CEB99D',
    photoOverlayScrimTop: 'linear-gradient(180deg, rgba(32,20,10,0.62) 0%, rgba(32,20,10,0.16) 70%, rgba(32,20,10,0) 100%)',
    photoOverlayScrimBottom: 'linear-gradient(0deg, rgba(28,18,10,0.74) 0%, rgba(28,18,10,0.24) 70%, rgba(28,18,10,0) 100%)',
    photoTextLight: '#FFF9F0',
    photoTextMutedLight: '#F1E3CE',
    photoBadgeBg: '#E9B959',
    photoBadgeInk: '#24180D',
    polaroidFrameBg: '#F8F2E7',
    polaroidInk: '#433325',
  },
  minimal_slate: {
    id: 'minimal_slate',
    labelZh: '极简青灰',
    moodZh: '理性清晰、方法清单、干货对比',
    isDark: false,
    canvasBg: '#F2F4F7',
    surfaceBg: '#FFFFFF',
    surfaceAltBg: '#E7ECF2',
    inkPrimary: '#1A222D',
    inkSecondary: '#475569',
    inkMuted: '#7B8797',
    accent: '#3B6EA5',
    accentSoft: '#DCE7F3',
    accentInk: '#FFFFFF',
    borderSubtle: '#D6DEE8',
    hairline: '#C3CEDC',
    photoOverlayScrimTop: 'linear-gradient(180deg, rgba(15,23,34,0.64) 0%, rgba(15,23,34,0.16) 70%, rgba(15,23,34,0) 100%)',
    photoOverlayScrimBottom: 'linear-gradient(0deg, rgba(15,23,34,0.74) 0%, rgba(15,23,34,0.22) 70%, rgba(15,23,34,0) 100%)',
    photoTextLight: '#F8FAFC',
    photoTextMutedLight: '#DCE4EE',
    photoBadgeBg: '#E8EEF5',
    photoBadgeInk: '#1A222D',
    polaroidFrameBg: '#F9FAFB',
    polaroidInk: '#283342',
  },
  forest_morning: {
    id: 'forest_morning',
    labelZh: '晨林鼠尾草',
    moodZh: '治愈自然、户外露营、清晨呼吸',
    isDark: false,
    canvasBg: '#EEF2EC',
    surfaceBg: '#FAFBF9',
    surfaceAltBg: '#E1E9DE',
    inkPrimary: '#1E2A22',
    inkSecondary: '#475B4D',
    inkMuted: '#74887A',
    accent: '#3F6E52',
    accentSoft: '#D7E6DC',
    accentInk: '#FAFBF9',
    borderSubtle: '#CFDCD2',
    hairline: '#BCCDBE',
    photoOverlayScrimTop: 'linear-gradient(180deg, rgba(16,28,20,0.60) 0%, rgba(16,28,20,0.15) 70%, rgba(16,28,20,0) 100%)',
    photoOverlayScrimBottom: 'linear-gradient(0deg, rgba(16,28,20,0.72) 0%, rgba(16,28,20,0.22) 70%, rgba(16,28,20,0) 100%)',
    photoTextLight: '#F7FAF7',
    photoTextMutedLight: '#D9E5DC',
    photoBadgeBg: '#DCEAD7',
    photoBadgeInk: '#1C2B20',
    polaroidFrameBg: '#F6F8F4',
    polaroidInk: '#2B3B30',
  },
  midnight_amber: {
    id: 'midnight_amber',
    labelZh: '午夜琥珀',
    moodZh: '深夜台灯、独处思考、沉静质感',
    isDark: true,
    canvasBg: '#15171D',
    surfaceBg: '#1D2028',
    surfaceAltBg: '#262A34',
    inkPrimary: '#F5EFE6',
    inkSecondary: '#C8BFB2',
    inkMuted: '#8D877E',
    accent: '#E0A458',
    accentSoft: '#352B1E',
    accentInk: '#171410',
    borderSubtle: '#303542',
    hairline: '#3C4252',
    photoOverlayScrimTop: 'linear-gradient(180deg, rgba(10,12,18,0.72) 0%, rgba(10,12,18,0.22) 70%, rgba(10,12,18,0) 100%)',
    photoOverlayScrimBottom: 'linear-gradient(0deg, rgba(10,12,18,0.82) 0%, rgba(10,12,18,0.28) 70%, rgba(10,12,18,0) 100%)',
    photoTextLight: '#FAF4EB',
    photoTextMutedLight: '#D9CEBE',
    photoBadgeBg: '#E0A458',
    photoBadgeInk: '#181410',
    polaroidFrameBg: '#222630',
    polaroidInk: '#EAE2D6',
  },
};

export const CREATOR_VISUAL_THEME_IDS: readonly CreatorVisualThemeId[] = [
  'editorial_cream',
  'film_warm',
  'minimal_slate',
  'forest_morning',
  'midnight_amber',
];

export function resolveCreatorVisualTheme(id?: string): CreatorVisualTheme {
  if (id && id in CREATOR_VISUAL_THEMES) {
    return CREATOR_VISUAL_THEMES[id as CreatorVisualThemeId];
  }
  return CREATOR_VISUAL_THEMES.editorial_cream;
}

export interface CreatorPlatformSafeZone {
  /** Base design reference dimensions (1080×1440). */
  baseWidth: number;
  baseHeight: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Production-side UI safe-zone padding defaults (never used as QA blockers).
 * - Douyin overlays right-side action buttons (~140px) and bottom caption/music bar (~260px).
 * - Xiaohongshu keeps balanced editorial margins with moderate bottom pagination clearance.
 */
export const CREATOR_PLATFORM_SAFE_ZONES: Record<CreatorPlatform, CreatorPlatformSafeZone> = {
  douyin: {
    baseWidth: 1080,
    baseHeight: 1440,
    top: 112,
    bottom: 252,
    left: 64,
    right: 136,
  },
  xiaohongshu: {
    baseWidth: 1080,
    baseHeight: 1440,
    top: 88,
    bottom: 148,
    left: 64,
    right: 64,
  },
};

export function computeScaledSafeZone(
  platform: CreatorPlatform,
  width: number,
  height: number,
): { top: number; bottom: number; left: number; right: number } {
  const base = CREATOR_PLATFORM_SAFE_ZONES[platform] ?? CREATOR_PLATFORM_SAFE_ZONES.douyin;
  const sx = width / base.baseWidth;
  const sy = height / base.baseHeight;
  return {
    top: Math.max(24, Math.round(base.top * sy)),
    bottom: Math.max(36, Math.round(base.bottom * sy)),
    left: Math.max(24, Math.round(base.left * sx)),
    right: Math.max(24, Math.round(base.right * sx)),
  };
}

/**
 * Lightweight, zero-native-dependency PNG region luminance estimator (0..255).
 * Reads small uncompressed/zlib-compressed PNG IDAT chunks for 8-bit RGB/RGBA PNGs;
 * silently returns `null` for non-PNG, interlaced, or oversized buffers so callers
 * cleanly fall back to theme defaults without ever failing a render.
 */
export function estimateImageRegionLuminance(
  imagePath: string,
  region: 'top' | 'bottom' = 'top',
): number | null {
  try {
    if (!imagePath || !existsSync(imagePath)) return null;
    const buf = readFileSync(imagePath);
    // PNG signature check
    if (buf.length < 48 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
      return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const bitDepth = buf[24];
    const colorType = buf[25];
    const interlace = buf[28];
    // Only sample standard 8-bit RGB (2) or RGBA (6) non-interlaced PNGs under 4096px
    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) return null;
    if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;

    const bpp = colorType === 6 ? 4 : 3;
    const idatChunks: Buffer[] = [];
    let offset = 8;
    let totalIdat = 0;
    while (offset + 12 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.toString('ascii', offset + 4, offset + 8);
      if (type === 'IDAT' && offset + 8 + len <= buf.length) {
        idatChunks.push(buf.subarray(offset + 8, offset + 8 + len));
        totalIdat += len;
        if (totalIdat > 12 * 1024 * 1024) return null;
      } else if (type === 'IEND') {
        break;
      }
      offset += 12 + len;
    }
    if (!idatChunks.length) return null;
    const raw = inflateSync(Buffer.concat(idatChunks));
    const stride = width * bpp;
    const rowBytes = stride + 1;
    if (raw.length < rowBytes * height) return null;

    // Sample up to ~20 rows inside target band using filter-0 fast path (or reconstruct sequentially)
    const yStart = region === 'top' ? 0 : Math.floor(height * 0.72);
    const yEnd = region === 'top' ? Math.max(1, Math.floor(height * 0.28)) : height;
    const prevRow = Buffer.alloc(stride);
    const currRow = Buffer.alloc(stride);
    let lumSum = 0;
    let samples = 0;
    const xStep = Math.max(1, Math.floor(width / 32));
    const yStep = Math.max(1, Math.floor((yEnd - yStart) / 16));

    for (let y = 0; y < yEnd; y++) {
      const rowOff = y * rowBytes;
      const filter = raw[rowOff];
      for (let i = 0; i < stride; i++) {
        const xVal = raw[rowOff + 1 + i]!;
        const a = i >= bpp ? currRow[i - bpp]! : 0;
        const b = prevRow[i]!;
        const c = i >= bpp ? prevRow[i - bpp]! : 0;
        if (filter === 0) currRow[i] = xVal;
        else if (filter === 1) currRow[i] = (xVal + a) & 0xff;
        else if (filter === 2) currRow[i] = (xVal + b) & 0xff;
        else if (filter === 3) currRow[i] = (xVal + ((a + b) >> 1)) & 0xff;
        else {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
          currRow[i] = (xVal + pr) & 0xff;
        }
      }
      if (y >= yStart && ((y - yStart) % yStep === 0)) {
        for (let x = 0; x < width; x += xStep) {
          const idx = x * bpp;
          const r = currRow[idx]!;
          const g = currRow[idx + 1]!;
          const b = currRow[idx + 2]!;
          lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
          samples += 1;
        }
      }
      currRow.copy(prevRow);
    }
    if (samples === 0) return null;
    return Math.round(lumSum / samples);
  } catch {
    return null;
  }
}

export interface AdaptivePhotoTextTone {
  textColor: string;
  subtextColor: string;
  scrimBackground: string;
  textShadow: string;
  sampledLuminance: number | null;
}

/**
 * Gently adapts photo overlay text tone & scrim opacity based on sampled region luminance.
 * Falls back cleanly to theme defaults when luminance is null.
 */
export function adaptPhotoOverlayTone(
  theme: CreatorVisualTheme,
  region: 'top' | 'bottom',
  sampledLuminance: number | null,
): AdaptivePhotoTextTone {
  const defaultScrim = region === 'top' ? theme.photoOverlayScrimTop : theme.photoOverlayScrimBottom;
  if (sampledLuminance === null) {
    return {
      textColor: theme.photoTextLight,
      subtextColor: theme.photoTextMutedLight,
      scrimBackground: defaultScrim,
      textShadow: '0 4px 16px rgba(0, 0, 0, 0.42)',
      sampledLuminance: null,
    };
  }
  // Very bright sky/wall background: use dark editorial ink over a soft frosted light veil
  if (sampledLuminance >= 198) {
    const dir = region === 'top' ? '180deg' : '0deg';
    return {
      textColor: theme.isDark ? '#1B1A18' : theme.inkPrimary,
      subtextColor: theme.isDark ? '#3F3A34' : theme.inkSecondary,
      scrimBackground: `linear-gradient(${dir}, rgba(255,252,246,0.78) 0%, rgba(255,252,246,0.28) 68%, rgba(255,252,246,0) 100%)`,
      textShadow: '0 1px 6px rgba(255, 255, 255, 0.45)',
      sampledLuminance,
    };
  }
  // Medium-bright photo: keep light text with slightly stronger protective scrim
  if (sampledLuminance >= 135) {
    const dir = region === 'top' ? '180deg' : '0deg';
    return {
      textColor: theme.photoTextLight,
      subtextColor: theme.photoTextMutedLight,
      scrimBackground: `linear-gradient(${dir}, rgba(18,16,14,0.76) 0%, rgba(18,16,14,0.30) 70%, rgba(18,16,14,0) 100%)`,
      textShadow: '0 4px 18px rgba(0, 0, 0, 0.52)',
      sampledLuminance,
    };
  }
  // Already dark background: light text with lighter, airier scrim
  return {
    textColor: theme.photoTextLight,
    subtextColor: theme.photoTextMutedLight,
    scrimBackground: defaultScrim,
    textShadow: '0 3px 14px rgba(0, 0, 0, 0.36)',
    sampledLuminance,
  };
}

/**
 * Generates shared CSS `:root` variables for Tier 2 Electron Creative Canvas so custom HTML/SVG
 * posters inherit the exact same palette, safe zones, and Chinese typography tokens as Tier 1.
 */
export function buildThemeCssVariables(
  themeId: CreatorVisualThemeId | undefined,
  platform: CreatorPlatform,
  width = 1080,
  height = 1440,
): string {
  const theme = resolveCreatorVisualTheme(themeId);
  const safe = computeScaledSafeZone(platform, width, height);
  return `:root {
  --creator-width: ${width}px;
  --creator-height: ${height}px;
  --creator-safe-top: ${safe.top}px;
  --creator-safe-bottom: ${safe.bottom}px;
  --creator-safe-left: ${safe.left}px;
  --creator-safe-right: ${safe.right}px;
  --creator-bg: ${theme.canvasBg};
  --creator-surface: ${theme.surfaceBg};
  --creator-surface-alt: ${theme.surfaceAltBg};
  --creator-ink: ${theme.inkPrimary};
  --creator-ink-secondary: ${theme.inkSecondary};
  --creator-ink-muted: ${theme.inkMuted};
  --creator-accent: ${theme.accent};
  --creator-accent-soft: ${theme.accentSoft};
  --creator-accent-ink: ${theme.accentInk};
  --creator-border: ${theme.borderSubtle};
  --creator-hairline: ${theme.hairline};
  --creator-font-sans: "Source Han Sans SC", "Hiragino Sans GB", "PingFang SC", "Arial Unicode MS", sans-serif;
}`;
}
