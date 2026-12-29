/**
 * Immutable per-frame prompt recipe store shared between `creator_prompt` and `browser_flow_generate`.
 * Persists exact generated prompts and reference-image paths under `<workspaceDir>/creator-ops/.prompt-recipes/`
 * so web image tools execute the exact routed recipe without LLM truncation or dropped owner/outfit references.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type PromptRecipeStepName = 'single' | 'stepA' | 'stepB';

export interface PromptRecipeStep {
  step: PromptRecipeStepName;
  prompt: string;
  referenceImages: string[];
  aspectRatio: string;
  mode: 't2i' | 'i2i';
}

export interface PromptRecipeQaContext {
  castMode?: string;
  xiForm?: 'normal' | 'chibi' | 'auto';
  xiScale?: string;
  framing?: string;
  expectedIntent?: string;
  expectedXiOutfit?: string;
  productSlugs?: string[];
  productAnchors?: string[];
  roleplay?: string;
}

export interface PromptRecipe {
  promptRefId: string;
  track?: string;
  taskId?: string;
  slotKey?: string;
  castMode: string;
  /** v4/v5 story frame role (`xi_anchor_opening` | `xi_anchor_closing` | `story_world_illustration` | `xi_story_observer` | `xi_reaction_cut`). */
  storyFrameKind?: 'xi_anchor_opening' | 'xi_anchor_closing' | 'story_world_illustration' | 'xi_story_observer' | 'xi_reaction_cut';
  effectiveMode: string;
  aspectRatio: string;
  promptDigest: string;
  /** Full set of local reference assets needed across this task so Flow pre-uploads all of them once at task start. */
  taskAssetPool?: string[];
  /** Deduplicated reference images recorded for automatic QA fidelity comparison. */
  qaReferences?: string[];
  /** Slot-level QA context persisted at prompt build time for automatic batch/single QA pairing. */
  qaContext?: PromptRecipeQaContext;
  steps: Partial<Record<PromptRecipeStepName, PromptRecipeStep>>;
  createdAt: string;
}

const SAFE_RECIPE_ID_RE = /^pr_[a-f0-9]{12,32}$/;

export function promptRecipesDir(workspaceDir: string): string {
  return join(workspaceDir, 'creator-ops', '.prompt-recipes');
}

export function savePromptRecipe(
  workspaceDir: string,
  recipeInput: Omit<PromptRecipe, 'promptRefId' | 'createdAt'>,
): PromptRecipe {
  const hash = createHash('sha256')
    .update(JSON.stringify({
      track: recipeInput.track ?? '',
      taskId: recipeInput.taskId ?? '',
      slotKey: recipeInput.slotKey ?? '',
      castMode: recipeInput.castMode,
      effectiveMode: recipeInput.effectiveMode,
      promptDigest: recipeInput.promptDigest,
      steps: recipeInput.steps,
    }))
    .digest('hex')
    .slice(0, 16);
  const promptRefId = `pr_${hash}`;
  const recipe: PromptRecipe = {
    ...recipeInput,
    promptRefId,
    createdAt: new Date().toISOString(),
  };
  const dir = promptRecipesDir(workspaceDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${promptRefId}.json`), JSON.stringify(recipe, null, 2) + '\n', 'utf8');
  return recipe;
}

export function loadPromptRecipe(workspaceDir: string, promptRefId: string): PromptRecipe | null {
  const id = String(promptRefId ?? '').trim();
  if (!SAFE_RECIPE_ID_RE.test(id) || !workspaceDir) return null;
  const filePath = join(promptRecipesDir(workspaceDir), `${id}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as PromptRecipe;
    if (!parsed || parsed.promptRefId !== id || !parsed.steps || typeof parsed.steps !== 'object') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function resolveRecipeStep(
  recipe: PromptRecipe,
  requestedStep?: string,
  baseImagePath?: string,
): { ok: true; step: PromptRecipeStep } | { ok: false; error: string } {
  const normalized = typeof requestedStep === 'string' ? requestedStep.trim() : '';
  const stepName: PromptRecipeStepName =
    normalized === 'stepA' || normalized === 'stepB' || normalized === 'single'
      ? normalized
      : (recipe.steps.single ? 'single' : recipe.steps.stepA ? 'stepA' : 'stepB');
  const chosen = recipe.steps[stepName];
  if (!chosen || !chosen.prompt) {
    return {
      ok: false,
      error: `promptRefId ${recipe.promptRefId} does not contain step "${stepName}" (available: ${Object.keys(recipe.steps).join(', ') || 'none'})`,
    };
  }
  const base = typeof baseImagePath === 'string' ? baseImagePath.trim() : '';
  if (stepName === 'stepB' && !base) {
    return {
      ok: false,
      error: `recipeStep="stepB" for ${recipe.promptRefId} requires baseImagePath (the saved photorealistic image from stepA)`,
    };
  }
  const refs = stepName === 'stepB' && base
    ? [base, ...chosen.referenceImages.filter((p) => p !== base)].slice(0, 10)
    : chosen.referenceImages.slice(0, 10);
  return {
    ok: true,
    step: {
      ...chosen,
      referenceImages: refs,
      mode: refs.length > 0 ? 'i2i' : chosen.mode,
    },
  };
}
