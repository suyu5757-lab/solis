/**
 * Six-stage anti-style-contamination prompt builder, deterministic reference routing,
 * free-form Xi expression builder, slot-level incremental rewriting, and two-step compositing
 * for 2.5D cross-dimension posts (photorealistic virtual owner + 2D cel-shaded Xi + real gear).
 *
 * Upgraded in Phase C0-v3:
 * - Introduces free-form `xiExpression` (never enum-locked) to eliminate stiff/blank faces.
 * - Adds deterministic `planCreatorReferences` enforcing <=3 refs (Step A/single) and <=2 refs (Step B),
 *   defaulting normal-scale owner+Xi frames to `two_step` and preventing signature outfit lock on free-outfit frames.
 * - Replaces repetitive negative white-sticker phrasing with `POSITIVE_OPTICAL_INTEGRATION_RULES`
 *   to eliminate pink-elephant cutout borders on Gemini web.
 * - Supports slot-level incremental rewriting (`applyPromptSlotPatch`) so QA retries patch ONLY failed slots
 *   while locking verified slots verbatim.
 */
import { createHash } from 'node:crypto';
import type { StoryAssetLedger, StoryFrameKind, XiStoryRole } from './storyboard-planner.ts';
import { compileStoryVisualPrompt } from './tracks/douyin/visual-director.ts';

export type CreatorRoleplaySlot =
  | 'barista_assistant'
  | 'counter_observer'
  | 'hidden_photographer'
  | 'daily_table_mate'
  | 'mini_flavor_narrator';

export type CreatorStoryboardId =
  | 'storyboard_a_morning_brew'
  | 'storyboard_b_xi_pov'
  | 'storyboard_c_gear_onboarding'
  | 'storyboard_d_late_night_companion';

export type CreatorPhotoStyleId =
  | 'japanese_morning_film'
  | 'outdoor_camping_film'
  | 'rainy_window_moody'
  | 'minimal_lifestyle_magazine'
  | 'late_night_desk_companion';

export type CreatorFraming =
  | 'side_profile_45'
  | 'looking_down_brew'
  | 'upper_body_candid'
  | 'hands_closeup'
  | 'natural_front_glance';

export type XiScaleMode = 'fullbody' | 'chibi_mini';
export type XiFormMode = 'normal' | 'chibi' | 'auto';
export type CoverTextMode = 'overlay_local' | 'in_image';
export type CreatorCastMode = 'owner_and_xi' | 'solo_xi' | 'story_scene' | 'real_scene';
export type IdentityPassportSectionTag = 'OWNER_IDENTITY_CORE' | 'XI_IDENTITY_CORE' | 'XI_SIGNATURE_OUTFIT';

export type PromptSlotName =
  | 'sceneAction'
  | 'ownerStyling'
  | 'xiStyling'
  | 'xiExpression'
  | 'xiAction'
  | 'spatialArrangement'
  | 'productAnchors';

export interface CrossDimensionPromptInput {
  sceneAction: string;
  roleplay: CreatorRoleplaySlot;
  styleId: CreatorPhotoStyleId;
  framing: CreatorFraming;
  xiScale: XiScaleMode;
  xiAction: string;
  /**
   * Free-form facial micro-expression & emotional vibe for Xi (NOT an enum).
   * Must describe concrete drawable cues: eye shape, gaze target, mouth curve, head tilt.
   */
  xiExpression?: string;
  /** Optional scene slug (e.g. "forest-camping") for deterministic reference routing. */
  sceneSlug?: string;
  /** Optional product slugs (e.g. ["v60-dripper"]) for deterministic reference routing. */
  productSlugs?: string[];
  aspectRatio?: '3:4' | '1:1' | '2:3' | '9:16';
  ownerIdentityLock?: string;
  xiIdentityLock?: string;
  /** Dynamic per-scene owner styling (overrides neutral basebody clothing). */
  ownerOutfit?: string;
  ownerHairstyle?: string;
  ownerAccessories?: string;
  /** Dynamic per-scene Xi styling (overrides neutral basebody clothing). */
  xiOutfit?: string;
  xiHairstyle?: string;
  xiAccessories?: string;
  /** Explicit form override for Xi (`normal`, `chibi`, or `auto` derived from `xiScale`). */
  xiForm?: XiFormMode;
  /** When true and `xiOutfit` is omitted, appends `XI_SIGNATURE_OUTFIT` (Starry Jellyfish dress). */
  xiUseSignatureOutfit?: boolean;
  /** Foreground/background placement and occlusion hierarchy to prevent floating overlap. */
  spatialArrangement?: string;
  /** Defaults to `'overlay_local'` (clean negative space for local Satori cover typography). */
  coverTextMode?: CoverTextMode;
  /** Per-slide cast mode: `'owner_and_xi'`, `'solo_xi'`, or `'story_scene'` (9:16 2D theatrical multi-role Xi story frame). */
  castMode?: CreatorCastMode;
  /** Xi's on-screen performance role in `story_scene` (`lecturer` | `narrator_observer` | `participant` | `multi_role_cosplay`). */
  xiStoryRole?: XiStoryRole;
  /** Per-frame independent costume & props description for Xi in `story_scene` (supports multi-role cosplay switching). */
  xiRoleCostume?: string;
  /** Optional visual art style for `story_scene` (e.g. `anime_cinematic`, `film_docu`, `warm_illustration`). */
  storyStyle?: string;
  /** Optional concrete 2D stage & world brief for `story_scene`. */
  sceneVisualBrief?: string;
  /** Optional approved anchor frame path (e.g. slot_01) for `solo_xi` continuity (ignored in `story_scene` unless `allowStoryStyleAnchor` is true). */
  anchorImagePath?: string;
  /** Explicit opt-in to attach `anchorImagePath` as a style-only Ref 2 in `story_scene` (default false to prevent slot_01 drift propagation). */
  allowStoryStyleAnchor?: boolean;
  /** Optional composition negative-space guidance for Satori typography. */
  compositionSafeArea?: string;
  /** Optional shot/camera framing label from StoryboardContract. */
  shotType?: string;
  /** Optional continuity environment & lighting cues for `solo_xi` / `story_scene`. */
  continuityEnvironment?: string;
  continuityLighting?: string;
  /** Optional clean aesthetic recipe cue adopted from Growth Tier-2 observation (douyin-companion only). */
  aestheticRecipeHint?: {
    title?: string;
    lighting?: string;
    palette?: string;
    composition?: string;
  };
  productAnchors?: string[];
  coverText?: string;
  /** Episode-level visual bible (anchor room, anchor casual outfit, palette, world tone) for v3/v4 story_video. */
  visualBible?: { anchorRoomEn?: string; anchorOutfitEn?: string; paletteEn?: string; worldToneEn?: string };
  /** Episode-level locked story characters & locations ledger for v4 story_video. */
  assetLedger?: Partial<StoryAssetLedger>;
  /** Pure-English compact scene prompt (<= 280 chars). */
  scenePromptEn?: string;
  /** v4 concise English scene intent (<= 280 chars) for Visual Director compiler. */
  sceneIntentEn?: string;
  /** Phase 4 frame-specific foreground out-of-focus props (<= 240 chars). */
  foregroundPropEn?: string;
  /** Phase 4 frame-specific warm/cool lighting & atmosphere (<= 260 chars). */
  lightingAndAtmosphereEn?: string;
  /** v4 single visible dramatic event in this shot. */
  visibleEvent?: string;
  /** v4 emotional progression within this shot. */
  emotionalShift?: string;
  /** v4 continuity anchor from previous frame. */
  continuityFromPrev?: string;
  /** Optional bounded-roleplay outerwear or hand prop layered over Xi's anchor outfit. */
  rolePropOrOuterwear?: string;
  /** Optional v4/v5 story frame role (`xi_anchor_opening` | `xi_anchor_closing` | `story_world_illustration` | `xi_story_observer` | `xi_reaction_cut`). */
  storyFrameKind?: StoryFrameKind;
  /** Pure-English Xi pose & action for v4 Visual Director. */
  xiActionEn?: string;
  /** Pure-English Xi facial micro-expression for v4 Visual Director. */
  xiExpressionEn?: string;
  /** Pure-English visual continuity cue from previous frame. */
  continuityFromPrevEn?: string;
  /** Present character IDs from `assetLedger` for this frame. */
  presentCharacterIds?: string[];
  /** Location ID from `assetLedger` for this frame. */
  locationId?: string;
  /** Slot_02 character IDs for deciding same-scene/char lock vs cross-scene style-only lock. */
  anchorCharacterIds?: string[];
  /** Slot_02 locationId for deciding same-scene/char lock vs cross-scene style-only lock. */
  anchorLocationId?: string;
  /** Explicit override for middle-frame Reference 1 binding mode. */
  anchorBindingMode?: 'same_scene_or_char' | 'style_only';
  /** True when `xi_head_details_expressions.png` is attached as Ref 2 alongside Ref 1. */
  hasHeadDetailsRef?: boolean;
  extraNegative?: string[];
}

