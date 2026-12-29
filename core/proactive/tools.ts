/**
 * Model-visible tools for Coopanion's Proactive Focus & Desktop Companion World.
 */
import type { ToolDef } from 'cortico/core/types.ts';

export type ProactiveToolDecl = Omit<ToolDef, 'handler'>;

export const PROACTIVE_TOOL_DECLS: readonly ProactiveToolDecl[] = [
  {
    name: 'proactive_status',
    tags: ['read'],
    description:
      'Read current proactive heartbeat settings (random min/max minutes, quiet hours), ' +
      'privacy-filtered frontmost macOS app & continuous focus duration, currently playing Apple Music/Spotify track, ' +
      'and active Pomodoro timer status.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'focus_pomodoro',
    tags: ['act'],
    description:
      'Start, check, or stop a local focus Pomodoro timer. When the timer finishes, Coopanion wakes automatically ' +
      'so you can remind the user to take a break.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'status', 'stop'],
          description: 'Pomodoro timer action.',
        },
        minutes: {
          type: 'number',
          description: 'Focus duration in minutes (1-180, default 25). Used when action is "start".',
        },
        label: {
          type: 'string',
          description: 'Short label for this focus session (e.g., "写代码", "复习", "画图"). Used when action is "start".',
        },
      },
      required: ['action'],
    },
  },
];
