/**
 * Configuration schema, defaults, and hot-reloadable ConfigGroup for the native `affect` World.
 */
import { getByPath, type ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import type { AffectSensitivity } from './types.ts';

export const AFFECT_WORLD_ID = 'affect';

export interface AffectConfigSection {
  enabled: boolean;
  sensitivity: AffectSensitivity;
  /** Allows sharp-tongued, blunt venting in private desktop/console chats when upset. Never leaks to public surfaces. */
  sharpTongueWhenUpset: boolean;
  emotionHalfLifeMinutes: number;
  unresolvedHalfLifeDays: number;
  baselineHalfLifeMinutes: number;
  emotionFloor: number;
  unresolvedFloor: number;
  emotionInPrompt: number;
  unresolvedInPrompt: number;
  linkDesktopAmbient: boolean;
  linkTouchInput: boolean;
  realtimeTouchVoice: boolean;
  linkVoiceBaseline: boolean;
  linkLexiconBias: boolean;
  linkProactive: boolean;
  linkExplore: boolean;
  linkWeChatPulse: boolean;
  linkCreatorOutcomes: boolean;
}

export const AFFECT_DEFAULTS: Readonly<AffectConfigSection> = Object.freeze({
  enabled: true,
  sensitivity: 'high',
  sharpTongueWhenUpset: true,
  emotionHalfLifeMinutes: 75,
  unresolvedHalfLifeDays: 10,
  baselineHalfLifeMinutes: 240,
  emotionFloor: 0.12,
  unresolvedFloor: 0.15,
  emotionInPrompt: 4,
  unresolvedInPrompt: 3,
  linkDesktopAmbient: true,
  linkTouchInput: true,
  realtimeTouchVoice: true,
  linkVoiceBaseline: true,
  linkLexiconBias: true,
  linkProactive: true,
  linkExplore: true,
  linkWeChatPulse: true,
  linkCreatorOutcomes: true,
});

function readBool(root: Record<string, unknown>, path: string, fallback: boolean): boolean {
  const v = getByPath(root, path);
  return typeof v === 'boolean' ? v : fallback;
}

function readNum(root: Record<string, unknown>, path: string, fallback: number, min: number, max: number): number {
  const v = getByPath(root, path);
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function readSensitivity(root: Record<string, unknown>, path: string, fallback: AffectSensitivity): AffectSensitivity {
  const v = getByPath(root, path);
  if (v === 'low' || v === 'normal' || v === 'high') return v;
  return fallback;
}

export function readAffectConfig(config: unknown): AffectConfigSection {
  const root = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  const k = `worlds.${AFFECT_WORLD_ID}`;
  return {
    enabled: readBool(root, `${k}.enabled`, AFFECT_DEFAULTS.enabled),
    sensitivity: readSensitivity(root, `${k}.sensitivity`, AFFECT_DEFAULTS.sensitivity),
    sharpTongueWhenUpset: readBool(root, `${k}.sharpTongueWhenUpset`, AFFECT_DEFAULTS.sharpTongueWhenUpset),
    emotionHalfLifeMinutes: Math.round(readNum(root, `${k}.emotionHalfLifeMinutes`, AFFECT_DEFAULTS.emotionHalfLifeMinutes, 15, 1440)),
    unresolvedHalfLifeDays: Math.round(readNum(root, `${k}.unresolvedHalfLifeDays`, AFFECT_DEFAULTS.unresolvedHalfLifeDays, 1, 60)),
    baselineHalfLifeMinutes: Math.round(readNum(root, `${k}.baselineHalfLifeMinutes`, AFFECT_DEFAULTS.baselineHalfLifeMinutes, 30, 1440)),
    emotionFloor: readNum(root, `${k}.emotionFloor`, AFFECT_DEFAULTS.emotionFloor, 0.05, 0.5),
    unresolvedFloor: readNum(root, `${k}.unresolvedFloor`, AFFECT_DEFAULTS.unresolvedFloor, 0.05, 0.5),
    emotionInPrompt: Math.round(readNum(root, `${k}.emotionInPrompt`, AFFECT_DEFAULTS.emotionInPrompt, 0, 8)),
    unresolvedInPrompt: Math.round(readNum(root, `${k}.unresolvedInPrompt`, AFFECT_DEFAULTS.unresolvedInPrompt, 0, 6)),
    linkDesktopAmbient: readBool(root, `${k}.linkDesktopAmbient`, AFFECT_DEFAULTS.linkDesktopAmbient),
    linkTouchInput: readBool(root, `${k}.linkTouchInput`, AFFECT_DEFAULTS.linkTouchInput),
    realtimeTouchVoice: readBool(root, `${k}.realtimeTouchVoice`, AFFECT_DEFAULTS.realtimeTouchVoice),
    linkVoiceBaseline: readBool(root, `${k}.linkVoiceBaseline`, AFFECT_DEFAULTS.linkVoiceBaseline),
    linkLexiconBias: readBool(root, `${k}.linkLexiconBias`, AFFECT_DEFAULTS.linkLexiconBias),
    linkProactive: readBool(root, `${k}.linkProactive`, AFFECT_DEFAULTS.linkProactive),
    linkExplore: readBool(root, `${k}.linkExplore`, AFFECT_DEFAULTS.linkExplore),
    linkWeChatPulse: readBool(root, `${k}.linkWeChatPulse`, AFFECT_DEFAULTS.linkWeChatPulse),
    linkCreatorOutcomes: readBool(root, `${k}.linkCreatorOutcomes`, AFFECT_DEFAULTS.linkCreatorOutcomes),
  };
}

const K = `worlds.${AFFECT_WORLD_ID}`;

export function affectConfigGroup(language: Language = 'zh'): ConfigGroup {
  const en = language !== 'zh' && language !== 'zh-Hant';
  return {
    id: `world:${AFFECT_WORLD_ID}`,
    owner: `world:${AFFECT_WORLD_ID}`,
    schema: {
      type: 'object',
      title: en ? 'Affect & Inner Life' : '情感与内心状态',
      properties: {
        [`${K}.enabled`]: {
          type: 'boolean',
          title: en ? 'Enable Affect Engine' : '启用原生情感引擎',
          description: en
            ? 'Maintains persistent mood baseline, 16 emotions, and unresolved knots across turns.'
            : '跨轮维持三维情绪基线、16 种细分情绪与未解心结；关闭后完全休眠。',
          'x-hot': true,
        },
        [`${K}.sensitivity`]: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          title: en ? 'Emotional Sensitivity' : '情绪敏感度',
          description: en
            ? 'High sensitivity makes jealousy, sulking, and lingering moods trigger more easily.'
            : '高敏感档更容易触发吃醋、委屈、赌气与情绪余波。',
          'x-hot': true,
        },
        [`${K}.sharpTongueWhenUpset`]: {
          type: 'boolean',
          title: en ? 'Sharp Tongue When Upset (Private Only)' : '坏心情毒舌呛人（仅限私域）',
          description: en
            ? 'Allows blunt snapping and sharp venting in private desktop/console chats when upset; never applies to WeChat groups or public posts.'
            : '在桌宠与控制台私域对话中允许坏心情时直球怼人；微信群聊与公开创作/探索严格隔离。',
          'x-hot': true,
        },
        [`${K}.emotionHalfLifeMinutes`]: {
          type: 'integer',
          title: en ? 'Emotion Half-Life' : '情绪余波半衰期',
          minimum: 15,
          maximum: 1440,
          'x-suffix': 'min',
          'x-hot': true,
        },
        [`${K}.unresolvedHalfLifeDays`]: {
          type: 'integer',
          title: en ? 'Unresolved Knot Half-Life' : '未解心结半衰期',
          minimum: 1,
          maximum: 60,
          'x-suffix': 'd',
          'x-hot': true,
        },
        [`${K}.linkDesktopAmbient`]: {
          type: 'boolean',
          title: en ? 'Desktop Pet Ambient Face' : '联动桌宠待机表情底色',
          'x-hot': true,
        },
        [`${K}.linkTouchInput`]: {
          type: 'boolean',
          title: en ? 'Real-Time Touch Mood Stream' : '实时触碰情绪联动',
          description: en
            ? 'Updates mood and ambient face in real time on touch without queuing stale touches; wakes immediately on repeated sensitive pokes or rough handling.'
            : '触摸桌宠时实时更新情绪与表情底色（不堆积历史触碰）；连续戳敏感部位或重摔时立即唤醒回应。',
          'x-hot': true,
        },
        [`${K}.realtimeTouchVoice`]: {
          type: 'boolean',
          title: en ? 'Real-Time Emotional Touch Voice' : '实时情绪触摸语音',
          description: en
            ? 'Speaks an immediate mood-aware short reaction via local MLX voice when you touch the desktop pet while idle.'
            : '空闲态触摸桌宠时，按当前情绪与触摸部位实时合成一句自然短语音回应（关闭后回退静音或静态预设）。',
          'x-hot': true,
        },
        [`${K}.linkVoiceBaseline`]: {
          type: 'boolean',
          title: en ? 'Voice Baseline Tone' : '联动语音声线底色',
          'x-hot': true,
        },
        [`${K}.linkLexiconBias`]: {
          type: 'boolean',
          title: en ? 'Lexicon Sampling Bias' : '联动口语词库情绪偏置',
          'x-hot': true,
        },
        [`${K}.linkProactive`]: {
          type: 'boolean',
          title: en ? 'Proactive Heartbeat Link' : '联动主动心跳动机',
          'x-hot': true,
        },
        [`${K}.linkExplore`]: {
          type: 'boolean',
          title: en ? 'Autonomous Explore Link' : '联动自主探索收获反馈',
          'x-hot': true,
        },
        [`${K}.linkWeChatPulse`]: {
          type: 'boolean',
          title: en ? 'WeChat Social Pulse' : '联动微信社交脉冲',
          'x-hot': true,
        },
        [`${K}.linkCreatorOutcomes`]: {
          type: 'boolean',
          title: en ? 'Creator Outcome Link' : '联动创作战绩反馈',
          'x-hot': true,
        },
      },
    },
  };
}
