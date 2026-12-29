/**
 * Shared CreatorWorld runtime base, configuration, ready-gate validator, and shared handlers (Step 2.3).
 */
/**
 * Bundled Creator Ops World (`creator`):
 * Upgraded in Phase C0-v3:
 * - Multi-extension scene asset scanning (`.png/.jpg/.jpeg/.webp`) + `xiCasualBody` discovery.
 * - `creator_prompt` returns deterministic `referenceRouting`, `recommendedMode`, `promptDigest`,
 *   `slotsSnapshot`, supports `mode="rewrite"` slot patching, and rejects duplicate failed prompts.
 * - `creator_qa` runs 7-dimension deterministic defect-catalog QA, normalizes `imageKey` to canonical
 *   `slotKey` (`slot_01..slot_NN`) to enforce the 2-round retry cap, records `slotHistory`, and returns
 *   structured `correctionPlan`.
 * - `creator_status(includePreflight=true)` and `creator_publish` run live egress probing when no
 *   custom `resolveRoute` stub is injected.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptVars, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { ModelLanguage } from '../../../language.ts';
import type { ActionGate } from '../../../action-gate.ts';
import type { DouyinMetricsSnapshot } from '../../../browser/douyin-ops.ts';
import type {
  CreativeCanvasRenderRequest,
  CreativeCanvasRenderResult,
  VerifiedCreatorDouyinPublishRequest,
  VerifiedCreatorDouyinPublishResult,
} from '../../../browser/world.ts';
import type {
  DouyinGrowthTopicBriefs,
  DouyinPerformanceFeedbackResult,
  DouyinStoryPoolItem,
  StoryPoolPillarHint,
  StoryPoolStatus,
  StorySourcePack,
} from '../../../growth/continuous-engine.ts';
import { OperationExperienceLog } from '../../../growth/operation-experience.ts';
import type { WeChatVisionEndpoint } from '../../wechat/vision.ts';
import { DouyinMcpAdapter, XhsMcpAdapter } from '../adapters.ts';
import { savePromptRecipe } from './prompt-recipes.ts';
import {
  DEFAULT_DOUYIN_CLI_POLICY,
  DouyinCliAdapter,
  normalizeDouyinCliPolicy,
  shouldFallbackToBrowser,
  type DouyinCliBinaries,
  type DouyinCliExecFn,
  type DouyinCliPolicy,
  type DouyinCliProvider,
  type DouyinCliWriteProvider,
} from '../douyin-cli-adapter.ts';
import {
  DEFAULT_XHS_CLI_POLICY,
  XhsCliAdapter,
  normalizeXhsCliPolicy,
  shouldFallbackXhsToMcp,
  type XhsCliBinaries,
  type XhsCliExecFn,
  type XhsCliPolicy,
  type XhsCliProvider,
} from '../tracks/xhs/xhs-cli-adapter.ts';
import { CREATOR_TEMPLATE_CATALOG, defaultTemplateForSlotKind } from '../card-templates.ts';
import { buildContactSheet } from '../contact-sheet.ts';
import { auditCreatorCopy, type CreatorCopyAuditResult } from '../copy-guard.ts';
import {
  rewriteCreatorCopy,
  type CreatorCopyRewriteResult,
  type CreatorLocalStyleModel,
} from '../copy-rewriter.ts';
import { renderCreatorCover, renderCreatorTemplate } from '../cover-renderer.ts';
import {
  CREATOR_VISUAL_THEMES,
  buildThemeCssVariables,
  type CreatorCardData,
  type CreatorSlotKind,
  type CreatorSlotRenderSpec,
  type CreatorTemplateId,
  type CreatorVisualThemeId,
} from '../design-tokens.ts';
import { checkCreatorNetworkPreflight, type ProxyRouteResolver } from '../egress-check.ts';
import {
  CookieHealthMonitor,
  classifyCreatorComment,
  computeRoleplayStyleWeights,
  isWithinCommentActiveWindow,
  publishRequiresOwnerApproval,
  recordCreatorPostReview,
  sampleCommentReplyDelayMs,
  type CreatorAutonomyLevel,
} from '../governance.ts';
import {
  CreatorPostStore,
  MAX_QA_EDIT_ROUNDS_PER_IMAGE,
  cleanupStaleFinalSlotFiles,
  computeFileSha256,
  computePostContentHash,
  normalizeCreatorSlotKey,
  platformForTrack,
  resolveFinalImageQaReport,
  type CreatorPlatform,
  type CreatorPostStatus,
  type CreatorPostTask,
  type CreatorTrack,
} from '../post-store.ts';
import {
  applyPromptSlotPatch,
  buildCrossDimensionPrompt,
  buildRealScenePrompt,
  buildSoloXiAnchorPrompt,
  buildStoryScenePrompt,
  buildTwoStepCompositePrompts,
  computePromptDigest,
  extractIdentityAnchorBlock,
  planCreatorReferences,
  type CoverTextMode,
  type CreatorCastMode,
  type CreatorFraming,
  type CreatorPhotoStyleId,
  type CreatorRoleplaySlot,
  type CreatorStoryboardId,
  type CrossDimensionPromptInput,
  type PromptSlotName,
  type XiFormMode,
  type XiScaleMode,
} from '../prompt-builder.ts';
import {
  CreatorPublishGrantLedger,
  formatWeChatReviewPackage,
  generateReviewPackHtml,
  parseWeChatCreatorReviewCommand,
} from '../review-protocol.ts';
import {
  DOUYIN_STORYBOARD_DIRECTOR_SYSTEM_PROMPT,
  DOUYIN_STORY_VIDEO_DIRECTOR_SYSTEM_PROMPT,
  loadStoryboardContract,
  parseStoryboardContract,
  persistStoryboardContract,
  validateStoryboardContract,
  type XiStoryRole,
} from '../storyboard-planner.ts';
import { loadStoryScript } from '../tracks/douyin/story-writing-engine.ts';
import {
  HashtagVolumeCache,
  extractHashtagSeeds,
  filterAndRankHashtags,
  normalizeTagName,
  type HashtagRecommendationResult,
  type HashtagSeedInput,
  type HashtagVolumeProbeResult,
} from '../tracks/douyin/hashtag-engine.ts';
import {
  XhsHashtagVolumeCache,
  extractXhsHashtagSeeds,
  filterAndRankXhsHashtags,
  normalizeXhsTagName,
  type XhsHashtagRecommendationResult,
  type XhsHashtagSeedInput,
  type XhsHashtagVolumeProbeResult,
} from '../tracks/xhs/hashtag-engine.ts';
import { CREATOR_TOOL_DECLS } from '../tools.ts';
import { UPSCAYL_SKIP_MIN_LONG_EDGE, readImageDimensions, upscaleImageWithUpscayl, type UpscaleImageKind, type UpscaleImageOptions, type UpscaleImageResult, type UpscaleProfile } from '../upscaler.ts';
import { buildProgrammaticCardPassQa, evaluateCreatorAlbumCoherence, evaluateCreatorImageQuality, evaluateStorySceneQuality, importManualBlindQaJson } from '../vision-qa.ts';
import {
  DEFAULT_MACOS_JIANYING_MUSIC_DIRS,
  DEFAULT_XI_TTS_BASE_URL,
  DEFAULT_XI_TTS_MODEL,
  DEFAULT_XI_TTS_VOICE,
  buildVoiceoverTimeline,
  resolveBgmAsset,
  type VoiceoverSynthesizeFn,
  type VoiceoverTimeline,
} from '../voiceover-engine.ts';
import {
  isActiveSfxCue,
  normalizeMixConfig,
  renderNarratedVideo,
  type NarratedVideoMotionMode,
} from '../narrated-video.ts';
import {
  DEFAULT_MACOS_JIANYING_DRAFT_ROOT,
  exportJianyingDraft,
} from '../jianying-draft.ts';
import { fetchAndCacheOnlineBgm } from '../online-bgm.ts';
import { fetchAndCacheOnlineSfx, listAvailableSfxOptions } from '../online-sfx.ts';

export const CREATOR_WORLD_ID = 'creator';

/** Statuses that represent an actively advancing creator pipeline rather than parked/idle tasks. */
export const CREATOR_ACTIVE_EXECUTION_STATUSES: ReadonlySet<CreatorPostStatus> = new Set([
  'GENERATING',
  'QA',
  'PUBLISHING',
]);

/** Max idle age before an in-progress creator task on disk is treated as stale/abandoned. */
export const CREATOR_ACTIVE_EXECUTION_TTL_MS = 15 * 60_000;

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('../ENV_PROMPT.en.md', import.meta.url)),
};

const TRACK_SOP_FILES: Record<CreatorTrack, string> = {
  'douyin-companion': fileURLToPath(new URL('../tracks/douyin/SOP.md', import.meta.url)),
  'xhs-coffee': fileURLToPath(new URL('../tracks/xhs/SOP.md', import.meta.url)),
};

export function readCreatorTrackSop(track: CreatorTrack): string {
  const file = TRACK_SOP_FILES[track];
  try {
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  } catch {
    return '';
  }
}


export type DouyinObservationPillar = 'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought';

export const DOUYIN_OBSERVATION_PILLARS: readonly DouyinObservationPillar[] = [
  'human_quirks',
  'ai_vs_human',
  'life_hack_story',
  'cyber_thought',
] as const;

export const DEFAULT_DOUYIN_OBSERVATION_PILLARS: Readonly<Record<DouyinObservationPillar, number>> = {
  human_quirks: 40,
  ai_vs_human: 30,
  life_hack_story: 20,
  cyber_thought: 10,
};

export interface CreatorWorldConfig {
  enabled: boolean;
  autonomyLevel: CreatorAutonomyLevel;
  /** Explicit opt-in required to allow unattended L3 publishing; defaults to false (always require owner approval). */
  allowUnattendedL3?: boolean;
  /** Track-level autonomy for `douyin-companion` ONLY; never affects `xhs-coffee`. */
  douyinAutonomousPublish?: boolean;
  /** Calibration mode publish safety switch: auto-publish stays disabled until calibration exits (default false, v3). */
  douyinAllowAutoPublishAfterCalibration?: boolean;
  /** Daily post limit (1..5, default 1) under Douyin autonomous mode. */
  douyinMaxPostsPerDay?: number;
  /** Daily Douyin publish time (local HH:MM) for Monday-Saturday (default "20:00"). */
  douyinPublishTimeMonSat?: string;
  /** Daily Douyin publish time (local HH:MM) for Sunday (default "18:00"). */
  douyinPublishTimeSun?: string;
  /** Enforce Douyin official AI-generated content declaration ("内容由AI生成") on every Douyin publish (default true). */
  douyinRequireAiDisclosure?: boolean;
  /** Whether to send a casual post-publish WeChat share note to the owner under Douyin autonomous mode (default true). */
  douyinPostPublishShare?: boolean;
  /** Target weight ratio across the 4 vertical observation-diary pillars for `douyin-companion`. */
  douyinObservationPillars?: Record<DouyinObservationPillar, number>;
  /** Optional owner-specified topic focus keywords (max 12 items, each <= 24 chars); empty = full autonomous vertical discovery. */
  douyinTopicFocus?: string[];
  xhsMcpUrl: string;
  douyinMcpUrl: string;
  sauFallbackEnabled: boolean;
  cookieCheckMinutes: number;
  proxyHandlesDomesticDirect: boolean;
  ownerWeChatChatId: string;
  xhsAccountName: string;
  douyinAccountName: string;
  /** Per-capability backend policy for Douyin CLI (effective only when features.douyinCli === true). */
  douyinCliPolicy?: DouyinCliPolicy;
  /** Primary CLI provider for Douyin publishing ('sau' | 'douyin-cli'). */
  douyinCliPublishProvider?: DouyinCliWriteProvider;
  /** Primary CLI provider for Douyin ops ('douyin-cli' | 'sau'). */
  douyinCliOpsProvider?: DouyinCliWriteProvider;
  /** Optional custom binary paths for sau / douyin CLI. */
  douyinCliBinaries?: DouyinCliBinaries;
  /** Optional default Douyin CLI account identifier (never password/cookie). */
  douyinCliAccount?: string;
  /** Per-capability backend policy for XHS CLI (effective only when features.xhsCli === true). */
  xhsCliPolicy?: XhsCliPolicy;
  /** Primary CLI provider for XHS publishing ('sau' | 'xhs-cli'). */
  xhsCliPublishProvider?: XhsCliProvider;
  /** Primary CLI provider for XHS ops ('xhs-cli' | 'sau'). */
  xhsCliOpsProvider?: XhsCliProvider;
  /** Optional custom binary paths for sau / xhs CLI. */
  xhsCliBinaries?: XhsCliBinaries;
  /** Optional default XHS CLI account identifier for sau (never password/cookie). */
  xhsCliAccount?: string;
  /** Whether to request AI-generated content disclosure on XHS publish (default false). */
  xhsRequireAiDisclosure?: boolean;
  /** Suggested XHS publish window (local HH:MM, default "19:30"). */
  xhsPreferredPublishTime?: string;
  /** Dedicated local XHS 7B style-rewriter base URL; empty = disabled (never falls back to WeChat rewriter). */
  xhsLocalStyleModelUrl?: string;
  /** Dedicated local XHS 7B style-rewriter model alias (default 'xhs-rewriter-v1-7b'). */
  xhsLocalStyleModelName?: string;
  /** Track-level switches (e.g. independent XHS toggle). */
  tracks?: { xhs?: { enabled?: boolean } };
}

export const DEFAULT_CREATOR_CONFIG: CreatorWorldConfig = {
  enabled: false,
  autonomyLevel: 'L1',
  allowUnattendedL3: false,
  douyinAutonomousPublish: false,
  douyinAllowAutoPublishAfterCalibration: false,
  douyinMaxPostsPerDay: 1,
  douyinPublishTimeMonSat: '20:00',
  douyinPublishTimeSun: '18:00',
  douyinRequireAiDisclosure: true,
  douyinPostPublishShare: true,
  douyinObservationPillars: { ...DEFAULT_DOUYIN_OBSERVATION_PILLARS },
  douyinTopicFocus: [],
  xhsMcpUrl: 'http://127.0.0.1:18060/mcp',
  douyinMcpUrl: 'http://127.0.0.1:18061/mcp',
  sauFallbackEnabled: false,
  cookieCheckMinutes: 120,
  proxyHandlesDomesticDirect: false,
  ownerWeChatChatId: '',
  xhsAccountName: '',
  douyinAccountName: '@曦の人间观察手记',
  douyinCliPolicy: { ...DEFAULT_DOUYIN_CLI_POLICY },
  douyinCliPublishProvider: 'sau',
  douyinCliOpsProvider: 'douyin-cli',
  douyinCliBinaries: {},
  douyinCliAccount: '',
  xhsCliPolicy: { ...DEFAULT_XHS_CLI_POLICY },
  xhsCliPublishProvider: 'sau',
  xhsCliOpsProvider: 'xhs-cli',
  xhsCliBinaries: {},
  xhsCliAccount: '',
  xhsRequireAiDisclosure: false,
  xhsPreferredPublishTime: '19:30',
  xhsLocalStyleModelUrl: '',
  xhsLocalStyleModelName: 'xhs-rewriter-v1-7b',
  tracks: { xhs: { enabled: true } },
};

export function normalizeDouyinObservationPillars(raw: unknown): Record<DouyinObservationPillar, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_DOUYIN_OBSERVATION_PILLARS };
  }
  const rec = raw as Record<string, unknown>;
  const out: Record<DouyinObservationPillar, number> = {
    human_quirks: DEFAULT_DOUYIN_OBSERVATION_PILLARS.human_quirks,
    ai_vs_human: DEFAULT_DOUYIN_OBSERVATION_PILLARS.ai_vs_human,
    life_hack_story: DEFAULT_DOUYIN_OBSERVATION_PILLARS.life_hack_story,
    cyber_thought: DEFAULT_DOUYIN_OBSERVATION_PILLARS.cyber_thought,
  };
  let sum = 0;
  for (const pillar of DOUYIN_OBSERVATION_PILLARS) {
    if (pillar in rec) {
      const n = Number(rec[pillar]);
      out[pillar] = Number.isFinite(n) && n > 0 ? Math.min(1000, Math.round(n * 100) / 100) : 0;
    }
    sum += out[pillar];
  }
  if (sum <= 0) {
    return { ...DEFAULT_DOUYIN_OBSERVATION_PILLARS };
  }
  return out;
}

