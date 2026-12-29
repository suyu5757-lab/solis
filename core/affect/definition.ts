/**
 * WorldDefinition for Coopanion's native Affect & Inner Life World (`affect`).
 */
import type { Language } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import type { ModelLanguage } from '../language.ts';
import { AFFECT_DEFAULTS, AFFECT_WORLD_ID, type AffectConfigSection } from './config.ts';
import { AFFECT_TOOL_DECLS } from './tools.ts';
import type { AffectChangeEvent } from './types.ts';
import { AffectWorld } from './world.ts';

export const AFFECT_ID = AFFECT_WORLD_ID;

export interface AffectAssembly {
  modelLanguage: () => ModelLanguage;
  language?: () => Language;
  readConfig: () => AffectConfigSection;
  dataDir: string;
  onCreated?: (world: AffectWorld) => void;
  onStateChange?: (world: AffectWorld, change?: AffectChangeEvent) => void;
}

const SUMMARIES = {
  affect_state: {
    zh: '查看当前内心基线体感、未散情绪余波与未解心结（不输出数字分值）。',
    en: 'Inspects current qualitative mood baseline, lingering emotions, and unresolved knots.',
  },
  affect_update: {
    zh: '记录情绪真实起伏（feel）或心结修复进展（repair，支持 full / partial / rejected）。',
    en: 'Records an emotional shift (feel) or updates an unresolved knot after a repair attempt (full / partial / rejected).',
  },
} as const;

export function affectDefinition(assembly: AffectAssembly): WorldDefinition<WorldSection> {
  return {
    id: AFFECT_ID,
    get label() {
      const language = assembly.language?.();
      return language === 'zh' || language === 'zh-Hant' ? '情感与内心状态' : 'Affect & Inner Life';
    },
    defaults: () => ({ ...AFFECT_DEFAULTS }),
    create: () => {
      const world = new AffectWorld({
        modelLanguage: assembly.modelLanguage,
        readConfig: assembly.readConfig,
        dataDir: assembly.dataDir,
        onStateChange: assembly.onStateChange,
      });
      assembly.onCreated?.(world);
      return world;
    },
    describe: {
      tools: describeTools(AFFECT_TOOL_DECLS, SUMMARIES),
      events: [
        {
          type: 'affect.changed',
          description: {
            zh: '当情绪起伏、心结更新或外部感知改变心境时发出，供记忆与实体联动消费。',
            en: 'Emitted when Xi\'s felt emotions or unresolved knots change.',
          },
        },
      ],
    },
  };
}
