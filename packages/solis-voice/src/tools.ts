/**
 * Model-facing speech tools (`speech_status`, `speech_tune`, `speech_silence`).
 */
import type { ToolDef, ToolOutcome } from 'cortico/core/types.ts';
import { VOICE_OPTIONS, type VoiceOption } from './voices.ts';

export interface SpeechPatch {
  voice?: string;
  rate?: string | number;
  readSay?: boolean;
  readAsk?: boolean;
  chunkMinChars?: number;
  chunkMaxChars?: number;
  gapMs?: number;
  verbose?: boolean;
  enabled?: boolean;
}

export function nameOf(opt: VoiceOption): string {
  return opt.label;
}

export function resolveVoice(query: string): VoiceOption | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return VOICE_OPTIONS.find((v) => v.id.toLowerCase() === q || v.label.toLowerCase().includes(q));
}

export function voiceListBrief(): string {
  return VOICE_OPTIONS.map((v) => `${v.label}(${v.id})`).join('、');
}

export function prosodyValue(unit: 'percent', raw: string | number): string {
  const suffix = unit === 'percent' ? '%' : '%';
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw).replace(/[^0-9+-]/g, ''), 10);
  if (!Number.isFinite(num)) return `+0${suffix}`;
  const clamped = Math.max(-50, Math.min(100, Math.round(num)));
  return `${clamped >= 0 ? '+' : ''}${clamped}${suffix}`;
}

export function speechToolDefs(handlers: {
  status: () => string;
  tune: (patch: SpeechPatch) => string | ToolOutcome;
  silence: () => string;
  allowTuning: () => boolean;
}): ToolDef[] {
  const tools: ToolDef[] = [
    {
      name: 'speech_status',
      description: '查看当前流式语音播报的嗓音、语速、开关与队列状态。',
      tags: ['read'],
      parameters: { type: 'object', properties: {} },
      handler: async () => handlers.status(),
    },
    {
      name: 'speech_silence',
      description: '立刻停止当前正在念的语音并清空队列。',
      tags: ['act'],
      parameters: { type: 'object', properties: {} },
      handler: async () => handlers.silence(),
    },
  ];
  if (handlers.allowTuning()) {
    tools.push({
      name: 'speech_tune',
      description: '调整流式语音播报的音色、语速或开关，下一句生效。',
      tags: ['act'],
      parameters: {
        type: 'object',
        properties: {
          voice: { type: 'string' },
          rate: { type: 'string' },
          readSay: { type: 'boolean' },
          readAsk: { type: 'boolean' },
          enabled: { type: 'boolean' },
        },
      },
      handler: async (args) => handlers.tune(args as SpeechPatch),
    });
  }
  return tools;
}
