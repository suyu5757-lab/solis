/**
 * Model-visible tool declarations for the bundled Anime Studio (local ComfyUI MCP) World.
 * Only async job-queue, cancel, and fast query tools are exposed so long Apple M2 renders never time out.
 */
import type { ToolDef } from 'cortico/core/types.ts';

export type AnimeStudioToolDecl = Omit<ToolDef, 'handler'>;

export const ANIME_STUDIO_TOOL_DECLS: readonly AnimeStudioToolDecl[] = [
  {
    name: 'anime_studio_assets',
    tags: ['read'],
    description:
      'Query local ComfyUI Anime Studio V6.0 status (online/version/device), the 4 V6.0 pure Anima 16ch presets ' +
      '(GRAPHIC_EDITORIAL, OPTICAL_ETHEREAL, MANGA_COLLAGE, REALISM_FLASH_25D), 6 legacy v5.3 presets ' +
      '(INK_WATERCOLOR, EDITORIAL_HIGHKEY, ILLUSTRATION_MASTER, ANIME_CINEMATIC, CLEAN_ANIME, CINEMATIC_ILLUSTRATION), ' +
      'resolutions, characters, sampler defaults, and supported async actions. Call before submitting jobs.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'anime_studio_submit',
    tags: ['act'],
    description:
      'Submit an asynchronous local ComfyUI Anime Studio render job (<1s return with job_id) to avoid tool timeouts. ' +
      'Read workspace/skills/anime-studio-sop.md first for V6.0 Rule 0 subtraction, editorial director prose, and action routing. ' +
      'Only run ONE job at a time on M2 16GB (wait for running jobs to finish or call anime_studio_cancel first). ' +
      'Preferred V6.0 action: generate_anima_v6. Other actions: extract_hair_mask, generate_character_hero, ' +
      'generate_character_scene, generate_drafts, generate_fast_dual_engine, generate_dual_engine_draft, ' +
      'refine_image, upscale_4k_optional, apply_poster_overlay.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'generate_anima_v6',
            'extract_hair_mask',
            'generate_character_hero',
            'generate_character_scene',
            'generate_drafts',
            'generate_fast_dual_engine',
            'generate_dual_engine_draft',
            'refine_image',
            'upscale_4k_optional',
            'apply_poster_overlay',
          ],
          description: 'Async Anime Studio pipeline action to run on local ComfyUI.',
        },
        params: {
          type: 'object',
          description:
            'Action parameter object matching Anime Studio V6.0 MCP spec (e.g., natural_prompt, style, width, height, ' +
            'poster_title, poster_template, poster_sub_text, poster_signature, scene_spec, draft_path, image_path).',
        },
      },
      required: ['action', 'params'],
    },
  },
  {
    name: 'anime_studio_job',
    tags: ['read'],
    description:
      'Check status (running/completed/failed/cancelled), elapsed_s, error, and output image file paths for a previously submitted Anime Studio job_id.',
    parameters: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The job_id returned by anime_studio_submit.',
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'anime_studio_jobs',
    tags: ['read'],
    description: 'List recent local ComfyUI Anime Studio async jobs with status, action, elapsed_s, and started_at.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum number of recent jobs to return (1-30, default 10).',
        },
      },
    },
  },
  {
    name: 'anime_studio_cancel',
    tags: ['act'],
    description:
      'Immediately cancel a running local ComfyUI Anime Studio job (or all running jobs if job_id is omitted), ' +
      'interrupting active ComfyUI sampling and optionally clearing the pending queue to protect M2 16GB memory.',
    parameters: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Optional specific job_id to cancel. Omit to cancel all currently running jobs.',
        },
        clear_queue: {
          type: 'boolean',
          description: 'Whether to also clear pending ComfyUI queue items (default true).',
        },
      },
    },
  },
];
