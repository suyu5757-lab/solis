/**
 * Config readers for `worlds.streamvoice` voice settings.
 */
import type { StreamVoiceConfigSection } from './config.ts';
import type { SpeechStyle } from './speaker.ts';
import { normalizeVoiceId, voiceLabel } from './voices.ts';

export function styleOf(cfg: StreamVoiceConfigSection): SpeechStyle {
  return {
    voice: normalizeVoiceId(cfg.voice),
    rate: typeof cfg.rate === 'string' && cfg.rate.trim() ? cfg.rate.trim() : '+8%',
  };
}

export function readSayOf(cfg: StreamVoiceConfigSection): boolean {
  return cfg.readSay !== false;
}

export function readAskOf(cfg: StreamVoiceConfigSection): boolean {
  return cfg.readAsk !== false;
}

export function verboseOf(cfg: StreamVoiceConfigSection): boolean {
  return cfg.verbose === true;
}

export function allowSelfTuningOf(cfg: StreamVoiceConfigSection): boolean {
  return cfg.allowSelfTuning !== false;
}

export function describeStyle(style: SpeechStyle): string {
  return `${voiceLabel(style.voice)} · ${style.rate}`;
}
