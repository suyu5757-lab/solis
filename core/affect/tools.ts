/**
 * Compact 2-tool surface for Xi's native affect engine (`affect_state` + `affect_update`).
 * Kept strictly at 2 tools to stay well within the casual-chat <= 22 tool budget.
 */
import type { ToolSchema, ToolTag } from 'cortico/core/types.ts';
import { EMOTION_KINDS, EMOTION_TARGETS, EXPRESSION_KINDS, NEED_KINDS } from './types.ts';

export type AffectToolDecl = ToolSchema & { tags: readonly ToolTag[] };

export const AFFECT_TOOL_DECLS: readonly AffectToolDecl[] = [
  {
    name: 'affect_state',
    description:
      'Inspect Xi\'s current felt inner state: qualitative mood baseline, lingering emotions, and unresolved knots (no raw numeric scores).',
    parameters: {
      type: 'object',
      properties: {
        includeResolved: {
          type: 'boolean',
          description: 'When true, include recently resolved knots for context.',
        },
      },
      additionalProperties: false,
    },
    tags: ['read'],
  },
  {
    name: 'affect_update',
    description:
      'Record a genuine emotional shift (action="feel") or update an unresolved knot after a repair attempt (action="repair"). '
      + 'Repair never forces forgiveness: accepted can be "full", "partial", or "rejected".',
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['feel', 'repair'],
          description: '"feel" records a new emotion wave (and optional unresolved knot); "repair" records a repair attempt on an open knot.',
        },
        kind: {
          type: 'string',
          enum: [...EMOTION_KINDS],
          description: 'Emotion kind when action="feel".',
        },
        intensity: {
          type: 'number',
          minimum: 0.1,
          maximum: 1,
          description: 'Felt strength from 0.1 (faint) to 1.0 (overwhelming) when action="feel".',
        },
        reason: {
          type: 'string',
          description: 'Concrete reason in Xi\'s own words when action="feel".',
        },
        target: {
          type: 'string',
          enum: [...EMOTION_TARGETS],
          description: 'Who or what the feeling is directed at (default: "him").',
        },
        need: {
          type: 'string',
          enum: [...NEED_KINDS],
          description: 'Underlying relational or personal need touched by this moment.',
        },
        expression: {
          type: 'string',
          enum: [...EXPRESSION_KINDS],
          description: 'How Xi chooses to carry it: "private", "hint", or "express".',
        },
        unresolved: {
          type: 'boolean',
          description: 'When true, also record this as a multi-day unresolved knot.',
        },
        issueId: {
          type: 'string',
          description: 'Target unresolved knot id or reason snippet when action="repair" (defaults to strongest open knot).',
        },
        whatHappened: {
          type: 'string',
          description: 'What he did or said to try to repair it when action="repair".',
        },
        accepted: {
          type: 'string',
          enum: ['full', 'partial', 'rejected'],
          description: 'Whether Xi accepts the repair ("full"), softens slightly ("partial"), or still does not buy it ("rejected").',
        },
        relief: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'Optional relief amount (0..1) when action="repair".',
        },
      },
      additionalProperties: false,
    },
    tags: ['act'],
  },
];