export function normalizeDouyinTopicFocus(raw: unknown): string[] {
  const items: string[] = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : (typeof raw === 'string' ? raw.split(/[,，、;；\r\n]+/) : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim().slice(0, 24).trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeDouyinDailyTime(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallback;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function readCreatorConfig(raw: Record<string, unknown> | undefined): CreatorWorldConfig {
  const levelRaw = typeof raw?.autonomyLevel === 'string' ? raw.autonomyLevel.trim().toUpperCase() : 'L1';
  const autonomyLevel: CreatorAutonomyLevel = levelRaw === 'L2' || levelRaw === 'L3' ? levelRaw : 'L1';
  const checkMinsRaw = Number(raw?.cookieCheckMinutes);
  const cookieCheckMinutes = Number.isFinite(checkMinsRaw) && checkMinsRaw >= 10
    ? Math.min(720, Math.floor(checkMinsRaw))
    : DEFAULT_CREATOR_CONFIG.cookieCheckMinutes;
  const maxPostsRaw = Number(raw?.douyinMaxPostsPerDay);
  const douyinMaxPostsPerDay = Number.isFinite(maxPostsRaw) && maxPostsRaw >= 1
    ? Math.min(5, Math.floor(maxPostsRaw))
    : (DEFAULT_CREATOR_CONFIG.douyinMaxPostsPerDay ?? 1);
  return {
    enabled: raw?.enabled === true,
    autonomyLevel,
    allowUnattendedL3: raw?.allowUnattendedL3 === true,
    douyinAutonomousPublish: raw?.douyinAutonomousPublish === true,
    douyinAllowAutoPublishAfterCalibration: raw?.douyinAllowAutoPublishAfterCalibration === true,
    douyinMaxPostsPerDay,
    douyinPublishTimeMonSat: normalizeDouyinDailyTime(
      raw?.douyinPublishTimeMonSat,
      DEFAULT_CREATOR_CONFIG.douyinPublishTimeMonSat ?? '20:00',
    ),
    douyinPublishTimeSun: normalizeDouyinDailyTime(
      raw?.douyinPublishTimeSun,
      DEFAULT_CREATOR_CONFIG.douyinPublishTimeSun ?? '18:00',
    ),
    douyinRequireAiDisclosure: raw?.douyinRequireAiDisclosure !== false,
    douyinPostPublishShare: raw?.douyinPostPublishShare !== false,
    douyinObservationPillars: normalizeDouyinObservationPillars(raw?.douyinObservationPillars),
    douyinTopicFocus: normalizeDouyinTopicFocus(raw?.douyinTopicFocus),
    xhsMcpUrl: typeof raw?.xhsMcpUrl === 'string' && raw.xhsMcpUrl.trim() ? raw.xhsMcpUrl.trim() : DEFAULT_CREATOR_CONFIG.xhsMcpUrl,
    douyinMcpUrl: typeof raw?.douyinMcpUrl === 'string' && raw.douyinMcpUrl.trim() ? raw.douyinMcpUrl.trim() : DEFAULT_CREATOR_CONFIG.douyinMcpUrl,
    sauFallbackEnabled: raw?.sauFallbackEnabled === true,
    cookieCheckMinutes,
    proxyHandlesDomesticDirect: raw?.proxyHandlesDomesticDirect === true,
    ownerWeChatChatId: typeof raw?.ownerWeChatChatId === 'string' ? raw.ownerWeChatChatId.trim() : '',
    xhsAccountName: typeof raw?.xhsAccountName === 'string' ? raw.xhsAccountName.trim() : '',
    douyinAccountName: typeof raw?.douyinAccountName === 'string' && raw.douyinAccountName.trim()
      ? raw.douyinAccountName.trim()
      : DEFAULT_CREATOR_CONFIG.douyinAccountName,
    douyinCliPolicy: normalizeDouyinCliPolicy(raw?.douyinCliPolicy),
    douyinCliPublishProvider: raw?.douyinCliPublishProvider === 'douyin-cli' ? 'douyin-cli' : 'sau',
    douyinCliOpsProvider: raw?.douyinCliOpsProvider === 'sau' ? 'sau' : 'douyin-cli',
    douyinCliBinaries: {
      ...(typeof (raw?.douyinCliBinaries as { sau?: unknown } | undefined)?.sau === 'string'
        && (raw?.douyinCliBinaries as { sau: string }).sau.trim()
        ? { sau: (raw?.douyinCliBinaries as { sau: string }).sau.trim() }
        : {}),
      ...(typeof (raw?.douyinCliBinaries as { douyin?: unknown } | undefined)?.douyin === 'string'
        && (raw?.douyinCliBinaries as { douyin: string }).douyin.trim()
        ? { douyin: (raw?.douyinCliBinaries as { douyin: string }).douyin.trim() }
        : {}),
      ...(typeof (raw?.douyinCliBinaries as { openCli?: unknown } | undefined)?.openCli === 'string'
        && (raw?.douyinCliBinaries as { openCli: string }).openCli.trim()
        ? { openCli: (raw?.douyinCliBinaries as { openCli: string }).openCli.trim() }
        : {}),
    },
    douyinCliAccount: typeof raw?.douyinCliAccount === 'string' ? raw.douyinCliAccount.trim() : '',
    xhsCliPolicy: normalizeXhsCliPolicy(raw?.xhsCliPolicy),
    xhsCliPublishProvider: raw?.xhsCliPublishProvider === 'xhs-cli' ? 'xhs-cli' : 'sau',
    xhsCliOpsProvider: raw?.xhsCliOpsProvider === 'sau' ? 'sau' : 'xhs-cli',
    xhsCliBinaries: {
      ...(typeof (raw?.xhsCliBinaries as { sau?: unknown } | undefined)?.sau === 'string'
        && (raw?.xhsCliBinaries as { sau: string }).sau.trim()
        ? { sau: (raw?.xhsCliBinaries as { sau: string }).sau.trim() }
        : {}),
      ...(typeof (raw?.xhsCliBinaries as { xhs?: unknown } | undefined)?.xhs === 'string'
        && (raw?.xhsCliBinaries as { xhs: string }).xhs.trim()
        ? { xhs: (raw?.xhsCliBinaries as { xhs: string }).xhs.trim() }
        : {}),
    },
    xhsCliAccount: typeof raw?.xhsCliAccount === 'string' ? raw.xhsCliAccount.trim() : '',
    xhsRequireAiDisclosure: raw?.xhsRequireAiDisclosure === true,
    xhsPreferredPublishTime: normalizeDouyinDailyTime(
      raw?.xhsPreferredPublishTime,
      DEFAULT_CREATOR_CONFIG.xhsPreferredPublishTime ?? '19:30',
    ),
    xhsLocalStyleModelUrl: typeof raw?.xhsLocalStyleModelUrl === 'string' ? raw.xhsLocalStyleModelUrl.trim() : '',
    xhsLocalStyleModelName: typeof raw?.xhsLocalStyleModelName === 'string' && raw.xhsLocalStyleModelName.trim()
      ? raw.xhsLocalStyleModelName.trim()
      : (DEFAULT_CREATOR_CONFIG.xhsLocalStyleModelName ?? 'xhs-rewriter-v1-7b'),
    tracks: {
      xhs: {
        enabled: (raw?.tracks as { xhs?: { enabled?: boolean } } | undefined)?.xhs?.enabled !== false,
      },
    },
  };
}

export interface CreatorWorldOptions {
  modelLanguage: () => ModelLanguage;
  readConfig: () => CreatorWorldConfig;
  workspaceDir: string;
  runtimeDir: string;
  experienceLogFile?: string;
  gate?: ActionGate;
  getVisionEndpoint?: () => WeChatVisionEndpoint | null;
  getLocalStyleModel?: () => CreatorLocalStyleModel | null;
  getXhsLocalStyleModel?: () => CreatorLocalStyleModel | null;
  getExtraBannedPhrases?: () => string[];
  sendOwnerWeChat?: (payload: { chatId?: string; text: string; imagePath?: string }) => Promise<{ ok: boolean; error?: string }>;
  douyinBrowserPublisher?: (req: VerifiedCreatorDouyinPublishRequest) => Promise<VerifiedCreatorDouyinPublishResult>;
  creativeCanvasRenderer?: (req: CreativeCanvasRenderRequest) => Promise<CreativeCanvasRenderResult>;
  getDouyinGrowthBriefs?: (opts?: {
    limit?: number;
    lookbackDays?: number;
    observationPillars?: Partial<Record<DouyinObservationPillar, number>>;
    topicFocus?: readonly string[];
  }) => DouyinGrowthTopicBriefs | null;
  hydrateDouyinStorySource?: (nodeIds: string | readonly string[], opts?: { timeoutMs?: number }) => Promise<StorySourcePack | null>;
  markDouyinGrowthConsumed?: (input: {
    nodeIds: string[];
    taskId: string;
    status: 'reserved' | 'published' | 'dismissed';
    postId?: string | null;
    contentPillar?: DouyinObservationPillar | null;
  }) => void;
  listDouyinStoryPoolCandidates?: (opts?: {
    status?: StoryPoolStatus | readonly StoryPoolStatus[];
    pillarHint?: StoryPoolPillarHint;
    limit?: number;
  }) => DouyinStoryPoolItem[];
  getDouyinStoryPoolItem?: (id: string) => DouyinStoryPoolItem | null;
  updateDouyinStoryPoolStatus?: (input: {
    id: string;
    status: StoryPoolStatus;
    rejectReason?: string | null;
    taskId?: string | null;
  }) => boolean;
  recordDouyinGrowthFeedback?: (input: {
    taskId: string;
    engagementScore: number;
    views?: number;
    recipeIds?: string[];
  }) => DouyinPerformanceFeedbackResult | null;
  resolveRoute?: ProxyRouteResolver;
  fetchImpl?: typeof fetch;
  /** Optional local MLX TTS endpoint/voice/model overrides for Xi narrated videos. */
  ttsBaseUrl?: string;
  ttsVoice?: string;
  ttsModel?: string;
  /** Optional voiceover synthesizer override for offline deterministic tests. */
  synthesizeLineImpl?: VoiceoverSynthesizeFn;
  /** Optional slide upscaler override for offline deterministic tests (v1.5). */
  upscaleSlideImpl?: (opts: UpscaleImageOptions) => Promise<UpscaleImageResult>;
  /** Optional Jianying Pro draft folder root override (defaults to macOS Jianying draft directory). */
  jianyingDraftRoot?: string;
  /** Optional Jianying Pro local cached music directories (defaults to macOS Jianying Cache/music & Cache/AiMusic). */
  jianyingMusicDirs?: readonly string[];
  /** Optional Jamendo API client_id for direct instrumental BGM queries (falls back to zero-key Openverse). */
  jamendoClientId?: string;
  /** Disable live online BGM fetching (useful in offline unit tests). */
  disableOnlineBgm?: boolean;
  /** Optional read-only user Downloads directory override (defaults to `~/Downloads`). */
  downloadsDir?: string;
  /** Optional read-only chat attachment media directory override (defaults to `<deployDir>/data/media`). */
  chatMediaDir?: string;
  /** Dormant capability switch for Douyin full-chain CLI (`features.douyinCli`, default false). */
  douyinCliEnabled?: () => boolean;
  /** Optional subprocess execFile override for deterministic offline Douyin CLI unit tests. */
  douyinCliExecFile?: DouyinCliExecFn;
  /** Optional offline override for Douyin hashtag play-count lookup in tests. */
  queryDouyinHashtagVolumesImpl?: (keywords: string[]) => Promise<HashtagVolumeProbeResult>;
  /** Dormant capability switch for Xiaohongshu CLI (`features.xhsCli`, default false). */
  xhsCliEnabled?: () => boolean;
  /** Optional subprocess execFile override for deterministic offline XHS CLI unit tests. */
  xhsCliExecFile?: XhsCliExecFn;
  /** Optional offline override for XHS hashtag view-count lookup in tests. */
  queryXhsHashtagVolumesImpl?: (keywords: string[]) => Promise<XhsHashtagVolumeProbeResult>;
  /** Disable background 2h timer in unit tests. */
  disableBackgroundTimers?: boolean;
  /** Optional retry delay (ms) for Step 8 Fail-Closed album coherence retries (default 10_000). */
  albumCoherenceRetryDelayMs?: number;
  /** Optional callback notifying the native affect engine of creator track outcomes. */
  onOutcome?: (outcome: {
    track: string;
    outcome: 'published' | 'qa_passed' | 'qa_rejected' | 'publish_failed' | 'analytics_up' | 'analytics_flat';
    taskId?: string;
    summary?: string;
  }) => void;
  /** Optional pre-task skill playbooks hint supplier for `creator` domain. */
  getSkillPlaybooksHint?: () => string | null;
}

function readAnchorFile(path: string): string {
  try {
    if (!existsSync(path)) return '';
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

export const findFirstExisting = (dir: string, stems: readonly string[]): string | null => {
  const exts = ['.png', '.jpg', '.jpeg', '.webp'];
  for (const stem of stems) {
    for (const ext of exts) {
      const candidate = join(dir, `${stem}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
};

/**
 * Validates that every finalized image in `task.finalImagePaths` has a passing 7-dimension QA report
 * bound to its current file bytes (when digest is present), and that copy passes `auditCreatorCopy`.
 */
export function validateTaskReadyGates(
  task: CreatorPostTask,
  opts?: { taskDir?: string },
): {
  ok: boolean;
  qaIssues: string[];
  copyAudit: CreatorCopyAuditResult;
} {
  const qaIssues: string[] = [];
  if (task.status === 'MANUAL_INTERVENTION') {
    qaIssues.push(task.manualInterventionReason || '任务处于 MANUAL_INTERVENTION 状态，需人工介入修复后重检');
  }
  if (!task.finalImagePaths.length) {
    qaIssues.push('缺少 finalImagePaths，请先同步终稿图片');
  }

  let passingOwnerAndXiCount = 0;
  for (let i = 0; i < task.finalImagePaths.length; i++) {
    const imgPath = task.finalImagePaths[i]!;
    const { key, report, liveSha } = resolveFinalImageQaReport(task, imgPath, i);
    if (!report) {
      qaIssues.push(`图片 ${key}（${basename(imgPath)}）尚未执行曦 8 维初审`);
      continue;
    }
    if (!report.passed) {
      qaIssues.push(`图片 ${key} 曦 8 维初审未通过（失败维度：${report.failedDimensions.join(', ') || '未知'}）`);
      continue;
    }
    if (report.imageDigest && liveSha && liveSha !== report.imageDigest) {
      qaIssues.push(`图片 ${key} 文件字节已被修改（后处理/覆盖），与初审摘要不一致，须重新跑 creator_qa 复检`);
      continue;
    }
    if (report.castMode !== 'real_scene') {
      passingOwnerAndXiCount += 1;
    }
  }
  if (task.track === 'xhs-coffee' && task.finalImagePaths.length > 0 && passingOwnerAndXiCount < 1) {
    qaIssues.push('xhs-coffee 整组至少需要 1 张包含 2D 曦的 owner_and_xi 过检图，禁止全组纯实拍 real_scene 绕过 2D 曦主线');
  }

  // Storyboard completeness & post-processing gates: prevent skipping planned slides, overlays, or narrated video rendering.
  const storyboardDir = opts?.taskDir || (task.storyboardPath ? dirname(task.storyboardPath) : '');
  const storyboard = storyboardDir ? loadStoryboardContract(storyboardDir) : null;
  if (storyboard && storyboard.slides.length > 0) {
    if (task.finalImagePaths.length < storyboard.slides.length) {
      qaIssues.push(
        `分镜完整度未达标：storyboard.json 规划了 ${storyboard.slides.length} 张图，但 final/ 仅有 ${task.finalImagePaths.length} 张，请补齐剩余分镜后再提交`,
      );
    }
    const expectsVisualPostprocess = storyboard.slides.some(
      (s) => Boolean(s.overlayText?.trim()) || (Boolean(s.slotKind) && s.slotKind !== 'ai_photo'),
    );
    if (expectsVisualPostprocess) {
      const hasVisualPostprocess = (task.processedImagePaths?.length ?? 0) > 0
        || Object.keys(task.overlayTexts ?? {}).length > 0
        || Object.keys(task.slotRenderSpecs ?? {}).length > 0
        || (task.templateIdsUsed?.length ?? 0) > 0
        || Boolean(task.finalVideoPath && existsSync(task.finalVideoPath));
      if (!hasVisualPostprocess) {
        qaIssues.push('分镜包含封面/字幕排版或视觉卡片，但尚未调用 creator_postprocess 完成视觉后处理，禁止跳过后处理直接提交');
      }
    }
  }

  const expectsNarratedVideo = task.publishMediaMode === 'video'
    || storyboard?.contentFormat === 'story_video'
    || (task.track === 'douyin-companion' && /(?:有声|配音|配乐|合成视频|口播|narrated|voiceover)/i.test(task.topic || ''));
  if (expectsNarratedVideo && (!task.finalVideoPath || !existsSync(task.finalVideoPath))) {
    qaIssues.push('任务要求有声配音/配乐视频，但尚未调用 creator_postprocess(action="render_narrated_video") 生成成片（缺少 finalVideoPath），禁止降级为静图发布');
  }

  const copyAudit = auditCreatorCopy({
    platform: task.platform,
    track: task.track,
    title: task.title,
    body: task.body,
    tags: task.tags,
  });

  return {
    ok: qaIssues.length === 0 && copyAudit.passed,
    qaIssues,
    copyAudit,
  };
}


export class CreatorWorldBase {
  readonly id = CREATOR_WORLD_ID;
  host: WorldHost | null = null;
  store: CreatorPostStore;
  ledger: CreatorPublishGrantLedger;
  cookieMonitor = new CookieHealthMonitor();
  experienceLog: OperationExperienceLog | null;
  xhsAdapter: XhsMcpAdapter | null = null;
  xhsAdapterUrl = '';
  douyinAdapter: DouyinMcpAdapter | null = null;
  douyinAdapterUrl = '';
  cookieTimer: NodeJS.Timeout | null = null;
  latestPromptDigests = new Map<string, string>();
  rerenderLocks = new Map<string, Promise<void>>();
  /** Number of non-readonly creator pipeline tool calls currently executing in flight. */
  activePipelineCalls = 0;
  lastStoryTriggerAt = 0;
  storyTriggerDayKey = '';
  storyTriggersToday = 0;
  storyResumeTriggersToday = 0;
  consecutiveFlowFailureTaskIds: string[] = [];

  constructor(readonly opts: CreatorWorldOptions) {
    this.store = new CreatorPostStore(opts.workspaceDir);
    this.ledger = new CreatorPublishGrantLedger({
      ledgerFile: join(opts.workspaceDir, 'creator-ops', 'publish-ledger.json'),
      postStore: this.store,
    });
    this.experienceLog = opts.experienceLogFile ? new OperationExperienceLog(opts.experienceLogFile) : null;
  }

  getXhsAdapter(): XhsMcpAdapter {
    const cfg = this.opts.readConfig();
    if (!this.xhsAdapter || this.xhsAdapterUrl !== cfg.xhsMcpUrl) {
      this.xhsAdapterUrl = cfg.xhsMcpUrl;
      this.xhsAdapter = new XhsMcpAdapter({
        endpointUrl: cfg.xhsMcpUrl,
        lockFilePath: join(this.opts.runtimeDir, 'locks', 'xhs-profile.lock'),
        ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      });
    }
    return this.xhsAdapter;
  }

  getDouyinAdapter(): DouyinMcpAdapter {
    const cfg = this.opts.readConfig();
    if (!this.douyinAdapter || this.douyinAdapterUrl !== cfg.douyinMcpUrl) {
      this.douyinAdapterUrl = cfg.douyinMcpUrl;
      this.douyinAdapter = new DouyinMcpAdapter({
        endpointUrl: cfg.douyinMcpUrl,
        sauFallbackEnabled: cfg.sauFallbackEnabled,
        ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      });
    }
    return this.douyinAdapter;
  }

  isDouyinCliEnabled(): boolean {
    return this.opts.douyinCliEnabled ? this.opts.douyinCliEnabled() === true : false;
  }

  /**
   * Lazily builds a DouyinCliAdapter ONLY when `features.douyinCli === true`.
   * Returns `null` while dormant so zero CLI processes or probes can run.
   */
  getDouyinCliAdapter(): DouyinCliAdapter | null {
    if (!this.isDouyinCliEnabled()) return null;
    const cfg = this.opts.readConfig();
    return new DouyinCliAdapter({
      policy: cfg.douyinCliPolicy,
      publishProvider: cfg.douyinCliPublishProvider,
      opsProvider: cfg.douyinCliOpsProvider,
      binaries: cfg.douyinCliBinaries,
      defaultAccount: cfg.douyinCliAccount || cfg.douyinAccountName,
      lockFilePath: join(this.opts.runtimeDir, 'locks', 'douyin-cli.lock'),
      ...(this.opts.douyinCliExecFile ? { execFileImpl: this.opts.douyinCliExecFile } : {}),
    });
  }

  /**
   * Resolves content-aware Douyin hashtag recommendations ranked by real play counts.
   * Strictly dormant when `features.douyinCli === false` (0 subprocesses; local cache/baseline only).
   */
  async resolveDouyinHashtagRecommendations(
    input: HashtagSeedInput,
    opts?: { sampleImagePath?: string; nowMs?: number },
  ): Promise<HashtagRecommendationResult> {
    const cfg = this.opts.readConfig();
    const seeds = extractHashtagSeeds({
      ...input,
      accountName: input.accountName ?? cfg.douyinAccountName,
    });
    const cachePath = join(this.opts.workspaceDir, 'creator-ops', 'douyin-companion', 'hashtag-volume-cache.json');
    const cache = new HashtagVolumeCache(cachePath);
    const nowMs = opts?.nowMs ?? Date.now();
    const volumeMap = new Map<string, { viewCount: number; source: 'live' | 'baseline'; parentSeed?: string }>();

    let cacheHitCount = 0;
    const allSeedCandidates = [...new Set([...seeds.seeds, ...(input.existingTags ?? []).map(normalizeTagName).filter(Boolean)])];
    for (const tag of allSeedCandidates) {
      const fresh = cache.getFresh(tag, nowMs);
      if (fresh) {
        volumeMap.set(fresh.tag, { viewCount: fresh.viewCount, source: fresh.source });
        cacheHitCount += 1;
      }
    }

    let liveProbedCount = 0;
    const missing = cache.findMissingOrStale(allSeedCandidates, nowMs);
    if (missing.length > 0 && this.isDouyinCliEnabled()) {
      const cli = this.getDouyinCliAdapter();
      const researchPolicy = cli ? cli.policyFor('research') : 'browser_only';
      if (cli && researchPolicy !== 'browser_only') {
        let probeRes: HashtagVolumeProbeResult | null = null;
        if (this.opts.queryDouyinHashtagVolumesImpl) {
          probeRes = await this.opts.queryDouyinHashtagVolumesImpl(missing).catch(() => null);
        } else {
          const cliRes = await cli.queryHashtagVolumes(missing, {
            ...(opts?.sampleImagePath ? { sampleImagePath: opts.sampleImagePath } : {}),
          }).catch(() => null);
          if (cliRes?.ok && cliRes.data?.results) {
            probeRes = { ok: true, results: cliRes.data.results };
          }
        }
        if (probeRes?.ok && Array.isArray(probeRes.results)) {
          const fetchedAt = probeRes.queriedAt || new Date(nowMs).toISOString();
          let mutated = false;
          for (const item of probeRes.results) {
            const parentSeed = normalizeTagName(item.keyword);
            for (const sug of item.suggestions ?? []) {
              const name = normalizeTagName(sug.name);
              if (!name || !Number.isFinite(sug.viewCount) || sug.viewCount <= 0) continue;
              cache.upsertLive(name, sug.viewCount, fetchedAt);
              volumeMap.set(name, {
                viewCount: Math.round(sug.viewCount),
                source: 'live',
                ...(parentSeed ? { parentSeed } : {}),
              });
              liveProbedCount += 1;
              mutated = true;
            }
          }
          if (mutated) {
            try { cache.save(); } catch { /* cache write is best-effort */ }
          }
        }
      }
    }

    let usedFallbackBaseline = false;
    for (const tag of allSeedCandidates) {
      if (volumeMap.has(tag)) continue;
      const anyEntry = cache.getAny(tag);
      if (anyEntry) {
        volumeMap.set(anyEntry.tag, { viewCount: anyEntry.viewCount, source: anyEntry.source });
        if (anyEntry.source === 'baseline') usedFallbackBaseline = true;
      }
    }

    return filterAndRankHashtags({
      seeds,
      volumeMap,
      existingTags: input.existingTags,
      liveProbedCount,
      cacheHitCount,
      usedFallbackBaseline,
    });
  }

  isXhsCliEnabled(): boolean {
    return this.opts.xhsCliEnabled ? this.opts.xhsCliEnabled() === true : false;
  }

  /**
   * Lazily builds an XhsCliAdapter ONLY when `features.xhsCli === true`.
   * Returns `null` while dormant so zero CLI processes or probes can run.
   */
  getXhsCliAdapter(): XhsCliAdapter | null {
    if (!this.isXhsCliEnabled()) return null;
    const cfg = this.opts.readConfig();
    return new XhsCliAdapter({
      policy: cfg.xhsCliPolicy,
      publishProvider: cfg.xhsCliPublishProvider,
      opsProvider: cfg.xhsCliOpsProvider,
      binaries: cfg.xhsCliBinaries,
      defaultAccount: cfg.xhsCliAccount,
      lockFilePath: join(this.opts.runtimeDir, 'locks', 'xhs-cli.lock'),
      ...(this.opts.xhsCliExecFile ? { execFileImpl: this.opts.xhsCliExecFile } : {}),
    });
  }

  /**
   * Resolves content-aware Xiaohongshu hashtag recommendations ranked by view counts.
   * Strictly dormant when `features.xhsCli === false` (0 subprocesses; local cache/baseline only).
   */
  async resolveXhsHashtagRecommendations(
    input: XhsHashtagSeedInput,
    opts?: { sampleImagePath?: string; nowMs?: number },
  ): Promise<XhsHashtagRecommendationResult> {
    const cfg = this.opts.readConfig();
    const seeds = extractXhsHashtagSeeds({
      ...input,
      accountName: input.accountName ?? cfg.xhsAccountName,
    });
    const cachePath = join(this.opts.workspaceDir, 'creator-ops', 'xhs-coffee', 'hashtag-volume-cache.json');
    const cache = new XhsHashtagVolumeCache(cachePath);
    const nowMs = opts?.nowMs ?? Date.now();
    const volumeMap = new Map<string, { viewCount: number; source: 'live' | 'baseline'; parentSeed?: string }>();

    let cacheHitCount = 0;
    const allSeedCandidates = [...new Set([...seeds.seeds, ...(input.existingTags ?? []).map(normalizeXhsTagName).filter(Boolean)])];
    for (const tag of allSeedCandidates) {
      const fresh = cache.getFresh(tag, nowMs);
      if (fresh) {
        volumeMap.set(fresh.tag, { viewCount: fresh.viewCount, source: fresh.source });
        cacheHitCount += 1;
      }
    }

    let liveProbedCount = 0;
    const missing = cache.findMissingOrStale(allSeedCandidates, nowMs);
    if (missing.length > 0 && this.isXhsCliEnabled()) {
      const cli = this.getXhsCliAdapter();
      const researchPolicy = cli ? cli.policyFor('research') : 'mcp_only';
      if (cli && researchPolicy !== 'mcp_only') {
        let probeRes: XhsHashtagVolumeProbeResult | null = null;
        if (this.opts.queryXhsHashtagVolumesImpl) {
          probeRes = await this.opts.queryXhsHashtagVolumesImpl(missing).catch(() => null);
        } else {
          const cliRes = await cli.queryTopicVolumes(missing, {
            ...(opts?.sampleImagePath ? { sampleImagePath: opts.sampleImagePath } : {}),
          }).catch(() => null);
          if (cliRes?.ok && cliRes.data?.results) {
            probeRes = { ok: true, results: cliRes.data.results };
          }
        }
        if (probeRes?.ok && Array.isArray(probeRes.results)) {
          const fetchedAt = probeRes.queriedAt || new Date(nowMs).toISOString();
          let mutated = false;
          for (const item of probeRes.results) {
            const parentSeed = normalizeXhsTagName(item.keyword);
            for (const sug of item.suggestions ?? []) {
              const name = normalizeXhsTagName(sug.name);
              if (!name || !Number.isFinite(sug.viewCount) || sug.viewCount <= 0) continue;
              cache.upsertLive(name, sug.viewCount, fetchedAt);
              volumeMap.set(name, {
                viewCount: Math.round(sug.viewCount),
                source: 'live',
                ...(parentSeed ? { parentSeed } : {}),
              });
              liveProbedCount += 1;
              mutated = true;
            }
          }
          if (mutated) {
            try { cache.save(); } catch { /* cache write is best-effort */ }
          }
        }
      }
    }

    let usedFallbackBaseline = false;
    for (const tag of allSeedCandidates) {
      if (volumeMap.has(tag)) continue;
      const anyEntry = cache.getAny(tag);
      if (anyEntry) {
        volumeMap.set(anyEntry.tag, { viewCount: anyEntry.viewCount, source: anyEntry.source });
        if (anyEntry.source === 'baseline') usedFallbackBaseline = true;
      }
    }

    return filterAndRankXhsHashtags({
      seeds,
      volumeMap,
      existingTags: input.existingTags,
      liveProbedCount,
      cacheHitCount,
      usedFallbackBaseline,
    });
  }

  async runCookieHealthSweep(): Promise<void> {
    const cfg = this.opts.readConfig();
    if (!cfg.enabled) return;
    for (const platform of ['xiaohongshu', 'douyin'] as const) {
      let res: { ok: boolean; data?: { loggedIn?: boolean }; error?: string; rawText?: string };
      if (platform === 'xiaohongshu') {
        const xhsCli = this.getXhsCliAdapter();
        const engagePolicy = xhsCli ? xhsCli.policyFor('engage') : 'mcp_only';
        if (xhsCli && engagePolicy !== 'mcp_only') {
          const cliRes = await xhsCli.checkLogin();
          if (cliRes.ok || !shouldFallbackXhsToMcp(engagePolicy, cliRes)) {
            res = {
              ok: cliRes.ok,
              data: cliRes.data,
              error: cliRes.error,
              rawText: cliRes.rawStdout || cliRes.rawStderr,
            };
          } else {
            res = await this.getXhsAdapter().checkLogin();
          }
        } else {
          res = await this.getXhsAdapter().checkLogin();
        }
      } else {
        const cli = this.getDouyinCliAdapter();
        const analyticsPolicy = cli ? cli.policyFor('analytics') : 'browser_only';
        if (cli && analyticsPolicy !== 'browser_only') {
          const cliRes = await cli.checkLogin();
          if (cliRes.ok || !shouldFallbackToBrowser(analyticsPolicy, cliRes)) {
            res = {
              ok: cliRes.ok,
              data: cliRes.data,
              error: cliRes.error,
              rawText: cliRes.rawStdout || cliRes.rawStderr,
            };
          } else {
            res = await this.getDouyinAdapter().checkLogin();
          }
        } else {
          res = await this.getDouyinAdapter().checkLogin();
        }
      }
      const errText = `${res.error ?? ''} ${res.rawText ?? ''}`;
      const captchaDetected = /captcha|滑块|验证码|风控/i.test(errText);
      const healthy = res.ok && res.data?.loggedIn !== false && !captchaDetected;
      const check = this.cookieMonitor.recordCheck({
        platform,
        healthy,
        captchaDetected,
        ...(healthy ? {} : { reason: res.error || 'session_unverified' }),
      });
      if (check.shouldAlertWeChat && check.alertText) {
        await this.opts.sendOwnerWeChat?.({
          ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
          text: check.alertText,
        }).catch(() => undefined);
      }
    }
  }

  resolveApprovedAnchorPath(task: CreatorPostTask, slotKey = 'slot_01'): string | null {
    const slotRecords = task.slotHistory?.[slotKey]?.records ?? [];
    const qaEntries = Object.entries(task.qaReports ?? {}).filter(
      ([k, report]) => normalizeCreatorSlotKey(k) === slotKey && report?.passed === true,
    );
    const hasAnyPass = slotRecords.some((r) => r.passed === true) || qaEntries.length > 0;
    if (!hasAnyPass) return null;

    // 1. Prefer verified clean base image for this slot when the slot has passed QA.
    const cleanBase = task.cleanBaseImagePaths?.[slotKey];
    if (cleanBase && existsSync(cleanBase)) return cleanBase;

    // 2. Search slotHistory records in reverse for the most recent PASSED record's imagePath.
    for (let i = slotRecords.length - 1; i >= 0; i--) {
      const rec = slotRecords[i];
      if (rec?.passed === true && rec.imagePath && existsSync(rec.imagePath)) {
        return rec.imagePath;
      }
    }

    // 3. Fall back to matching passing qaReports entries against finalized/disk paths.
    const slotNum = Number(slotKey.replace(/^slot_/, ''));
    if (Number.isInteger(slotNum) && slotNum >= 1) {
      const idxPath = task.finalImagePaths[slotNum - 1];
      if (idxPath && existsSync(idxPath)) return idxPath;
    }
    const tDir = this.store.taskDir(task.track, task.taskId);
    for (const [k] of qaEntries) {
      for (const sub of ['final', 'processed', 'raw']) {
        for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
          const cand = join(tDir, sub, `${k}${ext}`);
          if (existsSync(cand)) return cand;
        }
      }
    }
    return null;
  }

  /**
   * 1-second zero-Gemini overlay text re-render from `cleanBaseImagePaths` (CONF-06 / P0-2).
   * Serialized per `taskId` via `rerenderLocks` mutex; revokes stale pending tickets,
   * records `digestUpdatedBy` audit metadata, and notifies WeChat on failure.
   */
  async reRenderOverlayTextFromCleanBase(params: {
    track: CreatorTrack;
    taskId: string;
    slotIndex: number;
    newText: string;
    sendToOwnerWeChat?: boolean;
  }): Promise<{ ok: boolean; outputPath?: string; oldDigest?: string; newDigest?: string; contentHash?: string; status?: CreatorPostStatus; revokedTicketCount?: number; error?: string }> {
    const { taskId } = params;
    const prev = this.rerenderLocks.get(taskId) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentDone = new Promise<void>((res) => { releaseCurrent = res; });
    const tail = prev.then(() => currentDone);
    this.rerenderLocks.set(taskId, tail);

    await prev;
    try {
      return await this.runReRenderOverlayTextInner(params);
    } finally {
      releaseCurrent();
      if (this.rerenderLocks.get(taskId) === tail) {
        this.rerenderLocks.delete(taskId);
      }
    }
  }

  async runReRenderOverlayTextInner(params: {
    track: CreatorTrack;
    taskId: string;
    slotIndex: number;
    newText: string;
    sendToOwnerWeChat?: boolean;
  }): Promise<{ ok: boolean; outputPath?: string; oldDigest?: string; newDigest?: string; contentHash?: string; status?: CreatorPostStatus; revokedTicketCount?: number; error?: string }> {
    const { track, taskId, slotIndex, newText } = params;
    const notifyFailure = async (errMsg: string) => {
      if (params.sendToOwnerWeChat && this.opts.sendOwnerWeChat) {
        const cfg = this.opts.readConfig();
        await this.opts.sendOwnerWeChat({
          ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
          text: `【改字重渲失败 #${taskId}】第 ${slotIndex} 张图更新文字失败：${errMsg}`,
        }).catch(() => undefined);
      }
    };

    try {
      const task = this.store.getTask(taskId, track);
      if (!task) {
        const errMsg = `task not found: ${taskId}`;
        await notifyFailure(errMsg);
        return { ok: false, error: errMsg };
      }
      const slotKey = `slot_${String(slotIndex).padStart(2, '0')}`;
      const slotSpec = task.slotRenderSpecs?.[slotKey];
      const isProgrammaticCard = slotSpec?.slotKind === 'styled_card' || slotSpec?.slotKind === 'infographic';
      const cleanBase = task.cleanBaseImagePaths?.[slotKey];
      if (!isProgrammaticCard && (!cleanBase || !existsSync(cleanBase))) {
        const errMsg = `cleanBaseImagePaths[${slotKey}] not found for task #${taskId}`;
        await notifyFailure(errMsg);
        return { ok: false, error: errMsg };
      }
      const tDir = this.store.taskDir(track, taskId);
      const finalDir = join(tDir, 'final');
      mkdirSync(finalDir, { recursive: true });
      const slotTag = `final_${String(slotIndex).padStart(2, '0')}`;
      const destPath = join(finalDir, `${slotTag}.png`);
      const oldDigest = computeFileSha256(destPath) ?? undefined;
      const fontsDir = join(this.opts.workspaceDir, 'creator-ops', 'assets', 'fonts');
      const isCoverSlot = slotIndex === 1;

      let rendered;
      const nextSlotSpecs = task.slotRenderSpecs ? { ...task.slotRenderSpecs } : undefined;
      if (isProgrammaticCard && slotSpec) {
        const tmplId: CreatorTemplateId = slotSpec.templateId ?? defaultTemplateForSlotKind(slotSpec.slotKind);
        const updatedCardData: CreatorCardData = {
          ...(slotSpec.cardData ?? {}),
          ...(tmplId === 'card_manifesto_quote' ? { quote: newText, headline: newText } : { headline: newText }),
        };
        rendered = await renderCreatorTemplate({
          outputPath: destPath,
          platform: task.platform,
          templateId: tmplId,
          themeId: slotSpec.themeId ?? task.visualThemeId,
          cardData: updatedCardData,
          fontsDir,
        });
        if (nextSlotSpecs) {
          nextSlotSpecs[slotKey] = { ...slotSpec, templateId: tmplId, cardData: updatedCardData };
        }
      } else if (slotSpec?.templateId && cleanBase && existsSync(cleanBase)) {
        const updatedCardData: CreatorCardData = {
          ...(slotSpec.cardData ?? {}),
          ...(slotSpec.templateId === 'photo_cinema_subtitle' ? { subtitle: newText } : { headline: newText, caption: newText }),
        };
        rendered = await renderCreatorTemplate({
          inputImagePath: cleanBase,
          outputPath: destPath,
          platform: task.platform,
          templateId: slotSpec.templateId,
          themeId: slotSpec.themeId ?? task.visualThemeId,
          position: slotSpec.position ?? (isCoverSlot ? 'top' : 'bottom'),
          cardData: updatedCardData,
          fontsDir,
        });
        if (nextSlotSpecs) {
          nextSlotSpecs[slotKey] = { ...slotSpec, cardData: updatedCardData };
        }
      } else {
        rendered = await renderCreatorCover({
          inputImagePath: cleanBase,
          outputPath: destPath,
          platform: task.platform,
          renderMode: isCoverSlot ? 'cover' : 'douyin_subtitle',
          headline: isCoverSlot ? newText : (task.title || newText),
          subtitle: isCoverSlot ? undefined : newText,
          ...(isCoverSlot && task.seriesTag ? { badgeText: task.seriesTag } : {}),
          position: isCoverSlot ? 'top' : 'bottom',
          fontsDir,
        });
      }
      if (!rendered.ok) {
        const errMsg = rendered.error || 'overlay re-render failed';
        await notifyFailure(errMsg);
        return { ok: false, error: errMsg };
      }
      cleanupStaleFinalSlotFiles(finalDir, slotIndex, destPath);
      const newDigest = computeFileSha256(destPath) ?? undefined;

      const nextReports = { ...(task.qaReports ?? {}) };
      if (isProgrammaticCard) {
        const progQa = buildProgrammaticCardPassQa(destPath, { label: `${slotSpec?.templateId || slotSpec?.slotKind} 改字重渲` });
        if (progQa) nextReports[slotTag] = progQa;
      } else {
        const prevQa = resolveFinalImageQaReport(task, destPath, slotIndex - 1).report
          ?? nextReports[slotTag]
          ?? nextReports[`raw_${String(slotIndex).padStart(2, '0')}`];
        if (prevQa && newDigest) {
          nextReports[slotTag] = {
            ...prevQa,
            imageDigest: newDigest,
            digestUpdatedBy: 'deterministic_satori_rerender',
            digestUpdatedAt: new Date().toISOString(),
            rawSummary: `${prevQa.rawSummary || '通过'} [Satori改字重渲复检同步]`.slice(0, 240),
          };
        }
      }

      const slotPrefixRe = new RegExp(`^${slotTag}\\.[a-z0-9]+$`, 'i');
      const nextFinals = task.finalImagePaths.filter((p) => !slotPrefixRe.test(basename(p)));
      if (slotIndex - 1 <= nextFinals.length) nextFinals.splice(slotIndex - 1, 0, destPath);
      else nextFinals.push(destPath);
      nextFinals.sort((a, b) => basename(a).localeCompare(basename(b), 'en'));

      const nextOverlays = { ...(task.overlayTexts ?? {}), [slotKey]: newText };
      const updated = this.store.updateTask(track, taskId, {
        finalImagePaths: nextFinals,
        qaReports: nextReports,
        overlayTexts: nextOverlays,
        ...(nextSlotSpecs ? { slotRenderSpecs: nextSlotSpecs } : {}),
        ...(isCoverSlot ? { title: newText } : {}),
      });

      const revokedTicketCount = this.ledger.revokePendingTicketsForTask(taskId);

      const gates = validateTaskReadyGates(updated, { taskDir: this.store.taskDir(updated.track, updated.taskId) });
      const contactSheetPath = join(tDir, 'contact_sheet.png');
      await buildContactSheet({ imagePaths: updated.finalImagePaths, outputPath: contactSheetPath });
      const reviewPackHtmlPath = join(tDir, 'review-pack.html');
      const finalStatus: CreatorPostStatus = gates.ok ? 'READY' : 'QA';
      const ready = this.store.updateTask(track, taskId, {
        status: finalStatus,
        contactSheetPath,
        reviewPackHtmlPath,
      });
      generateReviewPackHtml({ task: ready, outputPath: reviewPackHtmlPath, copyAudit: gates.copyAudit });

      if (params.sendToOwnerWeChat && this.opts.sendOwnerWeChat) {
        const cfg = this.opts.readConfig();
        await this.opts.sendOwnerWeChat({
          ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
          text: `【已1秒改字重渲 #${ready.taskId}】第 ${slotIndex} 张图文字已更新为「${newText}」（0 Gemini 消耗，状态=${ready.status}）。\n${formatWeChatReviewPackage(ready)}`,
          imagePath: contactSheetPath,
        }).catch(() => undefined);
      }
      return {
        ok: true,
        outputPath: destPath,
        oldDigest,
        newDigest,
        contentHash: ready.contentHash,
        status: ready.status,
        revokedTicketCount,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await notifyFailure(errMsg);
      return { ok: false, error: errMsg };
    }
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const cfg = this.opts.readConfig();
    const activeStatuses = new Set<CreatorPostStatus>(['DRAFT', 'GENERATING', 'QA', 'WAITING_QUOTA', 'MANUAL_INTERVENTION', 'READY', 'PUBLISHING']);
    const activeTasks = this.store.listTasks().filter((t) => activeStatuses.has(t.status));
    return {
      label: en ? 'Creator Ops' : '创作者运营（抖音 / 小红书）',
      lamps: [{
        label: en ? 'Creator Ops' : '创作运营',
        state: cfg.enabled ? 'online' : 'offline',
        hint: cfg.enabled
          ? (en ? `Active tasks: ${activeTasks.length}` : `进行中任务：${activeTasks.length} 条`)
          : (en ? 'Disabled' : '未启用'),
      }],
      panels: [{
        id: 'status',
        title: en ? 'Creator Ops status' : '创作运营状态',
        getMethods: ['state'],
      }],
      invoke: async (panel, method) => {
        if (panel !== 'status' || method !== 'state') throw new Error(`no method ${panel}.${method}`);
        const liveCfg = this.opts.readConfig();
        const liveActive = this.store.listTasks().filter((t) => activeStatuses.has(t.status));
        return {
          enabled: liveCfg.enabled,
          autonomyLevel: liveCfg.autonomyLevel,
          douyinAutonomousPublish: liveCfg.douyinAutonomousPublish === true,
          douyinAllowAutoPublishAfterCalibration: liveCfg.douyinAllowAutoPublishAfterCalibration === true,
          douyinMaxPostsPerDay: liveCfg.douyinMaxPostsPerDay ?? 1,
          douyinPublishTimeMonSat: liveCfg.douyinPublishTimeMonSat ?? '20:00',
          douyinPublishTimeSun: liveCfg.douyinPublishTimeSun ?? '18:00',
          douyinRequireAiDisclosure: liveCfg.douyinRequireAiDisclosure !== false,
          douyinAccountName: liveCfg.douyinAccountName,
          douyinCliEnabled: this.isDouyinCliEnabled(),
          douyinCliPolicy: liveCfg.douyinCliPolicy,
          xhsCliEnabled: this.isXhsCliEnabled(),
          xhsCliPolicy: liveCfg.xhsCliPolicy,
          xhsTrackEnabled: liveCfg.tracks?.xhs?.enabled !== false,
          activeTaskCount: liveActive.length,
          activeTasks: liveActive.slice(0, 5).map((t) => ({
            taskId: t.taskId,
            track: t.track,
            status: t.status,
            topic: t.topic || t.title || '',
            updatedAt: t.updatedAt,
          })),
        };
      },
      promptDocs: [{
        key: 'worlds.creator.envPrompt',
        title: en ? 'Creator Ops' : '创作者运营',
        description: en ? 'Creator Ops workflow and safety boundaries.' : '创作者运营工作流与安全边界。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
      }],
    };
  }

  resolveDownloadsDir(): string {
    return this.opts.downloadsDir?.trim() ? resolve(this.opts.downloadsDir.trim()) : join(homedir(), 'Downloads');
  }

  resolveChatMediaDir(): string {
    if (this.opts.chatMediaDir?.trim()) return resolve(this.opts.chatMediaDir.trim());
    return join(dirname(resolve(this.opts.workspaceDir)), 'data', 'media');
  }

  resolveImportableMediaRoots(): string[] {
    const candidates = [
      this.resolveDownloadsDir(),
      this.resolveChatMediaDir(),
      join(dirname(resolve(this.opts.workspaceDir)), 'data', 'video', 'media'),
      join(resolve(this.opts.workspaceDir), 'creator-ops'),
    ];
    const roots: string[] = [];
    for (const dir of candidates) {
      try {
        const canonical = existsSync(dir) ? realpathSync(dir) : resolve(dir);
        if (!roots.includes(canonical)) roots.push(canonical);
      } catch {
        const fallback = resolve(dir);
        if (!roots.includes(fallback)) roots.push(fallback);
      }
    }
    return roots;
  }

  resolveBlobHandlePath(rawSource: string): string | null {
    const m = /^log:([a-f0-9]{8,64})$/i.exec(rawSource.trim());
    if (!m) return null;
    const id = m[1]!;
    const mediaDir = this.resolveChatMediaDir();
    if (!existsSync(mediaDir)) return null;
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp3', '.wav', '.m4a', '.mp4']) {
      const candidate = join(mediaDir, `${id}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
    try {
      const entries = readdirSync(mediaDir);
      const found = entries.find((name) => name.toLowerCase().startsWith(`${id.toLowerCase()}.`));
      if (found) return join(mediaDir, found);
    } catch { /* ignore */ }
    return null;
  }

  /** Returns true when any creator-ops task is currently unfinished (used to preserve tool routing across handoffs and prevent mid-task browser close). */
  async maybeRewriteCopy(params: {
    track: CreatorTrack;
    title?: string;
    body?: string;
    tags?: readonly string[];
    voiceoverLines?: readonly string[];
    storyMode?: boolean;
    forceSidecar?: boolean;
    skip?: boolean;
  }): Promise<CreatorCopyRewriteResult | null> {
    if (params.skip) return null;
    const platform = platformForTrack(params.track);
    const localStyleModel = params.track === 'xhs-coffee'
      ? this.resolveDedicatedXhsStyleModel()
      : (this.opts.getLocalStyleModel?.() ?? null);
    const rawBody = typeof params.body === 'string' ? params.body.trim() : '';
    const hasAiSlop = rawBody
      ? auditCreatorCopy({
          platform,
          track: params.track,
          title: params.title?.trim() || '日常',
          body: rawBody,
          tags: params.tags?.length ? params.tags : ['日常'],
        }).errors.some((e) => e.includes('去 AI 味拦截'))
      : false;
    const allowSidecar = params.track === 'xhs-coffee'
      ? Boolean(params.forceSidecar || hasAiSlop)
      : Boolean(localStyleModel || params.forceSidecar || hasAiSlop);
    const sidecarEndpoint = allowSidecar ? (this.opts.getVisionEndpoint?.() ?? null) : null;
    if (!localStyleModel && !sidecarEndpoint) return null;
    return rewriteCreatorCopy({
      platform,
      track: params.track,
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.body !== undefined ? { body: params.body } : {}),
      ...(params.tags ? { tags: params.tags } : {}),
      ...(params.voiceoverLines ? { voiceoverLines: params.voiceoverLines } : {}),
      ...(params.storyMode ? { storyMode: true } : {}),
      localStyleModel,
      sidecarEndpoint,
      extraBanned: this.opts.getExtraBannedPhrases?.() ?? [],
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
    });
  }

  resolveDedicatedXhsStyleModel(): CreatorLocalStyleModel | null {
    const injected = this.opts.getXhsLocalStyleModel?.();
    if (injected && typeof injected.baseUrl === 'string' && injected.baseUrl.trim()) {
      return {
        baseUrl: injected.baseUrl.trim(),
        model: injected.model?.trim() || 'xhs-rewriter-v1-7b',
      };
    }
    const cfg = this.opts.readConfig();
    const baseUrl = typeof cfg.xhsLocalStyleModelUrl === 'string' ? cfg.xhsLocalStyleModelUrl.trim() : '';
    if (!baseUrl) return null;
    const model = typeof cfg.xhsLocalStyleModelName === 'string' && cfg.xhsLocalStyleModelName.trim()
      ? cfg.xhsLocalStyleModelName.trim()
      : 'xhs-rewriter-v1-7b';
    return { baseUrl, model };
  }

  hasActiveUnfinishedTasks(): boolean {
    const activeStatuses = new Set<CreatorPostStatus>(['DRAFT', 'GENERATING', 'QA', 'WAITING_QUOTA', 'MANUAL_INTERVENTION', 'READY', 'PUBLISHING']);
    return this.store.listTasks().some((t) => activeStatuses.has(t.status));
  }

  /**
   * True only when the creator pipeline is actively executing right now:
   * an in-flight pipeline tool call or rerender lock is held, or a task in an executing
   * status (`GENERATING`, `QA`, `PUBLISHING`) advanced within `maxStaleMs`.
   * Idle drafts, pending-approval/buffered `READY` tasks, paused tasks, and stale tasks return false.
   */
  hasRunningCreatorPipeline(opts?: { nowMs?: number; maxStaleMs?: number }): boolean {
    if (this.activePipelineCalls > 0 || this.rerenderLocks.size > 0) return true;
    const nowMs = opts?.nowMs ?? Date.now();
    const maxStaleMs = opts?.maxStaleMs ?? CREATOR_ACTIVE_EXECUTION_TTL_MS;
    return this.store.listTasks().some((t) => {
      if (!CREATOR_ACTIVE_EXECUTION_STATUSES.has(t.status)) return false;
      if (!t.updatedAt) return false;
      const updatedMs = Date.parse(t.updatedAt);
      if (!Number.isFinite(updatedMs)) return false;
      const ageMs = nowMs - updatedMs;
      return ageMs >= -60_000 && ageMs <= maxStaleMs;
    });
  }

  /** Compact single-line summary of unfinished creator tasks so handoffs retain slot progress and healthy Gemini thread URLs. */
  activeTasksSummary(): string {
    const activeStatuses = new Set<CreatorPostStatus>(['DRAFT', 'GENERATING', 'QA', 'WAITING_QUOTA', 'MANUAL_INTERVENTION', 'READY', 'PUBLISHING']);
    const tasks = this.store.listTasks().filter((t) => activeStatuses.has(t.status)).slice(0, 4);
    if (!tasks.length) return '无';
    return tasks.map((t) => {
      const dir = this.store.taskDir(t.track, t.taskId);
      const listImages = (sub: string) => {
        const d = join(dir, sub);
        if (!existsSync(d)) return [];
        try {
          return readdirSync(d).filter((n) => /\.(?:png|jpe?g|webp)$/i.test(n)).sort();
        } catch { return []; }
      };
      const rawFiles = listImages('raw');
      const finalFiles = listImages('final');
      const threadNote = t.geminiThreadUrl ? `, thread=${t.geminiThreadUrl}` : '';
      return `${t.taskId}(${t.track}, ${t.status}, raw=[${rawFiles.join(',') || '空'}], final=[${finalFiles.join(',') || '空'}]${threadNote})`;
    }).join('；');
  }

  envPromptVars(): WorldEnvPromptVars {
    const cfg = this.opts.readConfig();
    const en = this.opts.modelLanguage() === 'en';
    const cliOn = this.isDouyinCliEnabled();
    const douyinChannel = cliOn
      ? (en
        ? ' (Douyin CLI enabled: always call `creator_publish`, `creator_engage`, and `creator_analytics` so the system routes through sau/douyin CLI first instead of manual browser `douyin_prepare_post` / `browser_douyin_ops`.)'
        : '（抖音 CLI 已开启：发布、评论互动、热榜检索与数据拉取一律优先调用 `creator_publish` / `creator_engage` / `creator_analytics`，系统会自动优先走 sau / douyin CLI 通道，不要直接绕过它们去手点浏览器 `douyin_prepare_post` 或 `browser_douyin_ops`。）')
      : '';
    const xhsCliOn = this.isXhsCliEnabled();
    const xhsChannel = xhsCliOn
      ? (en
        ? ' (Xiaohongshu CLI enabled: always call `creator_publish` and `creator_engage` so the system routes through sau/xhs-cli first instead of calling MCP directly.)'
        : '（小红书 CLI 已开启：发布与检索互动一律优先调用 `creator_publish` / `creator_engage`，系统会自动优先走 sau / xhs-cli 通道，不要绕过它们直调 MCP。）')
      : '';
    const playbooks = this.opts.getSkillPlaybooksHint?.()?.trim() ?? '';
    return {
      'creator.autonomyLevel': cfg.autonomyLevel,
      'creator.xhsMcpUrl': cfg.xhsMcpUrl,
      'creator.douyinMcpUrl': cfg.douyinMcpUrl,
      'creator.activeTasks': this.activeTasksSummary(),
      'creator.douyinChannel': douyinChannel,
      'creator.xhsChannel': xhsChannel,
      ...(playbooks ? { 'creator.playbooks': playbooks } : {}),
    };
  }

  assetInventory(): {
    ownerSheets: string[];
    xiNormalSheets: string[];
    xiChibiSheet: string | null;
    xiCasualBody: string | null;
    ownerRefs: string[];
    xiRefs: string[];
    products: string[];
    productWhitebgReady: Record<string, boolean>;
    productWhitebgPaths: Record<string, string | null>;
    scenes: string[];
    sceneAssets: Record<string, { master: string | null; multiAngle: string | null; hasDoc: boolean }>;
  } {
    const base = join(this.opts.workspaceDir, 'creator-ops', 'assets');
    const ownerDir = join(base, 'characters', 'owner');
    const xiDir = join(base, 'characters', 'xi');
    const listTopImages = (dir: string): string[] => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:png|jpe?g|webp)$/i.test(e.name))
        .map((e) => join(dir, e.name))
        .sort();
    };
    const pickKnown = (dir: string, names: readonly string[]): string[] =>
      names.map((n) => join(dir, n)).filter((p) => existsSync(p));

    const ownerSheets = pickKnown(ownerDir, [
      'owner_basebody_turnaround.png',
      'owner_head_hands_details.png',
      'owner_action_hands_sheet.png',
    ]);
    const xiNormalSheets = pickKnown(xiDir, [
      'xi_basebody_turnaround.png',
      'xi_head_details_expressions.png',
      'xi_jellyfish_outfit_sheet.png',
    ]);
    const xiChibiSheet = findFirstExisting(xiDir, ['xi_chibi_ref']);
    const xiCasualBody = findFirstExisting(xiDir, ['xi_casual_body_ref', 'xi_basebody_turnaround']);

    const prodDir = join(base, 'products');
    const products = existsSync(prodDir)
      ? readdirSync(prodDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name).sort()
      : [];
    const productWhitebgReady: Record<string, boolean> = {};
    const productWhitebgPaths: Record<string, string | null> = {};
    for (const slug of products) {
      const found = findFirstExisting(join(prodDir, slug), ['whitebg_01']);
      productWhitebgReady[slug] = Boolean(found);
      productWhitebgPaths[slug] = found;
    }

    const sceneDir = join(base, 'scenes');
    const scenes = existsSync(sceneDir)
      ? readdirSync(sceneDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name).sort()
      : [];
    const sceneAssets: Record<string, { master: string | null; multiAngle: string | null; hasDoc: boolean }> = {};
    for (const slug of scenes) {
      const dir = join(sceneDir, slug);
      sceneAssets[slug] = {
        master: findFirstExisting(dir, ['scene_master']),
        multiAngle: findFirstExisting(dir, ['scene_angles_2x2', 'scene_angles_3x3']),
        hasDoc: existsSync(join(dir, 'scene.md')),
      };
    }

    return {
      ownerSheets,
      xiNormalSheets,
      xiChibiSheet,
      xiCasualBody,
      ownerRefs: listTopImages(ownerDir),
      xiRefs: listTopImages(xiDir),
      products,
      productWhitebgReady,
      productWhitebgPaths,
      scenes,
      sceneAssets,
    };
  }

  static readonly MAX_RECEIPT_CHARS = 7_500;

  compactTaskForReceipt(task: CreatorPostTask): Record<string, unknown> {
    const qaSummary = task.qaReports
      ? Object.fromEntries(Object.entries(task.qaReports).map(([k, r]) => [k, {
          passed: r.passed,
          schemaVersion: r.schemaVersion,
          failedDimensions: r.failedDimensions,
          ...(r.imageDigest ? { imageDigest: r.imageDigest } : {}),
          ...(r.rawSummary ? { summary: r.rawSummary.slice(0, 140) } : {}),
        }]))
      : undefined;
    const slotSummary = task.slotHistory
      ? Object.fromEntries(Object.entries(task.slotHistory).map(([k, h]) => {
          const latest = h.records[h.records.length - 1];
          return [k, {
            attempts: h.attempts ?? h.records.length,
            ...(latest ? { latestPassed: latest.passed, latestMode: latest.mode, latestFailedDimensions: latest.failedDimensions } : {}),
          }];
        }))
      : undefined;
    const compactLessons = task.experienceLessonsUsed?.length
      ? task.experienceLessonsUsed.slice(0, 3).map((l) => (l.length > 120 ? `${l.slice(0, 117)}...` : l))
      : undefined;
    return {
      ...task,
      ...(qaSummary ? { qaReports: qaSummary } : {}),
      ...(slotSummary ? { slotHistory: slotSummary } : {}),
      ...(compactLessons ? { experienceLessonsUsed: compactLessons } : {}),
    };
  }

  summarizeTaskForList(task: CreatorPostTask): Record<string, unknown> {
    const qaValues = Object.values(task.qaReports ?? {});
    return {
      taskId: task.taskId,
      track: task.track,
      platform: task.platform,
      status: task.status,
      targetAccount: task.targetAccount,
      title: task.title,
      finalImageCount: task.finalImagePaths.length,
      qaPassedCount: qaValues.filter((r) => r.passed).length,
      qaTotalCount: qaValues.length,
      ...(task.scheduledAt ? { scheduledAt: task.scheduledAt } : {}),
      ...(task.postUrl ? { postUrl: task.postUrl } : {}),
      updatedAt: task.updatedAt,
    };
  }

  /**
   * Field-level JSON-safe pruning so tool receipts NEVER exceed `MAX_RECEIPT_CHARS` (7,500)
   * while ALWAYS remaining valid, parseable JSON (zero mid-JSON string slicing).
   */
  serializeBoundedJson(payload: unknown, fallbackOnExtreme: Record<string, unknown>): string {
    const pretty = JSON.stringify(payload, null, 2);
    if (pretty.length <= CreatorWorldBase.MAX_RECEIPT_CHARS) return pretty;
    const compact = JSON.stringify(payload);
    if (compact.length <= CreatorWorldBase.MAX_RECEIPT_CHARS) return compact;

    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const cloned: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
      const prunedFields: string[] = [];

      // Priority 1: drop non-core bulky preview fields
      const droppableKeys = ['slotsSnapshot', 'promptPreview', 'rawSummary', 'reviewText', 'recalledLessons', 'experienceLessonsUsed'];
      for (const key of droppableKeys) {
        if (key in cloned) {
          delete cloned[key];
          prunedFields.push(key);
          const candidate = JSON.stringify({ ...cloned, _receiptPruned: prunedFields });
          if (candidate.length <= CreatorWorldBase.MAX_RECEIPT_CHARS) return candidate;
        }
      }

      // Priority 2: compact nested verbose strings & arrays while preserving valid JSON
      const trimDeep = (val: unknown, maxStrLen: number, maxArrayLen: number, depth = 0): unknown => {
        if (typeof val === 'string') {
          return val.length > maxStrLen ? `${val.slice(0, Math.max(24, maxStrLen - 12))}...[pruned]` : val;
        }
        if (Array.isArray(val)) {
          if (depth >= 4) return `[array:${val.length}]`;
          const head = val.slice(0, maxArrayLen).map((item) => trimDeep(item, maxStrLen, maxArrayLen, depth + 1));
          if (val.length > maxArrayLen) head.push({ _omittedItems: val.length - maxArrayLen });
          return head;
        }
        if (val && typeof val === 'object') {
          if (depth >= 4) return '[object:pruned]';
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            out[k] = trimDeep(v, maxStrLen, maxArrayLen, depth + 1);
          }
          return out;
        }
        return val;
      };

      for (const [maxStr, maxArr] of [[900, 12], [400, 8], [180, 5], [80, 3]] as const) {
        const trimmed = trimDeep(cloned, maxStr, maxArr) as Record<string, unknown>;
        const candidate = JSON.stringify({ ...trimmed, _receiptPruned: prunedFields.length ? prunedFields : ['deep_fields'] });
        if (candidate.length <= CreatorWorldBase.MAX_RECEIPT_CHARS) return candidate;
      }
    }

    const safeFallback = JSON.stringify({ ...fallbackOnExtreme, _receiptTruncated: true });
    if (safeFallback.length <= CreatorWorldBase.MAX_RECEIPT_CHARS) return safeFallback;
    return JSON.stringify({ ok: Boolean(fallbackOnExtreme.ok), _receiptTruncated: true });
  }

  applyMetricsSnapshotAndFeedback(
    track: CreatorTrack,
    task: CreatorPostTask,
    rawMetrics: unknown,
  ): {
    ok: true;
    engagementScore: number;
    snapshot: DouyinMetricsSnapshot;
    growthFeedback: DouyinPerformanceFeedbackResult | null;
    task: CreatorPostTask;
  } | { ok: false; error: string } {
    if (!rawMetrics || typeof rawMetrics !== 'object' || Array.isArray(rawMetrics)) {
      return { ok: false, error: 'metrics object is required' };
    }
    const m = rawMetrics as Record<string, unknown>;
    const fields = ['views', 'likes', 'comments', 'collections', 'shares'] as const;
    const parsed: Record<(typeof fields)[number], number> = {
      views: 0,
      likes: 0,
      comments: 0,
      collections: 0,
      shares: 0,
    };
    for (const field of fields) {
      const val = Number(m[field]);
      if (!Number.isFinite(val) || val < 0) {
        return { ok: false, error: `metrics.${field} must be a non-negative finite number` };
      }
      parsed[field] = Math.round(val);
    }
    const rawTs = typeof m.capturedAt === 'string' && m.capturedAt.trim()
      ? m.capturedAt.trim()
      : (typeof m.recordedAt === 'string' && m.recordedAt.trim() ? m.recordedAt.trim() : new Date().toISOString());
    const snap: DouyinMetricsSnapshot = {
      recordedAt: rawTs,
      views: parsed.views,
      likes: parsed.likes,
      comments: parsed.comments,
      collections: parsed.collections,
      shares: parsed.shares,
    };
    const saved = this.store.updateTask(track, task.taskId, {
      metricsSnapshots: [...task.metricsSnapshots, snap],
    });
    const engagementScore = Number((
      snap.collections * 3
      + snap.comments * 2.5
      + snap.shares * 2
      + snap.likes
    ).toFixed(2));
    const growthFeedback = track === 'douyin-companion'
      ? (this.opts.recordDouyinGrowthFeedback?.({
          taskId: saved.taskId,
          engagementScore,
          views: snap.views,
          ...(saved.sourceRecipeIds?.length ? { recipeIds: saved.sourceRecipeIds } : {}),
        }) ?? null)
      : null;
    if (track === 'douyin-companion' && (saved.visualThemeId || saved.templateIdsUsed?.length)) {
      this.experienceLog?.record({
        category: 'douyin_metrics',
        provider: 'douyin',
        taskSlug: saved.taskId,
        summary: `抖音视觉风格互动反馈：theme=${saved.visualThemeId ?? 'default'}，templates=[${(saved.templateIdsUsed ?? []).join(',')}]，score=${engagementScore}`,
        lesson: `视觉组合（主题 ${saved.visualThemeId ?? 'default'} / 模板 ${(saved.templateIdsUsed ?? []).join(', ') || 'legacy'}）获得互动分 ${engagementScore}（播放 ${snap.views}）。`,
        outcome: 'verified',
      });
    }
    this.opts.onOutcome?.({
      track,
      outcome: engagementScore >= 30 ? 'analytics_up' : 'analytics_flat',
      taskId: saved.taskId,
      summary: `播放 ${snap.views} / 互动分 ${engagementScore}`,
    });
    return { ok: true, engagementScore, snapshot: snap, growthFeedback, task: saved };
  }

  /**
   * Aggregates top-performing Douyin visual themes & templates from historical metrics snapshots
   * as a soft recommendation for `creator_storyboard(action="get_prompt")`. Strictly isolated to `douyin-companion`.
   */
  computeDouyinVisualStyleHint(): { topThemes: Array<{ themeId: string; avgScore: number; count: number }>; topTemplates: Array<{ templateId: string; avgScore: number; count: number }> } | null {
    const tasks = this.store.listTasks('douyin-companion').filter((t) => t.metricsSnapshots.length > 0 && (t.visualThemeId || t.templateIdsUsed?.length));
    if (!tasks.length) return null;
    const themeStats = new Map<string, { sum: number; count: number }>();
    const templateStats = new Map<string, { sum: number; count: number }>();
    for (const t of tasks) {
      const latest = t.metricsSnapshots[t.metricsSnapshots.length - 1]!;
      const score = latest.collections * 3 + latest.comments * 2.5 + latest.shares * 2 + latest.likes;
      if (t.visualThemeId) {
        const prev = themeStats.get(t.visualThemeId) ?? { sum: 0, count: 0 };
        themeStats.set(t.visualThemeId, { sum: prev.sum + score, count: prev.count + 1 });
      }
      for (const tmpl of t.templateIdsUsed ?? []) {
        const prev = templateStats.get(tmpl) ?? { sum: 0, count: 0 };
        templateStats.set(tmpl, { sum: prev.sum + score, count: prev.count + 1 });
      }
    }
    const topThemes = [...themeStats.entries()]
      .map(([themeId, s]) => ({ themeId, avgScore: Number((s.sum / s.count).toFixed(2)), count: s.count }))
      .sort((a, b) => b.avgScore - a.avgScore)
      .slice(0, 3);
    const topTemplates = [...templateStats.entries()]
      .map(([templateId, s]) => ({ templateId, avgScore: Number((s.sum / s.count).toFixed(2)), count: s.count }))
      .sort((a, b) => b.avgScore - a.avgScore)
      .slice(0, 4);
    return topThemes.length || topTemplates.length ? { topThemes, topTemplates } : null;
  }

  ok(payload: unknown): ToolOutcome {
    if (typeof payload === 'string') {
      return { text: payload.length > CreatorWorldBase.MAX_RECEIPT_CHARS ? `${payload.slice(0, CreatorWorldBase.MAX_RECEIPT_CHARS - 24)}\n...[truncated]` : payload };
    }
    return { text: this.serializeBoundedJson(payload, { ok: true }) };
  }

  fail(message: string, extra?: Record<string, unknown>): ToolOutcome {
    if (!extra) return { text: `Error: ${message}`, failed: true };
    return {
      text: this.serializeBoundedJson({ ok: false, error: message, ...extra }, { ok: false, error: message.slice(0, 500) }),
      failed: true,
    };
  }

  createSharedHandlers(): Record<
    string,
    (args: Record<string, unknown>, toolCtx: ToolCallContext) => Promise<ToolOutcome>
  > {
    return {
      creator_status: async (args) => {
        const cfg = this.opts.readConfig();
        const preflight = args.includePreflight === true
          ? await checkCreatorNetworkPreflight({
              resolveRoute: this.opts.resolveRoute,
              proxyHandlesDomesticDirect: cfg.proxyHandlesDomesticDirect,
              probeLiveEgress: !this.opts.resolveRoute,
              ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
            })
          : undefined;
        const activeStatuses = new Set<CreatorPostStatus>(['DRAFT', 'GENERATING', 'QA', 'WAITING_QUOTA', 'MANUAL_INTERVENTION', 'READY', 'PUBLISHING']);
        const activeTracks = [...new Set(this.store.listTasks().filter((t) => activeStatuses.has(t.status)).map((t) => t.track))];
        const activeTrackSops: Partial<Record<CreatorTrack, string>> = {};
        for (const t of activeTracks) {
          const sop = readCreatorTrackSop(t);
          if (sop) activeTrackSops[t] = sop;
        }
        const cli = this.getDouyinCliAdapter();
        const douyinCliDoctor = cli && args.includePreflight === true ? await cli.doctor() : undefined;
        const xhsCli = this.getXhsCliAdapter();
        const xhsCliDoctor = xhsCli && args.includePreflight === true ? await xhsCli.doctor() : undefined;
        return this.ok({
          enabled: cfg.enabled,
          autonomyLevel: cfg.autonomyLevel,
          publishRequiresOwnerApproval: publishRequiresOwnerApproval(cfg.autonomyLevel, { allowUnattendedL3: cfg.allowUnattendedL3 }),
          douyinAutonomousPublish: cfg.douyinAutonomousPublish === true,
          douyinAllowAutoPublishAfterCalibration: cfg.douyinAllowAutoPublishAfterCalibration === true,
          douyinMaxPostsPerDay: cfg.douyinMaxPostsPerDay ?? 1,
          douyinPublishTimeMonSat: cfg.douyinPublishTimeMonSat ?? '20:00',
          douyinPublishTimeSun: cfg.douyinPublishTimeSun ?? '18:00',
          douyinRequireAiDisclosure: cfg.douyinRequireAiDisclosure !== false,
          douyinPostPublishShare: cfg.douyinPostPublishShare !== false,
          xhsRequireAiDisclosure: cfg.xhsRequireAiDisclosure === true,
          xhsPreferredPublishTime: cfg.xhsPreferredPublishTime ?? '19:30',
          xhsMcpUrl: cfg.xhsMcpUrl,
          douyinMcpUrl: cfg.douyinMcpUrl,
          sauFallbackEnabled: cfg.sauFallbackEnabled,
          ...(cli ? {
            douyinCli: {
              enabled: true,
              policy: cli.policy,
              publishProvider: cli.publishProvider,
              opsProvider: cli.opsProvider,
              ...(douyinCliDoctor ? { doctor: douyinCliDoctor } : {}),
            },
          } : {}),
          ...(xhsCli ? {
            xhsCli: {
              enabled: true,
              policy: xhsCli.policy,
              publishProvider: xhsCli.publishProvider,
              opsProvider: xhsCli.opsProvider,
              ...(xhsCliDoctor ? { doctor: xhsCliDoctor } : {}),
            },
          } : {}),
          cookieHealth: this.cookieMonitor.snapshot(),
          assets: this.assetInventory(),
          taskCounts: {
            xhsCoffee: this.store.listTasks('xhs-coffee').length,
            douyinCompanion: this.store.listTasks('douyin-companion').length,
          },
          ...(Object.keys(activeTrackSops).length ? { activeTrackSops } : {}),
          ...(preflight ? { networkPreflight: preflight } : {}),
        });
      },

      creator_task: async (args) => {
        const action = String(args.action ?? '');
        const track = args.track === 'xhs-coffee' || args.track === 'douyin-companion' ? args.track : undefined;
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';

        if (action === 'list') {
          return this.ok({ tasks: this.store.listTasks(track).map((t) => this.summarizeTaskForList(t)) });
        }
        if (action === 'get') {
          if (!taskId) return this.fail('taskId is required for get');
          const task = this.store.getTask(taskId, track);
          return task ? this.ok(this.compactTaskForReceipt(task)) : this.fail(`task not found: ${taskId}`);
        }
        if (action === 'list_downloads') {
          const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 25;
          const limit = Math.max(1, Math.min(60, limitRaw));
          const includeChatMedia = args.includeChatMedia !== false;
          const allowedExts = new Set([
            '.png', '.jpg', '.jpeg', '.webp', '.gif',
            '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg',
            '.mp4', '.mov',
            '.md', '.txt', '.json', '.csv', '.pdf',
          ]);
          const kindOf = (ext: string): 'image' | 'audio' | 'video' | 'text' | 'document' => {
            if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
            if (['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'].includes(ext)) return 'audio';
            if (['.mp4', '.mov'].includes(ext)) return 'video';
            if (['.md', '.txt', '.json', '.csv'].includes(ext)) return 'text';
            return 'document';
          };
          const items: Array<{
            name: string;
            path: string;
            kind: 'image' | 'audio' | 'video' | 'text' | 'document';
            bytes: number;
            mtimeMs: number;
            mtimeIso: string;
            source: 'downloads' | 'chat_media';
          }> = [];
          const scanDir = (dir: string, source: 'downloads' | 'chat_media') => {
            if (!existsSync(dir)) return;
            let entries: string[];
            try { entries = readdirSync(dir); } catch { return; }
            for (const name of entries) {
              if (!name || name.startsWith('.')) continue;
              const ext = extname(name).toLowerCase();
              if (!allowedExts.has(ext)) continue;
              const full = join(dir, name);
              try {
                const lst = lstatSync(full);
                if (!lst.isFile() || lst.isSymbolicLink() || lst.size < 1) continue;
                items.push({
                  name,
                  path: realpathSync(full),
                  kind: kindOf(ext),
                  bytes: lst.size,
                  mtimeMs: lst.mtimeMs,
                  mtimeIso: new Date(lst.mtimeMs).toISOString(),
                  source,
                });
              } catch { /* skip unreadable entries */ }
            }
          };
          const downloadsDir = this.resolveDownloadsDir();
          const chatMediaDir = this.resolveChatMediaDir();
          scanDir(downloadsDir, 'downloads');
          if (includeChatMedia) scanDir(chatMediaDir, 'chat_media');
          items.sort((a, b) => b.mtimeMs - a.mtimeMs);
          return this.ok({
            downloadsDir,
            ...(includeChatMedia ? { chatMediaDir } : {}),
            count: Math.min(items.length, limit),
            totalFound: items.length,
            files: items.slice(0, limit).map(({ mtimeMs: _m, ...rest }) => rest),
          });
        }
        if (action === 'read_download') {
          const rawSource = typeof args.sourcePath === 'string' ? args.sourcePath.trim() : '';
          if (!rawSource) return this.fail('sourcePath is required for read_download');
          const downloadsDir = this.resolveDownloadsDir();
          const candidatePath = rawSource.startsWith('/') ? rawSource : join(downloadsDir, rawSource);
          if (!existsSync(candidatePath)) return this.fail(`file does not exist: ${candidatePath}`);
          const ext = extname(candidatePath).toLowerCase();
          if (!['.md', '.txt', '.json', '.csv'].includes(ext)) {
            return this.fail('read_download only supports read-only text files (.md/.txt/.json/.csv)');
          }
          let realFile: string;
          let realDownloads: string;
          try {
            const lst = lstatSync(candidatePath);
            if (!lst.isFile() || lst.isSymbolicLink()) {
              return this.fail('read_download only reads regular non-symlink files');
            }
            realFile = realpathSync(candidatePath);
            realDownloads = existsSync(downloadsDir) ? realpathSync(downloadsDir) : resolve(downloadsDir);
          } catch {
            return this.fail(`unable to inspect file: ${candidatePath}`);
          }
          if (realFile !== realDownloads && !realFile.startsWith(`${realDownloads}${sep}`)) {
            return this.fail(`read_download is restricted to ${realDownloads}`);
          }
          const st = statSync(realFile);
          if (st.size > 512 * 1024) {
            return this.fail(`file too large to read directly (${st.size} bytes > 512KB)`);
          }
          const content = readFileSync(realFile, 'utf8');
          const truncated = content.length > 16_000;
          return this.ok({
            path: realFile,
            bytes: st.size,
            truncated,
            content: truncated ? `${content.slice(0, 16_000)}\n...(truncated)` : content,
          });
        }
        if (action === 'import_media') {
          const rawSourceInput = typeof args.sourcePath === 'string' ? args.sourcePath.trim() : '';
          let targetRel = typeof args.targetRelativePath === 'string' ? args.targetRelativePath.trim() : '';
          const slotKey = typeof args.slotKey === 'string' && args.slotKey.trim()
            ? normalizeCreatorSlotKey(args.slotKey.trim())
            : '';
          if (!rawSourceInput) {
            return this.fail('sourcePath is required for import_media (absolute path or log:<hex> chat attachment handle)');
          }
          const resolvedHandlePath = this.resolveBlobHandlePath(rawSourceInput);
          const downloadsDir = this.resolveDownloadsDir();
          const sourcePath = resolvedHandlePath
            ?? (rawSourceInput.startsWith('~/') ? join(homedir(), rawSourceInput.slice(2))
              : (!rawSourceInput.startsWith('/') && existsSync(join(downloadsDir, rawSourceInput))
                ? join(downloadsDir, rawSourceInput)
                : rawSourceInput));
          if (!existsSync(sourcePath)) {
            return this.fail(`sourcePath does not exist: ${rawSourceInput}`);
          }
          const mediaRe = /\.(?:png|jpe?g|webp|mp3|wav|m4a|aac|flac|ogg|mp4|mov)$/i;
          if (!mediaRe.test(sourcePath)) {
            return this.fail('import_media only supports image (png/jpg/webp), audio (mp3/wav/m4a/aac/flac/ogg), or video (mp4/mov) files');
          }
          if (!targetRel && track && taskId) {
            const srcExt = extname(sourcePath).toLowerCase() || '.jpg';
            const stem = slotKey || basename(sourcePath, extname(sourcePath)).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'imported';
            targetRel = `${track}/posts/${taskId}/raw/${stem}${srcExt}`;
          }
          if (!targetRel) {
            return this.fail('targetRelativePath is required for import_media (or pass track + taskId + optional slotKey)');
          }
          if (!mediaRe.test(targetRel)) {
            return this.fail('targetRelativePath must end with a supported image/audio/video extension');
          }
          const realSource = realpathSync(sourcePath);
          const stat = statSync(realSource);
          if (!stat.isFile() || stat.size < 64) {
            return this.fail(`sourcePath is not a valid media file: ${sourcePath}`);
          }
          const allowedRoots = this.resolveImportableMediaRoots();
          const fromAllowedRoot = allowedRoots.some((root) => realSource === root || realSource.startsWith(`${root}${sep}`));
          if (!fromAllowedRoot) {
            return this.fail(`sourcePath is outside allowed read-only import directories (Downloads / data/media / video/media / creator-ops): ${sourcePath}`);
          }
          const creatorRoot = resolve(this.opts.workspaceDir, 'creator-ops');
          mkdirSync(creatorRoot, { recursive: true });
          const realCreatorRoot = realpathSync(creatorRoot);
          const destPath = resolve(realCreatorRoot, targetRel);
          if (destPath !== realCreatorRoot && !destPath.startsWith(`${realCreatorRoot}${sep}`)) {
            return this.fail(`targetRelativePath escapes workspace/creator-ops/: ${targetRel}`);
          }
          mkdirSync(dirname(destPath), { recursive: true });
          copyFileSync(realSource, destPath);
          return this.ok({
            ok: true,
            sourcePath: realSource,
            targetPath: destPath,
            bytes: stat.size,
            ...(slotKey ? { slotKey } : {}),
            ...(resolvedHandlePath ? { resolvedFromHandle: rawSourceInput } : {}),
          });
        }
        if (!track || !taskId) return this.fail('track and taskId are required');

        if (action === 'init') {
          const cfg = this.opts.readConfig();
          const defaultAcc = track === 'xhs-coffee' ? cfg.xhsAccountName : cfg.douyinAccountName;
          const rawGrowthIds = Array.isArray(args.sourceGrowthNodeIds)
            ? args.sourceGrowthNodeIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()).slice(0, 5)
            : [];
          const rawRecipeIds = Array.isArray(args.sourceRecipeIds)
            ? args.sourceRecipeIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()).slice(0, 5)
            : [];
          const allowGrowth = track === 'douyin-companion';
          const growthWarning = !allowGrowth && (rawGrowthIds.length > 0 || rawRecipeIds.length > 0)
            ? 'xhs-coffee track strictly isolates coffee content; sourceGrowthNodeIds/sourceRecipeIds ignored'
            : undefined;
          const rawTags = Array.isArray(args.tags) ? args.tags.filter((x): x is string => typeof x === 'string') : undefined;
          let finalBody = typeof args.body === 'string' ? args.body : undefined;
          let styleRewriteMeta: { rewritten: boolean; route: string } | undefined;
          if (finalBody && finalBody.trim()) {
            const hasDedicatedXhsRewriter = track === 'xhs-coffee' && Boolean(this.resolveDedicatedXhsStyleModel());
            const xhsNaturalPass = track === 'xhs-coffee'
              && !hasDedicatedXhsRewriter
              && args.forceStyleRewrite !== true
              && auditCreatorCopy({
                platform: platformForTrack(track),
                track,
                title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '咖啡日常',
                body: finalBody,
                tags: rawTags?.length ? rawTags : ['咖啡日常'],
              }).passed;
            if (!xhsNaturalPass) {
              const rw = await this.maybeRewriteCopy({
                track,
                ...(typeof args.title === 'string' ? { title: args.title } : {}),
                body: finalBody,
                ...(rawTags ? { tags: rawTags } : {}),
                skip: args.skipStyleRewrite === true,
              });
              if (rw?.bodyRewritten) {
                finalBody = rw.body;
                styleRewriteMeta = { rewritten: true, route: rw.route };
              }
            }
          }
          const explicitTargetAcc = typeof args.targetAccount === 'string' && args.targetAccount.trim() ? args.targetAccount.trim() : '';
          const normAcc = (v?: string) => String(v ?? '').trim().replace(/^@+/, '').toLowerCase();
          const accountMismatchWarning = explicitTargetAcc && defaultAcc && normAcc(explicitTargetAcc) !== normAcc(defaultAcc)
            ? `传入 targetAccount（${explicitTargetAcc}）与轨道配置账号（${defaultAcc}）不一致，发布前请确认以免触发 PRE_PUBLISH_ABORT。`
            : undefined;
          const res = this.store.initTask({
            taskId,
            track,
            targetAccount: explicitTargetAcc || defaultAcc,
            ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
            ...(typeof args.title === 'string' ? { title: args.title } : {}),
            ...(finalBody !== undefined ? { body: finalBody } : {}),
            ...(rawTags ? { tags: rawTags } : {}),
            ...(typeof args.roleplay === 'string' ? { roleplay: args.roleplay as CreatorRoleplaySlot } : {}),
            ...(typeof args.storyboardId === 'string' ? { storyboardId: args.storyboardId as CreatorStoryboardId } : {}),
            ...(typeof args.styleId === 'string' ? { styleId: args.styleId as CreatorPhotoStyleId } : {}),
            ...(typeof args.music === 'string' ? { music: args.music } : {}),
            ...(allowGrowth && rawGrowthIds.length ? { sourceGrowthNodeIds: rawGrowthIds } : {}),
            ...(allowGrowth && typeof args.sourceGrowthCategory === 'string' && args.sourceGrowthCategory.trim()
              ? { sourceGrowthCategory: args.sourceGrowthCategory.trim() }
              : {}),
            ...(allowGrowth && rawRecipeIds.length ? { sourceRecipeIds: rawRecipeIds } : {}),
          }, this.experienceLog);
          if (allowGrowth && rawGrowthIds.length) {
            const initTaskDir = this.store.taskDir(track, res.task.taskId);
            const contentPillar = loadStoryboardContract(initTaskDir)?.contentPillar ?? loadStoryScript(initTaskDir)?.pillar ?? null;
            this.opts.markDouyinGrowthConsumed?.({
              nodeIds: rawGrowthIds,
              taskId: res.task.taskId,
              status: res.task.status === 'PUBLISHED' ? 'published' : 'reserved',
              ...(res.task.postId ? { postId: res.task.postId } : {}),
              ...(contentPillar ? { contentPillar } : {}),
            });
          }
          if (res.task.status === 'PUBLISHED') {
            this.opts.onOutcome?.({
              track,
              outcome: 'published',
              taskId: res.task.taskId,
              summary: res.task.title || res.task.topic,
            });
          }
          const trackSop = readCreatorTrackSop(track);
          return this.ok({
            ...res,
            ...(trackSop ? { trackSop } : {}),
            ...(growthWarning ? { growthWarning } : {}),
            ...(accountMismatchWarning ? { accountMismatchWarning } : {}),
            ...(styleRewriteMeta ? { styleRewrite: styleRewriteMeta } : {}),
          });
        }

        if (action === 'update') {
          if (args.status === 'READY') {
            return this.fail('status "READY" cannot be set via creator_task(action="update"); run creator_prepare_review after passing 8-dimension QA and copy-guard');
          }
          const existingTask = this.store.getTask(taskId, track);
          if (existingTask?.status === 'MANUAL_INTERVENTION' && typeof args.status === 'string' && args.status !== 'MANUAL_INTERVENTION') {
            return this.fail(
              existingTask.manualInterventionReason || `task #${taskId} is in MANUAL_INTERVENTION; cannot unlock status via creator_task(action="update"). Use recover_manual_intervention with ownerApproved=true.`,
              { code: 'manual_intervention_blocked', taskId, track, status: 'MANUAL_INTERVENTION' },
            );
          }
          const rawGrowthIds = Array.isArray(args.sourceGrowthNodeIds)
            ? args.sourceGrowthNodeIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()).slice(0, 5)
            : [];
          const rawRecipeIds = Array.isArray(args.sourceRecipeIds)
            ? args.sourceRecipeIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()).slice(0, 5)
            : [];
          const allowGrowth = track === 'douyin-companion';
          const nextTags = Array.isArray(args.tags) ? args.tags.filter((x): x is string => typeof x === 'string') : undefined;
          let nextBody = typeof args.body === 'string' ? args.body : undefined;
          let styleRewriteMeta: { rewritten: boolean; route: string } | undefined;
          if (nextBody && nextBody.trim()) {
            const hasDedicatedXhsRewriter = track === 'xhs-coffee' && Boolean(this.resolveDedicatedXhsStyleModel());
            const xhsNaturalPass = track === 'xhs-coffee'
              && !hasDedicatedXhsRewriter
              && args.forceStyleRewrite !== true
              && auditCreatorCopy({
                platform: platformForTrack(track),
                track,
                title: (typeof args.title === 'string' ? args.title : existingTask?.title)?.trim() || '咖啡日常',
                body: nextBody,
                tags: (nextTags ?? existingTask?.tags)?.length ? (nextTags ?? existingTask?.tags)! : ['咖啡日常'],
              }).passed;
            if (!xhsNaturalPass) {
              const rw = await this.maybeRewriteCopy({
                track,
                title: typeof args.title === 'string' ? args.title : existingTask?.title,
                body: nextBody,
                tags: nextTags ?? existingTask?.tags,
                skip: args.skipStyleRewrite === true,
              });
              if (rw?.bodyRewritten) {
                nextBody = rw.body;
                styleRewriteMeta = { rewritten: true, route: rw.route };
              }
            }
          }
          const updated = this.store.updateTask(track, taskId, {
            ...(typeof args.targetAccount === 'string' ? { targetAccount: args.targetAccount.trim() } : {}),
            ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
            ...(typeof args.title === 'string' ? { title: args.title } : {}),
            ...(nextBody !== undefined ? { body: nextBody } : {}),
            ...(nextTags ? { tags: nextTags } : {}),
            ...(typeof args.roleplay === 'string' ? { roleplay: args.roleplay as CreatorRoleplaySlot } : {}),
            ...(typeof args.storyboardId === 'string' ? { storyboardId: args.storyboardId as CreatorStoryboardId } : {}),
            ...(typeof args.styleId === 'string' ? { styleId: args.styleId as CreatorPhotoStyleId } : {}),
            ...(typeof args.music === 'string' ? { music: args.music } : {}),
            ...(typeof args.geminiThreadUrl === 'string' ? { geminiThreadUrl: args.geminiThreadUrl } : {}),
            ...(args.lockedImageBackend === 'flow' || args.lockedImageBackend === 'gemini' ? { lockedImageBackend: args.lockedImageBackend } : {}),
            ...(args.visualBible && typeof args.visualBible === 'object' && !Array.isArray(args.visualBible) ? { visualBible: args.visualBible as CreatorPostTask['visualBible'] } : {}),
            ...(args.audioHealthReport && typeof args.audioHealthReport === 'object' && !Array.isArray(args.audioHealthReport) ? { audioHealthReport: args.audioHealthReport as Record<string, unknown> } : {}),
            ...(args.calibrationState && typeof args.calibrationState === 'object' && !Array.isArray(args.calibrationState) ? { calibrationState: args.calibrationState as Record<string, unknown> } : {}),
            ...(typeof args.status === 'string' ? { status: args.status as CreatorPostStatus } : {}),
            ...(allowGrowth && rawGrowthIds.length ? { sourceGrowthNodeIds: rawGrowthIds } : {}),
            ...(allowGrowth && typeof args.sourceGrowthCategory === 'string' && args.sourceGrowthCategory.trim()
              ? { sourceGrowthCategory: args.sourceGrowthCategory.trim() }
              : {}),
            ...(allowGrowth && rawRecipeIds.length ? { sourceRecipeIds: rawRecipeIds } : {}),
          });
          if (allowGrowth && updated.sourceGrowthNodeIds?.length && (updated.status === 'PUBLISHED' || rawGrowthIds.length > 0)) {
            const updTaskDir = this.store.taskDir(track, updated.taskId);
            const contentPillar = loadStoryboardContract(updTaskDir)?.contentPillar ?? loadStoryScript(updTaskDir)?.pillar ?? null;
            this.opts.markDouyinGrowthConsumed?.({
              nodeIds: updated.sourceGrowthNodeIds,
              taskId: updated.taskId,
              status: updated.status === 'PUBLISHED' ? 'published' : 'reserved',
              ...(updated.postId ? { postId: updated.postId } : {}),
              ...(contentPillar ? { contentPillar } : {}),
            });
          }
          if (updated.status === 'PUBLISHED') {
            this.opts.onOutcome?.({
              track,
              outcome: 'published',
              taskId: updated.taskId,
              summary: updated.title || updated.topic,
            });
          }
          return this.ok({
            ...this.compactTaskForReceipt(updated),
            ...(styleRewriteMeta ? { styleRewrite: styleRewriteMeta } : {}),
          });
        }

        if (action === 'sync_final') {
          const preTask = this.store.getTask(taskId, track);
          if (preTask?.status === 'MANUAL_INTERVENTION') {
            return this.fail(
              preTask.manualInterventionReason || `task #${taskId} is in MANUAL_INTERVENTION; owner approval is required before syncing final images`,
              { code: 'manual_intervention_blocked', taskId, track, status: 'MANUAL_INTERVENTION' },
            );
          }
          const srcs = Array.isArray(args.sourceImagePaths)
            ? args.sourceImagePaths.filter((x): x is string => typeof x === 'string')
            : [];
          if (!srcs.length) return this.fail('sourceImagePaths is required for sync_final');
          const unverifiedSlots: string[] = [];
          const qaEntries = Object.entries(preTask?.qaReports ?? {});
          for (let idx = 0; idx < srcs.length; idx++) {
            const slotKey = `slot_${String(idx + 1).padStart(2, '0')}`;
            const matching = qaEntries.filter(([k]) => normalizeCreatorSlotKey(k) === slotKey);
            if (!matching.some(([, r]) => r?.passed === true) && matching.some(([, r]) => r?.passed === false)) {
              return this.fail(
                `qa_failed_slot_blocked: ${slotKey} failed QA and has no passing attempt; fix and re-run creator_qa before syncing to final/`,
                { code: 'qa_failed_slot_blocked', taskId, track, slotKey },
              );
            }
            if (matching.length === 0) {
              unverifiedSlots.push(slotKey);
            }
          }
          let synced = this.store.syncFinalImages(track, taskId, srcs);
          const autoUpscaledFinals: Array<{ slotKey: string; from: string; to: string; outputPath: string; model: string }> = [];
          const autoUpscaleSkipped: Array<{ slotKey: string; reason: string }> = [];

          if (args.autoUpscaleLowRes !== false && synced.finalImagePaths.length > 0) {
            const upscaleFn = this.opts.upscaleSlideImpl ?? upscaleImageWithUpscayl;
            const taskDir = this.store.taskDir(track, taskId);
            const finalDir = join(taskDir, 'final');
            const processedDir = join(taskDir, 'processed');
            mkdirSync(processedDir, { recursive: true });
            const nextFinals = [...synced.finalImagePaths];
            const nextReports = { ...(synced.qaReports ?? {}) };
            let finalsMutated = false;

            for (let idx = 0; idx < nextFinals.length; idx++) {
              const finalPath = nextFinals[idx]!;
              const slotKey = `slot_${String(idx + 1).padStart(2, '0')}`;
              const slotTag = `final_${String(idx + 1).padStart(2, '0')}`;
              const dims = readImageDimensions(finalPath);
              if (!dims) continue;
              const shortEdge = Math.min(dims.width, dims.height);
              const longEdge = Math.max(dims.width, dims.height);
              if (shortEdge < 320 || longEdge < 512) continue;
              if (longEdge >= UPSCAYL_SKIP_MIN_LONG_EDGE) {
                autoUpscaleSkipped.push({ slotKey, reason: `already_hd (${dims.width}x${dims.height})` });
                continue;
              }
              // Only auto-upscale slots that have already PASSED QA (never waste GPU on failed/unverified drafts).
              const srcPath = srcs[idx]?.trim() || finalPath;
              const prevQa = resolveFinalImageQaReport(synced, finalPath, idx).report
                ?? resolveFinalImageQaReport(synced, srcPath, idx).report
                ?? nextReports[slotTag]
                ?? Object.entries(synced.qaReports ?? {}).find(([k, r]) => normalizeCreatorSlotKey(k) === slotKey && r?.passed === true)?.[1];
              if (!prevQa?.passed) {
                autoUpscaleSkipped.push({ slotKey, reason: 'qa_not_passed_yet' });
                continue;
              }
              const upOut = join(processedDir, `final_upscaled_${slotKey}.png`);
              const imageKind: UpscaleImageKind = track === 'xhs-coffee' ? 'mixed_25d' : 'anime_2d';
              const upRes = await upscaleFn({
                inputPath: finalPath,
                outputPath: upOut,
                imageKind,
                profile: 'social',
              });
              if (upRes.ok && !upRes.skipped && !upRes.degraded && existsSync(upRes.outputPath)) {
                const destPath = join(finalDir, `${slotTag}.png`);
                if (resolve(upRes.outputPath) !== resolve(destPath)) {
                  copyFileSync(upRes.outputPath, destPath);
                  if (resolve(upRes.outputPath) === resolve(upOut)) {
                    rmSync(upRes.outputPath, { force: true });
                  }
                }
                cleanupStaleFinalSlotFiles(finalDir, idx + 1, destPath);
                nextFinals[idx] = destPath;
                const newDims = readImageDimensions(destPath);
                const newDigest = computeFileSha256(destPath) ?? undefined;
                if (newDigest) {
                  nextReports[slotTag] = {
                    ...prevQa,
                    imageDigest: newDigest,
                    digestUpdatedBy: 'sync_final_auto_upscale',
                    digestUpdatedAt: new Date().toISOString(),
                  };
                }
                autoUpscaledFinals.push({
                  slotKey,
                  from: `${dims.width}x${dims.height}`,
                  to: newDims ? `${newDims.width}x${newDims.height}` : `${upRes.plan?.targetWidth ?? 0}x${upRes.plan?.targetHeight ?? 0}`,
                  outputPath: destPath,
                  model: upRes.plan?.model ?? 'ultramix-balanced-4x',
                });
                finalsMutated = true;
              } else {
                autoUpscaleSkipped.push({ slotKey, reason: upRes.reason || (upRes.degraded ? 'upscayl_unavailable' : 'skipped') });
              }
            }

            if (finalsMutated) {
              synced = this.store.updateTask(track, taskId, {
                finalImagePaths: nextFinals,
                qaReports: nextReports,
              });
            }
          }

          return this.ok({
            ...this.compactTaskForReceipt(synced),
            ...(unverifiedSlots.length ? { unverifiedSlots } : {}),
            ...(autoUpscaledFinals.length ? { autoUpscaledFinals } : {}),
            ...(autoUpscaleSkipped.length ? { autoUpscaleSkipped } : {}),
          });
        }

        if (action === 'record_metrics') {
          const task = this.store.getTask(taskId, track);
          if (!task) return this.fail(`task not found: ${taskId}`);
          const applied = this.applyMetricsSnapshotAndFeedback(track, task, args.metrics);
          if (!applied.ok) return this.fail(applied.error);
          return this.ok({
            ok: true,
            engagementScore: applied.engagementScore,
            snapshot: applied.snapshot,
            growthFeedback: applied.growthFeedback,
            task: this.compactTaskForReceipt(applied.task),
          });
        }

        if (action === 'record_review') {
          let task = this.store.getTask(taskId, track);
          if (!task) return this.fail(`task not found: ${taskId}`);
          const win = args.reviewWindow === '72h' ? '72h' : '24h';
          const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
          const lesson = typeof args.lesson === 'string' ? args.lesson.trim() : '';
          if (!summary || !lesson) return this.fail('summary and lesson are required for record_review');
          let metricsResult: { engagementScore: number; snapshot: DouyinMetricsSnapshot; growthFeedback: DouyinPerformanceFeedbackResult | null } | undefined;
          if (args.metrics !== undefined) {
            const applied = this.applyMetricsSnapshotAndFeedback(track, task, args.metrics);
            if (!applied.ok) return this.fail(applied.error);
            task = applied.task;
            metricsResult = {
              engagementScore: applied.engagementScore,
              snapshot: applied.snapshot,
              growthFeedback: applied.growthFeedback,
            };
          }
          if (this.experienceLog) {
            recordCreatorPostReview({ task, window: win, summary, lesson, experienceLog: this.experienceLog });
          }
          const patch = win === '72h' ? { review72hDoneAt: new Date().toISOString() } : { review24hDoneAt: new Date().toISOString() };
          const saved = this.store.updateTask(track, taskId, patch);
          return this.ok({
            ok: true,
            window: win,
            ...(metricsResult ?? {}),
            task: this.compactTaskForReceipt(saved),
          });
        }

        if (action === 'recover_manual_intervention') {
          if (args.ownerApproved !== true) {
            return this.fail(
              'owner_approval_required: recover_manual_intervention requires explicit ownerApproved=true after owner confirmation; automatic self-unlock is blocked',
              { code: 'owner_approval_required', taskId, track, status: this.store.getTask(taskId, track)?.status },
            );
          }
          const recoveryMode = args.recoveryMode === 'approve_artifact' || args.recoveryMode === 'reset_slot' || args.recoveryMode === 'resume_qa'
            ? args.recoveryMode
            : undefined;
          try {
            const recovered = this.store.recoverFromManualIntervention(track, taskId, {
              ...(typeof args.slotKey === 'string' && args.slotKey.trim() ? { slotKey: args.slotKey.trim() } : {}),
              ...(typeof args.artifactPath === 'string' && args.artifactPath.trim() ? { artifactPath: args.artifactPath.trim() } : {}),
              ...(recoveryMode ? { recoveryMode } : {}),
              ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
            });
            return this.ok({
              ok: true,
              slotKey: recovered.slotKey,
              recoveryMode: recovered.recoveryMode,
              ...(recovered.approvedArtifactPath ? { approvedArtifactPath: recovered.approvedArtifactPath } : {}),
              ...(recovered.imageDigest ? { imageDigest: recovered.imageDigest } : {}),
              task: this.compactTaskForReceipt(recovered.task),
            });
          } catch (err) {
            return this.fail(err instanceof Error ? err.message : String(err));
          }
        }

        return this.fail(`unsupported action: ${action}`);
      },

      creator_prompt: async (args) => {
        const track = args.track === 'xhs-coffee' || args.track === 'douyin-companion' ? args.track : undefined;
        const requestedCastMode: CreatorCastMode = args.castMode === 'story_scene'
          ? 'story_scene'
          : args.castMode === 'solo_xi'
            ? 'solo_xi'
            : args.castMode === 'real_scene'
              ? 'real_scene'
              : 'owner_and_xi';
        // Xiaohongshu (`xhs-coffee`) strictly defaults to `owner_and_xi` 2.5D companion photography unless explicitly overridden (real_scene is allowed per-frame).
        const castMode: CreatorCastMode = track === 'xhs-coffee' && requestedCastMode === 'solo_xi' && args.allowSoloXi !== true
          ? 'owner_and_xi'
          : requestedCastMode;
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        const slotKey = typeof args.slotKey === 'string' ? args.slotKey.trim() : '';
        const canonicalSlot = slotKey ? normalizeCreatorSlotKey(slotKey) : '';
        let anchorImagePath = typeof args.anchorImagePath === 'string' && args.anchorImagePath.trim() ? args.anchorImagePath.trim() : undefined;

        if (castMode === 'solo_xi' && track && taskId) {
          const task = this.store.getTask(taskId, track);
          const needsAnchorCheck = Boolean(anchorImagePath) || (canonicalSlot !== '' && canonicalSlot !== 'slot_01');
          if (needsAnchorCheck && task) {
            const approvedAnchor = this.resolveApprovedAnchorPath(task, 'slot_01');
            if (!approvedAnchor) {
              return this.fail(
                `solo_xi continuity anchor blocked for ${canonicalSlot || 'follow-up'}: slot_01 has not passed 8-dimension QA yet (or approved image missing on disk). Pass slot_01 QA before generating anchor-conditioned solo_xi frames.`,
                { taskId, slotKey: canonicalSlot || 'solo_xi', anchorRequired: 'slot_01' },
              );
            }
            if (!anchorImagePath) {
              anchorImagePath = approvedAnchor;
            }
          }
        }

        const promptStoryboard = track && taskId ? loadStoryboardContract(this.store.taskDir(track, taskId)) : null;
        const promptSlotNum = canonicalSlot ? Number(canonicalSlot.replace(/^slot_/, '')) : NaN;
        const sbSlide = Number.isInteger(promptSlotNum) && promptSlotNum >= 1
          ? promptStoryboard?.slides.find((s) => s.slotIndex === promptSlotNum)
          : undefined;
        if (castMode === 'story_scene' && promptStoryboard && slotKey) {
          const hasFabricatedSuffix = /\d+[a-z]+$/i.test(slotKey);
          if (hasFabricatedSuffix || !Number.isInteger(promptSlotNum) || !sbSlide) {
            const validSlots = promptStoryboard.slides.map((s) => `slot_${String(s.slotIndex).padStart(2, '0')}`);
            return this.fail(
              `Invalid slotKey "${slotKey}" for story_scene: must match an existing storyboard slide (${validSlots.join(', ')}). Do not fabricate slotKey suffixes such as slot_16b/c/d/x.`,
              { taskId, slotKey, canonicalSlot, validSlots },
            );
          }
        }
        const rawFrameKind = typeof args.storyFrameKind === 'string' ? args.storyFrameKind.trim() : '';
        const resolvedStoryFrameKind: CrossDimensionPromptInput['storyFrameKind'] =
          rawFrameKind === 'xi_anchor_opening'
          || rawFrameKind === 'xi_anchor_closing'
          || rawFrameKind === 'story_world_illustration'
          || rawFrameKind === 'xi_story_observer'
          || rawFrameKind === 'xi_reaction_cut'
            ? rawFrameKind
            : sbSlide?.frameKind;

        let matchedSameLocationSlide: { presentCharacterIds?: string[]; locationId?: string } | undefined;
        if (castMode === 'story_scene' && track && taskId && !anchorImagePath && canonicalSlot !== '' && canonicalSlot !== 'slot_01') {
          const task = this.store.getTask(taskId, track);
          if (task) {
            // Glue Check 2: look up the most recent QA-passed frame matching the current frame's locationId first.
            const targetLocId = (typeof args.locationId === 'string' && args.locationId.trim()
              ? args.locationId.trim()
              : sbSlide?.locationId) || '';
            if (targetLocId && promptStoryboard && Number.isInteger(promptSlotNum)) {
              for (let i = promptStoryboard.slides.length - 1; i >= 0; i--) {
                const prevSlide = promptStoryboard.slides[i]!;
                if (prevSlide.slotIndex >= promptSlotNum) continue;
                if (prevSlide.locationId !== targetLocId) continue;
                const prevSlotKey = `slot_${String(prevSlide.slotIndex).padStart(2, '0')}`;
                const prevApproved = this.resolveApprovedAnchorPath(task, prevSlotKey);
                if (prevApproved) {
                  anchorImagePath = prevApproved;
                  matchedSameLocationSlide = prevSlide;
                  break;
                }
              }
            }
            if (!anchorImagePath) {
              if (resolvedStoryFrameKind === 'story_world_illustration') {
                if (canonicalSlot !== 'slot_02') {
                  const approvedWorldAnchor = this.resolveApprovedAnchorPath(task, 'slot_02') ?? this.resolveApprovedAnchorPath(task, 'slot_01');
                  if (!approvedWorldAnchor && args.allowUnverifiedAnchor !== true) {
                    return this.fail(
                      `story_world_illustration anchor stop-loss blocked ${canonicalSlot}: no approved same-location frame or slot_02/slot_01 anchor found yet. Pass QA on slot_01/slot_02 first.`,
                      { taskId, slotKey: canonicalSlot, anchorRequired: 'slot_02' },
                    );
                  }
                  if (approvedWorldAnchor) {
                    anchorImagePath = approvedWorldAnchor;
                  }
                }
              } else {
                const approvedAnchor = this.resolveApprovedAnchorPath(task, 'slot_01');
                if (!approvedAnchor && args.allowUnverifiedAnchor !== true) {
                  return this.fail(
                    `story_scene anchor stop-loss blocked ${canonicalSlot}: slot_01 has not passed QA yet (or approved image missing on disk). Generate and pass QA on slot_01 first so Ref locks Direction A style & outfit.`,
                    { taskId, slotKey: canonicalSlot, anchorRequired: 'slot_01' },
                  );
                }
                if (approvedAnchor) {
                  anchorImagePath = approvedAnchor;
                }
              }
            }
          }
        }

        const assetsBase = join(this.opts.workspaceDir, 'creator-ops', 'assets', 'characters');
        const ownerMd = castMode === 'solo_xi' || castMode === 'story_scene' ? '' : readAnchorFile(join(assetsBase, 'owner', 'owner.md'));
        const xiMd = castMode === 'real_scene' ? '' : readAnchorFile(join(assetsBase, 'xi', 'xi.md'));
        const ownerCore = ownerMd ? extractIdentityAnchorBlock(ownerMd, 'OWNER_IDENTITY_CORE') : '';
        const xiCore = xiMd ? extractIdentityAnchorBlock(xiMd, 'XI_IDENTITY_CORE') : '';
        const explicitXiOutfit = castMode === 'real_scene' ? '' : (typeof args.xiOutfit === 'string' && args.xiOutfit.trim() ? args.xiOutfit.trim() : '');
        const xiUseSignatureOutfit = castMode !== 'real_scene' && args.xiUseSignatureOutfit === true;
        const xiSignatureFromPassport = xiUseSignatureOutfit && !explicitXiOutfit && xiMd
          ? extractIdentityAnchorBlock(xiMd, 'XI_SIGNATURE_OUTFIT')
          : '';
        const timelineDay = typeof args.timelineDay === 'string' && args.timelineDay.trim()
          ? args.timelineDay.trim().slice(0, 32)
          : 'day_1';
        const hasOwnerInCast = castMode === 'owner_and_xi' || castMode === 'real_scene';
        const requestedOwnerOutfit = hasOwnerInCast && typeof args.ownerOutfit === 'string' && args.ownerOutfit.trim()
          ? args.ownerOutfit.trim()
          : '';
        const requestedXiOutfit = explicitXiOutfit || xiSignatureFromPassport;
        let resolvedOwnerOutfit = requestedOwnerOutfit;
        let resolvedXiOutfit = requestedXiOutfit;
        const continuityWarnings: string[] = [];

        if (track && taskId && castMode !== 'story_scene') {
          const outfitTask = this.store.getTask(taskId, track);
          if (outfitTask) {
            const dayLock = outfitTask.sameDayOutfits?.[timelineDay];
            if (hasOwnerInCast) {
              if (dayLock?.ownerOutfit) {
                if (requestedOwnerOutfit && requestedOwnerOutfit.toLowerCase() !== dayLock.ownerOutfit.toLowerCase()) {
                  continuityWarnings.push(
                    `same-day (${timelineDay}) ownerOutfit locked to "${dayLock.ownerOutfit}" (overrode conflicting "${requestedOwnerOutfit}"; pass a different timelineDay such as "day_2" for cross-day outfit changes)`,
                  );
                }
                resolvedOwnerOutfit = dayLock.ownerOutfit;
              }
            }
            if (castMode !== 'real_scene' && dayLock?.xiOutfit) {
              if (requestedXiOutfit && requestedXiOutfit.toLowerCase() !== dayLock.xiOutfit.toLowerCase()) {
                continuityWarnings.push(
                  `same-day (${timelineDay}) xiOutfit locked to "${dayLock.xiOutfit}" (overrode conflicting "${requestedXiOutfit}"; pass a different timelineDay such as "day_2" for cross-day outfit changes)`,
                );
              }
              resolvedXiOutfit = dayLock.xiOutfit;
            }
            const nextLock = {
              ...(dayLock?.ownerOutfit ? { ownerOutfit: dayLock.ownerOutfit } : (resolvedOwnerOutfit ? { ownerOutfit: resolvedOwnerOutfit } : {})),
              ...(dayLock?.xiOutfit ? { xiOutfit: dayLock.xiOutfit } : (resolvedXiOutfit ? { xiOutfit: resolvedXiOutfit } : {})),
            };
            const changed = nextLock.ownerOutfit !== dayLock?.ownerOutfit || nextLock.xiOutfit !== dayLock?.xiOutfit;
            if (changed && (nextLock.ownerOutfit || nextLock.xiOutfit)) {
              this.store.updateTask(track, taskId, {
                sameDayOutfits: {
                  ...(outfitTask.sameDayOutfits ?? {}),
                  [timelineDay]: nextLock,
                },
              });
            }
          }
        }

        // Task-level gear & scene reference lock (v7.5): first non-empty productSlugs / sceneSlug locks for the task;
        // subsequent slots auto-inherit when omitted and preserve locked gear on conflict unless allowGearChange=true.
        const allowGearChange = args.allowGearChange === true;
        const requestedSceneSlug = typeof args.sceneSlug === 'string' && args.sceneSlug.trim() ? args.sceneSlug.trim() : undefined;
        const requestedProductSlugs = Array.isArray(args.productSlugs)
          ? [...new Set(args.productSlugs.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()))]
          : undefined;
        let sceneSlug = requestedSceneSlug;
        let productSlugs = requestedProductSlugs && requestedProductSlugs.length > 0 ? requestedProductSlugs : undefined;
        let inheritedProductSlugs: string[] | undefined;
        let inheritedSceneSlug: string | undefined;

        if (track && taskId && castMode !== 'story_scene') {
          const gearTask = this.store.getTask(taskId, track);
          if (gearTask) {
            const taskGearPatch: Partial<Pick<CreatorPostTask, 'lockedProductSlugs' | 'lockedSceneSlug'>> = {};
            if (gearTask.lockedProductSlugs && gearTask.lockedProductSlugs.length > 0) {
              if (!productSlugs || productSlugs.length === 0) {
                productSlugs = [...gearTask.lockedProductSlugs];
                inheritedProductSlugs = [...gearTask.lockedProductSlugs];
              } else if (!allowGearChange) {
                const lockedSet = new Set(gearTask.lockedProductSlugs);
                const sameSet = productSlugs.length === lockedSet.size && productSlugs.every((s) => lockedSet.has(s));
                if (!sameSet) {
                  continuityWarnings.push(
                    `task lockedProductSlugs kept as [${gearTask.lockedProductSlugs.join(', ')}] (overrode conflicting [${productSlugs.join(', ')}]; pass allowGearChange=true to intentionally switch gear)`,
                  );
                  productSlugs = [...gearTask.lockedProductSlugs];
                }
              }
            } else if (productSlugs && productSlugs.length > 0) {
              taskGearPatch.lockedProductSlugs = [...productSlugs];
            }

            if (gearTask.lockedSceneSlug) {
              if (!sceneSlug) {
                sceneSlug = gearTask.lockedSceneSlug;
                inheritedSceneSlug = gearTask.lockedSceneSlug;
              } else if (!allowGearChange && sceneSlug !== gearTask.lockedSceneSlug) {
                continuityWarnings.push(
                  `task lockedSceneSlug kept as "${gearTask.lockedSceneSlug}" (overrode conflicting "${sceneSlug}"; pass allowGearChange=true to intentionally switch scene)`,
                );
                sceneSlug = gearTask.lockedSceneSlug;
              }
            } else if (sceneSlug) {
              taskGearPatch.lockedSceneSlug = sceneSlug;
            }

            if (taskGearPatch.lockedProductSlugs || taskGearPatch.lockedSceneSlug) {
              this.store.updateTask(track, taskId, taskGearPatch);
            }
          }
        }
        const continuityWarning = continuityWarnings.length ? continuityWarnings.join('; ') : undefined;

        const validXiRoles = new Set<XiStoryRole>([
          'anchor_narrator',
          'bounded_roleplay',
          'lecturer',
          'narrator_observer',
          'participant',
          'multi_role_cosplay',
        ]);
        const resolvedXiStoryRole: XiStoryRole | undefined =
          typeof args.xiStoryRole === 'string' && validXiRoles.has(args.xiStoryRole.trim() as XiStoryRole)
            ? (args.xiStoryRole.trim() as XiStoryRole)
            : sbSlide?.xiStoryRole;
        const resolvedXiRoleCostume = (typeof args.xiRoleCostume === 'string' && args.xiRoleCostume.trim()
          ? args.xiRoleCostume.trim()
          : sbSlide?.xiRoleCostume) || undefined;
        const resolvedXiAction = (typeof args.xiAction === 'string' && args.xiAction.trim()
          ? args.xiAction.trim()
          : sbSlide?.xiPoseAndAction) || '';
        const resolvedXiActionEn = (typeof args.xiActionEn === 'string' && args.xiActionEn.trim()
          ? args.xiActionEn.trim()
          : sbSlide?.xiPoseAndActionEn) || undefined;
        const resolvedXiExpression = (typeof args.xiExpression === 'string' && args.xiExpression.trim()
          ? args.xiExpression.trim()
          : sbSlide?.xiExpression) || undefined;
        const resolvedXiExpressionEn = (typeof args.xiExpressionEn === 'string' && args.xiExpressionEn.trim()
          ? args.xiExpressionEn.trim()
          : sbSlide?.xiExpressionEn) || undefined;
        const resolvedContinuityFromPrevEn = (typeof args.continuityFromPrevEn === 'string' && args.continuityFromPrevEn.trim()
          ? args.continuityFromPrevEn.trim()
          : sbSlide?.continuityFromPrevEn) || undefined;
        const resolvedPresentCharacterIds = Array.isArray(args.presentCharacterIds)
          ? args.presentCharacterIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim())
          : sbSlide?.presentCharacterIds;
        const resolvedLocationId = (typeof args.locationId === 'string' && args.locationId.trim()
          ? args.locationId.trim()
          : sbSlide?.locationId) || undefined;
        const slot2Slide = promptStoryboard?.slides.find((s) => s.slotIndex === 2);
        const effectiveAnchorSlide = matchedSameLocationSlide ?? (canonicalSlot !== 'slot_02' ? slot2Slide : undefined);
        const resolvedAnchorCharacterIds = resolvedStoryFrameKind === 'story_world_illustration'
          ? effectiveAnchorSlide?.presentCharacterIds
          : undefined;
        const resolvedAnchorLocationId = resolvedStoryFrameKind === 'story_world_illustration'
          ? effectiveAnchorSlide?.locationId
          : undefined;
        const resolvedSceneVisualBrief = (typeof args.sceneVisualBrief === 'string' && args.sceneVisualBrief.trim()
          ? args.sceneVisualBrief.trim()
          : sbSlide?.sceneVisualBrief) || undefined;
        const resolvedScenePromptEn = (typeof args.scenePromptEn === 'string' && args.scenePromptEn.trim()
          ? args.scenePromptEn.trim()
          : sbSlide?.scenePromptEn) || undefined;
        const resolvedRolePropOrOuterwear = (typeof args.rolePropOrOuterwear === 'string' && args.rolePropOrOuterwear.trim()
          ? args.rolePropOrOuterwear.trim()
          : sbSlide?.rolePropOrOuterwear) || undefined;
        const resolvedVisualBible = (args.visualBible && typeof args.visualBible === 'object' && !Array.isArray(args.visualBible)
          ? (args.visualBible as CrossDimensionPromptInput['visualBible'])
          : promptStoryboard?.visualBible) || undefined;
        const resolvedStoryStyle = (typeof args.storyStyle === 'string' && args.storyStyle.trim()
          ? args.storyStyle.trim()
          : promptStoryboard?.storyStyle) || undefined;
        const resolvedShotType = (typeof args.shotType === 'string' && args.shotType.trim()
          ? args.shotType.trim()
          : sbSlide?.shotType) || undefined;
        const resolvedContinuityEnv = (typeof args.continuityEnvironment === 'string' && args.continuityEnvironment.trim()
          ? args.continuityEnvironment.trim()
          : promptStoryboard?.continuityLock.environment) || undefined;
        const resolvedContinuityLight = (typeof args.continuityLighting === 'string' && args.continuityLighting.trim()
          ? args.continuityLighting.trim()
          : promptStoryboard?.continuityLock.lighting) || undefined;
        const resolvedSafeArea = (typeof args.compositionSafeArea === 'string' && args.compositionSafeArea.trim()
          ? args.compositionSafeArea.trim()
          : sbSlide?.compositionSafeArea) || undefined;

        const aspectRatio: '3:4' | '1:1' | '2:3' | '9:16' | undefined =
          args.aspectRatio === '3:4' || args.aspectRatio === '1:1' || args.aspectRatio === '2:3' || args.aspectRatio === '9:16'
            ? args.aspectRatio
            : (castMode === 'story_scene' ? '9:16' : undefined);
        const xiForm: XiFormMode | undefined =
          args.xiForm === 'normal' || args.xiForm === 'chibi' || args.xiForm === 'auto'
            ? args.xiForm
            : undefined;
        const coverTextMode: CoverTextMode | undefined =
          args.coverTextMode === 'overlay_local' || args.coverTextMode === 'in_image'
            ? args.coverTextMode
            : undefined;

        let aestheticRecipeHint: CrossDimensionPromptInput['aestheticRecipeHint'];
        if (track === 'douyin-companion' && taskId && this.opts.getDouyinGrowthBriefs) {
          const promptTask = this.store.getTask(taskId, track);
          const candidateRecipeIds = [
            ...(promptTask?.sourceRecipeIds ?? []),
            ...(promptTask?.artDirection?.adoptedRecipeIds ?? []),
          ];
          if (candidateRecipeIds.length > 0) {
            const briefs = this.opts.getDouyinGrowthBriefs({ limit: 4 });
            const matched = briefs?.cleanAestheticRecipes?.find((r) => candidateRecipeIds.includes(r.id));
            if (matched) {
              aestheticRecipeHint = {
                title: matched.title,
                lighting: matched.lighting,
                palette: matched.palette,
                composition: matched.composition,
              };
            }
          }
        }

        const resolvedSceneIntentEn = (typeof args.sceneIntentEn === 'string' && args.sceneIntentEn.trim()
          ? args.sceneIntentEn.trim()
          : sbSlide?.sceneIntentEn) || undefined;
        const resolvedForegroundPropEn = (typeof args.foregroundPropEn === 'string' && args.foregroundPropEn.trim()
          ? args.foregroundPropEn.trim()
          : sbSlide?.foregroundPropEn) || undefined;
        const resolvedLightingAndAtmosphereEn = (typeof args.lightingAndAtmosphereEn === 'string' && args.lightingAndAtmosphereEn.trim()
          ? args.lightingAndAtmosphereEn.trim()
          : sbSlide?.lightingAndAtmosphereEn) || undefined;

        let input: CrossDimensionPromptInput = {
          sceneAction: String(args.sceneAction ?? '').trim(),
          roleplay: args.roleplay as CreatorRoleplaySlot,
          styleId: args.styleId as CreatorPhotoStyleId,
          framing: args.framing as CreatorFraming,
          xiScale: args.xiScale as XiScaleMode,
          xiAction: resolvedXiAction,
          castMode,
          ...(resolvedStoryFrameKind ? { storyFrameKind: resolvedStoryFrameKind } : {}),
          ...(resolvedXiStoryRole ? { xiStoryRole: resolvedXiStoryRole } : {}),
          ...(resolvedXiRoleCostume ? { xiRoleCostume: resolvedXiRoleCostume } : {}),
          ...(resolvedStoryStyle ? { storyStyle: resolvedStoryStyle } : {}),
          ...(resolvedSceneVisualBrief ? { sceneVisualBrief: resolvedSceneVisualBrief } : {}),
          ...(resolvedScenePromptEn ? { scenePromptEn: resolvedScenePromptEn } : {}),
          ...(resolvedSceneIntentEn ? { sceneIntentEn: resolvedSceneIntentEn } : {}),
          ...(resolvedForegroundPropEn ? { foregroundPropEn: resolvedForegroundPropEn } : {}),
          ...(resolvedLightingAndAtmosphereEn ? { lightingAndAtmosphereEn: resolvedLightingAndAtmosphereEn } : {}),
          ...(sbSlide?.visibleEvent ? { visibleEvent: sbSlide.visibleEvent } : {}),
          ...(sbSlide?.emotionalShift ? { emotionalShift: sbSlide.emotionalShift } : {}),
          ...(sbSlide?.continuityFromPrev ? { continuityFromPrev: sbSlide.continuityFromPrev } : {}),
          ...(resolvedContinuityFromPrevEn ? { continuityFromPrevEn: resolvedContinuityFromPrevEn } : {}),
          ...(resolvedPresentCharacterIds !== undefined ? { presentCharacterIds: resolvedPresentCharacterIds } : {}),
          ...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
          ...(resolvedAnchorCharacterIds?.length ? { anchorCharacterIds: resolvedAnchorCharacterIds } : {}),
          ...(resolvedAnchorLocationId ? { anchorLocationId: resolvedAnchorLocationId } : {}),
          ...(resolvedRolePropOrOuterwear ? { rolePropOrOuterwear: resolvedRolePropOrOuterwear } : {}),
          ...(resolvedVisualBible ? { visualBible: resolvedVisualBible } : {}),
          ...(promptStoryboard?.assetLedger ? { assetLedger: promptStoryboard.assetLedger } : {}),
          ...(anchorImagePath ? { anchorImagePath } : {}),
          ...(aestheticRecipeHint ? { aestheticRecipeHint } : {}),
          ...(resolvedSafeArea ? { compositionSafeArea: resolvedSafeArea } : {}),
          ...(resolvedShotType ? { shotType: resolvedShotType } : {}),
          ...(resolvedContinuityEnv ? { continuityEnvironment: resolvedContinuityEnv } : {}),
          ...(resolvedContinuityLight ? { continuityLighting: resolvedContinuityLight } : {}),
          ...(resolvedXiActionEn ? { xiActionEn: resolvedXiActionEn } : {}),
          ...(resolvedXiExpression ? { xiExpression: resolvedXiExpression } : {}),
          ...(resolvedXiExpressionEn ? { xiExpressionEn: resolvedXiExpressionEn } : {}),
          ...(sceneSlug ? { sceneSlug } : {}),
          ...(productSlugs?.length ? { productSlugs } : {}),
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(ownerCore ? { ownerIdentityLock: ownerCore } : {}),
          ...(xiCore ? { xiIdentityLock: xiCore } : {}),
          ...(hasOwnerInCast && resolvedOwnerOutfit ? { ownerOutfit: resolvedOwnerOutfit } : {}),
          ...(hasOwnerInCast && typeof args.ownerHairstyle === 'string' && args.ownerHairstyle.trim() ? { ownerHairstyle: args.ownerHairstyle.trim() } : {}),
          ...(hasOwnerInCast && typeof args.ownerAccessories === 'string' && args.ownerAccessories.trim() ? { ownerAccessories: args.ownerAccessories.trim() } : {}),
          ...(resolvedXiOutfit ? { xiOutfit: resolvedXiOutfit } : {}),
          ...(typeof args.xiHairstyle === 'string' && args.xiHairstyle.trim() ? { xiHairstyle: args.xiHairstyle.trim() } : {}),
          ...(typeof args.xiAccessories === 'string' && args.xiAccessories.trim() ? { xiAccessories: args.xiAccessories.trim() } : {}),
          ...(xiForm ? { xiForm } : {}),
          ...(xiUseSignatureOutfit && !resolvedXiOutfit ? { xiUseSignatureOutfit: true } : {}),
          ...(typeof args.spatialArrangement === 'string' && args.spatialArrangement.trim() ? { spatialArrangement: args.spatialArrangement.trim() } : {}),
          ...(coverTextMode ? { coverTextMode } : {}),
          ...(Array.isArray(args.productAnchors) ? { productAnchors: args.productAnchors.filter((x): x is string => typeof x === 'string') } : {}),
          ...(typeof args.coverText === 'string' && args.coverText.trim() ? { coverText: args.coverText.trim() } : {}),
        };

        let rewriteMeta: { changedSlots: string[]; preservedLockedSlots: PromptSlotName[] } | undefined;
        if (args.mode === 'rewrite') {
          const lockedSlots = Array.isArray(args.lockedSlots)
            ? args.lockedSlots.filter((s): s is PromptSlotName => typeof s === 'string')
            : [];
          const patchSlots = args.patchSlots && typeof args.patchSlots === 'object'
            ? args.patchSlots as Record<string, unknown>
            : {};
          const patched = applyPromptSlotPatch({
            baseInput: input,
            lockedSlots,
            patchSlots: patchSlots as Parameters<typeof applyPromptSlotPatch>[0]['patchSlots'],
          });
          input = patched.mergedInput;
          rewriteMeta = { changedSlots: patched.changedSlots, preservedLockedSlots: patched.preservedLockedSlots };

          if (castMode === 'story_scene') {
            const hasCjk = (s: string): boolean => /[\u4e00-\u9fff]/.test(s);
            const pickPureEn = (v: unknown): string | undefined => (
              typeof v === 'string' && v.trim().length > 0 && !hasCjk(v.trim()) ? v.trim() : undefined
            );
            const isCjkText = (v: unknown): boolean => (
              typeof v === 'string' && v.trim().length > 0 && hasCjk(v.trim())
            );
            const explicitSceneIntentEn =
              pickPureEn(args.sceneIntentEn)
              ?? pickPureEn(patchSlots.sceneIntentEn)
              ?? pickPureEn(patchSlots.sceneAction)
              ?? pickPureEn(args.sceneVisualBrief)
              ?? pickPureEn(patchSlots.sceneVisualBrief)
              ?? pickPureEn(args.sceneAction);
            const explicitFgPropEn = pickPureEn(args.foregroundPropEn) ?? pickPureEn(patchSlots.foregroundPropEn);
            const explicitLightEn = pickPureEn(args.lightingAndAtmosphereEn) ?? pickPureEn(patchSlots.lightingAndAtmosphereEn);
            const explicitXiActionEn = pickPureEn(args.xiActionEn) ?? pickPureEn(patchSlots.xiActionEn);
            const explicitXiExprEn = pickPureEn(args.xiExpressionEn) ?? pickPureEn(patchSlots.xiExpressionEn);
            const explicitPresentIds = Array.isArray(args.presentCharacterIds)
              ? args.presentCharacterIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim())
              : Array.isArray(patchSlots.presentCharacterIds)
                ? patchSlots.presentCharacterIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim())
                : undefined;
            const prevIds = sbSlide?.presentCharacterIds;
            const presentCharacterIdsChanged = explicitPresentIds !== undefined && (
              prevIds === undefined
              || explicitPresentIds.length !== prevIds.length
              || explicitPresentIds.some((id, idx) => id !== prevIds[idx])
            );
            const hasValidEnglishOverride = Boolean(
              explicitSceneIntentEn || explicitFgPropEn || explicitLightEn || explicitXiActionEn || explicitXiExprEn,
            );
            const hasCjkRewriteField = [
              args.sceneIntentEn,
              args.sceneVisualBrief,
              args.sceneAction,
              args.foregroundPropEn,
              args.lightingAndAtmosphereEn,
              args.xiActionEn,
              args.xiExpressionEn,
              patchSlots.sceneIntentEn,
              patchSlots.sceneVisualBrief,
              patchSlots.sceneAction,
              patchSlots.foregroundPropEn,
              patchSlots.lightingAndAtmosphereEn,
              patchSlots.xiActionEn,
              patchSlots.xiExpressionEn,
            ].some(isCjkText);
            if (hasCjkRewriteField && !hasValidEnglishOverride && !presentCharacterIdsChanged) {
              return this.fail(
                'story_scene rewrite requires pure-English sceneIntentEn / foregroundPropEn / lightingAndAtmosphereEn (or presentCharacterIds: [] for an empty still-life shot). Chinese/CJK rewrite fields are ignored by the visual director and cannot override the failed prompt.',
                { taskId, slotKey: canonicalSlot || slotKey, mode: 'rewrite', code: 'story_scene_rewrite_requires_english' },
              );
            }
            if (explicitSceneIntentEn) input.sceneIntentEn = explicitSceneIntentEn;
            if (explicitFgPropEn) input.foregroundPropEn = explicitFgPropEn;
            if (explicitLightEn) input.lightingAndAtmosphereEn = explicitLightEn;
            if (explicitXiActionEn) input.xiActionEn = explicitXiActionEn;
            if (explicitXiExprEn) input.xiExpressionEn = explicitXiExprEn;
            if (explicitPresentIds !== undefined) input.presentCharacterIds = explicitPresentIds;
          }
        }

        const inv = this.assetInventory();
        const ownerDir = join(assetsBase, 'owner');
        const xiDir = join(assetsBase, 'xi');
        const productWhitebgs = (productSlugs ?? []).flatMap((slug) => {
          const p = inv.productWhitebgPaths[slug];
          return p ? [{ slug, path: p }] : [];
        });
        const ownerTurnaroundRef = castMode === 'solo_xi' || castMode === 'story_scene' ? null : findFirstExisting(ownerDir, ['owner_basebody_turnaround']);
        const ownerDetailsRef = castMode === 'solo_xi' || castMode === 'story_scene' ? null : findFirstExisting(ownerDir, ['owner_head_hands_details']);
        const ownerActionHandsRef = castMode === 'solo_xi' || castMode === 'story_scene' ? null : findFirstExisting(ownerDir, ['owner_action_hands_sheet']);
        const xiDouyinDailyRef = castMode === 'story_scene' ? findFirstExisting(xiDir, ['xi_douyin_daily_ref']) : null;
        const xiPortraitCleanRef = castMode === 'real_scene' ? null : findFirstExisting(xiDir, ['xi_portrait_ref']);
        const xiHeadRef = castMode === 'real_scene' ? null : findFirstExisting(xiDir, ['xi_head_details_expressions']);
        if (castMode === 'story_scene' && resolvedStoryFrameKind !== 'story_world_illustration' && !xiDouyinDailyRef && !xiPortraitCleanRef && !xiHeadRef) {
          return this.fail(
            'story_scene requires official Xi identity reference (creator-ops/assets/characters/xi/xi_douyin_daily_ref.png, xi_portrait_ref.png, or xi_head_details_expressions.png), which was not found. Restore the reference sheet before generating story frames.',
            { castMode, missingAsset: 'xi_douyin_daily_ref' },
          );
        }
        const primaryStoryXiRef = xiDouyinDailyRef ?? xiPortraitCleanRef ?? xiHeadRef;
        const hasHeadDetailsRef = castMode === 'story_scene'
          && resolvedStoryFrameKind !== 'story_world_illustration'
          && Boolean(xiHeadRef && primaryStoryXiRef && xiHeadRef !== primaryStoryXiRef);
        if (hasHeadDetailsRef) {
          input.hasHeadDetailsRef = true;
        }
        const xiBasebodyRef = castMode === 'real_scene' ? null : findFirstExisting(xiDir, ['xi_basebody_turnaround']);
        const xiSignatureRef = castMode === 'real_scene' || castMode === 'story_scene' ? null : findFirstExisting(xiDir, ['xi_jellyfish_outfit_sheet']);
        const sceneMasterRef = sceneSlug ? (inv.sceneAssets[sceneSlug]?.master ?? null) : null;

        // Glue Check 1: auto-scan <postDir>/assets/npc_*.png into AvailableCreatorAssets.npcTurnarounds.
        const npcTurnarounds: Record<string, string> = {};
        if (castMode === 'story_scene' && track && taskId) {
          const npcAssetsDir = join(this.store.taskDir(track, taskId), 'assets');
          if (existsSync(npcAssetsDir)) {
            try {
              for (const fname of readdirSync(npcAssetsDir)) {
                const m = /^npc_(.+)\.(?:png|jpe?g|webp)$/i.exec(fname);
                if (!m || !m[1]) continue;
                const fullPath = join(npcAssetsDir, fname);
                try {
                  if (statSync(fullPath).size > 0) {
                    npcTurnarounds[m[1]] = fullPath;
                    npcTurnarounds[m[1].toLowerCase()] = fullPath;
                  }
                } catch { /* ignore unreadable */ }
              }
            } catch { /* ignore dir read error */ }
          }
        }

        const referenceRouting = planCreatorReferences(input, {
          ownerTurnaround: ownerTurnaroundRef,
          ownerDetails: ownerDetailsRef,
          ownerActionHands: ownerActionHandsRef,
          xiDouyinDailyRef,
          xiPortraitClean: xiPortraitCleanRef,
          xiHeadExpressions: xiHeadRef,
          xiCasualBody: castMode === 'real_scene' ? null : inv.xiCasualBody,
          xiBasebodyFallback: xiBasebodyRef,
          xiSignatureOutfit: xiSignatureRef,
          xiChibi: castMode === 'real_scene' || castMode === 'story_scene' ? null : inv.xiChibiSheet,
          sceneMaster: sceneMasterRef,
          anchorImagePath: anchorImagePath ?? null,
          productWhitebgs,
          ...(Object.keys(npcTurnarounds).length > 0 ? { npcTurnarounds } : {}),
        });

        const taskAssetPool = [...new Set(
          (castMode === 'story_scene'
            ? [
                ...(resolvedStoryFrameKind === 'story_world_illustration' ? [] : [primaryStoryXiRef, ...(hasHeadDetailsRef ? [xiHeadRef] : [])]),
                ...referenceRouting.singlePassReferences.map((r) => r.path),
              ]
            : [
                ownerTurnaroundRef,
                ownerDetailsRef,
                ownerActionHandsRef,
                xiDouyinDailyRef,
                xiPortraitCleanRef,
                xiHeadRef,
                xiSignatureRef,
                castMode === 'real_scene' ? null : inv.xiCasualBody,
                xiBasebodyRef,
                castMode === 'owner_and_xi' ? inv.xiChibiSheet : null,
                sceneMasterRef,
                ...productWhitebgs.map((p) => p.path),
                ...referenceRouting.stepAReferences.map((r) => r.path),
                ...referenceRouting.stepBReferences.map((r) => r.path),
                ...referenceRouting.singlePassReferences.map((r) => r.path),
              ]
          ).filter((p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p)),
        )].slice(0, 10);

        const slotsSnapshot = {
          castMode,
          timelineDay,
          sceneAction: input.sceneAction,
          ownerOutfit: input.ownerOutfit,
          xiOutfit: input.xiOutfit,
          xiHairstyle: input.xiHairstyle,
          xiAccessories: input.xiAccessories,
          xiExpression: input.xiExpression,
          xiAction: input.xiAction,
          spatialArrangement: input.spatialArrangement,
          productAnchors: input.productAnchors,
        };

        const effectiveMode = castMode === 'story_scene'
          ? 'story_single_step'
          : castMode === 'solo_xi'
            ? 'anchor_first_single_step'
            : castMode === 'real_scene'
              ? 'single'
              : args.mode === 'two_step'
                ? 'two_step'
                : args.mode === 'single'
                  ? 'single'
                  : referenceRouting.recommendedMode;

        const generatedPayload = effectiveMode === 'story_single_step'
          ? { prompt: buildStoryScenePrompt(input) }
          : effectiveMode === 'anchor_first_single_step'
            ? { prompt: buildSoloXiAnchorPrompt(input) }
            : castMode === 'real_scene'
              ? { prompt: buildRealScenePrompt(input) }
              : effectiveMode === 'two_step'
                ? buildTwoStepCompositePrompts(input)
                : { prompt: buildCrossDimensionPrompt(input) };
        const promptForDigest = effectiveMode === 'two_step'
          ? `${(generatedPayload as { stepA_realBase: string; stepB_compositeXiEdit: string }).stepA_realBase}\n${(generatedPayload as { stepA_realBase: string; stepB_compositeXiEdit: string }).stepB_compositeXiEdit}`
          : (generatedPayload as { prompt: string }).prompt;
        const promptDigest = computePromptDigest(promptForDigest);

        if (track && taskId && canonicalSlot) {
          const dupCheck = this.store.checkPromptDuplicate(track, taskId, canonicalSlot, promptDigest);
          if (dupCheck.duplicate) {
            return this.fail(
              `duplicate failed prompt blocked for ${dupCheck.slotKey} (promptDigest=${promptDigest.slice(0, 12)} already failed on this slot). Use mode="rewrite" with patchSlots from correctionPlan before regenerating.`,
              { slotKey: dupCheck.slotKey, promptDigest },
            );
          }
          this.latestPromptDigests.set(`${track}:${taskId}:${canonicalSlot}`, promptDigest);
        }

        const recipeRatio = aspectRatio || (castMode === 'story_scene' ? '9:16' : '3:4');
        const recipeSteps = effectiveMode === 'two_step'
          ? {
              stepA: {
                step: 'stepA' as const,
                prompt: (generatedPayload as { stepA_realBase: string }).stepA_realBase,
                referenceImages: referenceRouting.stepAReferences.map((r) => r.path),
                aspectRatio: recipeRatio,
                mode: (referenceRouting.stepAReferences.length > 0 ? 'i2i' : 't2i') as 'i2i' | 't2i',
              },
              stepB: {
                step: 'stepB' as const,
                prompt: (generatedPayload as { stepB_compositeXiEdit: string }).stepB_compositeXiEdit,
                referenceImages: referenceRouting.stepBReferences.map((r) => r.path),
                aspectRatio: recipeRatio,
                mode: 'i2i' as const,
              },
            }
          : {
              single: {
                step: 'single' as const,
                prompt: (generatedPayload as { prompt: string }).prompt,
                referenceImages: referenceRouting.singlePassReferences.map((r) => r.path),
                aspectRatio: recipeRatio,
                mode: (referenceRouting.singlePassReferences.length > 0 ? 'i2i' : 't2i') as 'i2i' | 't2i',
              },
            };

        const effectiveQaXiForm: 'normal' | 'chibi' | 'auto' | undefined =
          castMode === 'real_scene'
            ? undefined
            : (xiForm ?? (input.xiScale === 'chibi_mini' ? 'chibi' : 'normal'));
        const qaExpectedIntent = [resolvedXiExpression, input.xiAction].filter(Boolean).join('; ').trim().slice(0, 280);
        const qaReferences = referenceRouting.qaReferences.map((r) => r.path);
        const savedRecipe = savePromptRecipe(this.opts.workspaceDir, {
          ...(track ? { track } : {}),
          ...(taskId ? { taskId } : {}),
          ...(canonicalSlot ? { slotKey: canonicalSlot } : {}),
          castMode,
          ...(resolvedStoryFrameKind ? { storyFrameKind: resolvedStoryFrameKind } : {}),
          effectiveMode,
          aspectRatio: recipeRatio,
          promptDigest,
          ...(taskAssetPool.length > 0 ? { taskAssetPool } : {}),
          ...(qaReferences.length > 0 ? { qaReferences } : {}),
          qaContext: {
            castMode,
            ...(effectiveQaXiForm ? { xiForm: effectiveQaXiForm } : {}),
            ...(input.roleplay ? { roleplay: input.roleplay } : {}),
            ...(resolvedXiOutfit ? { expectedXiOutfit: resolvedXiOutfit } : {}),
            ...(qaExpectedIntent ? { expectedIntent: qaExpectedIntent } : {}),
            ...(input.productAnchors?.length ? { productAnchors: input.productAnchors } : {}),
            ...(productSlugs?.length ? { productSlugs } : {}),
            ...(sceneSlug ? { sceneSlug } : {}),
          },
          steps: recipeSteps,
        });

        if (track && taskId && canonicalSlot) {
          const latestTask = this.store.getTask(taskId, track);
          if (latestTask) {
            this.store.updateTask(track, taskId, {
              latestPromptRefBySlot: {
                ...(latestTask.latestPromptRefBySlot ?? {}),
                [canonicalSlot]: savedRecipe.promptRefId,
              },
            });
          }
        }

        const flowCallHint = effectiveMode === 'two_step'
          ? {
              stepA: {
                promptRefId: savedRecipe.promptRefId,
                recipeStep: 'stepA',
                ...(taskId ? { taskSlug: taskId } : {}),
              },
              stepB: {
                promptRefId: savedRecipe.promptRefId,
                recipeStep: 'stepB',
                baseImagePath: '<path saved from stepA>',
                ...(taskId ? { taskSlug: taskId } : {}),
              },
            }
          : {
              single: {
                promptRefId: savedRecipe.promptRefId,
                recipeStep: 'single',
                ...(taskId ? { taskSlug: taskId } : {}),
              },
            };

        const promptTaskForLock = track && taskId ? this.store.getTask(taskId, track) : null;
        const fullPromptPayload = {
          promptRefId: savedRecipe.promptRefId,
          flowCallHint,
          castMode,
          timelineDay,
          mode: args.mode === 'rewrite' ? 'rewrite' : effectiveMode,
          recommendedMode: referenceRouting.recommendedMode,
          ...(promptTaskForLock?.lockedImageBackend ? { lockedImageBackend: promptTaskForLock.lockedImageBackend } : {}),
          ...generatedPayload,
          referenceRouting,
          promptDigest,
          slotsSnapshot,
          ...(inheritedProductSlugs?.length ? { inheritedProductSlugs } : {}),
          ...(inheritedSceneSlug ? { inheritedSceneSlug } : {}),
          ...(continuityWarning ? { continuityWarning } : {}),
          ...(rewriteMeta ? { rewriteMeta } : {}),
        };
        return this.ok(fullPromptPayload);
      },
    };
  }
}

export type CreatorWorldRuntime = CreatorWorldBase;
