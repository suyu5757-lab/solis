/**
 * Solis Built-in Local Streaming Voice World (`solis-voice`, World ID `streamvoice`).
 * Consolidates speech sanitizer gate, streaming TTS guard, chunk rewriter, E12 MLX speaker
 * (Qwen3-TTS 9882), and StreamVoiceWorld into a single workspace package.
 */
import type { WorldDefinition } from 'cortico/world.ts';
import {
  STREAMVOICE_DEFAULTS,
  STREAMVOICE_ID,
  type StreamVoiceConfigSection,
} from './config.ts';
import { StreamVoiceWorld, type StreamVoiceWorldOptions } from './world.ts';
import { VOICE_OPTIONS_KIND, voiceOptionRows } from './voices.ts';

export * from './config.ts';
export * from './world.ts';
export {
  MarkerFilter,
  extractSpeakable,
  speakable,
  type SpeakableExtraction,
  type SkippedSpan,
  type SkippedSpanKind,
} from './clean.ts';
export { SentenceChunker, type ChunkSpan } from './chunker.ts';
export * from './speech-sanitizer.ts';
export {
  GuardedSentenceChunker,
  StreamSpokenBudget,
  TurnSpokenBudget,
  consumeTurnBudgetWithAskGuarantee,
  createReminderCooldownState,
  type ReminderCooldownState,
} from './streaming-tts-guard.ts';
export {
  DEFAULT_MLX_TTS_URL,
  Speaker,
  speedOf,
  type AuditionResult,
  type SkippedSpanTrace,
  type SpeakerHealth,
  type SpeakerOptions,
  type SpeakerStats,
  type SpeechStyle,
  type WorkerClockCurrent,
  type WorkerClockSnapshot,
} from './speaker.ts';
export * from './voice-emotion.ts';
export {
  DEFAULT_VOICE,
  RATE_OPTIONS,
  VOICE_OPTIONS,
  VOICE_OPTIONS_KIND,
  normalizeVoiceId,
  voiceLabel,
  voiceOptionRows,
  type VoiceOption,
} from './voices.ts';

export const streamVoiceDefinition: WorldDefinition<StreamVoiceConfigSection> = {
  id: STREAMVOICE_ID,
  label: 'Solis Voice',
  defaults: () => structuredClone(STREAMVOICE_DEFAULTS),
  configOptions: (kind) => (kind === VOICE_OPTIONS_KIND ? voiceOptionRows() : []),
  create: (ctx) => {
    const cfg = (ctx.cfg ?? structuredClone(STREAMVOICE_DEFAULTS)) as StreamVoiceConfigSection;
    const opts: StreamVoiceWorldOptions = {
      cfg,
      botDir: ctx.botDir,
      persist: (patch) => {
        Object.assign(cfg, patch);
        ctx.persist(patch);
      },
    };
    return new StreamVoiceWorld(opts);
  },
};

export default streamVoiceDefinition;