export interface LabeledReferenceAsset {
  index: number;
  path: string;
  role: 'scene' | 'owner' | 'product' | 'xi_head' | 'xi_body' | 'xi_signature' | 'xi_chibi' | 'continuity_anchor' | 'npc_turnaround';
  labelZh: string;
  labelEn: string;
}

export interface ReferenceRoutingPlan {
  recommendedMode: 'single' | 'two_step' | 'anchor_first_single_step' | 'story_single_step';
  reason: string;
  stepAReferences: LabeledReferenceAsset[];
  stepBReferences: LabeledReferenceAsset[];
  singlePassReferences: LabeledReferenceAsset[];
  qaReferences: LabeledReferenceAsset[];
}

export interface AvailableCreatorAssets {
  ownerTurnaround?: string | null;
  ownerDetails?: string | null;
  ownerActionHands?: string | null;
  /** Official Douyin daily casual full-body reference (`xi_douyin_daily_ref.png`), preferred Ref 1 for v5 story_scene Xi frames. */
  xiDouyinDailyRef?: string | null;
  /** Clean white-bg single-portrait reference (`xi_portrait_ref.png`), fallback Ref 1 when `xi_douyin_daily_ref.png` is absent. */
  xiPortraitClean?: string | null;
  xiHeadExpressions?: string | null;
  xiCasualBody?: string | null;
  xiBasebodyFallback?: string | null;
  xiSignatureOutfit?: string | null;
  xiChibi?: string | null;
  sceneMaster?: string | null;
  anchorImagePath?: string | null;
  productWhitebgs?: Array<{ slug: string; path: string }>;
  /** Pre-generated per-NPC full-body turnaround sheets (`<postDir>/assets/npc_<charId>.png`), keyed by charId. */
  npcTurnarounds?: Record<string, string>;
}

export interface PromptRewriteInput {
  baseInput: CrossDimensionPromptInput;
  /** Slots verified as PASS in previous QA; strictly preserved verbatim. */
  lockedSlots: PromptSlotName[];
  /** Partial overrides targeting ONLY failed slots from `correctionPlan.patchSlots`. */
  patchSlots: Partial<Pick<
    CrossDimensionPromptInput,
    | 'sceneAction'
    | 'ownerOutfit'
    | 'xiOutfit'
    | 'xiHairstyle'
    | 'xiAccessories'
    | 'xiExpression'
    | 'xiAction'
    | 'spatialArrangement'
    | 'productAnchors'
  >>;
  /** Optional targeted anti-defect emphasis derived from QA defect codes. */
  defectRemediationDirectives?: string[];
}

export const DEFAULT_OWNER_IDENTITY_LOCK =
  'original young East Asian man in his mid-20s with an authentic everyday presence, strictly matching the attached owner ' +
  'head-and-expression detail sheet for facial identity and hair parting, and the base-body turnaround for lean ~178cm ' +
  'everyday proportions. Facial & hair identity locks: softly parted dark-brown medium-short curtain bangs revealing a ' +
  'small center-forehead gap (never heavy jet-black forehead-covering bangs), natural dark-brown side volume tapering ' +
  'cleanly around the ears, clean soft oval face with a gentle rounded jawline (not sharp or gaunt), calm warm ' +
  'dark-brown eyes with subtle inner double eyelids and natural straight medium eyebrows, straight medium nose bridge ' +
  'with soft rounded tip, relaxed gentle mouth, and natural skin texture with real pores. Dress him freshly in the ' +
  'scene outfit and accessories below. Authentic 35mm documentary candid photography with relaxed posture and ' +
  'anatomically accurate five-finger hands';

export const DEFAULT_XI_IDENTITY_LOCK_HEAD_ANCHOR =
  'original young adult anime woman "Xi" (starry jellyfish theme, mature 6.5-head anime proportions), preserving her facial features, hair and eye colors, ' +
  'left-right accessory orientation, and clean 2D Japanese anime cel-shaded art style from the reference sheets while ' +
  'adopting a lively in-the-moment expression and dressing freshly in the scene outfit below. ' +
  'Identity locks: long flowing moonlight silver-white hair softly fading into translucent pale ice-blue wavy tips, ' +
  'soft drooping snow-white animal ears, left-right orientation lock (viewer\'s LEFT: pale-gold crescent moon & twin-star ' +
  'hairpin on bangs and slender loose silver-white side braid resting forward over shoulder; viewer\'s RIGHT: twin pale ' +
  'ice-blue horizontal hairclips, dark navy ribbon hanging behind ear, and a floating dark-navy & glowing ice-blue ' +
  'double starry halo with tiny water-drop accents tilted at upper right), large clear deep-navy to ice-blue to ' +
  'soft-sakura-pink gradient eyes with star catchlights, and soft natural blush. ' +
  'Rendered in clean flat 2D Japanese anime cel-shading with crisp dark ink lineart and luminous pastel fills.';

export const DEFAULT_XI_IDENTITY_LOCK = DEFAULT_XI_IDENTITY_LOCK_HEAD_ANCHOR;

export const DEFAULT_XI_SIGNATURE_OUTFIT =
  'wearing her signature Starry Jellyfish outfit: white ruffled choker with pale-blue ribbon bow and gold star charm, ' +
  'layered white and deep-navy ruffled starry jellyfish dress with translucent mini-jellyfish chest ornament ' +
  'and vertical ice-blue ribbons, waist deep-navy bow with gold 5-point star and fine silver pearl chains, long ' +
  'translucent ice-blue gradient flowing tail ribbons behind the skirt, white knee-high socks with pale-blue ribbon trim, ' +
  'and neat light shoes with a glowing ice-blue starry charm';

export const PHOTO_STYLE_DIRECTIVES: Record<CreatorPhotoStyleId, { photo: string; lightingBridge: string }> = {
  japanese_morning_film: {
    photo: 'Kodak Portra 400 35mm candid film photograph, soft diagonal morning window daylight, subtle organic film grain, crisp reflections on glass and stainless steel, lived-in Japanese home coffee corner',
    lightingBridge: 'Soft warm morning window rim-light brushes along Xi\'s silver-blue hair and outfit edge; Xi casts a grounded, physically matched cool-gray ambient occlusion contact shadow onto the real wooden surface.',
  },
  outdoor_camping_film: {
    photo: 'Authentic 35mm documentary candid outdoor photograph on Kodak Portra 400, real pine forest clearing with uneven wild grass and pine needles, natural dappled sunlight and realistic shadow falloff under a slightly creased canvas tarp, lived-in casual camp gear in soft background bokeh, zero studio lighting or staged catalog gloss',
    lightingBridge: 'Dappled forest sunlight filters naturally across Xi\'s silver-blue hair and jacket edges; Xi casts a soft, physically matched outdoor contact shadow onto the weathered wooden table and camp chair.',
  },
  rainy_window_moody: {
    photo: 'Moody rainy-day indoor 35mm candid photograph, cool blue raindrop window backdrop contrasted with a warm 2700K tungsten desk lamp, shallow DSLR depth of field, rich dark wood textures',
    lightingBridge: 'Warm amber desk-lamp light grazes Xi\'s cheek and hair tips while cool rainy-window ambient tones shade her back side; grounded soft contact shadow directly beneath her.',
  },
  minimal_lifestyle_magazine: {
    photo: 'Minimalist Kinfolk and Brutus editorial lifestyle photograph, bright diffused natural daylight, uncluttered oak counter with clean negative space, realistic ceramic and steel reflections',
    lightingBridge: 'Even soft diffused daylight wraps cleanly around Xi\'s 2D cel-shaded silhouette with a subtle crisp contact shadow anchoring her to the table surface.',
  },
  late_night_desk_companion: {
    photo: 'Authentic late-night study desk candid 35mm photograph, gentle monitor glow mixed with warm ambient desk lamp, rising hot coffee steam caught in backlight, quiet cozy atmosphere',
    lightingBridge: 'Subtle cool screen glow and warm lamp rim-light tint the outer edges of Xi\'s hair and sleeve; soft diffused ambient shadow grounds her beside the mug or laptop.',
  },
};

export const ROLEPLAY_HINTS: Record<CreatorRoleplaySlot, string> = {
  barista_assistant: 'acting as an attentive, lively pour-over brewing companion beside the coffee setup, reacting naturally to the aroma and extraction in a way that enhances the photograph',
  counter_observer: 'watching the brew from a fitting vantage point (standing beside the counter, perched as a chibi on the owner\'s shoulder, or standing as a miniature chibi near the gear) with lively expression',
  hidden_photographer: 'appearing as a 2D reflection in window glass or stainless kettle holding a vintage film camera while candidly snapping the owner',
  daily_table_mate: 'sitting naturally beside the ceramic mug, table, or camp chair as a cozy everyday companion, relaxing or leaning curiously toward the moment',
  mini_flavor_narrator: 'miniature 15cm chibi figure perched on the owner\'s shoulder or standing in open counter space near the gear as a charming accent without blocking real gear',
};

