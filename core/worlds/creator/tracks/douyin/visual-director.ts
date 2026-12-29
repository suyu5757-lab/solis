/**
 * Phase 5 Nano Banana 3 4-Paragraph Natural-Prose Visual Director Compiler
 * (Douyin 《人类观察日记》 Story Video v5 — Unified Direction A Graphic Pop Modern Anime).
 *
 * Tuned for Nano Banana 3 prompting best practices:
 * - Positive visual framing (solid flat matte cel color blocking, hard-edged geometric shadows,
 *   crisp bold-and-thin black ink outlines) with ZERO legacy painterly/gouache/cardigan/jellyfish
 *   token leakage; negative clauses are reserved strictly for clean exclusions (watermarks/subtitles).
 * - Exact HEX color palette locking across all frames.
 * - Explicit per-reference keep-clauses binding Reference 1 / Reference 2 cleanly.
 * - Built-in Prompt QA Gate (`validateCompiledStoryPrompt`) verifies length bounds (500–1800 chars),
 *   complete sentence termination, zero CJK, zero colon-label prefixes, and middle-frame purity.
 */
import type { StoryAssetLedger, StoryFrameKind, StoryVisualBible, XiStoryRole } from './storyboard-planner.ts';

export interface VisualDirectorPromptInput {
  aspectRatio?: '3:4' | '1:1' | '2:3' | '9:16';
  storyFrameKind?: StoryFrameKind;
  xiStoryRole?: XiStoryRole;
  xiAction?: string;
  xiActionEn?: string;
  xiExpression?: string;
  xiExpressionEn?: string;
  xiOutfit?: string;
  xiRoleCostume?: string;
  rolePropOrOuterwear?: string;
  shotType?: string;
  sceneAction?: string;
  sceneVisualBrief?: string;
  scenePromptEn?: string;
  sceneIntentEn?: string;
  /** Phase 4 frame-specific out-of-focus foreground story props (pure English). */
  foregroundPropEn?: string;
  /** Phase 4 frame-specific warm/cool key light, shadow hue & atmospheric medium (pure English). */
  lightingAndAtmosphereEn?: string;
  visibleEvent?: string;
  emotionalShift?: string;
  continuityFromPrev?: string;
  continuityFromPrevEn?: string;
  presentCharacterIds?: string[];
  locationId?: string;
  /** Slot_02 character IDs used to decide same-character/location lock vs cross-scene style-only lock. */
  anchorCharacterIds?: string[];
  /** Slot_02 locationId used to decide same-character/location lock vs cross-scene style-only lock. */
  anchorLocationId?: string;
  /** Optional explicit override for middle-frame Reference 1 binding mode. */
  anchorBindingMode?: 'same_scene_or_char' | 'style_only';
  hasHeadDetailsRef?: boolean;
  storyStyle?: string;
  continuityEnvironment?: string;
  continuityLighting?: string;
  anchorImagePath?: string;
  visualBible?: Partial<StoryVisualBible>;
  assetLedger?: Partial<StoryAssetLedger>;
}

export interface PromptQaGateResult {
  passed: boolean;
  length: number;
  missingDimensions: string[];
  issues: string[];
}

export interface VisualDirectorCompileResult {
  prompt: string;
  frameKind: StoryFrameKind;
  repaired: boolean;
  qaGate: PromptQaGateResult;
  warnings: string[];
}

export const MIN_PROMPT_CHARS = 500;
export const MAX_PROMPT_CHARS = 1800;

export const DEFAULT_GRAPHIC_POP_WORLD_TONE_EN =
  'hyper-stylized modern Japanese graphic anime film still in a Studio Shaft and contemporary anime MV aesthetic, solid flat matte vector-like color blocking, razor-sharp geometric hard-edged cast shadows, crisp bold-and-thin black ink outlines, and dynamic slightly tilted architectural framing';

export const DEFAULT_GRAPHIC_POP_PALETTE_EN =
  'stylish high-contrast editorial color design anchored in muted slate-teal (#3E5C6E), warm off-white (#F4F1EA), deep charcoal shadows (#1C2026), cool cyan accents (#4EC6E0), and a single striking vermilion-orange accent (#E84A27) per scene';

export const DEFAULT_GRAPHIC_POP_NEGATIVE_STYLE_EN =
  'no text, no subtitles, no watermarks, no borders';

export const DEFAULT_XI_DAILY_CASUAL_OUTFIT_EN =
  'an off-white zip-up cropped jacket with a vermilion-orange zipper pull over a deep charcoal crewneck top, slate-teal pleated mini skirt, deep charcoal mid-calf socks, and off-white and slate-teal sneakers';

/** Deprecated compatibility alias; unified to Direction A graphic_pop_modern_anime. */
export const DEFAULT_PAINTERLY_WORLD_TONE_EN = DEFAULT_GRAPHIC_POP_WORLD_TONE_EN;

