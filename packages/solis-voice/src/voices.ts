/**
 * Voice catalog and prosody presets for Solis Local MLX Streaming Voice (Qwen3-TTS 9882).
 */
export interface VoiceOption {
  id: string;
  label: string;
  locale: string;
}

export const VOICE_OPTIONS_KIND = 'streamvoice.voices';
export const DEFAULT_VOICE = 'n1t2';

export const VOICE_OPTIONS: readonly VoiceOption[] = [
  { id: 'n1t2', label: '曦 · E12 MLX', locale: 'zh-CN' },
];

function percentSteps(from: number, to: number, step: number): string[] {
  const out: string[] = [];
  for (let n = from; n <= to; n += step) out.push(`${n >= 0 ? '+' : ''}${n}%`);
  return out;
}

export const RATE_OPTIONS = [...percentSteps(-50, 50, 5), '+8%'] as const;

const LEGACY_VOICE_PREFIX = 'xi-gpt';
const VALID_VOICE_IDS = new Set(VOICE_OPTIONS.map((v) => v.id));

/** Normalize legacy/unknown voice IDs to the canonical E12 MLX speaker (`n1t2`). */
export function normalizeVoiceId(id: unknown): string {
  if (typeof id !== 'string') return DEFAULT_VOICE;
  const trimmed = id.trim();
  if (!trimmed) return DEFAULT_VOICE;
  if (trimmed.toLowerCase().startsWith(LEGACY_VOICE_PREFIX)) return DEFAULT_VOICE;
  if (!VALID_VOICE_IDS.has(trimmed)) return DEFAULT_VOICE;
  return trimmed;
}

export function voiceLabel(id: string): string {
  const normalized = normalizeVoiceId(id);
  return VOICE_OPTIONS.find((v) => v.id === normalized)?.label.split(' · ')[0] ?? normalized;
}

export function voiceOptionRows(): Array<{ value: string; label: string }> {
  return VOICE_OPTIONS.map((v) => ({ value: v.id, label: v.label }));
}