const FRAMING_HINTS: Record<CreatorFraming, string> = {
  side_profile_45: 'natural 45-degree side-profile candid shot of the owner focused on the task',
  looking_down_brew: 'candid upper-body shot of the owner looking downward in calm concentration while brewing',
  upper_body_candid: 'relaxed natural candid upper-body lifestyle framing',
  hands_closeup: 'close-up candid shot centered on the owner\'s hands, kettle, dripper, and scale on the counter (natural shoulder, chin, or partial face may enter the upper edge organically if framing benefits)',
  natural_front_glance: 'relaxed natural front-three-quarter candid glance with unposed everyday expression',
};

/**
 * Positive optical integration directive replacing repetitive negative "no white sticker..." wording
 * that triggered pink-elephant white cutout borders on Gemini web.
 */
export const POSITIVE_OPTICAL_INTEGRATION_RULES = [
  'Clean 2D-in-photo optical integration: Xi\'s crisp dark-ink cel-shaded lineart meets the real wood grain, fabric, foliage, and ambient light directly with warm/cool bounce light from surrounding surfaces',
  'Grounded physical presence: a soft directional contact shadow and gentle ambient occlusion sit naturally beneath her shoes, hips, or forearms where she rests on the chair, tabletop, or surface',
  'Complementary 2.5D visual harmony: Xi\'s scale, placement, posture, and gaze must visually enhance the photograph as an organic storytelling counterpoint rather than an awkward pasted sticker or visual distraction',
  'Natural depth layering & occlusion discipline: place Xi on a coherent depth plane (beside the counter, perched as a chibi on the owner\'s shoulder, or near the gear) — NEVER clipping through solid objects, and NEVER block or heavily cover active coffee gear (dripper, server, kettle, scale) with her torso/skirt/legs (slight minor edge overlap is acceptable)',
  'Expressive liveliness: Xi shows warm, natural, in-the-moment micro-expressions and relaxed organic body language matching the scene story',
  'Physical scene & coffee realism: pouring water forms a clean continuous stream with realistic micro-bubble bloom on wet coffee grounds (never flat muddy paste or floating ice/liquid); hot brew emits gentle translucent steam while dry grounds stay crisp; a single digital scale sits naturally under the server/dripper with a plausible, clean LCD reading matching the brew stage (e.g., 15.0g / 0:00 dosing, 30.0g / 0:30 bloom, 225.0g / 2:10 finish) or angled gently away in soft bokeh with zero garbled digits; human hands have clean five-finger anatomy and focused eyes',
  'Unseen companion focus: the human owner stays naturally immersed in his real-world activity, keeping his gaze and hands focused on the kettle, dripper, cup, screen, or scenery, with 100% photorealistic skin and clothing edges (zero 2D ink outline bleed onto the human owner)',
  'Authentic lived-in atmosphere: uncluttered, genuinely used everyday coffee counter with minimal purposeful props and natural candid framing',
].join('; ');

/**
 * Runtime normalization for `xiIdentityLock` read from `xi.md` or callers:
 * - Replaces legacy "original teenage anime girl" phrasing with "original young-adult stylized 2D anime character"
 *   to avoid age/filter drift on downstream image generators.
 * - Reinforces drooping snow-white animal ears so generators never render upright/perky fox or cat ears.
 */
export function normalizeXiIdentityLock(raw?: string | null): string {
  const base = (raw?.trim() || DEFAULT_XI_IDENTITY_LOCK_HEAD_ANCHOR)
    .replace(/original\s+teenage\s+anime\s+girl/gi, 'original young-adult stylized 2D anime character');
  if (/drooping\s+snow-white/i.test(base) && !/never\s+upright/i.test(base)) {
    return base.replace(
      /(soft\s+drooping\s+snow-white\s+animal\s+ears)/i,
      '$1 (floppy downward-hanging ears, never upright/perky)',
    );
  }
  if (!/drooping\s+snow-white/i.test(base)) {
    return `${base} Feature lock: soft drooping snow-white animal ears (floppy downward-hanging ears, never upright/perky).`;
  }
  return base;
}

/**
 * Extracts a structured fenced code block immediately following a heading containing `sectionTag`
 * (e.g. `OWNER_IDENTITY_CORE`, `XI_IDENTITY_CORE`, `XI_SIGNATURE_OUTFIT`) from a passport Markdown file.
 * Returns empty string if not found, avoiding naive `.slice(0, 600)` truncation of Chinese preambles.
 */
export function extractIdentityAnchorBlock(mdContent: string, sectionTag: IdentityPassportSectionTag): string {
  if (!mdContent || !sectionTag) return '';
  const escaped = sectionTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingBlockRe = new RegExp(
    `^#{2,6}[^\\n]*${escaped}[^\\n]*\\n[\\s\\S]*?\`\`\`(?:text|txt)?\\s*\\n([\\s\\S]*?)\\n\`\`\``,
    'm',
  );
  const match = headingBlockRe.exec(mdContent);
  if (match && match[1]) {
    return match[1].trim();
  }
  return '';
}

function buildOwnerStylingClause(input: CrossDimensionPromptInput): string {
  const parts: string[] = [];
  if (input.ownerOutfit?.trim()) {
    parts.push(`Outfit (use the base-body natural build and dress him freshly in this scene outfit, replacing the plain base tee/trousers): ${input.ownerOutfit.trim()}`);
  } else {
    parts.push('Outfit (use the base-body natural build and dress him freshly in casual low-saturation everyday clothing suited to the scene, replacing the plain base tee/trousers)');
  }
  if (input.ownerHairstyle?.trim()) {
    parts.push(`Hairstyle tweak: ${input.ownerHairstyle.trim()}`);
  }
  if (input.ownerAccessories?.trim()) {
    parts.push(`Accessories: ${input.ownerAccessories.trim()}`);
  }
  return parts.join('; ');
}

const LEGACY_WHALE_TAIL_MOTIF_RE = /(?:身后|头侧|带着|配有|附带|长着)?(?:小?鲸鱼?鳍(?:与|和|、)?小?鲸鱼?尾|小?鲸鱼?尾(?:巴)?|小?鲸鱼?鳍|大肥鱼|鲸尾|鱼鳍|鱼尾|whale\s*(?:fin|tail)s?|mermaid\s*tail|fish\s*tail|maid\s*apron)/gi;

/**
 * Strips legacy whale-fin / whale-tail / maid motifs from caller-supplied outfit or action text
 * so old persona memories cannot override Xi's current humanoid starry-jellyfish design.
 */