const LEGACY_MOTIF_RE = /(?:whale\s*(?:fin|tail)s?|mermaid\s*tail|fish\s*tail|maid\s*apron|barefoot\s+on\s+desk)/gi;
const HAS_CJK_RE = /[\u4e00-\u9fff]/;
const DANGLING_CLAUSE_TAIL_RE = /(?:\s+(?:with|by|a|an|the|in|on|at|of|to|for|and|or|as|from|into|over|under|near|beside|wearing|holding|against|through|toward|towards|along))+$/i;
const COLON_LABEL_RE = /(?:^|[\r\n]|\s)(?:Camera|Depth|Lighting|Materials|Blocking|Expr|Action|Ref\s*binding):/i;
const FORBIDDEN_LAYOUT_RE = /\b(?:bottom\s+bars?|lower\s+fifth)\b/i;

function cleanText(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(LEGACY_MOTIF_RE, '')
    .replace(/\b(?:in\s+)?(?:loc|char)_\d+\s*:?\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrailingPunct(raw: string): string {
  return raw.replace(/[.!?;,\s]+$/, '').trim();
}

function ensureSentence(raw: string): string {
  const s = cleanText(raw).replace(/[,;:\s-]+$/, '');
  if (!s) return '';
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

function lowerFirst(raw: string): string {
  if (!raw) return '';
  // Preserve acronyms (NASA, AI) and proper nouns if multi-upper
  if (/^[A-Z]{2,}/.test(raw)) return raw;
  if (/^(?:Xi|I)\b/.test(raw)) return raw;
  return raw.charAt(0).toLowerCase() + raw.slice(1);
}

function capitalizeFirst(raw: string): string {
  if (!raw) return '';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Semantic boundary clipper: never truncates below `max`; when over `max`, converges only at
 * complete punctuation boundaries (`. `, `; `, `, `) and strips trailing dangling prepositions/articles
 * so compiled prose never ends in half-clause fragments like `with warm amber.` or `with one eyebrow.`.
 */
function clipClause(raw: string, max: number): string {
  const s = cleanText(raw);
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const minBoundary = Math.floor(max * 0.45);

  let trimmed = '';
  for (const sep of ['. ', '; ', ', ']) {
    const idx = cut.lastIndexOf(sep);
    if (idx >= minBoundary) {
      trimmed = cut.slice(0, idx).trim();
      break;
    }
  }
  if (!trimmed) {
    const lastSpace = cut.lastIndexOf(' ');
    trimmed = lastSpace >= minBoundary ? cut.slice(0, lastSpace).trim() : cut.trim();
  }
  trimmed = trimmed.replace(/[,;:\s-]+$/, '');
  for (let i = 0; i < 4; i += 1) {
    const stripped = trimmed.replace(DANGLING_CLAUSE_TAIL_RE, '').replace(/[,;:\s-]+$/, '');
    if (stripped === trimmed || stripped.length < Math.floor(max * 0.35)) break;
    trimmed = stripped;
  }
  return trimmed;
}

function cleanEnglishText(raw?: string | null): string {
  const cleaned = cleanText(raw);
  if (!cleaned || HAS_CJK_RE.test(cleaned)) return '';
  return cleaned;
}

/** Strips any stray `Xi` / `cosplay` references from middle-frame caller text so middle frames stay 100% pure. */
function sanitizeMiddleStoryText(raw: string): string {
  return raw
    .replace(/\b(?:narrator\s+)?Xi(?:'s)?\b/gi, 'the study desk')
    .replace(/\bcosplay(?:ing|ed)?\b/gi, 'costuming')
    .replace(/\bfrom\s+the\s+study\s+desk\s+study\s+desk\b/gi, 'from the study desk')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeShotEn(shotType?: string): string {
  const raw = cleanText(shotType);
  if (!raw) return 'a medium close-up at eye level with balanced rule-of-thirds composition';
  const asciiRatio = (raw.match(/[A-Za-z]/g)?.length ?? 0) / Math.max(1, raw.length);
  if (asciiRatio >= 0.45 && !HAS_CJK_RE.test(raw)) {
    const cleaned = stripTrailingPunct(clipClause(raw.replace(/_/g, ' '), 100));
    return /^(?:a|an|the)\s/i.test(cleaned) ? cleaned : `a ${lowerFirst(cleaned)}`;
  }
  if (/(?:静物|空镜)/.test(raw)) return 'a quiet still-life establishing shot with cinematic shallow depth of field';
  if (/(?:远景|全景|广角|建场)/.test(raw)) return 'a wide establishing shot with deep architectural perspective';
  if (/(?:特写|微距|局部|手部|眼部|细节)/.test(raw)) return 'an intimate close-up framed with shallow 50mm cinematic depth of field';
  if (/(?:俯拍|俯视|鸟瞰)/.test(raw)) return 'an elevated high-angle shot looking across the layered space';
  if (/(?:仰拍|仰视)/.test(raw)) return 'a subtle low-angle shot emphasizing vertical scale and presence';
  if (/(?:侧颜|侧面|过肩)/.test(raw)) return 'a three-quarter side-angle shot with soft foreground framing';
  return 'a medium close-up at eye level with expressive rule-of-thirds framing';
}

const EMPTY_STILL_LIFE_CJK_RE = /(?:静物|空镜|无人|空工位)/;
const EMPTY_STILL_LIFE_EN_RE = /\b(?:still-life|still life|empty shot|empty desk|empty chair|cleared office desk|vacant|no people|no human|no figures|unoccupied|after the \w+ leaves)\b/i;
const DIEGETIC_PROP_TEXT_RE = /(?:"[A-Za-z0-9][A-Za-z0-9 &:'-]{1,24}"|\b(?:masthead|titled|wordmark|logo|signage|caption\s+bar)\b)/i;

export function isEmptyStillLifeShot(
  input: Pick<VisualDirectorPromptInput, 'presentCharacterIds' | 'shotType' | 'sceneIntentEn' | 'sceneVisualBrief' | 'sceneAction'>,
): boolean {
  if (Array.isArray(input.presentCharacterIds)) {
    return input.presentCharacterIds.length === 0;
  }
  const fields = [input.shotType, input.sceneIntentEn, input.sceneVisualBrief, input.sceneAction];
  return fields.some((f) => typeof f === 'string' && (EMPTY_STILL_LIFE_CJK_RE.test(f) || EMPTY_STILL_LIFE_EN_RE.test(f)));
}

function buildAssetLedgerSummary(
  ledger?: Partial<StoryAssetLedger>,
  presentCharacterIds?: readonly string[],
  locationId?: string,
  isEmptyShot = false,
): {
  characters: string[];
  locationClause: string;
  lightingClause: string;
} {
  const allChars = (ledger?.storyCharacters ?? []).filter((c) => c && cleanEnglishText(c.appearanceEn));
  const explicitEmpty = isEmptyShot || (Array.isArray(presentCharacterIds) && presentCharacterIds.length === 0);
  let selectedChars = explicitEmpty ? [] : allChars;
  if (!explicitEmpty && presentCharacterIds?.length) {
    const idSet = new Set(presentCharacterIds.map((id) => id.trim()).filter(Boolean));
    const matched = allChars.filter((c) => idSet.has(c.id));
    if (matched.length > 0) selectedChars = matched;
  }
  const characters = selectedChars
    .slice(0, 3)
    .map((c) => stripTrailingPunct(sanitizeMiddleStoryText(cleanEnglishText(c.appearanceEn))));

  const allLocs = (ledger?.storyLocations ?? []).filter((l) => l && cleanEnglishText(l.descriptionEn));
  const primaryLoc = (locationId ? allLocs.find((l) => l.id === locationId) : undefined) ?? allLocs[0];
  return {
    characters,
    locationClause: primaryLoc ? stripTrailingPunct(sanitizeMiddleStoryText(cleanEnglishText(primaryLoc.descriptionEn))) : '',
    lightingClause: primaryLoc?.lightingEn ? stripTrailingPunct(sanitizeMiddleStoryText(cleanEnglishText(primaryLoc.lightingEn))) : '',
  };
}

function resolveEnglishWithFallbackWarning(
  enVal: string | undefined,
  legacyVal: string | undefined,
  fieldName: string,
  warnings: string[],
): string {
  const enClean = cleanEnglishText(enVal);
  if (enClean) return enClean;
  const legacyClean = cleanEnglishText(legacyVal);
  if (legacyClean) return legacyClean;
  if (legacyVal && HAS_CJK_RE.test(legacyVal)) {
    warnings.push(`${fieldName}: legacy CJK text was not consumed because pure-English ${fieldName}En was missing`);
  }
  return '';
}

function formatCharacterList(characters: string[]): string {
  if (characters.length === 0) return '';
  if (characters.length === 1) return characters[0]!;
  if (characters.length === 2) return `${characters[0]} alongside ${characters[1]}`;
  return `${characters.slice(0, -1).join('; ')}, and ${characters[characters.length - 1]}`;
}

/**
 * Phase 4.2: Distinguishes same-scene/same-character anchoring from cross-scene/cross-era
 * style-only anchoring for middle story frames (`slot_03..N-1`) referencing `slot_02`.
 */
export function resolveMiddleAnchorBindingMode(
  input: Pick<VisualDirectorPromptInput, 'presentCharacterIds' | 'locationId' | 'anchorCharacterIds' | 'anchorLocationId' | 'anchorBindingMode' | 'shotType' | 'sceneIntentEn' | 'sceneVisualBrief' | 'sceneAction'>,
): 'same_scene_or_char' | 'style_only' {
  if (isEmptyStillLifeShot(input)) return 'style_only';
  if (input.anchorBindingMode) return input.anchorBindingMode;
  const anchorChars = (input.anchorCharacterIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean);
  const anchorLoc = (input.anchorLocationId ?? '').trim().toLowerCase();
  if (anchorChars.length === 0 && !anchorLoc) {
    return 'same_scene_or_char';
  }
  const curLoc = (input.locationId ?? '').trim().toLowerCase();
  if (anchorLoc && curLoc && curLoc === anchorLoc) {
    return 'same_scene_or_char';
  }
  const curChars = (input.presentCharacterIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean);
  if (anchorChars.length > 0 && curChars.some((id) => anchorChars.includes(id))) {
    return 'same_scene_or_char';
  }
  return 'style_only';
}

function assembleFourParagraphProse(
  input: VisualDirectorPromptInput,
  mode: 'normal' | 'enriched' | 'compact' | 'tight',
  warnings: string[],
): {
  prompt: string;
  frameKind: StoryFrameKind;
} {
  const ratio = input.aspectRatio ?? '9:16';
  const frameKind: StoryFrameKind = input.storyFrameKind ?? 'xi_anchor_opening';
  const hasAnchorRef = Boolean(cleanText(input.anchorImagePath));
  const hasHeadDetailsRef = Boolean(input.hasHeadDetailsRef);
  const isMiddleStory = frameKind === 'story_world_illustration';
  const isStoryObserver = frameKind === 'xi_story_observer';
  const isReactionCut = frameKind === 'xi_reaction_cut';
  const isCompact = mode === 'compact' || mode === 'tight';
  const isTight = mode === 'tight';

  const rawWorldTone = cleanEnglishText(input.visualBible?.worldToneEn);
  const hasDirectionATone = /(?:flat\s+matte|graphic\s+anime|hard-edged|ink\s+outlines)/i.test(rawWorldTone);
  const baseWorldTone = stripTrailingPunct(
    rawWorldTone && hasDirectionATone
      ? sanitizeMiddleStoryText(rawWorldTone)
      : DEFAULT_GRAPHIC_POP_WORLD_TONE_EN,
  );
  const worldTone = isTight ? clipClause(baseWorldTone, 115) : isCompact ? clipClause(baseWorldTone, 185) : baseWorldTone;

  const rawPalette = stripTrailingPunct(
    cleanEnglishText(input.visualBible?.paletteEn)
      || DEFAULT_GRAPHIC_POP_PALETTE_EN,
  );
  const palette = isTight ? clipClause(rawPalette, 85) : isCompact ? clipClause(rawPalette, 175) : rawPalette;
  const shot = normalizeShotEn(input.shotType);
  const isEmptyShot = (isMiddleStory || isStoryObserver) && isEmptyStillLifeShot(input);
  const effectivePresentChars = isStoryObserver && !input.presentCharacterIds?.length ? [] : input.presentCharacterIds;
  const ledger = buildAssetLedgerSummary(input.assetLedger, effectivePresentChars, input.locationId, isEmptyShot);
  const hasDiegeticPropText = DIEGETIC_PROP_TEXT_RE.test(
    [input.sceneIntentEn, input.scenePromptEn, input.foregroundPropEn].filter(Boolean).join(' '),
  );
  const negativeStyleClause = hasDiegeticPropText
    ? 'no subtitles, no speech bubbles, no watermarks, no borders; render only the specified short diegetic prop title cleanly'
    : DEFAULT_GRAPHIC_POP_NEGATIVE_STYLE_EN;

  if (isMiddleStory) {
    const rawFgProp = stripTrailingPunct(
      sanitizeMiddleStoryText(
        cleanEnglishText(input.foregroundPropEn)
          || 'crisp graphic foreground desk objects, geometric paper edges, and bold dark foreground silhouettes',
      ),
    );
    const fgProp = isTight ? clipClause(rawFgProp, 135) : isCompact ? clipClause(rawFgProp, 165) : rawFgProp;

    const rawSceneCore =
      cleanEnglishText(input.sceneIntentEn)
      || cleanEnglishText(input.scenePromptEn)
      || cleanEnglishText(input.sceneVisualBrief)
      || cleanEnglishText(input.sceneAction)
      || ledger.locationClause
      || 'a stylized modern urban interior with bold geometric perspective';
    const sceneCore = stripTrailingPunct(
      sanitizeMiddleStoryText(
        isTight ? clipClause(rawSceneCore, 135) : isCompact ? clipClause(rawSceneCore, 165) : rawSceneCore,
      ),
    );

    const contCue = sanitizeMiddleStoryText(
      resolveEnglishWithFallbackWarning(
        input.continuityFromPrevEn,
        input.continuityFromPrev,
        'continuityFromPrev',
        warnings,
      ),
    );

    const rawLightAndAtmos = stripTrailingPunct(
      sanitizeMiddleStoryText(
        cleanEnglishText(input.lightingAndAtmosphereEn)
          || ledger.lightingClause
          || cleanEnglishText(input.continuityLighting)
          || 'high-contrast editorial lighting with razor-sharp geometric cast shadows, cool cyan accents, and a single vermilion-orange accent highlight',
      ),
    );
    const lightAndAtmos = isTight ? clipClause(rawLightAndAtmos, 150) : isCompact ? clipClause(rawLightAndAtmos, 185) : rawLightAndAtmos;

    const charMax = ledger.characters.length > 1
      ? (isTight ? 115 : isCompact ? 175 : 999)
      : (isTight ? 230 : isCompact ? 275 : 999);
    const fittedChars = ledger.characters.map((c) => (charMax < 999 ? clipClause(c, charMax) : c));
    const fittedLocation = ledger.locationClause
      ? (isTight ? clipClause(ledger.locationClause, 115) : isCompact ? clipClause(ledger.locationClause, 150) : ledger.locationClause)
      : '';

    // Paragraph 1: Direction A Flat Matte Graphic Anime Medium + Camera + Foreground
    const p1 = ensureSentence(
      isCompact
        ? `A full-bleed vertical ${ratio} ${worldTone}, framed as ${shot} with ${lowerFirst(fgProp)} anchored in the foreground to the bottom edge`
        : `A full-bleed vertical ${ratio} ${worldTone}, framed as ${shot}. In the immediate foreground, ${lowerFirst(fgProp)} anchor the lower composition cleanly all the way to the very bottom edge`,
    );

    // Paragraph 2: Subject characters + Dramatic action + Spatial environment (ZERO Xi / cosplay)
    const charClause = isEmptyShot
      ? 'The frame is a completely unoccupied still-life environment with zero human figures, silhouettes, or hands'
      : fittedChars.length > 0
        ? `The scene centers on ${formatCharacterList(fittedChars)}, portrayed as the sole ${fittedChars.length > 1 ? 'figures' : 'figure'} in the scene with crisp graphic silhouettes and expressive posture`
        : 'The scene focuses exclusively on the story-world subjects portrayed as the sole figures in the frame with crisp graphic silhouettes and natural posture';
    const locClause = fittedLocation
      ? `Set within ${lowerFirst(fittedLocation)}, the staging unfolds as ${lowerFirst(sceneCore)}`
      : `The dramatic beat unfolds as ${lowerFirst(sceneCore)}`;
    const contSentence = contCue && !isCompact
      ? ` ${ensureSentence(clipClause(contCue, 150))}`
      : '';
    const p2 = `${ensureSentence(charClause)} ${ensureSentence(locClause)}${contSentence}`;

    // Paragraph 3: High-contrast Direction A Lighting + Flat Matte Color Blocking + Ink Outlines
    const p3 = ensureSentence(
      isCompact
        ? `${capitalizeFirst(lightAndAtmos)} carve the scene in ${lowerFirst(palette)}, with strictly flat matte color blocking, razor-sharp geometric hard-edged cast shadows, and crisp bold-and-thin black ink outlines`
        : `${capitalizeFirst(lightAndAtmos)} carve the composition in ${lowerFirst(palette)}, locking strictly flat matte vector-like color blocking, razor-sharp geometric hard-edged cast shadows, and crisp bold-and-thin black ink outlines across characters, clothing folds, and angular architectural planes`,
    );

    // Paragraph 4: Negative Style Constraints + Same-Scene / NPC Reference Anchoring
    const bindingMode = resolveMiddleAnchorBindingMode(input);
    const anchorClause = hasAnchorRef
      ? (bindingMode === 'style_only'
          ? (isEmptyShot
              ? 'Attached references lock ONLY the flat matte graphic anime ink-outline aesthetic and color palette; stage a completely unoccupied still-life environment from a fresh camera angle without copying characters or room layout.'
              : 'Attached references lock the flat matte graphic anime ink-outline aesthetic, character turnaround designs, and color palette; stage a fresh camera angle and environment matching this beat.')
          : 'Attached references lock the exact character turnaround designs, flat matte color blocking, hard-edged shadows, and same-location continuity from prior approved frames, staged from a fresh camera angle matching this beat.')
      : 'This story-world still locks the episode flat matte graphic anime aesthetic, character designs, crisp black ink outlines, and high-contrast color palette for subsequent scenes.';
    const negativeClause = isTight
      ? `Clean frame rules: ${negativeStyleClause}; keep all surfaces solid flat matte with crisp black ink outlines.`
      : `Clean frame rules: ${negativeStyleClause}; render non-featured background papers and screens as clean graphic shapes.`;
    const p4 = `${negativeClause} ${anchorClause}`;

    const paragraphs = [p1, p2, p3, p4];
    if (mode === 'enriched') {
      paragraphs[2] = `${p3} Clean graphic negative space and razor-sharp shadow silhouettes keep every visual beat punchy and readable.`;
    }
    return { prompt: paragraphs.join('\n\n'), frameKind };
  }

  // Xi-present frames in unified Direction A graphic_pop_modern_anime:
  // `xi_anchor_opening` | `xi_anchor_closing` | `xi_story_observer` | `xi_reaction_cut`
  const rawAnchorRoom = stripTrailingPunct(
    cleanEnglishText(input.visualBible?.anchorRoomEn)
      || cleanEnglishText(input.continuityEnvironment)
      || 'a sleek modern late-night studio desk beside a geometric rain-streaked window with slate-teal and vermilion architectural accents',
  );
  const anchorRoom = isTight ? clipClause(rawAnchorRoom, 80) : isCompact ? clipClause(rawAnchorRoom, 125) : rawAnchorRoom;

  const rawAnchorOutfit = stripTrailingPunct(
    cleanEnglishText(input.visualBible?.anchorOutfitEn)
      || cleanEnglishText(input.xiOutfit)
      || cleanEnglishText(input.xiRoleCostume)
      || DEFAULT_XI_DAILY_CASUAL_OUTFIT_EN,
  );
  const anchorOutfit = isTight ? clipClause(rawAnchorOutfit, 95) : isCompact ? clipClause(rawAnchorOutfit, 165) : rawAnchorOutfit;

  const roleProp = stripTrailingPunct(cleanEnglishText(input.rolePropOrOuterwear));
  const resolvedAction = stripTrailingPunct(
    resolveEnglishWithFallbackWarning(
      input.xiActionEn,
      input.xiAction,
      'xiAction',
      warnings,
    ) || (frameKind === 'xi_anchor_closing'
      ? 'resting her chin lightly on one hand with a calm knowing glance toward the viewer'
      : isStoryObserver
        ? 'standing unobtrusively in the foreground corner observing the story scene as an invisible theater commentator'
        : isReactionCut
          ? 'leaning in with a crisp comic-impact deadpan reaction toward the camera'
          : 'leaning forward over the desk toward the viewer with playful curiosity'),
  );
  const resolvedExpr = stripTrailingPunct(
    resolveEnglishWithFallbackWarning(
      input.xiExpressionEn,
      input.xiExpression,
      'xiExpression',
      warnings,
    ) || (frameKind === 'xi_anchor_closing'
      ? 'a gentle knowing smile with bright starry eyes'
      : isReactionCut
        ? 'a sharp witty raised-eyebrow side-glance and amused smirk'
        : 'a curious raised eyebrow and playful intrigued smile'),
  );
  const rawAnchorScene =
    cleanEnglishText(input.sceneIntentEn)
    || cleanEnglishText(input.scenePromptEn)
    || cleanEnglishText(input.sceneVisualBrief)
    || cleanEnglishText(input.sceneAction);
  const anchorScene = stripTrailingPunct(
    isTight ? clipClause(rawAnchorScene, 90) : isCompact ? clipClause(rawAnchorScene, 125) : rawAnchorScene,
  );
  const rawFgProp = stripTrailingPunct(
    cleanEnglishText(input.foregroundPropEn)
      || 'crisp graphic foreground framing elements and sharp geometric shadows extending cleanly to the bottom edge',
  );
  const fgProp = isTight ? clipClause(rawFgProp, 95) : isCompact ? clipClause(rawFgProp, 155) : rawFgProp;

  const rawLightAndAtmos = stripTrailingPunct(
    cleanEnglishText(input.lightingAndAtmosphereEn)
      || cleanEnglishText(input.continuityLighting)
      || 'high-contrast editorial lighting with razor-sharp geometric cast shadows, cool cyan highlights, and a single vermilion-orange accent rim light',
  );
  const lightAndAtmos = isTight ? clipClause(rawLightAndAtmos, 115) : isCompact ? clipClause(rawLightAndAtmos, 180) : rawLightAndAtmos;

  const fittedLocation = ledger.locationClause
    ? (isTight ? clipClause(ledger.locationClause, 105) : isCompact ? clipClause(ledger.locationClause, 140) : ledger.locationClause)
    : anchorRoom;

  // Paragraph 1: Direction A Flat Matte Graphic Anime Medium + Camera + Setting
  const settingClause = isStoryObserver
    ? `inside ${lowerFirst(fittedLocation)}`
    : isReactionCut
      ? 'against a bold minimalist graphic pop-art impact backdrop with sharp geometric shadow planes'
      : `set in ${lowerFirst(anchorRoom)}`;
  const p1 = ensureSentence(
    isCompact
      ? `A full-bleed vertical ${ratio} ${worldTone}, ${settingClause}, framed as ${shot} with ${lowerFirst(fgProp)}`
      : `A full-bleed vertical ${ratio} ${worldTone}, ${settingClause}. Framed as ${shot}, ${lowerFirst(fgProp)} anchor the lower frame cleanly to the bottom border`,
  );

  // Paragraph 2: Xi Blocking, Outfit, Expression & Action (+ NPCs for xi_story_observer)
  const propClause = roleProp ? `, accompanied by ${lowerFirst(roleProp)}` : '';
  const observerNpcClause = isStoryObserver && ledger.characters.length > 0
    ? ` In the story space behind her, ${formatCharacterList(ledger.characters.map((c) => clipClause(c, isTight ? 95 : 130)))} remain completely absorbed in their own scene and never make eye contact with Xi.`
    : isStoryObserver && isEmptyShot
      ? ' The story space behind her is quiet and unoccupied.'
      : isStoryObserver
        ? ' Any background figures remain completely absorbed in their own scene and never make eye contact with Xi.'
        : '';
  const sceneDetail = anchorScene && !anchorScene.toLowerCase().includes('xi')
    ? ` ${ensureSentence(anchorScene)}`
    : anchorScene
      ? ` ${ensureSentence(anchorScene)}`
      : '';
  const xiPositionLead = isStoryObserver
    ? `Xi appears in the foreground corner as an invisible observer wearing ${lowerFirst(anchorOutfit)}${propClause}, ${lowerFirst(resolvedAction)} with ${lowerFirst(resolvedExpr)}`
    : isReactionCut
      ? `Xi fills the reaction close-up wearing ${lowerFirst(anchorOutfit)}${propClause}, ${lowerFirst(resolvedAction)} with ${lowerFirst(resolvedExpr)}`
      : `Xi sits comfortably at her desk wearing ${lowerFirst(anchorOutfit)}${propClause}, ${lowerFirst(resolvedAction)} with ${lowerFirst(resolvedExpr)}`;
  const p2 = `${ensureSentence(xiPositionLead)}${observerNpcClause}${sceneDetail}`;

  // Paragraph 3: Direction A Lighting, Flat Matte Color Blocking & Bold/Thin Black Ink Outlines
  const p3 = ensureSentence(
    isCompact
      ? `${capitalizeFirst(lightAndAtmos)} carve the frame in ${lowerFirst(palette)}, with solid flat matte color blocking, razor-sharp geometric hard shadows, and crisp bold-and-thin black ink outlines`
      : `${capitalizeFirst(lightAndAtmos)} carve the scene in ${lowerFirst(palette)}, keeping solid flat matte vector-like color blocking, razor-sharp geometric hard-edged cast shadows, and crisp bold-and-thin black ink outlines unifying Xi and the environment`,
  );

  // Paragraph 4: Clean Exclusions + Nano Banana 3 Keep-Clause Ref 1 / Ref 2 Binding
  const outfitRefLock = isTight
    ? 'keep exact identity, flat matte hard shadows, and crisp bold-and-thin black ink outlines from Reference 1 (xi_douyin_daily_ref.png) and facial details from Reference 2 (xi_head_details_expressions.png), keeping her off-white zip cropped jacket with vermilion zipper pull, deep charcoal crewneck top, slate-teal pleated mini skirt, deep charcoal mid-calf socks, sneakers, drooping snow-white animal ears, left gold crescent hairpin/thin side braid, right twin ice-blue clips/navy ribbon, and uncropped floating double star halo intact.'
    : 'keep exact identity, flat matte hard-edged shadows, and crisp bold-and-thin black ink outlines from Reference 1 (xi_douyin_daily_ref.png) and facial details from Reference 2 (xi_head_details_expressions.png), keeping her off-white zip-up cropped jacket (with vermilion-orange zipper pull), deep charcoal crewneck top, slate-teal pleated mini skirt, deep charcoal mid-calf socks, sneakers, left gold crescent hairpin with thin side braid, right twin ice-blue clips with navy ribbon, drooping snow-white animal ears, and uncropped floating double star halo intact.';
  const anchorTail = hasAnchorRef
    ? (hasHeadDetailsRef
        ? ' Additional references lock NPC turnarounds and same-location architectural continuity.'
        : ' Reference 2 locks same-location lighting and architectural continuity.')
    : '';
  const p4 = `Strict style lock: ${negativeStyleClause}. Reference binding: ${outfitRefLock}${anchorTail}`;

  return { prompt: [p1, p2, p3, p4].join('\n\n'), frameKind };
}

/**
 * Built-in Prompt QA Gate (v5.0 Direction A): verifies 9:16 full-bleed framing, Direction A flat matte
 * graphic anime style keywords, lighting & hard-shadow cues, zero CJK, zero colon-label prefixes,
 * zero forbidden layout wording, pure middle-frame Xi exclusion (story_world_illustration only),
 * Xi halo + Reference 1 binding on Xi-present frames (anchor/observer/reaction), length bounds (500–1800),
 * and full-stop ending.
 */
export function validateCompiledStoryPrompt(prompt: string, frameKind: StoryFrameKind): PromptQaGateResult {
  const rawTrimmed = prompt.trim();
  const text = cleanText(prompt);
  const missingDimensions: string[] = [];
  const issues: string[] = [];

  if (!/(?:9:16|full-bleed)/i.test(text)) {
    missingDimensions.push('full_bleed_9_16');
  }
  if (frameKind === 'story_world_illustration') {
    if (!/(?:flat\s+matte|graphic\s+anime|hard-edged|ink\s+outlines)/i.test(text)) {
      missingDimensions.push('graphic_pop_flat_matte_medium');
    }
  } else if (!/(?:flat\s+matte|graphic\s+anime|hard-edged|ink\s+outlines)/i.test(text) || !/anime/i.test(text)) {
    missingDimensions.push('xi_graphic_pop_anime_medium');
  }

  if (!/(?:light|lighting|lamp|twilight|volumetric|ambient|glow|shadow)/i.test(text)) {
    missingDimensions.push('lighting_and_atmosphere');
  }
  if (!/(?:flat\s+matte|color\s+blocking|hard-edged|ink\s+outlines|shadow|folds|texture)/i.test(text)) {
    missingDimensions.push('surface_and_texture');
  }

  if (frameKind === 'story_world_illustration') {
    if (/\bXi\b/i.test(text) || /\bcosplay\b/i.test(text)) {
      issues.push('middle story_world_illustration prompt must not contain Xi or cosplay');
    }
  } else if (!/(?:Reference|Ref)\s*1/i.test(text) || !/halo/i.test(text)) {
    missingDimensions.push('xi_reference_binding');
  }

  if (COLON_LABEL_RE.test(rawTrimmed)) {
    issues.push('compiled prose prompt must not contain colon-label form prefixes');
  }
  if (FORBIDDEN_LAYOUT_RE.test(text)) {
    issues.push('compiled prompt must not contain forbidden layout terms (bottom bars / lower fifth)');
  }
  if (HAS_CJK_RE.test(text)) {
    issues.push('compiled English prompt must not contain CJK characters');
  }
  if (!rawTrimmed.endsWith('.')) {
    issues.push('compiled prompt must end with a complete sentence period');
  }

  if (rawTrimmed.length < MIN_PROMPT_CHARS) {
    issues.push(`prompt length ${rawTrimmed.length} is below ${MIN_PROMPT_CHARS} chars`);
  } else if (rawTrimmed.length > MAX_PROMPT_CHARS) {
    issues.push(`prompt length ${rawTrimmed.length} exceeds ${MAX_PROMPT_CHARS} chars`);
  }

  return {
    passed: missingDimensions.length === 0 && issues.length === 0,
    length: rawTrimmed.length,
    missingDimensions,
    issues,
  };
}

/**
 * Compiles a 4-paragraph Nano Banana 3 (High thinking level) English natural-prose prompt for Douyin `story_scene` frames,
 * running the built-in Prompt QA Gate and retrying once with compact/enriched tuning if needed.
 */
export function compileStoryVisualPrompt(input: VisualDirectorPromptInput): VisualDirectorCompileResult {
  const warnings: string[] = [];
  const first = assembleFourParagraphProse(input, 'normal', warnings);
  let prompt = first.prompt;
  const frameKind = first.frameKind;
  let qaGate = validateCompiledStoryPrompt(prompt, frameKind);
  let repaired = false;

  if (!qaGate.passed) {
    repaired = true;
    const retryWarnings: string[] = [];
    if (prompt.length > MAX_PROMPT_CHARS) {
      const compact = assembleFourParagraphProse(input, 'compact', retryWarnings);
      prompt = compact.prompt;
      qaGate = validateCompiledStoryPrompt(prompt, frameKind);
      if (!qaGate.passed && prompt.length > MAX_PROMPT_CHARS) {
        const tight = assembleFourParagraphProse(input, 'tight', retryWarnings);
        prompt = tight.prompt;
        qaGate = validateCompiledStoryPrompt(prompt, frameKind);
      }
    } else if (prompt.length < MIN_PROMPT_CHARS) {
      const enriched = assembleFourParagraphProse(input, 'enriched', retryWarnings);
      prompt = enriched.prompt;
      qaGate = validateCompiledStoryPrompt(prompt, frameKind);
    }
  }

  return {
    prompt,
    frameKind,
    repaired,
    qaGate,
    warnings: [...new Set(warnings)],
  };
}