export function sanitizeForbiddenLegacyMotifs(text?: string | null): string {
  if (!text) return '';
  return text
    .replace(LEGACY_WHALE_TAIL_MOTIF_RE, '')
    .replace(/[，,、；;]\s*(?=[，,、；;。.]|$)/g, '')
    .replace(/^[，,、；;\s]+|[，,、；;\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function buildXiStylingClause(input: CrossDimensionPromptInput): string {
  const parts: string[] = [];
  const cleanOutfit = sanitizeForbiddenLegacyMotifs(input.xiOutfit);
  const cleanHair = sanitizeForbiddenLegacyMotifs(input.xiHairstyle);
  const cleanAcc = sanitizeForbiddenLegacyMotifs(input.xiAccessories);
  if (cleanOutfit) {
    parts.push(`Outfit (adopt the 6.5-head body proportions from the basebody sheet and dress her completely in this scene outfit, replacing the basewear): ${cleanOutfit}`);
  } else if (input.xiUseSignatureOutfit) {
    parts.push(DEFAULT_XI_SIGNATURE_OUTFIT);
  } else {
    const sceneCue = input.sceneAction?.trim() ? ` tailored to "${input.sceneAction.trim()}"` : '';
    parts.push(`Outfit (adopt the mature 6.5-head body proportions from the basebody sheet and dress her completely in tasteful, cohesive everyday clothing such as a cozy knit cardigan or jacket, knee-length skirt or trousers, and comfortable shoes${sceneCue}, replacing the basewear)`);
  }
  if (cleanHair) {
    parts.push(`Hairstyle note: ${cleanHair}`);
  }
  if (cleanAcc) {
    parts.push(`Extra props/accessories: ${cleanAcc}`);
  }
  return parts.join('; ');
}

function buildXiExpressionClause(input: CrossDimensionPromptInput): string {
  const expr = input.xiExpression?.trim();
  if (expr) {
    return `Facial expression & emotional liveliness: ${expr}. Expressive sparkling eye focus, natural brow curvature, and relaxed organic posture matching the moment.`;
  }
  return 'Facial expression & emotional liveliness: warm, lively, emotionally engaged micro-expression with bright focused eyes, gentle natural smile or curiosity, and relaxed organic posture matching her action.';
}

function resolveXiScaleClause(input: CrossDimensionPromptInput): string {
  const effectiveForm: 'normal' | 'chibi' =
    input.xiForm === 'chibi' ? 'chibi'
      : input.xiForm === 'normal' ? 'normal'
        : input.xiScale === 'chibi_mini' ? 'chibi' : 'normal';
  return effectiveForm === 'chibi'
    ? 'Rendered at cute 2-head-tall miniature chibi desktop-pet scale (roughly 15cm tall relative to the real coffee mug/scale), strictly preserving her chibi identity from the attached xi_chibi_ref sheet (drooping snow-white animal ears, moonlight silver-white to pale ice-blue hair, left crescent-moon hairpin & right twin ice-blue hairclips, starry gradient eyes, and floating dark-navy & ice-blue star halo) while dressed freshly in the scene outfit.'
    : 'Rendered at natural mature young-adult anime proportions (~6.5 heads tall, normal life-size seated or standing scale, never miniature doll-like or childlike proportions) naturally sharing the physical space.';
}

function buildAestheticRecipeClause(input: CrossDimensionPromptInput): string {
  const hint = input.aestheticRecipeHint;
  if (!hint) return '';
  const parts = [
    hint.lighting?.trim() ? `lighting inspiration: ${hint.lighting.trim()}` : '',
    hint.palette?.trim() ? `palette harmony: ${hint.palette.trim()}` : '',
    hint.composition?.trim() ? `composition rhythm: ${hint.composition.trim()}` : '',
  ].filter(Boolean);
  if (parts.length === 0) return '';
  return ` Visual aesthetic cues (${parts.join('; ')}).`;
}

function buildTextClause(input: CrossDimensionPromptInput): string {
  const mode: CoverTextMode = input.coverTextMode ?? 'overlay_local';
  if (mode === 'in_image' && input.coverText?.trim()) {
    return ` Include minimal clean editorial Chinese typography in negative space reading exactly "${input.coverText.trim()}" with crisp legible strokes and zero typos.`;
  }
  if (input.coverText?.trim()) {
    return ' Leave clean uncluttered negative space in the upper/side frame for post-production local typography overlay; render ZERO text overlays, ZERO foreground titles, ZERO subtitles, and ZERO watermarks inside the image itself (subtle out-of-focus ambient prop details in the background are fine).';
  }
  return ' No foreground floating text, no subtitles, no watermarks (subtle out-of-focus background prop textures are fine).';
}

/**
 * Deterministic on-demand deduplicated reference router (v7.5):
 * - Never artificially drops `ownerDetails`, `sceneMaster`, or locked `productWhitebgs` behind a 2–3 image cap.
 * - Never drops `ownerDetails` on `hands_closeup` when available (prevents owner face drift if chin/face enters frame).
 * - Supports `castMode: 'real_scene'` (pure photorealistic shot with zero Xi references).
 * - Normal-scale owner + Xi frames default to `two_step`; hands_closeup / chibi frames default to `single`.
 * - Free-outfit frames NEVER attach `xi_jellyfish_outfit_sheet.png`.
 */
export function planCreatorReferences(
  input: CrossDimensionPromptInput,
  assets: AvailableCreatorAssets,
): ReferenceRoutingPlan {
  const effectiveForm: 'normal' | 'chibi' =
    input.xiForm === 'chibi' ? 'chibi'
      : input.xiForm === 'normal' ? 'normal'
        : input.xiScale === 'chibi_mini' ? 'chibi' : 'normal';

  const pushRef = (
    list: LabeledReferenceAsset[],
    path: string | null | undefined,
    role: LabeledReferenceAsset['role'],
    labelZh: string,
    labelEn: string,
  ) => {
    if (!path) return;
    if (list.some((r) => r.path === path)) return;
    list.push({ index: list.length, path, role, labelZh, labelEn });
  };

  const resolvedXiBodyRef = assets.xiCasualBody ?? assets.xiBasebodyFallback ?? null;
  const isHandsOnly = input.framing === 'hands_closeup';

  // Pure photorealistic real_scene route (v7.5): ZERO Xi references; keep owner, scene, and all locked gear refs.
  if (input.castMode === 'real_scene') {
    const realRefs: LabeledReferenceAsset[] = [];
    if (assets.ownerDetails) {
      pushRef(realRefs, assets.ownerDetails, 'owner', '主理人头肩五官与自然微表情特写基准（强锁脸、深棕中分窗帘刘海与肤质）', 'photorealistic human owner close-up head, face, dark-brown curtain hair & expression reference (strict facial identity lock)');
    }
    if (isHandsOnly) {
      pushRef(realRefs, assets.ownerActionHands, 'owner', '主理人真实手部基准', 'photorealistic human owner hands reference');
    }
    pushRef(realRefs, assets.sceneMaster, 'scene', '场景空镜基准', 'empty real-world scene master');
    for (const prod of assets.productWhitebgs ?? []) {
      pushRef(realRefs, prod.path, 'product', `真实器具基准(${prod.slug})`, `real coffee gear reference (${prod.slug})`);
    }
    if (!isHandsOnly && assets.ownerTurnaround) {
      pushRef(realRefs, assets.ownerTurnaround, 'owner', '主理人写实素体全身比例基准', 'photorealistic human owner full-body turnaround proportion reference');
    }
    const qaRefs: LabeledReferenceAsset[] = [];
    pushRef(qaRefs, assets.ownerDetails ?? assets.ownerTurnaround, 'owner', '主理人头肩五官写实基准', 'owner photoreal close-up face & hair reference');
    pushRef(qaRefs, assets.sceneMaster, 'scene', '场景空镜基准', 'empty real-world scene master');
    for (const prod of assets.productWhitebgs ?? []) {
      pushRef(qaRefs, prod.path, 'product', `真实器具基准(${prod.slug})`, `real coffee gear reference (${prod.slug})`);
    }
    return {
      recommendedMode: 'single',
      reason: 'Pure photorealistic real_scene frame: single-pass attaches owner, scene, and all locked gear references with ZERO 2D Xi references for clean real-world visual pacing.',
      stepAReferences: realRefs,
      stepBReferences: [],
      singlePassReferences: realRefs,
      qaReferences: qaRefs,
    };
  }

  // Douyin story_scene route (v5.0 Mode B + Direction A, strictly <= 8 total refs):
  // - `story_world_illustration`: present main NPC npcTurnarounds + same-location episodeAnchor (ZERO Xi refs).
  // - `xi_story_observer` / `xi_reaction_cut`: xiDouyinDailyRef + xiHeadExpressions + present main NPC npcTurnarounds + same-location episodeAnchor.
  // - `xi_anchor_opening` / `xi_anchor_closing` (or legacy unset): xiDouyinDailyRef + xiHeadExpressions + optional episodeAnchor.
  if (input.castMode === 'story_scene') {
    const MAX_STORY_REFS = 8;
    const episodeAnchor = input.anchorImagePath?.trim() || assets.anchorImagePath || null;
    const resolveNpcRefs = (): Array<{ charId: string; path: string }> => {
      const map = assets.npcTurnarounds;
      if (!map || Object.keys(map).length === 0) return [];
      const presentIds = (input.presentCharacterIds ?? []).map((id) => id.trim()).filter(Boolean);
      const out: Array<{ charId: string; path: string }> = [];
      const seenPath = new Set<string>();
      for (const rawId of presentIds) {
        const safeId = rawId.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
        const path = map[rawId] ?? map[safeId] ?? map[rawId.toLowerCase()] ?? map[safeId.toLowerCase()];
        if (path && !seenPath.has(path)) {
          seenPath.add(path);
          out.push({ charId: rawId, path });
        }
      }
      return out;
    };
    const npcRefs = resolveNpcRefs();

    if (input.storyFrameKind === 'story_world_illustration') {
      const worldRefs: LabeledReferenceAsset[] = [];
      for (const npc of npcRefs) {
        if (worldRefs.length >= MAX_STORY_REFS - (episodeAnchor ? 1 : 0)) break;
        pushRef(
          worldRefs,
          npc.path,
          'npc_turnaround',
          `故事主角定妆卡（${npc.charId}，锁定方向A扁平画风与角色服装外观）`,
          `NPC turnaround reference (${npc.charId}) locking Direction A flat matte style and exact character outfit`,
        );
      }
      if (episodeAnchor && worldRefs.length < MAX_STORY_REFS) {
        pushRef(
          worldRefs,
          episodeAnchor,
          'continuity_anchor',
          '同场景最近已过审连戏锚点（锁定方向A扁平硬阴影画风与空间连贯，零曦出镜）',
          'Same-location continuity anchor locking Direction A flat matte hard-shadow style and architectural continuity (zero Xi cameo)',
        );
      }
      return {
        recommendedMode: 'story_single_step',
        reason: `Middle story_world_illustration frame: attaches ${npcRefs.length} NPC turnaround(s)${episodeAnchor ? ' + same-location continuity anchor' : ''} (${worldRefs.length} refs, zero Xi portrait ref).`,
        stepAReferences: [],
        stepBReferences: worldRefs,
        singlePassReferences: worldRefs,
        qaReferences: worldRefs,
      };
    }

    const isObserverOrReaction = input.storyFrameKind === 'xi_story_observer' || input.storyFrameKind === 'xi_reaction_cut';
    const storyRefs: LabeledReferenceAsset[] = [];
    const primaryXiRef = assets.xiDouyinDailyRef ?? assets.xiPortraitClean ?? assets.xiHeadExpressions ?? null;
    const usingDailyRef = Boolean(assets.xiDouyinDailyRef && primaryXiRef === assets.xiDouyinDailyRef);
    pushRef(
      storyRefs,
      primaryXiRef,
      'xi_head',
      usingDailyRef
        ? '曦抖音《人间观察》方向A官方常服双视图基准（严锁扁平硬阴影与粗细黑墨线、完整双星环、银白渐冰蓝长发、雪白垂耳、左右发饰、米白拉链短夹克+炭灰内搭+灰青百褶短裙+中筒袜运动鞋）'
        : '曦官方干净单人立绘身份锚点（严锁五官、银白渐冰蓝及腰长发、雪白垂耳、左弯月发卡+细辫、右双冰蓝发卡+藏青丝带、双星环、蓝粉星眸与方向A扁平硬阴影日漫画风）',
      usingDailyRef
        ? 'Official 2D Xi Direction A daily casual turnaround reference (strictly lock flat matte hard shadows, bold-and-thin black ink outlines, uncropped double star halo, face, silver-white-to-ice-blue hair, drooping snow-white ears, left-right hairpins/braid/ribbon, off-white zip cropped jacket with vermilion pull, charcoal top, slate-teal pleated mini skirt, charcoal mid-calf socks & sneakers)'
        : 'Official 2D Xi clean portrait identity anchor (strictly lock face, waist-length silver-white-to-ice-blue hair, drooping snow-white animal ears, left gold crescent hairpin & thin braid, right twin ice-blue clips & dark navy ribbon, floating double blue star halo, starry navy-to-pink eyes & Direction A flat matte graphic anime style)',
    );
    const hasHeadDetails = Boolean(assets.xiHeadExpressions && assets.xiHeadExpressions !== primaryXiRef);
    if (hasHeadDetails && storyRefs.length < MAX_STORY_REFS) {
      pushRef(
        storyRefs,
        assets.xiHeadExpressions,
        'xi_head',
        '曦头肩五官与发饰特写基准（强锁方向A扁平硬阴影、雪白垂耳、蓝粉星眸、左弯月发卡+细辫与右双蓝夹）',
        'Official 2D Xi close-up head, face, hairpins & expression details reference (strictly lock Direction A flat matte hard shadows, drooping snow-white ears, starry eyes & left-right hair accessories)',
      );
    }
    if (isObserverOrReaction) {
      for (const npc of npcRefs) {
        if (storyRefs.length >= MAX_STORY_REFS - (episodeAnchor ? 1 : 0)) break;
        pushRef(
          storyRefs,
          npc.path,
          'npc_turnaround',
          `出镜主要 NPC 定妆卡（${npc.charId}，锁定方向A服装与外观）`,
          `Present main NPC turnaround reference (${npc.charId}) locking Direction A outfit and appearance`,
        );
      }
    }
    if (episodeAnchor && episodeAnchor !== primaryXiRef && episodeAnchor !== assets.xiHeadExpressions && storyRefs.length < MAX_STORY_REFS) {
      pushRef(
        storyRefs,
        episodeAnchor,
        'continuity_anchor',
        isObserverOrReaction
          ? '同场景最近已过审连戏锚点（继承方向A扁平硬阴影画风与空间环境连贯）'
          : '同篇画风与场景连戏锚点（继承方向A色彩、硬阴影与基准常服，避免跨帧漂移）',
        isObserverOrReaction
          ? 'Same-location continuity anchor locking Direction A flat matte hard-shadow style and architectural continuity'
          : 'Episode Direction A art-style, palette & anchor casual outfit continuity reference',
      );
    }
    const qaRefs: LabeledReferenceAsset[] = [];
    pushRef(
      qaRefs,
      primaryXiRef,
      'xi_head',
      usingDailyRef
        ? '曦抖音方向A常服身份基准（完整双星环/五官/发色/雪白垂耳/左右发饰/常服）'
        : '曦官方头肩身份基准（五官/发色/雪白垂耳/发饰/星眸/双星环）',
      usingDailyRef
        ? 'Official Xi Douyin Direction A daily casual identity reference (uncropped double star halo, face, silver-blue hair, drooping snow-white ears, hairpins & casual outfit)'
        : 'Official Xi identity reference (face, silver-blue long hair, drooping snow-white ears, hairpins, starry eyes & floating star halo)',
    );
    if (hasHeadDetails) {
      pushRef(
        qaRefs,
        assets.xiHeadExpressions,
        'xi_head',
        '曦头肩五官与发饰特写基准',
        'Official Xi close-up head & hairpins reference',
      );
    }
    const refLabel = `${usingDailyRef ? 'Xi daily casual Ref 1' : 'clean Xi portrait Ref 1'}${hasHeadDetails ? ' + xi_head_details_expressions' : ''}`;
    return {
      recommendedMode: 'story_single_step',
      reason: isObserverOrReaction
        ? `Xi ${input.storyFrameKind} frame: attaches ${refLabel}${npcRefs.length ? ` + ${npcRefs.length} NPC turnaround(s)` : ''}${episodeAnchor ? ' + same-location anchor' : ''} (${storyRefs.length} refs <= 8).`
        : (episodeAnchor
            ? `Xi story_scene anchor frame: attaches ${refLabel} + episode anchor (${storyRefs.length} refs <= 8).`
            : `Xi story_scene opening anchor frame: attaches ${refLabel} (${storyRefs.length} ref${storyRefs.length > 1 ? 's' : ''}).`),
      stepAReferences: [],
      stepBReferences: storyRefs,
      singlePassReferences: storyRefs,
      qaReferences: qaRefs,
    };
  }

  // Douyin solo_xi route (C1.5-2): skip owner.md & owner references, use anchor_first_single_step
  if (input.castMode === 'solo_xi') {
    const soloRefs: LabeledReferenceAsset[] = [];
    const anchorPath = input.anchorImagePath?.trim() || assets.anchorImagePath || null;
    if (effectiveForm === 'chibi') {
      pushRef(soloRefs, assets.xiChibi, 'xi_chibi', '曦 Q 版二头身基准', '2D chibi Xi character identity reference');
    } else if (anchorPath) {
      pushRef(
        soloRefs,
        assets.xiHeadExpressions ?? resolvedXiBodyRef,
        'xi_head',
        '曦人设五官与左右发饰基准',
        '2D Xi core character identity reference (face, hair, left-right accessories)',
      );
    } else {
      // First solo_xi anchor frame: pair head sheet + basebody turnaround (<=2 refs) for face & 6.5-head free-outfit lock
      pushRef(
        soloRefs,
        assets.xiHeadExpressions ?? resolvedXiBodyRef,
        'xi_head',
        '曦头肩/五官/左右发饰基准',
        '2D Xi head, face, eyes & left-right accessories reference',
      );
      if (resolvedXiBodyRef && resolvedXiBodyRef !== soloRefs[0]?.path) {
        pushRef(
          soloRefs,
          resolvedXiBodyRef,
          'xi_body',
          '曦纯素体 6.5 头身比例与体态锚点（按场景自由换装）',
          '2D Xi neutral basebody 6.5-head proportion & silhouette anchor (dress freely per scene)',
        );
      }
    }
    if (anchorPath) {
      pushRef(
        soloRefs,
        anchorPath,
        'continuity_anchor',
        '同篇已过审连贯性锚点图',
        'Same-day continuity anchor (inherit outfit, palette, lighting, optical blending)',
      );
    }
    const qaRefs = [...soloRefs];
    return {
      recommendedMode: 'anchor_first_single_step',
      reason: anchorPath
        ? 'Solo Xi follow-up frame: anchor_first_single_step skips owner references and pairs Xi identity ref with the approved anchor frame to preserve same-day outfit and lighting in 1 Gemini call.'
        : 'Solo Xi anchor frame: anchor_first_single_step skips owner references and pairs Xi head & basebody turnaround refs (<=2) for stable 6.5-head free-outfit generation in 1 Gemini call.',
      stepAReferences: [],
      stepBReferences: soloRefs,
      singlePassReferences: soloRefs,
      qaReferences: qaRefs,
    };
  }

  const useTwoStep = effectiveForm === 'normal' && !isHandsOnly;

  const stepARefs: LabeledReferenceAsset[] = [];

  // Step A (pure photorealistic base): on-demand deduplicated references (no artificial 3-image cap).
  // Always include close-up owner face/hair detail sheet FIRST when available (even on hands_closeup, in case face/chin enters frame),
  // followed by hands ref (when hands_closeup), scene master, ALL requested/locked product whitebgs, and full-body owner turnaround.
  if (assets.ownerDetails) {
    pushRef(stepARefs, assets.ownerDetails, 'owner', '主理人头肩五官与自然微表情特写基准（强锁脸、深棕中分窗帘刘海与肤质）', 'photorealistic human owner close-up head, face, dark-brown curtain hair & expression reference (strict facial identity lock)');
  }
  if (isHandsOnly) {
    pushRef(stepARefs, assets.ownerActionHands, 'owner', '主理人真实手部基准', 'photorealistic human owner hands reference');
  }
  pushRef(stepARefs, assets.sceneMaster, 'scene', '场景空镜基准', 'empty real-world scene master');
  for (const prod of assets.productWhitebgs ?? []) {
    pushRef(stepARefs, prod.path, 'product', `真实器具基准(${prod.slug})`, `real coffee gear reference (${prod.slug})`);
  }
  if (!isHandsOnly && assets.ownerTurnaround) {
    pushRef(stepARefs, assets.ownerTurnaround, 'owner', '主理人写实素体全身比例基准', 'photorealistic human owner full-body turnaround proportion reference');
  }

  // Step B (same-thread edit compositing 2D Xi): focused Xi references.
  const stepBRefs: LabeledReferenceAsset[] = [];
  if (effectiveForm === 'chibi') {
    pushRef(stepBRefs, assets.xiChibi, 'xi_chibi', '曦 Q 版二头身基准', '2D chibi Xi reference sheet');
  } else if (input.xiUseSignatureOutfit && !input.xiOutfit?.trim()) {
    pushRef(stepBRefs, assets.xiHeadExpressions, 'xi_head', '曦头肩/五官/左右发饰基准', '2D Xi head, face, eyes & left-right hair accessories reference');
    pushRef(stepBRefs, assets.xiSignatureOutfit, 'xi_signature', '曦星月水母原皮全装基准', '2D Xi signature Starry Jellyfish outfit reference');
  } else {
    // Free-outfit mode: attach head sheet + neutral basebody turnaround, never signature jellyfish sheet
    pushRef(
      stepBRefs,
      assets.xiHeadExpressions,
      'xi_head',
      '曦头肩/五官/左右发饰基准（锁脸与画风，按场景自由表情与换装）',
      '2D Xi head, face, eyes & left-right accessories reference (identity & cel-shading style lock)',
    );
    if (resolvedXiBodyRef && resolvedXiBodyRef !== assets.xiHeadExpressions) {
      pushRef(
        stepBRefs,
        resolvedXiBodyRef,
        'xi_body',
        '曦纯素体 6.5 头身比例与体态锚点（按场景自由换装）',
        '2D Xi neutral basebody 6.5-head proportion & silhouette anchor (dress freely per scene)',
      );
    }
  }

  // Single-pass references (used primarily for hands_closeup + chibi): on-demand deduplicated references without dropping ownerDetails or locked gear.
  const singleRefs: LabeledReferenceAsset[] = [];
  if (effectiveForm === 'chibi') {
    if (isHandsOnly) {
      pushRef(singleRefs, assets.ownerDetails, 'owner', '主理人头肩五官锁脸基准（若入镜则保持一致）', 'photorealistic human owner close-up face & hair reference (if face enters frame)');
      pushRef(singleRefs, assets.sceneMaster, 'scene', '场景空镜基准', 'empty real-world scene master');
      pushRef(singleRefs, assets.ownerActionHands, 'owner', '主理人真实手部基准', 'photorealistic human owner hands reference');
    } else {
      pushRef(singleRefs, assets.ownerDetails ?? assets.ownerTurnaround, 'owner', '主理人头肩五官锁脸基准', 'photorealistic human owner close-up face & hair reference');
      pushRef(singleRefs, assets.sceneMaster, 'scene', '场景空镜基准', 'empty real-world scene master');
    }
    for (const prod of assets.productWhitebgs ?? []) {
      pushRef(singleRefs, prod.path, 'product', `真实器具基准(${prod.slug})`, `real coffee gear reference (${prod.slug})`);
    }
    pushRef(singleRefs, assets.xiChibi, 'xi_chibi', '曦 Q 版二头身基准', '2D chibi Xi reference sheet');
  } else {
    for (const r of stepARefs) pushRef(singleRefs, r.path, r.role, r.labelZh, r.labelEn);
    for (const r of stepBRefs) pushRef(singleRefs, r.path, r.role, r.labelZh, r.labelEn);
  }

  // QA references: explicit labeled set (owner face sheet + Xi head/chibi + ALL requested/locked products)
  const qaRefs: LabeledReferenceAsset[] = [];
  pushRef(qaRefs, assets.ownerDetails ?? assets.ownerTurnaround, 'owner', '主理人头肩五官写实基准', 'owner photoreal close-up face & hair reference');
  if (effectiveForm === 'chibi') {
    pushRef(qaRefs, assets.xiChibi, 'xi_chibi', '曦 Q 版二头身基准', 'Xi chibi reference');
  } else {
    pushRef(qaRefs, assets.xiHeadExpressions, 'xi_head', '曦头肩与左右发饰基准', 'Xi head & accessories reference');
  }
  for (const prod of assets.productWhitebgs ?? []) {
    pushRef(qaRefs, prod.path, 'product', `真实器具基准(${prod.slug})`, `real coffee gear reference (${prod.slug})`);
  }

  return {
    recommendedMode: useTwoStep ? 'two_step' : 'single',
    reason: useTwoStep
      ? 'Normal-scale 2D Xi + photorealistic human owner: two-step compositing isolates photoreal base (Step A on-demand owner/scene/gear refs) from 2D Xi outfit/expression integration (Step B Xi refs), preventing style bleed, outfit lock, and white cutout borders.'
      : 'Hands closeup or chibi-mini frame: single-pass attaches deduplicated on-demand owner/scene/gear/chibi references without dropping owner face lock or locked coffee gear.',
    stepAReferences: stepARefs,
    stepBReferences: stepBRefs,
    singlePassReferences: singleRefs,
    qaReferences: qaRefs,
  };
}

/**
 * Applies a targeted QA slot patch while preserving all `lockedSlots` verbatim.
 */
export function applyPromptSlotPatch(rewrite: PromptRewriteInput): {
  mergedInput: CrossDimensionPromptInput;
  changedSlots: string[];
  preservedLockedSlots: PromptSlotName[];
} {
  const locked = new Set<PromptSlotName>(rewrite.lockedSlots);
  const merged: CrossDimensionPromptInput = { ...rewrite.baseInput };
  const changedSlots: string[] = [];

  const canPatch = (slot: PromptSlotName) => !locked.has(slot);

  if (canPatch('sceneAction') && rewrite.patchSlots.sceneAction?.trim()) {
    merged.sceneAction = rewrite.patchSlots.sceneAction.trim();
    changedSlots.push('sceneAction');
  }
  if (canPatch('ownerStyling') && rewrite.patchSlots.ownerOutfit?.trim()) {
    merged.ownerOutfit = rewrite.patchSlots.ownerOutfit.trim();
    changedSlots.push('ownerOutfit');
  }
  if (canPatch('xiStyling')) {
    if (rewrite.patchSlots.xiOutfit?.trim()) {
      merged.xiOutfit = rewrite.patchSlots.xiOutfit.trim();
      merged.xiUseSignatureOutfit = false;
      changedSlots.push('xiOutfit');
    }
    if (rewrite.patchSlots.xiHairstyle?.trim()) {
      merged.xiHairstyle = rewrite.patchSlots.xiHairstyle.trim();
      changedSlots.push('xiHairstyle');
    }
    if (rewrite.patchSlots.xiAccessories?.trim()) {
      merged.xiAccessories = rewrite.patchSlots.xiAccessories.trim();
      changedSlots.push('xiAccessories');
    }
  }
  if (canPatch('xiExpression') && rewrite.patchSlots.xiExpression?.trim()) {
    merged.xiExpression = rewrite.patchSlots.xiExpression.trim();
    changedSlots.push('xiExpression');
  }
  if (canPatch('xiAction') && rewrite.patchSlots.xiAction?.trim()) {
    merged.xiAction = rewrite.patchSlots.xiAction.trim();
    changedSlots.push('xiAction');
  }
  if (canPatch('spatialArrangement') && rewrite.patchSlots.spatialArrangement?.trim()) {
    merged.spatialArrangement = rewrite.patchSlots.spatialArrangement.trim();
    changedSlots.push('spatialArrangement');
  }
  if (canPatch('productAnchors') && rewrite.patchSlots.productAnchors?.length) {
    merged.productAnchors = rewrite.patchSlots.productAnchors;
    changedSlots.push('productAnchors');
  }

  return {
    mergedInput: merged,
    changedSlots,
    preservedLockedSlots: [...locked],
  };
}

/** Computes a stable SHA-256 digest of a generated prompt for duplicate-retry detection. */
export function computePromptDigest(promptText: string): string {
  const normalized = String(promptText ?? '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Builds a pure photorealistic 35mm documentary photograph prompt for `castMode: 'real_scene'` (v7.5).
 * Contains ZERO 2D anime characters, ZERO Xi, and preserves owner, scene, and locked coffee gear fidelity.
 */
export function buildRealScenePrompt(input: CrossDimensionPromptInput): string {
  const ratio = input.aspectRatio ?? '3:4';
  const style = PHOTO_STYLE_DIRECTIVES[input.styleId] ?? PHOTO_STYLE_DIRECTIVES.japanese_morning_film;
  const ownerLock = input.ownerIdentityLock?.trim() || DEFAULT_OWNER_IDENTITY_LOCK;
  const ownerStyling = buildOwnerStylingClause(input);
  const productClause = input.productAnchors?.length
    ? ` Preserve authentic real-world gear details: ${input.productAnchors.join('; ')}.`
    : '';
  const spatialClause = input.spatialArrangement?.trim()
    ? ` Composition & depth layering: ${input.spatialArrangement.trim()}.`
    : '';
  const textClause = buildTextClause(input);
  const aestheticClause = buildAestheticRecipeClause(input);
  const extraNeg = input.extraNegative?.length ? `, ${input.extraNegative.join(', ')}` : '';

  return [
    `[1. Core Medium Directive] Aspect ratio ${ratio}. 100% authentic candid 35mm documentary lifestyle photograph of the real-world coffee moment alone — strictly pure photography with ZERO 2D anime characters, ZERO cartoon figures, ZERO stickers, and ZERO illustrations.`,
    `[2. Real-World Scene & Subject] ${style.photo}. ${FRAMING_HINTS[input.framing]}. Subject: ${ownerLock}. ${ownerStyling}. Action: ${input.sceneAction}.${aestheticClause}${productClause}`,
    `[3. Physical Realism & Composition] Authentic DSLR lens bokeh, natural skin texture with real pores, anatomically accurate five-finger hands, crisp reflections on glass, ceramic, metal, and wood, realistic coffee pour stream and micro-bubble bloom on wet grounds (never flat muddy paste or floating liquid), uncluttered lived-in tabletop, and clean physically plausible digital scale LCD digits (or angled gently away in soft bokeh).${spatialClause}${textClause}`,
    `[4. Negative Constraints] Avoid: any 2D anime character or cartoon sticker, illustration overlay, unrealistic coffee physics, illogical/garbled scale LCD readings, hand distortion, cluttered fake props, garbled text or watermarks${extraNeg}.`,
  ].join('\n');
}

/**
 * Builds the 6-stage positive-first prompt for single-pass Gemini generation.
 */
export function buildCrossDimensionPrompt(input: CrossDimensionPromptInput): string {
  const ratio = input.aspectRatio ?? '3:4';
  const style = PHOTO_STYLE_DIRECTIVES[input.styleId];
  const ownerLock = input.ownerIdentityLock?.trim() || DEFAULT_OWNER_IDENTITY_LOCK;
  const xiLock = normalizeXiIdentityLock(input.xiIdentityLock);
  const ownerStyling = buildOwnerStylingClause(input);
  const xiStyling = buildXiStylingClause(input);
  const xiExpressionClause = buildXiExpressionClause(input);
  const productClause = input.productAnchors?.length
    ? ` Preserve authentic real-world gear details: ${input.productAnchors.join('; ')}.`
    : '';
  const xiScaleClause = resolveXiScaleClause(input);
  const spatialClause = input.spatialArrangement?.trim()
    ? ` Spatial arrangement: ${input.spatialArrangement.trim()}. Zero solid-object clipping; NEVER block or heavily cover active coffee gear with Xi's body/skirt/legs (minor edge overlap is fine).`
    : ' Spatial arrangement: place Xi naturally (beside the counter, chibi on the owner\'s shoulder, or chibi near the gear) with zero solid-object clipping; NEVER block or heavily cover active coffee gear with her body/skirt/legs (minor edge overlap is fine).';
  const textClause = buildTextClause(input);
  const aestheticClause = buildAestheticRecipeClause(input);
  const extraNeg = input.extraNegative?.length ? `, ${input.extraNegative.join(', ')}` : '';

  return [
    `[1. Core Medium Directive] Aspect ratio ${ratio}. Mixed-media candid lifestyle photograph seamlessly combining authentic 35mm documentary photography with a single flat 2D Japanese anime cel-shaded character naturally integrated into the real scene so both layers complement and elevate each other. Dress both characters according to the scene styling below.`,
    `[2. Real-World Layer] ${style.photo}. ${FRAMING_HINTS[input.framing]}. Subject: ${ownerLock}. ${ownerStyling}. Action: ${input.sceneAction}. Authentic DSLR lens bokeh, natural skin texture, crisp reflections on glass, metal, and wood, realistic coffee pour stream and micro-bubble bloom on wet grounds, uncluttered tabletop, and clean physically plausible digital scale LCD digits (or angled gently away in soft bokeh).${aestheticClause}${productClause}`,
    `[3. 2D Anime Layer] Clean flat 2D Japanese anime cel-shading with crisp dark ink lineart and luminous pastel fills. Character: ${xiLock}. ${xiStyling}. ${xiExpressionClause} ${xiScaleClause}`,
    `[4. Lighting Bridge, Contact Shadow & Optical Integration] ${style.lightingBridge}${spatialClause} Optical integration: ${POSITIVE_OPTICAL_INTEGRATION_RULES}.`,
    `[5. Roleplay & Framing] Xi roleplay (${input.roleplay}): ${ROLEPLAY_HINTS[input.roleplay]}; specifically ${input.xiAction}.${textClause}`,
    `[6. Negative Constraints] Avoid: style bleed (anime owner, 2D ink outlines on human owner skin/clothing, or 3D/cosplayer Xi), missing 2D Xi, awkward pasted-on placement or solid-object clipping/penetration, Xi occluding the coffee subject, illogical/garbled scale LCD readings, unrealistic coffee physics, hand distortion, owner looking at Xi, whale/maid motifs, garbled text or watermarks${extraNeg}.`,
  ].join('\n');
}

/**
 * Two-step same-thread compositing (default recommended for normal-scale owner + 2D Xi):
 * - Step A: Generate 100% realistic owner + coffee gear base photograph.
 * - Step B: Same-thread `mode="edit"` compositing 2D Xi reference with matched contact shadow, rim lighting & free-form expression.
 */
export function buildTwoStepCompositePrompts(input: CrossDimensionPromptInput): {
  stepA_realBase: string;
  stepB_compositeXiEdit: string;
} {
  const ratio = input.aspectRatio ?? '3:4';
  const style = PHOTO_STYLE_DIRECTIVES[input.styleId];
  const ownerLock = input.ownerIdentityLock?.trim() || DEFAULT_OWNER_IDENTITY_LOCK;
  const xiLock = normalizeXiIdentityLock(input.xiIdentityLock);
  const ownerStyling = buildOwnerStylingClause(input);
  const xiStyling = buildXiStylingClause(input);
  const xiExpressionClause = buildXiExpressionClause(input);
  const productClause = input.productAnchors?.length
    ? ` Keep exact real-world gear appearance: ${input.productAnchors.join('; ')}.`
    : '';
  const xiScaleClause = resolveXiScaleClause(input);
  const spatialClause = input.spatialArrangement?.trim()
    ? ` Spatial arrangement & depth layering: ${input.spatialArrangement.trim()}.`
    : '';
  const textClause = buildTextClause(input).trim();
  const aestheticClause = buildAestheticRecipeClause(input).trim();

  const stepA_realBase = [
    `Aspect ratio ${ratio}. Authentic candid 35mm documentary lifestyle photograph of the real-world scene alone.`,
    `${style.photo}. ${FRAMING_HINTS[input.framing]}.`,
    aestheticClause,
    `Subject: ${ownerLock}. ${ownerStyling}. Action: ${input.sceneAction}.${productClause}`,
    'Physical realism & tabletop hygiene: anatomically accurate five-finger hands, focused natural eyes, realistic continuous water pour stream and natural micro-bubble bloom on wet grounds (never flat paste or floating ice/liquid), dry grounds stay crisp while hot brew emits gentle steam, single digital scale positioned naturally under server/dripper with a clean physically plausible LCD reading matching the brew stage (or angled gently away in soft bokeh with zero garbled digits), uncluttered everyday counter.',
    'Leave a clear, natural open spot on the counter, chair, or beside the cup/scale for a companion character to join later, keeping the primary coffee subject unobstructed and with clean breathing room for typography if used as a cover.',
  ].filter(Boolean).join(' ');

  const stepB_compositeXiEdit = [
    'Keep the entire real-world photograph, the human owner\'s exact facial structure, eyes, nose, jawline, dark-brown curtain hair parting, hands, outfit, lighting, and gear completely unchanged and photorealistic (pixel-for-pixel face & clothing preservation — do NOT repaint or alter the human owner\'s face, and bleed zero 2D ink outlines onto his skin or clothing).',
    `Seamlessly integrate the attached 2D anime character "Xi" (${xiLock}; ${xiStyling}) ${xiScaleClause} into the open space: ${input.xiAction} (${ROLEPLAY_HINTS[input.roleplay]}).`,
    'Complementary placement & occlusion discipline: place Xi on a coherent depth plane (standing beside the counter, perched as a chibi on the owner\'s shoulder, or standing as a miniature chibi near the gear) to elevate the photo — NEVER clip through solid gear/limbs, and NEVER block or heavily cover active coffee gear (dripper, server, kettle, scale) with her body/skirt/legs (minor edge overlap is fine).',
    xiExpressionClause,
    `${style.lightingBridge}${spatialClause}`,
    `Optical integration: ${POSITIVE_OPTICAL_INTEGRATION_RULES}.`,
    textClause,
    input.compositionSafeArea?.trim() ? `Composition safe area for typography: ${input.compositionSafeArea.trim()}.` : '',
    'Keep left-right hairpins, drooping snow-white ears (never upright/perky), floating star halo, and side braid faithful to the reference; avoid style bleed, awkward pasted-on placement, whale/maid motifs, or watermarks.',
    'Keep Clause: keep the base photograph\'s architecture, table geometry, coffee gear, owner identity, camera angle, and ambient lighting completely unchanged; change nothing else outside the integrated 2D Xi layer and her grounded contact shadow.',
  ].filter(Boolean).join(' ');

  return { stepA_realBase, stepB_compositeXiEdit };
}

/**
 * Pure-positive single-step prompt builder for `castMode: 'solo_xi'` (Phase C1.5-2).
 * Skips `owner.md` completely; supports both solo first-frame and anchor-conditioned follow-up frames.
 */
export function buildSoloXiAnchorPrompt(input: CrossDimensionPromptInput): string {
  const ratio = input.aspectRatio ?? '3:4';
  const style = PHOTO_STYLE_DIRECTIVES[input.styleId] ?? PHOTO_STYLE_DIRECTIVES.japanese_morning_film;
  const xiOutfit = sanitizeForbiddenLegacyMotifs(input.xiOutfit) || 'cozy casual everyday knitwear suited to the room';
  const xiAction = sanitizeForbiddenLegacyMotifs(input.xiAction) || input.xiAction;
  const env = input.continuityEnvironment?.trim() || input.sceneAction || style.photo;
  const lighting = input.continuityLighting?.trim() || style.lightingBridge;
  const shot = input.shotType?.trim() || FRAMING_HINTS[input.framing] || 'relaxed natural candid framing';
  const expression = input.xiExpression?.trim() || 'warm, lively, authentic in-the-moment micro-expression with bright eyes';
  const safeArea = input.compositionSafeArea?.trim() || 'Keep bottom 18% clean and softly blurred for post-production typography';
  const xiIdentityNote = input.xiIdentityLock?.trim() ? ` (${normalizeXiIdentityLock(input.xiIdentityLock)})` : '';
  const aestheticClause = buildAestheticRecipeClause(input).trim();
  const hasAnchor = Boolean(input.anchorImagePath?.trim());

  if (hasAnchor) {
    return [
      '[Reference Roles]',
      `- Reference Image 1: Xi\'s core character identity (face, hair, signature left-right accessories, pure humanoid young-adult anime woman silhouette with mature 6.5-head proportions, no whale fins or tail, and 2.5D stylized illustration aesthetic)${xiIdentityNote}.`,
      '- Reference Image 2: Same-day continuity anchor. Faithfully inherit the exact outfit fabric/color of Xi, the room interior palette, lighting color temperature, and 2.5D-in-real-photo optical blending texture from Reference Image 2, while composing a completely fresh camera angle and pose.',
      '',
      '[Visual Style & Optical Blending]',
      `Same candid everyday smartphone lifestyle photograph with 2.5D Xi naturally blended through ambient bounce light, soft shadows, and gentle lens bokeh (${ratio} vertical).${aestheticClause ? ` ${aestheticClause}` : ''}`,
      '',
      '[New Shot, Action & Expression]',
      `- Framing & Camera: ${shot} (distinctly different angle and framing from Reference Image 2)`,
      `- Pose & Action: ${xiAction}`,
      `- Facial Expression & Intent: ${expression}`,
      `- Scene Continuity: Same cozy setting (${env}; ${lighting}), focusing cleanly on Xi.`,
      '',
      '[Composition Space]',
      `${safeArea}. Pure visual composition with clean breathing room for typography.`,
    ].join('\n');
  }

  return [
    '[Reference Role]',
    `Reference Image 1 defines the exact character identity of Xi (face structure, hair color/style, signature left-right accessories, pure humanoid young-adult anime woman silhouette with mature 6.5-head proportions, never miniature doll-like or childlike scale, no whale fins or tail, and 2.5D stylized illustration aesthetic)${xiIdentityNote}. Preserve Xi\'s facial identity and proportions faithfully while dressing her naturally in the outfit described below.`,
    '',
    '[Visual Style & Optical Blending]',
    `2.5D stylized Xi organically integrated into a candid everyday smartphone lifestyle photograph (${ratio} vertical portrait). Natural ambient bounce light, gentle rim lighting, and soft contact shadows wrap seamlessly around Xi\'s hair strands, sleeves, and resting surfaces so she shares the exact color temperature, delicate film grain, and shallow lens depth-of-field of the real room. Warm, authentic lived-in atmosphere with relaxed candid framing.${aestheticClause ? ` ${aestheticClause}` : ''}`,
    '',
    '[Scene, Outfit & Lighting]',
    `- Outfit: ${xiOutfit}`,
    `- Environment: ${env}`,
    `- Lighting: ${lighting}`,
    '',
    '[Shot, Pose & Expression]',
    `- Framing & Camera: ${shot}`,
    `- Pose & Action: ${xiAction}`,
    `- Facial Expression & Intent: ${expression}`,
    '',
    '[Composition Space]',
    `${safeArea}. Pure visual photograph and illustration composition, clean framing ready for post-production typography.`,
  ].join('\n');
}

const STORY_STYLE_PRESETS: Record<string, string> = {
  anime_cinematic: 'High-craft 2D Japanese theatrical anime film illustration (Ghibli / Makoto Shinkai quality), cohesive hand-painted 2D cel-shaded character integrated natively into a painterly 2D illustrated world (NOT a 2.5D real-world room photo), luminous volumetric light rays, crisp theatrical staging and rich color harmony',
  film_docu: 'Stylized 2D hand-painted anime documentary illustration with subtle warm film grain, expressive cel-shading, evocative theatrical lighting, and rich illustrated textures',
  warm_illustration: 'Warm editorial 2D picture-book gouache and watercolor anime illustration, subtle paper grain, expressive soft brushwork, luminous highlights and cozy storybook color harmony',
};

const XI_STORY_ROLE_DIRECTIVES: Record<XiStoryRole, string> = {
  anchor_narrator: 'Anchor narrator in episode casual outfit, speaking expressively inside the scene.',
  bounded_roleplay: 'Bounded roleplay layering a single outerwear piece or hand prop over locked Xi head and anchor outfit.',
  lecturer: 'Expressive story guide gesturing beside visual diagrams or props.',
  narrator_observer: 'On-site observer leaning in curiously inside the story world.',
  participant: 'In-story participant actively operating scene props.',
  multi_role_cosplay: 'Playful bounded theatrical roleplay with props while strictly keeping Xi head anchors.',
};

/**
 * 7-dimension Nano Banana 3 (High thinking level) 2D theatrical prompt compiler for `castMode: 'story_scene'` (Phase 3 / v4).
 * Delegates to `compileStoryVisualPrompt` (450-950 chars, zero 145-char truncation, built-in Prompt QA Gate).
 */
export function buildStoryScenePrompt(input: CrossDimensionPromptInput): string {
  return compileStoryVisualPrompt({
    aspectRatio: input.aspectRatio ?? '9:16',
    storyFrameKind: input.storyFrameKind,
    xiStoryRole: input.xiStoryRole,
    xiAction: sanitizeForbiddenLegacyMotifs(input.xiAction),
    xiActionEn: sanitizeForbiddenLegacyMotifs(input.xiActionEn),
    xiExpression: input.xiExpression,
    xiExpressionEn: input.xiExpressionEn,
    xiOutfit: sanitizeForbiddenLegacyMotifs(input.xiOutfit),
    xiRoleCostume: sanitizeForbiddenLegacyMotifs(input.xiRoleCostume),
    rolePropOrOuterwear: sanitizeForbiddenLegacyMotifs(input.rolePropOrOuterwear),
    shotType: input.shotType,
    sceneAction: input.sceneAction,
    sceneVisualBrief: input.sceneVisualBrief,
    scenePromptEn: input.scenePromptEn,
    sceneIntentEn: input.sceneIntentEn,
    foregroundPropEn: input.foregroundPropEn,
    lightingAndAtmosphereEn: input.lightingAndAtmosphereEn,
    visibleEvent: input.visibleEvent,
    emotionalShift: input.emotionalShift,
    continuityFromPrev: input.continuityFromPrev,
    continuityFromPrevEn: input.continuityFromPrevEn,
    presentCharacterIds: input.presentCharacterIds,
    locationId: input.locationId,
    anchorCharacterIds: input.anchorCharacterIds,
    anchorLocationId: input.anchorLocationId,
    anchorBindingMode: input.anchorBindingMode,
    hasHeadDetailsRef: input.hasHeadDetailsRef,
    storyStyle: input.storyStyle,
    continuityEnvironment: input.continuityEnvironment,
    continuityLighting: input.continuityLighting,
    anchorImagePath: input.anchorImagePath,
    visualBible: input.visualBible,
    assetLedger: input.assetLedger,
  }).prompt;
}
