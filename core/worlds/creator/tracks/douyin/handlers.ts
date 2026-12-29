/**
 * Douyin track tool handlers: storyboard, narrated-video/postprocess, engage, analytics (Step 2.3).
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
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptVars, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { ModelLanguage } from '../../../../language.ts';
import type { ActionGate } from '../../../../action-gate.ts';
import type { DouyinMetricsSnapshot } from '../../../../browser/douyin-ops.ts';
import type {
  CreativeCanvasRenderRequest,
  CreativeCanvasRenderResult,
  VerifiedCreatorDouyinPublishRequest,
  VerifiedCreatorDouyinPublishResult,
} from '../../../../browser/world.ts';
import type { DouyinGrowthTopicBriefs, DouyinPerformanceFeedbackResult, StorySourcePack } from '../../../../growth/continuous-engine.ts';
import { OperationExperienceLog } from '../../../../growth/operation-experience.ts';
import type { WeChatVisionEndpoint } from '../../../wechat/vision.ts';
import { DouyinMcpAdapter, XhsMcpAdapter } from '../../adapters.ts';
import { CREATOR_TEMPLATE_CATALOG, defaultTemplateForSlotKind } from '../../card-templates.ts';
import { buildContactSheet } from '../../contact-sheet.ts';
import { auditCreatorCopy, type CreatorCopyAuditResult } from '../../copy-guard.ts';
import {
  rewriteCreatorCopy,
  type CreatorCopyRewriteResult,
  type CreatorLocalStyleModel,
} from '../../copy-rewriter.ts';
import { renderCreatorCover, renderCreatorTemplate } from '../../cover-renderer.ts';
import {
  CREATOR_VISUAL_THEMES,
  buildThemeCssVariables,
  type CreatorCardData,
  type CreatorSlotKind,
  type CreatorSlotRenderSpec,
  type CreatorTemplateId,
  type CreatorVisualThemeId,
} from '../../design-tokens.ts';
import { checkCreatorNetworkPreflight, type ProxyRouteResolver } from '../../egress-check.ts';
import {
  CookieHealthMonitor,
  classifyCreatorComment,
  computeRoleplayStyleWeights,
  isWithinCommentActiveWindow,
  publishRequiresOwnerApproval,
  recordCreatorPostReview,
  sampleCommentReplyDelayMs,
  type CreatorAutonomyLevel,
} from '../../governance.ts';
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
} from '../../post-store.ts';
import {
  applyPromptSlotPatch,
  buildCrossDimensionPrompt,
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
} from '../../prompt-builder.ts';
import {
  CreatorPublishGrantLedger,
  formatWeChatReviewPackage,
  generateReviewPackHtml,
  parseWeChatCreatorReviewCommand,
} from '../../review-protocol.ts';
import {
  DOUYIN_STORYBOARD_DIRECTOR_SYSTEM_PROMPT,
  DOUYIN_STORY_VIDEO_DIRECTOR_SYSTEM_PROMPT,
  loadStoryboardContract,
  parseStoryboardContract,
  persistStoryboardContract,
  validateStoryboardContract,
  type XiStoryRole,
} from '../../storyboard-planner.ts';
import {
  DOUYIN_BLIND_LISTENER_CRITIC_PROMPT,
  DOUYIN_WRITERS_ROOM_SYSTEM_PROMPT,
  STORY_SCRIPT_MAX_REVISIONS,
  checkNamedEntitiesAndVagueRefs,
  computeBidirectionalBigramCoverage,
  evaluateBlindListenerReview,
  loadStoryScript,
  parseBlindListenerReview,
  parseStoryScript,
  runIndependentBlindReview,
  saveStoryScript,
  validateStoryScriptDeterministic,
} from './story-writing-engine.ts';
import {
  DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT,
  curateStoryBrief,
  loadCuratedStoryBrief,
  normalizeCandidatesFromSourcePack,
  saveCuratedStoryBrief,
  type EditorialCuratorCandidateInput,
} from './editorial-curator.ts';
import {
  STORY_SCRIPT_SKILL_MAX_REVISIONS,
  generateStoryScriptViaSkillSidecar,
} from './skills/story-script-skill.ts';
import {
  CONTROLLED_DOUYIN_BGM_MOODS,
  CONTROLLED_DOUYIN_SFX_CUES,
  generateStoryboardViaSkillSidecar,
} from './skills/storyboard-director-skill.ts';
import { buildCompactHashtagReceipt, isGenericSpamTag, normalizeTagName } from './hashtag-engine.ts';
import { CREATOR_TOOL_DECLS } from '../../tools.ts';
import { readImageDimensions, upscaleImageWithUpscayl, type UpscaleImageKind, type UpscaleImageOptions, type UpscaleImageResult, type UpscaleProfile } from '../../upscaler.ts';
import { buildProgrammaticCardPassQa, evaluateCreatorAlbumCoherence, evaluateCreatorImageQuality, evaluateStorySceneQuality, importManualBlindQaJson } from '../../vision-qa.ts';
import {
  DEFAULT_MACOS_JIANYING_MUSIC_DIRS,
  DEFAULT_XI_TTS_BASE_URL,
  DEFAULT_XI_TTS_MODEL,
  DEFAULT_XI_TTS_VOICE,
  buildVoiceoverTimeline,
  resolveBgmAsset,
  type VoiceoverSynthesizeFn,
  type VoiceoverTimeline,
} from '../../voiceover-engine.ts';
import {
  isActiveSfxCue,
  normalizeMixConfig,
  renderNarratedVideo,
  runRenderedVideoHealthCheck,
  type NarratedVideoMotionMode,
} from '../../narrated-video.ts';
import {
  DEFAULT_MACOS_JIANYING_DRAFT_ROOT,
  exportJianyingDraft,
} from '../../jianying-draft.ts';
import { fetchAndCacheOnlineBgm } from '../../online-bgm.ts';
import { fetchAndCacheOnlineSfx, listAvailableSfxOptions } from '../../online-sfx.ts';

export const CREATOR_WORLD_ID = 'creator';

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('../../ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('../../ENV_PROMPT.en.md', import.meta.url)),
};

import { shouldFallbackToBrowser } from '../../douyin-cli-adapter.ts';
import { shouldFallbackXhsToMcp } from '../xhs/xhs-cli-adapter.ts';
import type { CreatorWorldRuntime } from "../../shared/world-base.ts";

export function createDouyinTrackHandlers(ctx: CreatorWorldRuntime): Record<
  string,
  (args: Record<string, unknown>, toolCtx: ToolCallContext) => Promise<ToolOutcome>
> {
  return {
      creator_storyboard: async (args) => {
        const action = String(args.action ?? '');
        const track: CreatorTrack = args.track === 'xhs-coffee' ? 'xhs-coffee' : 'douyin-companion';
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';

        if (action === 'get_prompt') {
          const playbooksDir = join(ctx.opts.workspaceDir, 'creator-ops', 'douyin-companion', 'playbooks');
          const readJson = (file: string): unknown => {
            try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; }
            catch { return null; }
          };
          const bgmRaw = readJson(join(playbooksDir, 'bgm-mood-library.json')) as { tracks?: unknown[] } | unknown[] | null;
          const narrativeRaw = readJson(join(playbooksDir, 'narrative-patterns.json')) as { patterns?: unknown[] } | unknown[] | null;
          const bgmList = Array.isArray(bgmRaw) ? bgmRaw : (Array.isArray(bgmRaw?.tracks) ? bgmRaw.tracks : []);
          const bgmMoodOptions = bgmList
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((item) => ({
              ...(item.id !== undefined ? { id: item.id } : {}),
              ...(item.mood !== undefined ? { mood: item.mood } : {}),
              ...(item.query !== undefined ? { query: item.query } : {}),
              ...(item.scenes !== undefined ? { scenes: item.scenes } : {}),
            }));
          const narrativePatterns = Array.isArray(narrativeRaw)
            ? narrativeRaw
            : (Array.isArray(narrativeRaw?.patterns) ? narrativeRaw.patterns : []);
          const cfg = ctx.opts.readConfig();
          const growthLimit = typeof args.growthLimit === 'number' && Number.isFinite(args.growthLimit)
            ? Math.max(1, Math.min(10, Math.round(args.growthLimit)))
            : 6;
          const growthTopicBriefs = track === 'douyin-companion'
            ? (ctx.opts.getDouyinGrowthBriefs?.({
                limit: growthLimit,
                ...(cfg.douyinObservationPillars ? { observationPillars: cfg.douyinObservationPillars } : {}),
                ...(cfg.douyinTopicFocus?.length ? { topicFocus: cfg.douyinTopicFocus } : {}),
              }) ?? null)
            : null;
          const visualStyleRecommendation = track === 'douyin-companion'
            ? ctx.computeDouyinVisualStyleHint()
            : null;
          const requestedFormat = args.contentFormat === 'story_video' ? 'story_video' : 'graphic_carousel';
          const sfxOptions = track === 'douyin-companion'
            ? listAvailableSfxOptions(join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'sfx'))
            : undefined;
          let hashtagRecommendations: ReturnType<typeof buildCompactHashtagReceipt> | undefined;
          if (track === 'douyin-companion' && taskId) {
            const existingTask = ctx.store.getTask(taskId, track);
            const existingScript = loadStoryScript(ctx.store.taskDir(track, taskId));
            if (existingTask || existingScript) {
              const rec = await ctx.resolveDouyinHashtagRecommendations({
                title: existingTask?.title || existingTask?.topic || '',
                body: existingTask?.body || '',
                spokenScript: existingScript?.spokenScript || '',
                namedEntities: existingScript?.namedEntities ?? [],
                contentPillar: existingScript?.pillar,
                existingTags: existingTask?.tags ?? [],
                seriesTag: existingTask?.seriesTag,
              });
              hashtagRecommendations = buildCompactHashtagReceipt(rec);
            }
          }
          if (requestedFormat === 'story_video') {
            const compactSfxOptions = sfxOptions?.map((s) => ({ id: s.id, cachedLocally: s.cachedLocally }));
            const top6GrowthBriefs = growthTopicBriefs
              ? {
                  candidates: growthTopicBriefs.candidates.slice(0, 6).map((c) => ({
                    nodeId: c.nodeId,
                    sourceType: c.sourceType ?? 'interest_node',
                    topic: c.topic,
                    summary: c.summary,
                    ...(c.recommendedPillar ? { recommendedPillar: c.recommendedPillar } : {}),
                    ...(typeof c.storyScore === 'number' ? { storyScore: c.storyScore } : {}),
                    ...(typeof c.storyPotential === 'number' ? { storyPotential: c.storyPotential } : {}),
                    ...(c.eraScope ? { eraScope: c.eraScope } : {}),
                    ...(c.regionScope ? { regionScope: c.regionScope } : {}),
                    ...(c.hookAngle ? { hookAngle: c.hookAngle } : {}),
                    ...(typeof c.charCount === 'number' ? { charCount: c.charCount } : {}),
                    ...(c.language ? { language: c.language } : {}),
                    sourceName: c.sourceName,
                    ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
                  })),
                  ...(growthTopicBriefs.recentPublishedPillars ? { recentPublishedPillars: growthTopicBriefs.recentPublishedPillars } : {}),
                  softDiversitySuggestion: growthTopicBriefs.softDiversitySuggestion,
                }
              : null;
            return ctx.ok({
              contentFormat: requestedFormat,
              skillWorkflow: ['curate_story_brief', 'produce_script', 'produce_storyboard'],
              systemPrompt: 'Skill-routed v5.1 story_video pipeline: curate_story_brief -> produce_script -> produce_storyboard (story-first elastic 6-40 frames, Direction A graphic_pop_modern_anime, whole-sentence lossless split).',
              writersRoomPrompt: 'Skill-routed Writers Room (calm plain-language complete narrative, 3-second zero-jargon hook, breath-short clauses, zero fake contrasts or translationese): call creator_storyboard(action="produce_script") after curate_story_brief.',
              blindListenerCriticPrompt: 'Independent Blind Critic (5 boolean veto gates + 5-dim hookRetention/clarity/arc/voice/payoff): enforced automatically inside produce_script.',
              observationPillars: cfg.douyinObservationPillars,
              topicFocus: cfg.douyinTopicFocus ?? [],
              controlledBgmMoods: CONTROLLED_DOUYIN_BGM_MOODS,
              ...(compactSfxOptions ? { sfxOptions: compactSfxOptions } : {}),
              ...(hashtagRecommendations ? { hashtagRecommendations } : {}),
              ...(top6GrowthBriefs ? { growthTopicBriefs: top6GrowthBriefs } : {}),
              ...(visualStyleRecommendation ? { visualStyleRecommendation } : {}),
            });
          }
          return ctx.ok({
            contentFormat: requestedFormat,
            systemPrompt: DOUYIN_STORYBOARD_DIRECTOR_SYSTEM_PROMPT,
            playbooksDir,
            bgmLibraryPath: join(playbooksDir, 'bgm-mood-library.json'),
            narrativePatternsPath: join(playbooksDir, 'narrative-patterns.json'),
            bgmLibraryLoaded: Boolean(bgmRaw),
            narrativePatternsLoaded: Boolean(narrativeRaw),
            ...(track === 'douyin-companion' ? { bgmMoodOptions, narrativePatterns, sfxOptions } : {}),
            ...(hashtagRecommendations ? { hashtagRecommendations } : {}),
            ...(growthTopicBriefs ? { growthTopicBriefs } : {}),
            ...(visualStyleRecommendation ? { visualStyleRecommendation } : {}),
            availableVisualThemes: Object.values(CREATOR_VISUAL_THEMES).map((t) => ({ id: t.id, labelZh: t.labelZh, moodZh: t.moodZh })),
            availableTemplates: Object.values(CREATOR_TEMPLATE_CATALOG).map((t) => ({ id: t.id, slotKind: t.slotKind, labelZh: t.labelZh })),
          });
        }

        if (action === 'hydrate_story_source') {
          if (track === 'xhs-coffee') {
            return ctx.fail('hydrate_story_source is strictly isolated to douyin-companion; xhs-coffee is locked to coffee content');
          }
          const rawIds: string[] = [];
          if (typeof args.nodeId === 'string' && args.nodeId.trim()) rawIds.push(args.nodeId.trim());
          if (Array.isArray(args.nodeIds)) {
            for (const x of args.nodeIds) {
              if (typeof x === 'string' && x.trim()) rawIds.push(x.trim());
            }
          }
          const uniqueIds = [...new Set(rawIds)].slice(0, 2);
          if (uniqueIds.length === 0) {
            return ctx.fail('nodeId or nodeIds (1-2 Growth interest node IDs) is required for hydrate_story_source');
          }
          if (!ctx.opts.hydrateDouyinStorySource) {
            return ctx.fail('Growth story source hydration callback is unavailable');
          }
          const pack = await ctx.opts.hydrateDouyinStorySource(uniqueIds);
          if (!pack) {
            return ctx.fail('unable to hydrate story source pack (growth engine unavailable)');
          }
          return ctx.ok(pack);
        }

        if (action === 'curate_story_brief') {
          if (track === 'xhs-coffee') {
            return ctx.fail('curate_story_brief is strictly isolated to douyin-companion; xhs-coffee is locked to coffee content');
          }
          const candidates: EditorialCuratorCandidateInput[] = [];
          const rawIds: string[] = [];
          if (typeof args.nodeId === 'string' && args.nodeId.trim()) rawIds.push(args.nodeId.trim());
          if (Array.isArray(args.nodeIds)) {
            for (const x of args.nodeIds) {
              if (typeof x === 'string' && x.trim()) rawIds.push(x.trim());
            }
          }
          const uniqueIds = [...new Set(rawIds)].slice(0, 5);
          const legacyIdsToHydrate: string[] = [];
          for (const id of uniqueIds) {
            const poolItem = ctx.opts.getDouyinStoryPoolItem?.(id) ?? null;
            if (poolItem) {
              candidates.push({
                nodeId: poolItem.id,
                topic: poolItem.title,
                summary: poolItem.summary_zh || poolItem.hook_angle || poolItem.title,
                fullText: poolItem.full_text,
                sourceUrl: poolItem.source_url,
                sourceName: poolItem.source_name,
                language: poolItem.language,
                eraScope: poolItem.era_scope,
                regionScope: poolItem.region_scope,
                fromStoryPool: true,
              });
            } else {
              legacyIdsToHydrate.push(id);
            }
          }
          if (legacyIdsToHydrate.length > 0 && ctx.opts.hydrateDouyinStorySource) {
            for (const legacyId of legacyIdsToHydrate) {
              const pack = await ctx.opts.hydrateDouyinStorySource([legacyId]);
              if (pack?.items?.length) {
                candidates.push(...normalizeCandidatesFromSourcePack(pack));
              }
            }
          }
          if (typeof args.sourcePackJson === 'string' && args.sourcePackJson.trim()) {
            try {
              const parsedPack = JSON.parse(args.sourcePackJson.trim()) as StorySourcePack;
              if (parsedPack && Array.isArray(parsedPack.items)) {
                candidates.push(...normalizeCandidatesFromSourcePack(parsedPack));
              }
            } catch {
              return ctx.fail('sourcePackJson is not valid JSON');
            }
          }
          if (typeof args.candidateTopic === 'string' && args.candidateTopic.trim()) {
            candidates.push({
              ...(uniqueIds[0] ? { nodeId: uniqueIds[0] } : {}),
              topic: args.candidateTopic.trim(),
              summary: typeof args.candidateSummary === 'string' ? args.candidateSummary.trim() : '',
              ...(typeof args.candidateFullText === 'string' && args.candidateFullText.trim() ? { fullText: args.candidateFullText.trim() } : {}),
              ...(typeof args.candidateSourceUrl === 'string' && args.candidateSourceUrl.trim() ? { sourceUrl: args.candidateSourceUrl.trim() } : {}),
            });
          }
          const manualBriefJson = typeof args.briefJson === 'string' && args.briefJson.trim() ? args.briefJson.trim() : undefined;
          if (candidates.length === 0 && !manualBriefJson && uniqueIds.length === 0) {
            // Optional read-only reference: check `douyin_story_pool` first, then fall back cleanly
            // to `getDouyinGrowthBriefs` (`interest_nodes`) so an empty story pool never blocks curation.
            const autoPool = ctx.opts.listDouyinStoryPoolCandidates?.({ status: 'triaged_pass', limit: 5 }) ?? [];
            for (const poolItem of autoPool) {
              candidates.push({
                nodeId: poolItem.id,
                topic: poolItem.title,
                summary: poolItem.summary_zh || poolItem.hook_angle || poolItem.title,
                fullText: poolItem.full_text,
                sourceUrl: poolItem.source_url,
                sourceName: poolItem.source_name,
                language: poolItem.language,
                eraScope: poolItem.era_scope,
                regionScope: poolItem.region_scope,
                fromStoryPool: true,
              });
            }
            if (candidates.length === 0) {
              const cfgForFallback = ctx.opts.readConfig();
              const fallbackBriefs = ctx.opts.getDouyinGrowthBriefs?.({
                limit: 5,
                ...(cfgForFallback.douyinObservationPillars ? { observationPillars: cfgForFallback.douyinObservationPillars } : {}),
                ...(cfgForFallback.douyinTopicFocus?.length ? { topicFocus: cfgForFallback.douyinTopicFocus } : {}),
              }) ?? null;
              const fallbackIds = (fallbackBriefs?.candidates ?? [])
                .map((c) => c.nodeId)
                .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                .slice(0, 4);
              if (fallbackIds.length > 0 && ctx.opts.hydrateDouyinStorySource) {
                for (const nid of fallbackIds) {
                  const pack = await ctx.opts.hydrateDouyinStorySource([nid]);
                  if (pack?.items?.length) {
                    candidates.push(...normalizeCandidatesFromSourcePack(pack));
                  }
                }
              }
            }
          }
          const sidecarEndpoint = ctx.opts.getVisionEndpoint?.() ?? null;
          if (candidates.length === 0 && !manualBriefJson) {
            return ctx.ok({
              ok: false,
              verdict: 'NO_STORY_WORTHY_CANDIDATE',
              gate: {
                hasSingleClearStory: false,
                notReviewOrEncyclopedia: true,
                hasVisualNarrativeArc: false,
                fitsXiVoice: false,
                hasCompleteSourceStory: false,
                hasClearCausalMechanism: false,
              },
              reasons: ['no_valid_candidates_after_hydration_or_filters'],
              nextStepHint: '本轮候选已被前置过滤拦截或故事池暂无可用素材，请等待采编器补货或更换候选选题，严禁强行拼凑成稿。',
            });
          }

          // Serial single-article evaluation with automatic rollover (max 4 candidates per tool call).
          const MAX_CURATOR_ROLLOVER = 4;
          const evalQueue: EditorialCuratorCandidateInput[] = candidates.length > 0
            ? candidates.slice(0, MAX_CURATOR_ROLLOVER)
            : [{ topic: 'manual_curated_brief', summary: 'manual_curated_brief' }];
          const attemptedCandidates: Array<{
            nodeId?: string;
            topic: string;
            verdict: 'APPROVED' | 'NO_STORY_WORTHY_CANDIDATE';
            reasons?: string[];
          }> = [];
          let lastRejected: Extract<Awaited<ReturnType<typeof curateStoryBrief>>, { ok: false }> | null = null;

          for (const cand of evalQueue) {
            const curated = await curateStoryBrief({
              candidates: [cand],
              endpoint: manualBriefJson ? null : sidecarEndpoint,
              manualBriefJson,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
            if (curated.ok) {
              attemptedCandidates.push({
                ...(cand.nodeId ? { nodeId: cand.nodeId } : {}),
                topic: cand.topic,
                verdict: 'APPROVED',
              });
              if (cand.fromStoryPool && cand.nodeId) {
                ctx.opts.updateDouyinStoryPoolStatus?.({
                  id: cand.nodeId,
                  status: 'reserved',
                  taskId: taskId || null,
                });
              }
              let briefPath: string | undefined;
              if (taskId) {
                briefPath = saveCuratedStoryBrief(ctx.store.taskDir(track, taskId), curated.brief);
                const existingTask = ctx.store.getTask(taskId, track);
                const curatedTopic = (curated.brief.coreStoryOneLine || cand.topic || '').trim().slice(0, 160);
                if (existingTask && curatedTopic) {
                  ctx.store.updateTask(track, taskId, { topic: curatedTopic });
                }
              }
              return ctx.ok({
                ok: true,
                verdict: curated.verdict,
                gate: curated.gate,
                completenessAudit: curated.completenessAudit,
                ...(briefPath ? { briefPath } : {}),
                brief: curated.brief,
                attemptedCandidates,
                nextStepHint: '立项简报已落盘 story_brief.json，下一步请直接调用 creator_storyboard(action="produce_script", track="douyin-companion", taskId=...) 由独立编剧与盲审侧车生成并验收口播定稿（严禁回跳旧 draft_script 流程）。',
              });
            }
            lastRejected = curated;
            attemptedCandidates.push({
              ...(cand.nodeId ? { nodeId: cand.nodeId } : {}),
              topic: cand.topic,
              verdict: 'NO_STORY_WORTHY_CANDIDATE',
              reasons: curated.reasons,
            });
            if (cand.fromStoryPool && cand.nodeId) {
              ctx.opts.updateDouyinStoryPoolStatus?.({
                id: cand.nodeId,
                status: 'rejected_curator',
                rejectReason: curated.reasons.join('; ').slice(0, 240),
              });
            }
            if (manualBriefJson) break;
          }

          return ctx.ok({
            ok: false,
            verdict: 'NO_STORY_WORTHY_CANDIDATE',
            gate: lastRejected?.gate ?? {
              hasSingleClearStory: false,
              notReviewOrEncyclopedia: false,
              hasVisualNarrativeArc: false,
              fitsXiVoice: false,
              hasCompleteSourceStory: false,
              hasClearCausalMechanism: false,
            },
            ...(lastRejected?.completenessAudit ? { completenessAudit: lastRejected.completenessAudit } : {}),
            reasons: lastRejected?.reasons ?? ['all_candidates_rejected_by_curator'],
            attemptedCandidates,
            ...(sidecarEndpoint ? {} : { editorialCuratorPrompt: DOUYIN_EDITORIAL_CURATOR_SYSTEM_PROMPT }),
            nextStepHint: '本轮顺延审查的全部候选均未通过总编 6 项硬门禁（NO_STORY_WORTHY_CANDIDATE），请换题或跳过本轮，严禁硬拼凑成稿。',
          });
        }

        if (!taskId) return ctx.fail('taskId is required for creator_storyboard');
        const tDir = ctx.store.taskDir(track, taskId);

        if (action === 'produce_script') {
          if (track === 'xhs-coffee') {
            return ctx.fail('produce_script is strictly isolated to douyin-companion');
          }
          const savedBrief = loadCuratedStoryBrief(tDir);
          if (!savedBrief) {
            return ctx.fail('story_brief.json is required for produce_script; run creator_storyboard(action="curate_story_brief") first');
          }
          const sidecarEndpoint = ctx.opts.getVisionEndpoint?.() ?? null;
          if (!sidecarEndpoint) {
            return ctx.fail('produce_script requires a configured sidecar LLM endpoint');
          }
          let previousScript: ReturnType<typeof loadStoryScript> = null;
          let rewriteDirectives: string[] = [];
          let lastScriptPath = join(tDir, 'script.json');
          let lastReview: ReturnType<typeof evaluateBlindListenerReview>['review'] | undefined;
          let lastDeterministic: ReturnType<typeof validateStoryScriptDeterministic> | undefined;
          let bestApprovedSnapshot: {
            script: NonNullable<ReturnType<typeof loadStoryScript>>;
            review: ReturnType<typeof evaluateBlindListenerReview>['review'];
            deterministic: ReturnType<typeof validateStoryScriptDeterministic>;
            round: number;
          } | null = null;

          const finalizeApprovedScript = async (
            chosen: NonNullable<typeof bestApprovedSnapshot>,
            rolledBackToBestSnapshot: boolean,
          ): Promise<ToolOutcome> => {
            const finalPath = saveStoryScript(tDir, chosen.script);
            const existingTask = ctx.store.getTask(taskId, track);
            const rec = await ctx.resolveDouyinHashtagRecommendations({
              title: chosen.script.captionCopy?.title || existingTask?.title || chosen.script.logline || '',
              body: chosen.script.captionCopy?.body || existingTask?.body || '',
              spokenScript: chosen.script.spokenScript,
              namedEntities: chosen.script.namedEntities,
              contentPillar: chosen.script.pillar,
              existingTags: chosen.script.captionCopy?.tags?.length ? chosen.script.captionCopy.tags : (existingTask?.tags ?? []),
              seriesTag: existingTask?.seriesTag,
            });
            const hashtagRecommendations = buildCompactHashtagReceipt(rec);
            return ctx.ok({
              ok: true,
              scriptPath: finalPath,
              approved: true,
              revisionCount: chosen.round,
              maxRevisions: STORY_SCRIPT_SKILL_MAX_REVISIONS,
              ...(rolledBackToBestSnapshot ? { rolledBackToBestSnapshot: true } : {}),
              pillar: chosen.script.pillar,
              logline: chosen.script.logline,
              spokenScript: chosen.script.spokenScript,
              ...(chosen.script.captionCopy ? { captionCopy: chosen.script.captionCopy } : {}),
              review: chosen.review,
              deterministic: chosen.deterministic,
              ...(hashtagRecommendations ? { hashtagRecommendations } : {}),
              nextStepHint: '口播定稿已通过 5 项否决布尔与 5 维盲审，下一步调用 creator_storyboard(action="produce_storyboard") 自动产出 v3 分镜与资产账本。',
            });
          };

          const markScriptQaFailedAndReleasePool = (reason: string): void => {
            const existingTask = ctx.store.getTask(taskId, track);
            if (existingTask) {
              ctx.store.updateTask(track, taskId, {
                status: 'FAILED',
                autoDropReason: reason,
              });
            }
            const poolIds = new Set<string>();
            for (const nid of savedBrief.sourceNodeIds ?? []) {
              if (nid.startsWith('story_')) poolIds.add(nid);
            }
            for (const nid of existingTask?.sourceGrowthNodeIds ?? []) {
              if (nid.startsWith('story_')) poolIds.add(nid);
            }
            for (const poolId of poolIds) {
              ctx.opts.updateDouyinStoryPoolStatus?.({
                id: poolId,
                status: 'rejected_script_qa',
                taskId,
                rejectReason: reason.slice(0, 240),
              });
            }
          };

          for (let round = 0; round <= STORY_SCRIPT_SKILL_MAX_REVISIONS; round++) {
            const genRes = await generateStoryScriptViaSkillSidecar({
              brief: savedBrief,
              endpoint: sidecarEndpoint,
              ...(previousScript ? { previousScript } : {}),
              ...(rewriteDirectives.length ? { rewriteDirectives } : {}),
              revisionCount: round,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
            if (!genRes.ok) {
              if (round < STORY_SCRIPT_SKILL_MAX_REVISIONS) {
                rewriteDirectives = [genRes.error];
                continue;
              }
              if (bestApprovedSnapshot) {
                return finalizeApprovedScript(bestApprovedSnapshot, true);
              }
              markScriptQaFailedAndReleasePool(`script_generation_failed: ${genRes.error}`);
              return ctx.fail(genRes.error, {
                status: 'FAILED',
                revisionCount: round,
                maxRevisions: STORY_SCRIPT_SKILL_MAX_REVISIONS,
              });
            }

            const script = { ...genRes.script, revisionCount: round, approved: false };
            const deterministic = validateStoryScriptDeterministic(script, { durationTier: savedBrief.durationTier });
            lastDeterministic = deterministic;
            lastScriptPath = saveStoryScript(tDir, script);

            if (!deterministic.ok) {
              previousScript = bestApprovedSnapshot ? bestApprovedSnapshot.script : script;
              rewriteDirectives = [...deterministic.errors];
              if (round < STORY_SCRIPT_SKILL_MAX_REVISIONS) continue;
              if (bestApprovedSnapshot) {
                return finalizeApprovedScript(bestApprovedSnapshot, true);
              }
              const failReason = `script_deterministic_failed: ${deterministic.errors.join('; ')}`;
              markScriptQaFailedAndReleasePool(failReason);
              return ctx.fail('produce_script aborted after max revisions: deterministic validation failed', {
                status: 'FAILED',
                scriptPath: lastScriptPath,
                approved: false,
                revisionCount: round,
                maxRevisions: STORY_SCRIPT_SKILL_MAX_REVISIONS,
                deterministic,
                rewriteDirectives,
              });
            }

            const blindRes = await runIndependentBlindReview({
              spokenScript: script.spokenScript,
              ...(savedBrief.forbiddenTangents?.length ? { forbiddenTangents: savedBrief.forbiddenTangents } : {}),
              endpoint: sidecarEndpoint,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
            if (!blindRes.ok) {
              if (round < STORY_SCRIPT_SKILL_MAX_REVISIONS) {
                previousScript = bestApprovedSnapshot ? bestApprovedSnapshot.script : script;
                rewriteDirectives = [`盲审侧车异常，请检查口播自然度与结构后重试：${blindRes.error}`];
                continue;
              }
              if (bestApprovedSnapshot) {
                return finalizeApprovedScript(bestApprovedSnapshot, true);
              }
              markScriptQaFailedAndReleasePool(`blind_review_error: ${blindRes.error}`);
              return ctx.fail(blindRes.error, {
                status: 'FAILED',
                scriptPath: lastScriptPath,
                approved: false,
                revisionCount: round,
              });
            }

            const evaluated = evaluateBlindListenerReview(blindRes.review, deterministic);
            lastReview = evaluated.review;
            const updatedScript = {
              ...script,
              review: evaluated.review,
              approved: evaluated.approved,
            };
            lastScriptPath = saveStoryScript(tDir, updatedScript);

            if (evaluated.approved) {
              const currentSnapshot = {
                script: updatedScript,
                review: evaluated.review,
                deterministic,
                round,
              };
              const improvedOrFirst = !bestApprovedSnapshot
                || evaluated.review.totalScore > bestApprovedSnapshot.review.totalScore;
              if (improvedOrFirst) {
                bestApprovedSnapshot = currentSnapshot;
              }
              const activeBest = bestApprovedSnapshot ?? currentSnapshot;
              const shouldPolishFurther = evaluated.review.totalScore < 24
                && evaluated.rewriteDirectives.length > 0
                && round < STORY_SCRIPT_SKILL_MAX_REVISIONS;
              if (!shouldPolishFurther) {
                const rolledBack = activeBest !== currentSnapshot;
                return finalizeApprovedScript(activeBest, rolledBack);
              }
              previousScript = activeBest.script;
              rewriteDirectives = [...evaluated.rewriteDirectives];
              continue;
            }

            // If a revised draft failed any Veto Gate / dropped below approval after an earlier approved draft, roll back to best snapshot
            if (bestApprovedSnapshot) {
              if (round >= STORY_SCRIPT_SKILL_MAX_REVISIONS) {
                return finalizeApprovedScript(bestApprovedSnapshot, true);
              }
              previousScript = bestApprovedSnapshot.script;
              rewriteDirectives = evaluated.rewriteDirectives.length > 0
                ? [...evaluated.rewriteDirectives]
                : ['修订稿触发否决门禁，请在上一版高分稿件基础上微调，勿破坏已通过的门禁'];
              continue;
            }

            previousScript = updatedScript;
            rewriteDirectives = evaluated.rewriteDirectives.length > 0
              ? [...evaluated.rewriteDirectives]
              : ['请收紧前三秒强钩子、强化单一主线因果推进与口语自然度'];
          }

          if (bestApprovedSnapshot) {
            return finalizeApprovedScript(bestApprovedSnapshot, true);
          }

          const exhaustedReason = `script_blind_qa_exhausted: ${rewriteDirectives.join('; ') || 'failed blind critic & veto gates'}`;
          markScriptQaFailedAndReleasePool(exhaustedReason);
          return ctx.fail('produce_script aborted after max revisions without passing blind critic & veto gates', {
            status: 'FAILED',
            scriptPath: lastScriptPath,
            approved: false,
            revisionCount: STORY_SCRIPT_SKILL_MAX_REVISIONS,
            maxRevisions: STORY_SCRIPT_SKILL_MAX_REVISIONS,
            ...(lastReview ? { review: lastReview } : {}),
            ...(lastDeterministic ? { deterministic: lastDeterministic } : {}),
            rewriteDirectives,
          });
        }

        if (action === 'produce_storyboard') {
          if (track === 'xhs-coffee') {
            return ctx.fail('produce_storyboard is strictly isolated to douyin-companion');
          }
          const savedBrief = loadCuratedStoryBrief(tDir);
          if (!savedBrief) {
            return ctx.fail('story_brief.json is required for produce_storyboard; run creator_storyboard(action="curate_story_brief") first');
          }
          const savedScript = loadStoryScript(tDir);
          if (!savedScript || savedScript.approved !== true) {
            return ctx.fail('approved script.json is required for produce_storyboard; run produce_script first', {
              hasScript: Boolean(savedScript),
              scriptApproved: Boolean(savedScript?.approved),
            });
          }
          const sidecarEndpoint = ctx.opts.getVisionEndpoint?.() ?? null;
          if (!sidecarEndpoint) {
            return ctx.fail('produce_storyboard requires a configured sidecar LLM endpoint');
          }
          const localSfxIds = listAvailableSfxOptions(join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'sfx')).map((s) => s.id);
          const controlledSfxCues = [...new Set([...CONTROLLED_DOUYIN_SFX_CUES, ...localSfxIds])];
          let lastErrors: string[] = [];
          let lastValidation: ReturnType<typeof validateStoryboardContract> | undefined;

          for (let attempt = 0; attempt <= 1; attempt++) {
            const genRes = await generateStoryboardViaSkillSidecar({
              brief: savedBrief,
              script: savedScript,
              endpoint: sidecarEndpoint,
              availableSfxIds: controlledSfxCues,
              ...(lastErrors.length ? { validationErrors: lastErrors } : {}),
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
            if (!genRes.ok) {
              lastErrors = [genRes.error];
              if (attempt < 1) continue;
              return ctx.fail(genRes.error);
            }
            const contract = genRes.contract;
            const joinedVoiceover = contract.slides.map((s) => (s.voiceoverLine ?? '').trim()).join('');
            const scriptCoverage = computeBidirectionalBigramCoverage(joinedVoiceover, savedScript.spokenScript);
            const extraErrors: string[] = [];
            if (scriptCoverage < 0.90) {
              extraErrors.push(`storyboard voiceoverLine 偏离已过审的 script.spokenScript（双向覆盖率 ${Math.round(scriptCoverage * 100)}% < 90%），必须整句无损拆帧`);
            }
            const entityGuard = checkNamedEntitiesAndVagueRefs(joinedVoiceover, savedScript.namedEntities);
            if (entityGuard.errors.length > 0) {
              extraErrors.push(...entityGuard.errors);
            }
            const validation = validateStoryboardContract(contract, {
              mode: 'v3_strict',
              controlledBgmMoods: CONTROLLED_DOUYIN_BGM_MOODS,
              controlledSfxCues,
            });
            lastValidation = validation;
            const combinedErrors = [...extraErrors, ...validation.errors];
            if (combinedErrors.length > 0) {
              lastErrors = combinedErrors;
              if (attempt < 1) continue;
              return ctx.fail('produce_storyboard v3 validation failed', {
                validation,
                errors: combinedErrors,
              });
            }

            const scriptPriorityTags = [...new Set(
              (savedScript.captionCopy?.tags?.length ? savedScript.captionCopy.tags : contract.captionCopy.tags)
                .map((t) => normalizeTagName(t))
                .filter((t) => t.length >= 2 && t.length <= 14 && !isGenericSpamTag(t)),
            )].slice(0, 3);
            const rec = await ctx.resolveDouyinHashtagRecommendations({
              title: contract.captionCopy.title,
              body: contract.captionCopy.body,
              spokenScript: savedScript.spokenScript,
              namedEntities: savedScript.namedEntities,
              contentPillar: contract.contentPillar ?? savedScript.pillar,
              existingTags: scriptPriorityTags.length > 0 ? scriptPriorityTags : contract.captionCopy.tags,
              seriesTag: contract.seriesTag,
            });
            if (rec.auditWarnings.length > 0) {
              validation.warnings.push(...rec.auditWarnings);
            }
            const fillerTags = rec.recommendedTags
              .map((t) => normalizeTagName(t))
              .filter((t) => t.length >= 2 && !isGenericSpamTag(t));
            const mergedTags = [...new Set([...scriptPriorityTags, ...fillerTags])].slice(0, 5);
            if (mergedTags.length > 0) {
              contract.captionCopy.tags = mergedTags;
            }
            const hashtagRecommendations = buildCompactHashtagReceipt(rec);
            const persisted = persistStoryboardContract(tDir, contract, validation);
            const overlayTexts: Record<string, string> = {};
            for (const slide of contract.slides) {
              if (slide.overlayText) {
                overlayTexts[`slot_${String(slide.slotIndex).padStart(2, '0')}`] = slide.overlayText;
              }
            }
            const existingTask = ctx.store.getTask(taskId, track);
            if (existingTask) {
              ctx.store.updateTask(track, taskId, {
                title: contract.captionCopy.title,
                body: contract.captionCopy.body,
                tags: contract.captionCopy.tags,
                seriesTag: contract.seriesTag,
                bgmMood: contract.bgmMood,
                storyboardPath: persisted.filePath,
                ...(Object.keys(overlayTexts).length ? { overlayTexts } : {}),
              });
              const resolvedPillar = contract.contentPillar ?? savedScript.pillar;
              if (existingTask.sourceGrowthNodeIds?.length && resolvedPillar) {
                ctx.opts.markDouyinGrowthConsumed?.({
                  nodeIds: existingTask.sourceGrowthNodeIds,
                  taskId: existingTask.taskId,
                  status: existingTask.status === 'PUBLISHED' ? 'published' : 'reserved',
                  ...(existingTask.postId ? { postId: existingTask.postId } : {}),
                  contentPillar: resolvedPillar,
                });
              }
            }
            return ctx.ok({
              ok: true,
              schemaVersion: contract.schemaVersion ?? 'douyin_storyboard_v3_0',
              ...persisted.summary,
              validation,
              hashtagRecommendations,
            });
          }
          return ctx.fail('produce_storyboard v3 validation failed', {
            ...(lastValidation ? { validation: lastValidation } : {}),
            errors: lastErrors,
          });
        }

        if (action === 'draft_script') {
          if (track === 'xhs-coffee') {
            return ctx.fail('draft_script is strictly isolated to douyin-companion');
          }
          const savedBrief = loadCuratedStoryBrief(tDir);
          if (args.requireStoryBrief === true && !savedBrief) {
            return ctx.fail('story_brief.json not found for this task; run creator_storyboard(action="curate_story_brief") first');
          }
          const rawScript = typeof args.scriptJson === 'string' ? args.scriptJson.trim() : '';
          if (!rawScript) return ctx.fail('scriptJson is required for draft_script');
          const existingScript = loadStoryScript(tDir);
          const wasReviewedAndRejected = Boolean(existingScript?.review && !existingScript.approved);
          const nextRevisionCount = wasReviewedAndRejected
            ? (existingScript!.revisionCount ?? 0) + 1
            : (existingScript?.revisionCount ?? 0);
          if (nextRevisionCount > STORY_SCRIPT_MAX_REVISIONS) {
            return ctx.fail(`script revision limit reached (max ${STORY_SCRIPT_MAX_REVISIONS} revision round after blind review)`, {
              revisionCount: existingScript?.revisionCount ?? STORY_SCRIPT_MAX_REVISIONS,
              maxRevisions: STORY_SCRIPT_MAX_REVISIONS,
            });
          }
          const parsed = parseStoryScript(rawScript, nextRevisionCount);
          if (!parsed.ok) return ctx.fail(parsed.error);
          const script = { ...parsed.script, revisionCount: nextRevisionCount, approved: false };
          const validation = validateStoryScriptDeterministic(script, { durationTier: savedBrief?.durationTier });
          if (savedBrief?.forbiddenTangents?.length) {
            for (const tangent of savedBrief.forbiddenTangents) {
              const cleanTangent = tangent.replace(/^(?:不要|禁止|严禁|切忌|勿|别)/, '').trim();
              if (cleanTangent.length >= 3 && script.spokenScript.includes(cleanTangent)) {
                validation.errors.push(`触碰 story_brief.json 禁止跑偏支线：「${tangent}」`);
              }
            }
            if (validation.errors.length > 0) validation.ok = false;
          }
          const scriptPath = saveStoryScript(tDir, script);
          if (!validation.ok) {
            return ctx.fail('script deterministic validation failed', {
              scriptPath,
              revisionCount: script.revisionCount,
              validation,
            });
          }
          return ctx.ok({
            ok: true,
            scriptPath,
            ...(savedBrief ? { storyBriefUsed: { coreStoryOneLine: savedBrief.coreStoryOneLine, pillar: savedBrief.pillar } } : {}),
            pillar: script.pillar,
            revisionCount: script.revisionCount,
            maxRevisions: STORY_SCRIPT_MAX_REVISIONS,
            validation,
            blindReviewPayload: { spokenScript: script.spokenScript },
            blindListenerCriticPrompt: DOUYIN_BLIND_LISTENER_CRITIC_PROMPT,
            nextStepHint: '请仅凭 blindReviewPayload.spokenScript 按 blindListenerCriticPrompt 做 5 维盲听打分，并调用 creator_storyboard(action="review_script", reviewJson=...)。',
          });
        }

        if (action === 'review_script') {
          if (track === 'xhs-coffee') {
            return ctx.fail('review_script is strictly isolated to douyin-companion');
          }
          const script = loadStoryScript(tDir);
          if (!script) {
            return ctx.fail(`script.json not found for task #${taskId}; run draft_script first`);
          }
          const sidecarEndpoint = ctx.opts.getVisionEndpoint?.() ?? null;
          let parsedReview: ReturnType<typeof parseBlindListenerReview>;
          if (sidecarEndpoint) {
            parsedReview = await runIndependentBlindReview({
              spokenScript: script.spokenScript,
              endpoint: sidecarEndpoint,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
          } else {
            const rawReview = typeof args.reviewJson === 'string' ? args.reviewJson.trim() : '';
            if (!rawReview) {
              return ctx.fail('reviewJson is required for review_script when no independent sidecar endpoint is configured', {
                blindReviewPayload: { spokenScript: script.spokenScript },
                blindListenerCriticPrompt: DOUYIN_BLIND_LISTENER_CRITIC_PROMPT,
              });
            }
            parsedReview = parseBlindListenerReview(rawReview, 'manual_fallback');
          }
          if (!parsedReview.ok) return ctx.fail(parsedReview.error);
          const savedBriefForReview = loadCuratedStoryBrief(tDir);
          const deterministic = validateStoryScriptDeterministic(script, { durationTier: savedBriefForReview?.durationTier });
          const evaluated = evaluateBlindListenerReview(parsedReview.review, deterministic);
          const updatedScript = {
            ...script,
            review: evaluated.review,
            approved: evaluated.approved,
          };
          const scriptPath = saveStoryScript(tDir, updatedScript);
          let hashtagRecommendations: ReturnType<typeof buildCompactHashtagReceipt> | undefined;
          if (evaluated.approved) {
            const existingTask = ctx.store.getTask(taskId, track);
            const rec = await ctx.resolveDouyinHashtagRecommendations({
              title: existingTask?.title || updatedScript.logline || '',
              body: existingTask?.body || '',
              spokenScript: updatedScript.spokenScript,
              namedEntities: updatedScript.namedEntities,
              contentPillar: updatedScript.pillar,
              existingTags: existingTask?.tags ?? [],
              seriesTag: existingTask?.seriesTag,
            });
            hashtagRecommendations = buildCompactHashtagReceipt(rec);
          }
          return ctx.ok({
            ok: true,
            scriptPath,
            approved: evaluated.approved,
            review: evaluated.review,
            deterministic,
            revisionCount: updatedScript.revisionCount,
            canRevise: !evaluated.approved && updatedScript.revisionCount < STORY_SCRIPT_MAX_REVISIONS,
            rewriteDirectives: evaluated.rewriteDirectives,
            ...(hashtagRecommendations ? { hashtagRecommendations } : {}),
          });
        }

        if (action === 'get') {
          const contract = loadStoryboardContract(tDir);
          if (!contract) return ctx.fail(`storyboard.json not found for task #${taskId}`);
          const validation = validateStoryboardContract(contract);
          const savedScript = loadStoryScript(tDir);
          return ctx.ok({
            storyboardPath: join(tDir, 'storyboard.json'),
            contentFormat: contract.contentFormat ?? 'graphic_carousel',
            ...(contract.contentPillar ? { contentPillar: contract.contentPillar } : {}),
            ...(savedScript ? { scriptApproved: Boolean(savedScript.approved), scriptRevisionCount: savedScript.revisionCount } : {}),
            ...(contract.contentFormat === 'story_video' ? { hasNarrativeScript: Boolean(contract.narrativeScript) } : {}),
            ...(contract.narrativeScript?.coreQuestion ? { coreQuestion: contract.narrativeScript.coreQuestion } : {}),
            seriesTag: contract.seriesTag,
            bgmMood: contract.bgmMood,
            ...(contract.artDirection ? { artDirection: contract.artDirection } : {}),
            title: contract.captionCopy.title,
            slideCount: contract.slides.length,
            validation,
          });
        }

        if (action === 'validate_and_save') {
          const rawJson = typeof args.contractJson === 'string' ? args.contractJson.trim() : '';
          if (!rawJson) return ctx.fail('contractJson is required for validate_and_save');
          const contract = parseStoryboardContract(rawJson);
          if (!contract) return ctx.fail('contractJson is not a valid StoryboardContract JSON payload');
          if (contract.contentFormat === 'story_video') {
            if (contract.visualBible) {
              if (!contract.continuityLock.xiOutfit) contract.continuityLock.xiOutfit = contract.visualBible.anchorOutfitEn;
              if (!contract.continuityLock.environment) contract.continuityLock.environment = contract.visualBible.worldToneEn || '2D theatrical anime storybook world';
              if (!contract.continuityLock.lighting) contract.continuityLock.lighting = contract.visualBible.paletteEn || 'soft cinematic anime lighting';
            }
            for (const slide of contract.slides) {
              if (!slide.xiStoryRole) slide.xiStoryRole = 'anchor_narrator';
            }
          }
          const savedScript = contract.contentFormat === 'story_video' ? loadStoryScript(tDir) : null;
          if (savedScript) {
            if (savedScript.approved !== true) {
              return ctx.fail('story_video script.json has not passed review_script yet; complete review_script with approved=true before validate_and_save', {
                scriptApproved: false,
                revisionCount: savedScript.revisionCount,
                ...(savedScript.review ? { review: savedScript.review } : {}),
              });
            }
            const joinedVoiceover = contract.slides.map((s) => (s.voiceoverLine ?? '').trim()).join('');
            const scriptCoverage = computeBidirectionalBigramCoverage(joinedVoiceover, savedScript.spokenScript);
            if (scriptCoverage < 0.70) {
              return ctx.fail(`storyboard voiceoverLine 偏离已过审的 script.spokenScript（双向覆盖率 ${Math.round(scriptCoverage * 100)}% < 70%），请忠实定稿口播拆帧`, {
                scriptCoverage,
                minRequiredCoverage: 0.70,
              });
            }
            const entityGuard = checkNamedEntitiesAndVagueRefs(joinedVoiceover, savedScript.namedEntities);
            if (entityGuard.errors.length > 0) {
              return ctx.fail(`storyboard voiceoverLine 未保留 script.json 里的真名实体：${entityGuard.errors.join('；')}`, {
                missingEntities: entityGuard.missingEntities,
              });
            }
            if (!contract.contentPillar) {
              contract.contentPillar = savedScript.pillar;
            }
            if (!contract.narrativeScript) {
              contract.narrativeScript = {
                coreQuestion: savedScript.logline,
                jargonTranslations: [],
                causalChain: savedScript.beatChain.slice(0, 6).map((b) => `${b.step}. ${b.spokenBeat}`).slice(0, 6),
                fullVoiceover: savedScript.spokenScript,
              };
            }
            if (!contract.sourceFactAnchors?.length && savedScript.sourceFactAnchors.length) {
              contract.sourceFactAnchors = savedScript.sourceFactAnchors.slice(0, 6);
            }
          }
          const validation = validateStoryboardContract(contract);
          if (!validation.ok) {
            return ctx.fail('storyboard validation failed', { validation });
          }
          let hashtagRecommendations: ReturnType<typeof buildCompactHashtagReceipt> | undefined;
          if (track === 'douyin-companion') {
            const rec = await ctx.resolveDouyinHashtagRecommendations({
              title: contract.captionCopy.title,
              body: contract.captionCopy.body,
              spokenScript: savedScript?.spokenScript || contract.narrativeScript?.fullVoiceover || '',
              namedEntities: savedScript?.namedEntities ?? [],
              contentPillar: contract.contentPillar ?? savedScript?.pillar,
              existingTags: contract.captionCopy.tags,
              seriesTag: contract.seriesTag,
            });
            if (rec.auditWarnings.length > 0) {
              validation.warnings.push(...rec.auditWarnings);
            }
            hashtagRecommendations = buildCompactHashtagReceipt(rec);
          }
          const persisted = persistStoryboardContract(tDir, contract, validation);
          const overlayTexts: Record<string, string> = {};
          const firstSlideTheme = contract.slides.find((s) => s.themeId)?.themeId;
          for (const slide of contract.slides) {
            if (slide.overlayText) {
              overlayTexts[`slot_${String(slide.slotIndex).padStart(2, '0')}`] = slide.overlayText;
            }
          }
          const existingTask = ctx.store.getTask(taskId, track);
          if (existingTask) {
            const adoptedRecipeIds = track === 'douyin-companion'
              ? [...new Set([...(existingTask.sourceRecipeIds ?? []), ...(contract.artDirection?.adoptedRecipeIds ?? [])])].slice(0, 5)
              : [];
            ctx.store.updateTask(track, taskId, {
              title: contract.captionCopy.title,
              body: contract.captionCopy.body,
              tags: contract.captionCopy.tags,
              seriesTag: contract.seriesTag,
              bgmMood: contract.bgmMood,
              storyboardPath: persisted.filePath,
              ...(contract.artDirection ? { artDirection: contract.artDirection } : {}),
              ...(adoptedRecipeIds.length ? { sourceRecipeIds: adoptedRecipeIds } : {}),
              ...(firstSlideTheme ? { visualThemeId: firstSlideTheme } : {}),
              ...(Object.keys(overlayTexts).length ? { overlayTexts } : {}),
            });
            const resolvedPillar = contract.contentPillar ?? savedScript?.pillar ?? null;
            if (track === 'douyin-companion' && existingTask.sourceGrowthNodeIds?.length && resolvedPillar) {
              ctx.opts.markDouyinGrowthConsumed?.({
                nodeIds: existingTask.sourceGrowthNodeIds,
                taskId: existingTask.taskId,
                status: existingTask.status === 'PUBLISHED' ? 'published' : 'reserved',
                ...(existingTask.postId ? { postId: existingTask.postId } : {}),
                contentPillar: resolvedPillar,
              });
            }
          }
          return ctx.ok({
            ok: true,
            ...persisted.summary,
            validation,
            ...(hashtagRecommendations ? { hashtagRecommendations } : {}),
          });
        }

        return ctx.fail(`unsupported creator_storyboard action: ${action}`);
      },

      creator_postprocess: async (args) => {
        const action = String(args.action ?? '');
        const track = args.track as CreatorTrack;
        const taskId = String(args.taskId ?? '').trim();
        const task = ctx.store.getTask(taskId, track);
        if (!task) return ctx.fail(`task not found: ${taskId}`);

        if (action === 'rerender_overlay_text') {
          const slotIndex = Number(args.slotIndex ?? args.syncToFinalIndex);
          const newText = String(args.newText ?? args.subtitle ?? args.headline ?? '').trim();
          if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 40 || !newText) {
            return ctx.fail('slotIndex (1..40) and newText are required for rerender_overlay_text');
          }
          const res = await ctx.reRenderOverlayTextFromCleanBase({ track, taskId, slotIndex, newText });
          return res.ok ? ctx.ok(res) : ctx.fail(res.error || 'rerender_overlay_text failed');
        }

        if (action === 'render_narrated_video' || action === 'export_jianying_draft') {
          if (track === 'xhs-coffee' && action === 'render_narrated_video') {
            return ctx.fail('xhs-coffee is locked to graphic posts; narrated video publishing is for douyin-companion');
          }
          const slidePaths = task.finalImagePaths.filter((p) => existsSync(p));
          if (!slidePaths.length) {
            return ctx.fail(`no finalized images found in task.finalImagePaths for ${action}; sync or render final slides first`);
          }
          const tDir = ctx.store.taskDir(track, taskId);
          const voiceDir = join(tDir, 'voiceover');
          const finalDir = join(tDir, 'final');
          const processedDir = join(tDir, 'processed');
          const bgmDir = join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'bgm');
          mkdirSync(voiceDir, { recursive: true });
          mkdirSync(finalDir, { recursive: true });
          mkdirSync(processedDir, { recursive: true });

          const storyboard = loadStoryboardContract(tDir);
          const isStoryVideo = storyboard?.contentFormat === 'story_video';

          const resolvedSlidePaths = [...slidePaths];
          const autoUpscaledSlides: Array<{ slotKey: string; from: string; to: string; outputPath: string }> = [];
          const lowResWarnings: Array<{ slotKey: string; width: number; height: number; path: string; reason: string }> = [];
          if (isStoryVideo && args.autoUpscaleLowRes !== false) {
            const upscaleFn = ctx.opts.upscaleSlideImpl ?? upscaleImageWithUpscayl;
            let finalsMutated = false;
            const nextFinals = [...task.finalImagePaths];
            const nextReports = { ...(task.qaReports ?? {}) };
            for (let idx = 0; idx < resolvedSlidePaths.length; idx++) {
              const imgPath = resolvedSlidePaths[idx]!;
              const dims = readImageDimensions(imgPath);
              if (!dims) continue;
              const shortEdge = Math.min(dims.width, dims.height);
              if (shortEdge >= 1080 || shortEdge < 512) continue;
              const slotKey = `slot_${String(idx + 1).padStart(2, '0')}`;
              const slotTag = `final_${String(idx + 1).padStart(2, '0')}`;
              const upOut = join(processedDir, `story_upscaled_${slotKey}.png`);
              const upRes = await upscaleFn({
                inputPath: imgPath,
                outputPath: upOut,
                imageKind: 'anime_2d',
                profile: 'social',
              });
              if (upRes.ok && !upRes.skipped && !upRes.degraded && existsSync(upRes.outputPath)) {
                // Resolve prior QA report BEFORE overwriting or deleting `imgPath` so raw_XX_retry digest lookup still sees the pre-upscale SHA.
                const prevQa = resolveFinalImageQaReport(task, imgPath, idx).report
                  ?? nextReports[slotTag]
                  ?? Object.entries(task.qaReports ?? {}).find(([k, r]) => normalizeCreatorSlotKey(k) === slotKey && r.passed)?.[1];
                const destPath = join(finalDir, `${slotTag}.png`);
                if (resolve(upRes.outputPath) !== resolve(destPath)) {
                  copyFileSync(upRes.outputPath, destPath);
                }
                cleanupStaleFinalSlotFiles(finalDir, idx + 1, destPath);
                resolvedSlidePaths[idx] = destPath;
                const origIdx = nextFinals.indexOf(imgPath);
                if (origIdx !== -1) nextFinals[origIdx] = destPath;
                const newDims = readImageDimensions(destPath);
                const newDigest = computeFileSha256(destPath) ?? undefined;
                if (prevQa && newDigest) {
                  nextReports[slotTag] = {
                    ...prevQa,
                    imageDigest: newDigest,
                    digestUpdatedBy: 'story_video_auto_upscale',
                    digestUpdatedAt: new Date().toISOString(),
                  };
                }
                autoUpscaledSlides.push({
                  slotKey,
                  from: `${dims.width}x${dims.height}`,
                  to: newDims ? `${newDims.width}x${newDims.height}` : `${upRes.plan?.targetWidth ?? 0}x${upRes.plan?.targetHeight ?? 0}`,
                  outputPath: destPath,
                });
                finalsMutated = true;
              } else {
                lowResWarnings.push({
                  slotKey,
                  width: dims.width,
                  height: dims.height,
                  path: imgPath,
                  reason: upRes.reason || 'upscale_unavailable',
                });
              }
            }
            if (finalsMutated) {
              ctx.store.updateTask(track, taskId, {
                finalImagePaths: nextFinals,
                qaReports: nextReports,
              });
            }
          }

          const explicitLines = Array.isArray(args.voiceoverLines)
            ? args.voiceoverLines.map((x) => (typeof x === 'string' ? x.trim() : ''))
            : null;
          const bodySentences = task.body
            .replace(/#[^\s#]+/g, ' ')
            .split(/[。！？!?\n]+/)
            .map((s) => s.trim())
            .filter(Boolean);

          let slideInputs = resolvedSlidePaths.map((imgPath, idx) => {
            const slotKey = `slot_${String(idx + 1).padStart(2, '0')}`;
            const sbSlide = storyboard?.slides.find((s) => s.slotIndex === idx + 1);
            const fallbackOverlay = task.overlayTexts?.[slotKey] || sbSlide?.overlayText || '';
            const fallbackBody = idx === 0
              ? (task.title.trim() || fallbackOverlay || bodySentences[0] || '')
              : (bodySentences[idx] || bodySentences[idx - 1] || fallbackOverlay || '');
            const voiceText = explicitLines !== null
              ? (explicitLines[idx] ?? '')
              : (isStoryVideo
                ? (sbSlide?.voiceoverLine || fallbackOverlay || fallbackBody)
                : (fallbackOverlay || fallbackBody));
            // For story_video, burned subtitle MUST strictly match spoken voiceText.
            const subtitleText = isStoryVideo ? voiceText : (fallbackOverlay || voiceText);
            return {
              imagePath: imgPath,
              voiceText,
              subtitleText,
              ...(sbSlide?.highlightTerms?.length ? { highlightTerms: sbSlide.highlightTerms } : {}),
              ...(sbSlide?.sfxCue ? { sfxCue: sbSlide.sfxCue } : {}),
              ...(sbSlide?.storyBeat ? { storyBeat: sbSlide.storyBeat } : {}),
              ...(sbSlide?.continuesToNextSlide === true ? { continuesToNextSlide: true } : {}),
              ...(typeof sbSlide?.pauseAfterSec === 'number' && Number.isFinite(sbSlide.pauseAfterSec) ? { pauseAfterSec: sbSlide.pauseAfterSec } : {}),
              ...(sbSlide?.transitionType ? { transitionType: sbSlide.transitionType } : {}),
              ...(sbSlide?.motionTier ? { motionTier: sbSlide.motionTier } : {}),
              hasExplicitOverlay: !isStoryVideo && Boolean(fallbackOverlay),
            };
          });
          const shouldRewriteVoiceover = (!isStoryVideo && args.skipStyleRewrite !== true)
            || (isStoryVideo && args.forceStoryVoiceRewrite === true);
          const voiceoverStyleRewrite = isStoryVideo && !shouldRewriteVoiceover
            ? 'skipped_story_video_preserve_script'
            : undefined;
          if (shouldRewriteVoiceover && slideInputs.some((s) => s.voiceText.trim().length >= 8)) {
            const rwVoice = await ctx.maybeRewriteCopy({
              track,
              title: task.title,
              tags: task.tags,
              voiceoverLines: slideInputs.map((s) => s.voiceText),
              storyMode: isStoryVideo,
            });
            if (rwVoice?.voiceoverRewritten && rwVoice.voiceoverLines?.length === slideInputs.length) {
              slideInputs = slideInputs.map((s, idx) => {
                const nextVoice = rwVoice.voiceoverLines![idx] || s.voiceText;
                return {
                  ...s,
                  voiceText: nextVoice,
                  subtitleText: isStoryVideo ? nextVoice : (s.hasExplicitOverlay ? s.subtitleText : nextVoice),
                };
              });
            }
          }

          const mix = normalizeMixConfig({
            ...(typeof args.voiceGainDb === 'number' ? { voiceGainDb: args.voiceGainDb } : {}),
            ...(typeof args.bgmGainDb === 'number' ? { bgmGainDb: args.bgmGainDb } : {}),
            ...(typeof args.bgmDucking === 'boolean' ? { bgmDucking: args.bgmDucking } : {}),
          });
          const extraBgmDirs = ctx.opts.jianyingMusicDirs
            ?? (process.platform === 'darwin' ? DEFAULT_MACOS_JIANYING_MUSIC_DIRS : []);
          const explicitBgmPath = typeof args.bgmPath === 'string' && args.bgmPath.trim()
            ? args.bgmPath.trim()
            : task.bgmPath;
          const requestedBgmMood = typeof args.bgmMood === 'string' && args.bgmMood.trim()
            ? args.bgmMood.trim()
            : (task.bgmMood || task.music);
          const requestedBgmSource = args.bgmSource === 'online' || args.bgmSource === 'local'
            ? args.bgmSource
            : 'auto';

          const bgmDiscovery = await resolveBgmAsset({
            bgmDir,
            extraBgmDirs,
            explicitPath: explicitBgmPath,
            mood: requestedBgmMood,
          });

          let selectedBgm = bgmDiscovery.selected;
          let onlineBgmMeta: {
            title: string;
            creator: string;
            license: string;
            provider: string;
            queryUsed: string;
            cacheHit: boolean;
            attribution: string;
          } | undefined;
          let onlineBgmWarning: string | undefined;

          const shouldTryOnlineBgm = !explicitBgmPath
            && requestedBgmSource !== 'local'
            && ctx.opts.disableOnlineBgm !== true
            && (requestedBgmSource === 'online'
              || !selectedBgm
              || (selectedBgm.source !== 'explicit' && selectedBgm.source !== 'mood_match'));

          if (shouldTryOnlineBgm) {
            const onlineRes = await fetchAndCacheOnlineBgm({
              mood: requestedBgmMood || task.topic || task.title,
              cacheDir: join(bgmDir, 'online'),
              jamendoClientId: ctx.opts.jamendoClientId,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
            });
            if (onlineRes.ok) {
              selectedBgm = onlineRes.asset;
              onlineBgmMeta = {
                title: onlineRes.track.title,
                creator: onlineRes.track.creator,
                license: onlineRes.track.license,
                provider: `${onlineRes.track.provider}:${onlineRes.track.sourceProvider}`,
                queryUsed: onlineRes.queryUsed,
                cacheHit: onlineRes.cacheHit,
                attribution: onlineRes.track.attribution,
              };
            } else {
              onlineBgmWarning = `online BGM fetch skipped/failed (${onlineRes.error}); fell back to local library`;
            }
          }

          let timeline: VoiceoverTimeline | null = null;
          const reusableTimelinePath = task.voiceoverTimelinePath && existsSync(task.voiceoverTimelinePath)
            ? task.voiceoverTimelinePath
            : join(voiceDir, 'timeline.json');
          if (action === 'export_jianying_draft' && !explicitLines && existsSync(reusableTimelinePath)) {
            try {
              const parsed = JSON.parse(readFileSync(reusableTimelinePath, 'utf8')) as VoiceoverTimeline;
              if (parsed && Array.isArray(parsed.slides) && parsed.slides.length === slidePaths.length) {
                timeline = parsed;
              }
            } catch { /* rebuild timeline below */ }
          }

          if (!timeline) {
            const built = await buildVoiceoverTimeline(slideInputs, {
              outputDir: voiceDir,
              storyMode: isStoryVideo,
              ttsBaseUrl: ctx.opts.ttsBaseUrl || DEFAULT_XI_TTS_BASE_URL,
              ttsVoice: ctx.opts.ttsVoice || DEFAULT_XI_TTS_VOICE,
              ttsModel: ctx.opts.ttsModel || DEFAULT_XI_TTS_MODEL,
              ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
              ...(ctx.opts.synthesizeLineImpl ? { synthesizeLineImpl: ctx.opts.synthesizeLineImpl } : {}),
            });
            if (!built.ok) return ctx.fail(built.error);
            timeline = built.timeline;
          }

          const width = typeof args.width === 'number' ? args.width : 1080;
          const height = typeof args.height === 'number' ? args.height : (isStoryVideo ? 1920 : 1440);
          const mergedWavPath = join(voiceDir, 'voiceover_merged.wav');
          const fontsDir = join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'fonts');

          if (action === 'render_narrated_video') {
            const outputVideoPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim().endsWith('.mp4'))
              ? args.outputImagePath.trim()
              : join(finalDir, 'narrated_video.mp4');
            const motionMode: NarratedVideoMotionMode = args.motionMode === 'static_fade'
              ? 'static_fade'
              : args.motionMode === 'story_dynamic'
                ? 'story_dynamic'
                : args.motionMode === 'subtle_zoom'
                  ? 'subtle_zoom'
                  : (isStoryVideo ? 'story_dynamic' : 'subtle_zoom');
            const burnSubtitles = typeof args.burnSubtitles === 'boolean' ? args.burnSubtitles : isStoryVideo;
            const enableSfx = typeof args.enableSfx === 'boolean' ? args.enableSfx : isStoryVideo;
            const sfxDir = join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'sfx');
            const sfxSourceHints = new Map<string, 'local' | 'online_cache' | 'online_fetched'>();
            if (enableSfx && ctx.opts.disableOnlineBgm !== true) {
              const uniqueCues = [...new Set(
                timeline.slides
                  .filter((s) => isActiveSfxCue(s.sfxCue))
                  .slice(0, 5)
                  .map((s) => s.sfxCue!),
              )];
              for (const cue of uniqueCues) {
                const fetched = await fetchAndCacheOnlineSfx({
                  cue,
                  sfxDir,
                  ...(ctx.opts.fetchImpl ? { fetchImpl: ctx.opts.fetchImpl } : {}),
                });
                if (fetched.ok) {
                  sfxSourceHints.set(cue, fetched.source);
                }
              }
            }
            const rendered = await renderNarratedVideo({
              timeline,
              outputVideoPath,
              mergedVoiceoverWavPath: mergedWavPath,
              bgm: selectedBgm,
              width,
              height,
              motionMode,
              mix,
              burnSubtitles,
              enableSfx,
              sfxDir,
              ...(sfxSourceHints.size ? { sfxSourceHints } : {}),
              ...(() => {
                const hookTitle = storyboard?.topHookTitle?.trim()
                  || (storyboard?.slides?.[0]?.overlayText && [...storyboard.slides[0].overlayText.trim()].length <= 12
                    ? storyboard.slides[0].overlayText.trim()
                    : '');
                return hookTitle ? { topHookTitle: hookTitle } : {};
              })(),
              ...(typeof storyboard?.climaxDropSlotIndex === 'number' ? { climaxDropSlotIndex: storyboard.climaxDropSlotIndex } : {}),
              fontsDir,
            });
            if (!rendered.ok) return ctx.fail(rendered.error);

            const healthReport = await runRenderedVideoHealthCheck({
              videoPath: rendered.outputVideoPath,
              voiceoverWavPath: rendered.mergedVoiceoverWavPath,
              maxAllowedSilenceGapSec: isStoryVideo ? 0.95 : 0.65,
              timeline,
            });

            let jianyingExport: ReturnType<typeof exportJianyingDraft> | null = null;
            if (args.alsoExportJianyingDraft === true) {
              jianyingExport = exportJianyingDraft({
                draftName: typeof args.draftName === 'string' && args.draftName.trim() ? args.draftName.trim() : `${taskId}_xi`,
                timeline,
                outputRootDir: join(tDir, 'jianying_draft'),
                mergedVoiceoverWavPath: rendered.mergedVoiceoverWavPath,
                bgm: selectedBgm,
                width,
                height,
                mix,
                installToJianyingRoot: args.installToJianying === true
                  ? (ctx.opts.jianyingDraftRoot ?? DEFAULT_MACOS_JIANYING_DRAFT_ROOT)
                  : null,
              });
            }

            const updated = ctx.store.updateTask(track, taskId, {
              publishMediaMode: 'video',
              finalVideoPath: rendered.outputVideoPath,
              voiceoverLines: timeline.slides.map((s) => s.voiceText),
              voiceoverSrtPath: rendered.srtPath,
              voiceoverTimelinePath: rendered.timelinePath,
              audioHealthReport: healthReport as unknown as Record<string, unknown>,
              ...(healthReport.passed ? {} : { status: 'QA' as const }),
              ...(rendered.bgmUsed ? { bgmPath: rendered.bgmUsed.path } : {}),
              audioMix: {
                voiceGainDb: rendered.mix.voiceGainDb,
                bgmGainDb: rendered.mix.bgmGainDb,
                bgmDucking: rendered.mix.bgmDucking,
              },
              ...(jianyingExport && jianyingExport.ok ? { jianyingDraftPath: jianyingExport.draftDir } : {}),
            });

            return ctx.ok({
              ok: true,
              action,
              outputVideoPath: rendered.outputVideoPath,
              videoDigest: rendered.videoDigest,
              srtPath: rendered.srtPath,
              timelinePath: rendered.timelinePath,
              probe: rendered.probe,
              mix: rendered.mix,
              motionMode: rendered.motionMode,
              audioHealthReport: healthReport,
              ...(voiceoverStyleRewrite ? { voiceoverStyleRewrite } : {}),
              ...(autoUpscaledSlides.length ? { autoUpscaledSlides } : {}),
              ...(lowResWarnings.length ? { lowResWarnings } : {}),
              ...(rendered.sfxResolved?.length ? { sfxResolved: rendered.sfxResolved } : {}),
              bgmUsed: rendered.bgmUsed,
              ...(onlineBgmMeta ? { onlineBgm: onlineBgmMeta } : {}),
              ...(onlineBgmWarning ? { onlineBgmWarning } : {}),
              bgmLibraryHint: !rendered.bgmUsed
                ? `No local or online BGM track resolved under ${bgmDiscovery.bgmDir}; rendered with Xi voiceover only.`
                : undefined,
              ...(jianyingExport ? { jianyingDraft: jianyingExport } : {}),
              contentHash: updated.contentHash,
              status: updated.status,
            });
          }

          // action === 'export_jianying_draft'
          const draftName = typeof args.draftName === 'string' && args.draftName.trim()
            ? args.draftName.trim()
            : `${taskId}_xi`;
          const exported = exportJianyingDraft({
            draftName,
            timeline,
            outputRootDir: join(tDir, 'jianying_draft'),
            mergedVoiceoverWavPath: existsSync(mergedWavPath) ? mergedWavPath : null,
            bgm: selectedBgm,
            width,
            height,
            mix,
            installToJianyingRoot: args.installToJianying === true
              ? (ctx.opts.jianyingDraftRoot ?? DEFAULT_MACOS_JIANYING_DRAFT_ROOT)
              : null,
          });
          if (!exported.ok) return ctx.fail(exported.error);

          const updated = ctx.store.updateTask(track, taskId, {
            voiceoverLines: timeline.slides.map((s) => s.voiceText),
            voiceoverSrtPath: timeline.srtPath,
            voiceoverTimelinePath: timeline.timelinePath,
            ...(selectedBgm ? { bgmPath: selectedBgm.path } : {}),
            audioMix: {
              voiceGainDb: mix.voiceGainDb,
              bgmGainDb: mix.bgmGainDb,
              bgmDucking: mix.bgmDucking,
            },
            jianyingDraftPath: exported.draftDir,
          });

          return ctx.ok({
            ok: true,
            action,
            jianyingDraft: exported,
            bgmUsed: selectedBgm,
            ...(onlineBgmMeta ? { onlineBgm: onlineBgmMeta } : {}),
            ...(onlineBgmWarning ? { onlineBgmWarning } : {}),
            contentHash: updated.contentHash,
            status: updated.status,
          });
        }

        const inputImagePath = String(args.inputImagePath ?? '').trim();
        const programmaticActions = new Set(['render_note_card', 'render_styled_card', 'render_infographic', 'render_collage', 'render_creative_canvas']);
        const needsInput = !programmaticActions.has(action);
        if (needsInput && (!inputImagePath || !existsSync(inputImagePath))) {
          return ctx.fail(`inputImagePath not found: ${inputImagePath}`);
        }

        const tDir = ctx.store.taskDir(track, taskId);
        const processedDir = join(tDir, 'processed');
        mkdirSync(processedDir, { recursive: true });
        const fontsDir = join(ctx.opts.workspaceDir, 'creator-ops', 'assets', 'fonts');
        const stem = inputImagePath ? basename(inputImagePath, extname(inputImagePath)) : `${action}_${Date.now()}`;

        const targetSlotIndex = Number(args.syncToFinalIndex ?? args.slotIndex);
        const storyboardContract = loadStoryboardContract(tDir);
        const storyboardSlide = Number.isInteger(targetSlotIndex) && targetSlotIndex >= 1
          ? storyboardContract?.slides.find((s) => s.slotIndex === targetSlotIndex)
          : undefined;
        const slideTemplateId = storyboardSlide?.templateId && storyboardSlide.templateId in CREATOR_TEMPLATE_CATALOG
          ? storyboardSlide.templateId
          : undefined;
        const slideThemeId = storyboardSlide?.themeId && storyboardSlide.themeId in CREATOR_VISUAL_THEMES
          ? storyboardSlide.themeId
          : (storyboardContract?.artDirection?.styleFamily && storyboardContract.artDirection.styleFamily in CREATOR_VISUAL_THEMES
            ? (storyboardContract.artDirection.styleFamily as CreatorVisualThemeId)
            : undefined);
        const requestedTemplateId = typeof args.templateId === 'string' && args.templateId in CREATOR_TEMPLATE_CATALOG
          ? (args.templateId as CreatorTemplateId)
          : slideTemplateId;
        const requestedThemeId = typeof args.themeId === 'string' && args.themeId in CREATOR_VISUAL_THEMES
          ? (args.themeId as CreatorVisualThemeId)
          : (slideThemeId ?? task.visualThemeId);
        const rawCardData = args.cardData && typeof args.cardData === 'object' && !Array.isArray(args.cardData)
          ? (args.cardData as CreatorCardData)
          : {};
        const slideCardData = storyboardSlide?.cardData && typeof storyboardSlide.cardData === 'object'
          ? storyboardSlide.cardData
          : {};
        const mergedCardData: CreatorCardData = {
          ...slideCardData,
          ...(typeof args.headline === 'string' && args.headline.trim() ? { headline: args.headline.trim() } : {}),
          ...(typeof args.subtitle === 'string' && args.subtitle.trim() ? { subtitle: args.subtitle.trim() } : {}),
          ...(typeof args.badgeText === 'string' && args.badgeText.trim() ? { badgeText: args.badgeText.trim() } : (task.seriesTag ? { badgeText: task.seriesTag } : {})),
          ...(typeof args.dateLabel === 'string' && args.dateLabel.trim() ? { dateLabel: args.dateLabel.trim() } : {}),
          ...(Array.isArray(args.noteLines) ? { bodyLines: args.noteLines.filter((x): x is string => typeof x === 'string') } : {}),
          ...rawCardData,
        };
        const isDouyinTrack = track === 'douyin-companion';

        let currentPath = inputImagePath;
        let cleanBaseSourcePath = needsInput ? inputImagePath : '';
        let renderedOverlayText = '';
        let upscaleResult: unknown;
        let coverResult: unknown;
        let renderedSlotSpec: CreatorSlotRenderSpec | undefined;
        let isProgrammaticOutput = false;
        let fallbackReason: string | undefined;

        if (action === 'upscale' || action === 'pipeline') {
          const outPath = (action === 'upscale' && typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_upscaled.png`);
          const up = await upscaleImageWithUpscayl({
            inputPath: currentPath,
            outputPath: outPath,
            imageKind: (args.imageKind as UpscaleImageKind | undefined) ?? 'mixed_25d',
            profile: (args.upscaleProfile as UpscaleProfile | undefined) ?? 'social',
            ...(typeof args.requestedScale === 'number' ? { requestedScale: args.requestedScale } : {}),
          });
          upscaleResult = up;
          if (!up.ok) return ctx.fail(up.reason || 'upscale failed', { upscale: up });
          currentPath = up.outputPath;
          cleanBaseSourcePath = up.outputPath;
        }

        if (action === 'render_cover' || action === 'pipeline') {
          const headline = mergedCardData.headline || task.title.trim();
          if (!headline) return ctx.fail('headline (or task.title) is required for render_cover');
          renderedOverlayText = headline;
          const outPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_cover_${task.platform}.png`);
          const position = args.position === 'bottom' ? 'bottom' : 'top';
          const effectiveCoverTemplate: CreatorTemplateId | undefined = requestedTemplateId
            ?? (isDouyinTrack ? 'photo_magazine_cover' : undefined);
          const effectiveCoverTheme: CreatorVisualThemeId | undefined = requestedThemeId
            ?? (effectiveCoverTemplate ? 'editorial_cream' : undefined);
          const rendered = await renderCreatorCover({
            inputImagePath: currentPath,
            outputPath: outPath,
            platform: task.platform,
            renderMode: effectiveCoverTemplate ? 'template' : 'cover',
            ...(effectiveCoverTemplate ? { templateId: effectiveCoverTemplate } : {}),
            ...(effectiveCoverTheme ? { themeId: effectiveCoverTheme } : {}),
            ...(effectiveCoverTemplate ? { cardData: { ...mergedCardData, headline } } : {}),
            headline,
            ...(mergedCardData.subtitle ? { subtitle: mergedCardData.subtitle } : {}),
            ...(mergedCardData.badgeText ? { badgeText: mergedCardData.badgeText } : {}),
            position,
            fontsDir,
          });
          coverResult = rendered;
          if (!rendered.ok) return ctx.fail(rendered.error || 'cover render failed', { cover: rendered });
          currentPath = rendered.outputPath;
          if (effectiveCoverTemplate) {
            renderedSlotSpec = {
              slotKind: 'ai_photo',
              templateId: effectiveCoverTemplate,
              ...(effectiveCoverTheme ? { themeId: effectiveCoverTheme } : {}),
              position,
              cardData: { ...mergedCardData, headline },
              renderTier: 'tier1_satori',
            };
          }
        } else if (action === 'render_subtitle') {
          const subtitleText = mergedCardData.subtitle || mergedCardData.headline || '';
          if (!subtitleText) return ctx.fail('subtitle (or headline) is required for render_subtitle');
          renderedOverlayText = subtitleText;
          const outPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_subtitle_${task.platform}.png`);
          const effectiveSubTemplate: CreatorTemplateId | undefined = requestedTemplateId
            ?? (isDouyinTrack ? 'photo_cinema_subtitle' : undefined);
          const effectiveSubTheme: CreatorVisualThemeId | undefined = requestedThemeId
            ?? (effectiveSubTemplate ? 'editorial_cream' : undefined);
          const rendered = await renderCreatorCover({
            inputImagePath: currentPath,
            outputPath: outPath,
            platform: task.platform,
            renderMode: effectiveSubTemplate ? 'template' : 'douyin_subtitle',
            ...(effectiveSubTemplate ? { templateId: effectiveSubTemplate } : {}),
            ...(effectiveSubTheme ? { themeId: effectiveSubTheme } : {}),
            ...(effectiveSubTemplate ? { cardData: { ...mergedCardData, subtitle: subtitleText } } : {}),
            headline: subtitleText,
            subtitle: subtitleText,
            position: 'bottom',
            fontsDir,
          });
          coverResult = rendered;
          if (!rendered.ok) return ctx.fail(rendered.error || 'subtitle render failed', { cover: rendered });
          currentPath = rendered.outputPath;
          if (effectiveSubTemplate) {
            renderedSlotSpec = {
              slotKind: 'ai_photo',
              templateId: effectiveSubTemplate,
              ...(effectiveSubTheme ? { themeId: effectiveSubTheme } : {}),
              position: 'bottom',
              cardData: { ...mergedCardData, subtitle: subtitleText },
              renderTier: 'tier1_satori',
            };
          }
        } else if (action === 'render_note_card') {
          const headline = mergedCardData.headline || task.title.trim();
          if (!headline) return ctx.fail('headline (or task.title) is required for render_note_card');
          renderedOverlayText = headline;
          isProgrammaticOutput = true;
          const outPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_notecard_${task.platform}.png`);
          const effectiveNoteTemplate: CreatorTemplateId | undefined = requestedTemplateId
            ?? (isDouyinTrack ? 'card_journal_note' : undefined);
          const effectiveNoteTheme: CreatorVisualThemeId | undefined = requestedThemeId
            ?? (effectiveNoteTemplate ? 'editorial_cream' : undefined);
          const isStoryVideoCard = loadStoryboardContract(ctx.store.taskDir(track, taskId))?.contentFormat === 'story_video';
          const noteWidth = typeof args.width === 'number' ? args.width : (isStoryVideoCard ? 1080 : undefined);
          const noteHeight = typeof args.height === 'number' ? args.height : (isStoryVideoCard ? 1920 : undefined);
          const rendered = effectiveNoteTemplate
            ? await renderCreatorTemplate({
                outputPath: outPath,
                platform: task.platform,
                templateId: effectiveNoteTemplate,
                ...(effectiveNoteTheme ? { themeId: effectiveNoteTheme } : {}),
                cardData: { ...mergedCardData, headline },
                ...(noteWidth !== undefined ? { width: noteWidth } : {}),
                ...(noteHeight !== undefined ? { height: noteHeight } : {}),
                fontsDir,
              })
            : await renderCreatorCover({
                outputPath: outPath,
                platform: task.platform,
                renderMode: 'douyin_note_card',
                headline,
                ...(mergedCardData.subtitle ? { subtitle: mergedCardData.subtitle } : {}),
                ...(mergedCardData.bodyLines ? { noteLines: mergedCardData.bodyLines } : {}),
                ...(mergedCardData.badgeText ? { badgeText: mergedCardData.badgeText } : {}),
                ...(mergedCardData.dateLabel ? { dateLabel: mergedCardData.dateLabel } : {}),
                ...(noteWidth !== undefined ? { width: noteWidth } : {}),
                ...(noteHeight !== undefined ? { height: noteHeight } : {}),
                fontsDir,
              });
          coverResult = rendered;
          if (!rendered.ok) return ctx.fail(rendered.error || 'note card render failed', { cover: rendered });
          currentPath = rendered.outputPath;
          renderedSlotSpec = {
            slotKind: 'styled_card',
            templateId: effectiveNoteTemplate ?? 'card_journal_note',
            ...(effectiveNoteTheme ? { themeId: effectiveNoteTheme } : {}),
            cardData: { ...mergedCardData, headline },
            renderTier: 'tier1_satori',
          };
        } else if (action === 'render_styled_card' || action === 'render_infographic') {
          const slotKind: CreatorSlotKind = action === 'render_infographic' ? 'infographic' : 'styled_card';
          const tmplId: CreatorTemplateId = requestedTemplateId ?? defaultTemplateForSlotKind(slotKind);
          const headline = mergedCardData.headline || mergedCardData.quote || task.title.trim();
          if (!headline) return ctx.fail(`headline or cardData.quote is required for ${action}`);
          renderedOverlayText = headline;
          isProgrammaticOutput = true;
          const outPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_${tmplId}_${task.platform}.png`);
          const rendered = await renderCreatorTemplate({
            outputPath: outPath,
            platform: task.platform,
            templateId: tmplId,
            ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
            cardData: { ...mergedCardData, headline },
            ...(typeof args.width === 'number' ? { width: args.width } : {}),
            ...(typeof args.height === 'number' ? { height: args.height } : {}),
            fontsDir,
          });
          coverResult = rendered;
          if (!rendered.ok) return ctx.fail(rendered.error || `${action} render failed`, { cover: rendered });
          currentPath = rendered.outputPath;
          renderedSlotSpec = {
            slotKind,
            templateId: tmplId,
            ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
            cardData: { ...mergedCardData, headline },
            renderTier: 'tier1_satori',
          };
        } else if (action === 'render_collage') {
          const collagePaths = Array.isArray(args.collageImagePaths)
            ? args.collageImagePaths.filter((p): p is string => typeof p === 'string' && !!p.trim())
            : [];
          if (collagePaths.length < 2) {
            return ctx.fail('collageImagePaths (2 to 4 local image paths) is required for render_collage');
          }
          const headline = mergedCardData.headline || task.title.trim() || '生活切片拼图';
          renderedOverlayText = headline;
          isProgrammaticOutput = true;
          const outPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_collage_${task.platform}.png`);
          const rendered = await renderCreatorTemplate({
            outputPath: outPath,
            platform: task.platform,
            templateId: 'collage_editorial_grid',
            ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
            collageImagePaths: collagePaths,
            cardData: { ...mergedCardData, headline },
            ...(typeof args.width === 'number' ? { width: args.width } : {}),
            ...(typeof args.height === 'number' ? { height: args.height } : {}),
            fontsDir,
          });
          coverResult = rendered;
          if (!rendered.ok) return ctx.fail(rendered.error || 'collage render failed', { cover: rendered });
          currentPath = rendered.outputPath;
          renderedSlotSpec = {
            slotKind: 'collage',
            templateId: 'collage_editorial_grid',
            ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
            cardData: { ...mergedCardData, headline },
            collageImagePaths: collagePaths,
            renderTier: 'tier1_satori',
          };
        } else if (action === 'render_creative_canvas') {
          const creativeHtml = typeof args.creativeHtml === 'string' ? args.creativeHtml.trim() : '';
          if (!creativeHtml) return ctx.fail('creativeHtml is required for render_creative_canvas');
          const width = typeof args.width === 'number' ? args.width : 1080;
          const height = typeof args.height === 'number' ? args.height : 1440;
          const headline = mergedCardData.headline || mergedCardData.quote || task.title.trim() || '创意海报';
          renderedOverlayText = headline;
          isProgrammaticOutput = true;
          const outPath = (typeof args.outputImagePath === 'string' && args.outputImagePath.trim())
            ? args.outputImagePath.trim()
            : join(processedDir, `${stem}_creative_${task.platform}.png`);
          const cssVars = buildThemeCssVariables(requestedThemeId, task.platform, width, height);
          let tier2Ok = false;
          if (ctx.opts.creativeCanvasRenderer) {
            const tier2 = await ctx.opts.creativeCanvasRenderer({
              html: creativeHtml,
              outputPath: outPath,
              width,
              height,
              cssVars,
              paperGrain: true,
              timeoutMs: 8_000,
            }).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
            if (tier2.ok && tier2.outputPath && existsSync(tier2.outputPath)) {
              tier2Ok = true;
              coverResult = { ...tier2, renderTier: 'tier2_electron' };
              currentPath = tier2.outputPath;
              renderedSlotSpec = {
                slotKind: 'creative_canvas',
                ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
                cardData: { ...mergedCardData, headline },
                creativeHtml,
                renderTier: 'tier2_electron',
              };
            } else {
              fallbackReason = tier2.error || 'tier2_electron_failed';
            }
          } else {
            fallbackReason = 'creative_canvas_renderer_unavailable';
          }
          if (!tier2Ok) {
            const fallbackTmpl: CreatorTemplateId = requestedTemplateId ?? 'card_manifesto_quote';
            const fallbackRes = await renderCreatorTemplate({
              outputPath: outPath,
              platform: task.platform,
              templateId: fallbackTmpl,
              ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
              cardData: { ...mergedCardData, headline, quote: mergedCardData.quote || headline },
              width,
              height,
              fontsDir,
            });
            coverResult = { ...fallbackRes, renderTier: 'tier1_satori_fallback', fallbackReason };
            if (!fallbackRes.ok) return ctx.fail(fallbackRes.error || 'creative canvas fallback render failed', { cover: coverResult });
            currentPath = fallbackRes.outputPath;
            renderedSlotSpec = {
              slotKind: 'styled_card',
              templateId: fallbackTmpl,
              ...(requestedThemeId ? { themeId: requestedThemeId } : {}),
              cardData: { ...mergedCardData, headline, quote: mergedCardData.quote || headline },
              renderTier: 'tier1_satori',
            };
          }
        } else if (action !== 'upscale') {
          return ctx.fail(`unsupported postprocess action: ${action}`);
        }

        const processedSet = new Set(task.processedImagePaths ?? []);
        processedSet.add(currentPath);

        const slotIndex = Number(args.syncToFinalIndex);
        const nextCleanBases = { ...(task.cleanBaseImagePaths ?? {}) };
        const nextOverlays = { ...(task.overlayTexts ?? {}) };
        const nextSlotSpecs = { ...(task.slotRenderSpecs ?? {}) };
        const nextTemplatesUsed = new Set(task.templateIdsUsed ?? []);
        if (renderedSlotSpec?.templateId) nextTemplatesUsed.add(renderedSlotSpec.templateId);
        if (renderedSlotSpec?.slotKind === 'creative_canvas') nextTemplatesUsed.add('creative_canvas');

        if (Number.isInteger(slotIndex) && slotIndex >= 1 && slotIndex <= 40) {
          const slotKey = `slot_${String(slotIndex).padStart(2, '0')}`;
          if (cleanBaseSourcePath && existsSync(cleanBaseSourcePath) && (action === 'render_cover' || action === 'render_subtitle' || action === 'pipeline')) {
            const cleanDest = join(processedDir, `clean_${slotKey}${extname(cleanBaseSourcePath) || '.png'}`);
            if (resolve(cleanBaseSourcePath) !== resolve(cleanDest)) {
              copyFileSync(cleanBaseSourcePath, cleanDest);
            }
            nextCleanBases[slotKey] = cleanDest;
          }
          if (renderedOverlayText) {
            nextOverlays[slotKey] = renderedOverlayText;
          }
          if (renderedSlotSpec) {
            nextSlotSpecs[slotKey] = renderedSlotSpec;
          }
        }

        let updatedTask = ctx.store.updateTask(track, taskId, {
          processedImagePaths: [...processedSet],
          ...(Object.keys(nextCleanBases).length ? { cleanBaseImagePaths: nextCleanBases } : {}),
          ...(Object.keys(nextOverlays).length ? { overlayTexts: nextOverlays } : {}),
          ...(Object.keys(nextSlotSpecs).length ? { slotRenderSpecs: nextSlotSpecs } : {}),
          ...(requestedThemeId ? { visualThemeId: requestedThemeId } : {}),
          ...(nextTemplatesUsed.size ? { templateIdsUsed: [...nextTemplatesUsed] } : {}),
        });

        if (Number.isInteger(slotIndex) && slotIndex >= 1 && slotIndex <= 40) {
          const finalDir = join(tDir, 'final');
          mkdirSync(finalDir, { recursive: true });
          const slotTag = `final_${String(slotIndex).padStart(2, '0')}`;
          const destPath = join(finalDir, `${slotTag}.png`);
          if (resolve(currentPath) !== resolve(destPath)) {
            copyFileSync(currentPath, destPath);
          }
          cleanupStaleFinalSlotFiles(finalDir, slotIndex, destPath);
          const slotPrefixRe = new RegExp(`^${slotTag}\\.[a-z0-9]+$`, 'i');
          const nextFinals = updatedTask.finalImagePaths.filter((p) => !slotPrefixRe.test(basename(p)));
          if (slotIndex - 1 <= nextFinals.length) {
            nextFinals.splice(slotIndex - 1, 0, destPath);
          } else {
            nextFinals.push(destPath);
          }
          nextFinals.sort((a, b) => basename(a).localeCompare(basename(b), 'en'));
          const nextReports = { ...(updatedTask.qaReports ?? {}) };
          if (isProgrammaticOutput) {
            const progQa = buildProgrammaticCardPassQa(destPath, { label: renderedSlotSpec?.templateId ?? action });
            if (progQa) nextReports[slotTag] = progQa;
          }
          updatedTask = ctx.store.updateTask(track, taskId, {
            finalImagePaths: nextFinals,
            ...(isProgrammaticOutput ? { qaReports: nextReports } : {}),
            ...(updatedTask.status === 'READY' ? { status: 'QA' } : {}),
          });
        }

        return ctx.ok({
          ok: true,
          action,
          outputPath: currentPath,
          ...(upscaleResult ? { upscale: upscaleResult } : {}),
          ...(coverResult ? { cover: coverResult } : {}),
          ...(renderedSlotSpec ? { slotRenderSpec: renderedSlotSpec } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
          contentHash: updatedTask.contentHash,
          status: updatedTask.status,
        });
      },

      creator_engage: async (args) => {
        const platform = args.platform as CreatorPlatform;
        const action = String(args.action ?? '');
        const cfg = ctx.opts.readConfig();
        const douyinCli = platform === 'douyin' ? ctx.getDouyinCliAdapter() : null;
        const xhsCli = platform === 'xiaohongshu' ? ctx.getXhsCliAdapter() : null;

        const recordXhsRiskControl = async (reason?: string): Promise<void> => {
          const check = ctx.cookieMonitor.recordCheck({
            platform: 'xiaohongshu',
            healthy: false,
            captchaDetected: true,
            reason: reason || 'xhs_cli_risk_control',
          });
          if (check.shouldAlertWeChat && check.alertText) {
            await ctx.opts.sendOwnerWeChat?.({
              ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
              text: check.alertText,
            }).catch(() => undefined);
          }
        };

        if (action === 'check_login') {
          let res: { ok: boolean; data?: { loggedIn?: boolean; account?: string }; error?: string; rawText?: string };
          let channel: string | undefined;
          if (platform === 'xiaohongshu') {
            if (xhsCli && xhsCli.policyFor('engage') !== 'mcp_only') {
              const engagePolicy = xhsCli.policyFor('engage');
              const cliRes = await xhsCli.checkLogin();
              if (cliRes.ok || !shouldFallbackXhsToMcp(engagePolicy, cliRes)) {
                channel = 'xhs_cli';
                res = {
                  ok: cliRes.ok,
                  data: cliRes.data,
                  error: cliRes.error,
                  rawText: cliRes.rawStdout || cliRes.rawStderr,
                };
              } else {
                res = await ctx.getXhsAdapter().checkLogin();
              }
            } else {
              res = await ctx.getXhsAdapter().checkLogin();
            }
          } else if (douyinCli && douyinCli.policyFor('analytics') !== 'browser_only') {
            const analyticsPolicy = douyinCli.policyFor('analytics');
            const cliRes = await douyinCli.checkLogin();
            if (cliRes.ok || !shouldFallbackToBrowser(analyticsPolicy, cliRes)) {
              channel = 'douyin_cli';
              res = {
                ok: cliRes.ok,
                data: cliRes.data,
                error: cliRes.error,
                rawText: cliRes.rawStdout || cliRes.rawStderr,
              };
            } else {
              res = await ctx.getDouyinAdapter().checkLogin();
            }
          } else {
            res = await ctx.getDouyinAdapter().checkLogin();
          }
          const errText = `${res.error ?? ''} ${res.rawText ?? ''}`;
          const captchaDetected = /captcha|滑块|验证码|风控/i.test(errText);
          const healthy = res.ok && res.data?.loggedIn !== false && !captchaDetected;
          const check = ctx.cookieMonitor.recordCheck({
            platform,
            healthy,
            captchaDetected,
            ...(healthy ? {} : { reason: res.error || 'logged_out' }),
          });
          if (check.shouldAlertWeChat && check.alertText) {
            await ctx.opts.sendOwnerWeChat?.({
              ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
              text: check.alertText,
            }).catch(() => undefined);
          }
          return ctx.ok({ ok: healthy, ...(channel ? { channel } : {}), status: check.status, data: res.data, ...(res.error ? { error: res.error } : {}) });
        }

        if (ctx.cookieMonitor.isCircuitOpen(platform)) {
          return ctx.fail(`${platform} cookie circuit-breaker is OPEN`);
        }

        if (action === 'extract_video_text') {
          if (platform !== 'douyin') return ctx.fail('extract_video_text is supported for douyin only');
          const videoIdOrUrl = String(args.videoId ?? args.videoUrl ?? args.feedId ?? '').trim();
          if (!videoIdOrUrl) return ctx.fail('videoId or videoUrl is required for extract_video_text');
          if (!douyinCli || douyinCli.policyFor('research') === 'browser_only') {
            return ctx.fail('douyin-open-cli is disabled or research policy is browser_only; fall back to browser_watch + browser_read');
          }
          const cliRes = await douyinCli.extractVideoText(videoIdOrUrl);
          return cliRes.ok
            ? ctx.ok({ ok: true, channel: 'douyin_open_cli', provider: cliRes.provider, data: cliRes.data })
            : ctx.fail(cliRes.error || 'extract_video_text failed', {
                channel: 'douyin_open_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
                submitted: false,
                ...(cliRes.data ? { data: cliRes.data } : {}),
              });
        }

        if (action === 'list_published_videos') {
          if (platform !== 'douyin') return ctx.fail('list_published_videos is supported for douyin only');
          if (!douyinCli || douyinCli.policyFor('analytics') === 'browser_only') {
            return ctx.fail('douyin-open-cli is disabled or analytics policy is browser_only');
          }
          const cliRes = await douyinCli.listPublishedVideos({
            ...(typeof args.limit === 'number' ? { count: args.limit } : {}),
            ...(typeof args.minTimeMs === 'number' ? { minTimeMs: args.minTimeMs } : {}),
            ...(typeof args.maxTimeMs === 'number' ? { maxTimeMs: args.maxTimeMs } : {}),
          });
          return cliRes.ok
            ? ctx.ok({ ok: true, channel: 'douyin_open_cli', provider: cliRes.provider, data: cliRes.data })
            : ctx.fail(cliRes.error || 'list_published_videos failed', {
                channel: 'douyin_open_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
                submitted: false,
              });
        }

        if (action === 'list_favorites') {
          if (platform !== 'douyin') return ctx.fail('list_favorites is supported for douyin only');
          if (!douyinCli || douyinCli.policyFor('research') === 'browser_only') {
            return ctx.fail('douyin-open-cli is disabled or research policy is browser_only');
          }
          const minTimeUs = typeof args.minTimeUs === 'number' ? args.minTimeUs : (typeof args.startTimeUs === 'number' ? args.startTimeUs : undefined);
          const maxTimeUs = typeof args.maxTimeUs === 'number' ? args.maxTimeUs : (typeof args.endTimeUs === 'number' ? args.endTimeUs : undefined);
          const cliRes = await douyinCli.listFavoriteVideos({
            ...(typeof args.limit === 'number' ? { count: args.limit } : {}),
            ...(minTimeUs !== undefined ? { minTimeUs } : {}),
            ...(maxTimeUs !== undefined ? { maxTimeUs } : {}),
          });
          return cliRes.ok
            ? ctx.ok({ ok: true, channel: 'douyin_open_cli', provider: cliRes.provider, data: cliRes.data })
            : ctx.fail(cliRes.error || 'list_favorites failed', {
                channel: 'douyin_open_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
                submitted: false,
              });
        }

        if (action === 'search_feeds') {
          if (platform === 'douyin' && douyinCli && douyinCli.policyFor('research') !== 'browser_only') {
            const kw = String(args.keyword ?? '').trim();
            const cliRes = await douyinCli.searchResearch(kw, Number(args.limit) || 10);
            if (!cliRes.ok && cliRes.stage === 'RISK_CONTROL') {
              const check = ctx.cookieMonitor.recordCheck({
                platform: 'douyin',
                healthy: false,
                captchaDetected: true,
                reason: cliRes.error || 'douyin_cli_risk_control',
              });
              if (check.shouldAlertWeChat && check.alertText) {
                await ctx.opts.sendOwnerWeChat?.({
                  ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
                  text: check.alertText,
                }).catch(() => undefined);
              }
              return ctx.fail(cliRes.error || 'douyin CLI risk control triggered', {
                channel: 'douyin_cli',
                stage: 'RISK_CONTROL',
                submitted: false,
              });
            }
            return cliRes.ok
              ? ctx.ok({ ok: true, channel: 'douyin_cli', provider: cliRes.provider, data: cliRes.data })
              : ctx.fail(cliRes.error || 'douyin search_research failed');
          }
          if (platform !== 'xiaohongshu') return ctx.fail('search_feeds is supported for xiaohongshu');
          const kw = String(args.keyword ?? '').trim();
          if (!kw) return ctx.fail('keyword is required');
          if (xhsCli && xhsCli.policyFor('research') !== 'mcp_only') {
            const researchPolicy = xhsCli.policyFor('research');
            const cliRes = await xhsCli.searchNotes(kw, Number(args.limit) || 10);
            if (cliRes.ok) {
              return ctx.ok({ ok: true, channel: 'xhs_cli', provider: cliRes.provider, data: cliRes.data });
            }
            if (cliRes.stage === 'RISK_CONTROL') {
              await recordXhsRiskControl(cliRes.error);
              return ctx.fail(cliRes.error || 'xiaohongshu CLI search_feeds triggered risk control', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: 'RISK_CONTROL',
                submitted: false,
              });
            }
            if (!shouldFallbackXhsToMcp(researchPolicy, cliRes)) {
              return ctx.fail(cliRes.error || 'xiaohongshu CLI search_feeds failed', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
              });
            }
          }
          const res = await ctx.getXhsAdapter().searchFeeds(kw, Number(args.limit) || 10);
          return res.ok ? ctx.ok(res) : ctx.fail(res.error || 'search_feeds failed');
        }

        if (action === 'get_feed_detail') {
          if (platform !== 'xiaohongshu') return ctx.fail('get_feed_detail is supported for xiaohongshu');
          const feedId = String(args.feedId ?? '').trim();
          if (!feedId) return ctx.fail('feedId is required');
          const xsecToken = typeof args.xsecToken === 'string' ? args.xsecToken : undefined;
          if (xhsCli && xhsCli.policyFor('research') !== 'mcp_only') {
            const researchPolicy = xhsCli.policyFor('research');
            const cliRes = await xhsCli.getNoteDetail(feedId, xsecToken);
            if (cliRes.ok) {
              return ctx.ok({ ok: true, channel: 'xhs_cli', provider: cliRes.provider, data: cliRes.data });
            }
            if (cliRes.stage === 'RISK_CONTROL') {
              await recordXhsRiskControl(cliRes.error);
              return ctx.fail(cliRes.error || 'xiaohongshu CLI get_feed_detail triggered risk control', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: 'RISK_CONTROL',
                submitted: false,
              });
            }
            if (!shouldFallbackXhsToMcp(researchPolicy, cliRes)) {
              return ctx.fail(cliRes.error || 'xiaohongshu CLI get_feed_detail failed', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
              });
            }
          }
          const res = await ctx.getXhsAdapter().getFeedDetail(feedId, xsecToken);
          return res.ok ? ctx.ok(res) : ctx.fail(res.error || 'get_feed_detail failed');
        }

        if (action === 'fetch_comments') {
          const feedId = String(args.feedId ?? '').trim();
          if (!feedId) return ctx.fail('feedId is required');
          if (platform === 'douyin' && douyinCli && douyinCli.policyFor('engage') !== 'browser_only') {
            const engagePolicy = douyinCli.policyFor('engage');
            const cliRes = await douyinCli.fetchComments(feedId, Number(args.limit) || 20);
            if (cliRes.ok) return ctx.ok({ ok: true, channel: 'douyin_cli', provider: cliRes.provider, data: cliRes.data });
            if (cliRes.stage === 'RISK_CONTROL') {
              const riskText = `${cliRes.error ?? ''} ${(cliRes as { rawStderr?: string }).rawStderr ?? ''} ${(cliRes as { rawStdout?: string }).rawStdout ?? ''}`;
              if (/anti-bot challenge|residential session/i.test(riskText)) {
                const browserFallback = await ctx.getDouyinAdapter().fetchComments(feedId, Number(args.limit) || 20).catch(() => null);
                if (browserFallback?.ok) {
                  return ctx.ok({
                    ...browserFallback,
                    channel: 'douyin_browser_fallback',
                    degradedFrom: 'douyin_cli',
                    circuitOpened: false,
                  });
                }
                return ctx.ok({
                  ok: false,
                  degraded: true,
                  channel: 'douyin_cli',
                  stage: 'SOFT_DEGRADED',
                  circuitOpened: false,
                  reason: cliRes.error || 'douyin_cli_anti_bot_challenge',
                  hint: 'douyin-cli 触发临时反爬校验（未熔断全局 Cookie），已跳过微信熔断告警；可稍后重试或通过浏览器适配器拉取评论。',
                });
              }
              const check = ctx.cookieMonitor.recordCheck({
                platform: 'douyin',
                healthy: false,
                captchaDetected: true,
                reason: cliRes.error || 'douyin_cli_risk_control',
              });
              if (check.shouldAlertWeChat && check.alertText) {
                await ctx.opts.sendOwnerWeChat?.({
                  ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
                  text: check.alertText,
                }).catch(() => undefined);
              }
              return ctx.fail(cliRes.error || 'douyin CLI fetch_comments triggered risk control', {
                channel: 'douyin_cli',
                stage: 'RISK_CONTROL',
                submitted: false,
              });
            }
            if (!shouldFallbackToBrowser(engagePolicy, cliRes)) {
              return ctx.fail(cliRes.error || 'douyin CLI fetch_comments failed');
            }
          }
          if (platform === 'xiaohongshu' && xhsCli && xhsCli.policyFor('engage') !== 'mcp_only') {
            const engagePolicy = xhsCli.policyFor('engage');
            const cliRes = await xhsCli.fetchComments(feedId, Number(args.limit) || 20);
            if (cliRes.ok) {
              return ctx.ok({ ok: true, channel: 'xhs_cli', provider: cliRes.provider, data: cliRes.data });
            }
            if (cliRes.stage === 'RISK_CONTROL') {
              await recordXhsRiskControl(cliRes.error);
              return ctx.fail(cliRes.error || 'xiaohongshu CLI fetch_comments triggered risk control', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: 'RISK_CONTROL',
                submitted: false,
              });
            }
            if (!shouldFallbackXhsToMcp(engagePolicy, cliRes)) {
              return ctx.fail(cliRes.error || 'xiaohongshu CLI fetch_comments failed', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
              });
            }
          }
          const res = platform === 'douyin'
            ? await ctx.getDouyinAdapter().fetchComments(feedId, Number(args.limit) || 20)
            : await ctx.getXhsAdapter().getFeedDetail(feedId, typeof args.xsecToken === 'string' ? args.xsecToken : undefined);
          return res.ok ? ctx.ok(res) : ctx.fail(res.error || 'fetch_comments failed');
        }

        if (action === 'reply_comment') {
          if (!isWithinCommentActiveWindow()) {
            return ctx.fail('outside safe comment active window (09:30-22:30)');
          }
          const inboundText = String(args.inboundCommentText ?? '').trim();
          const replyText = String(args.replyText ?? '').trim();
          const feedId = String(args.feedId ?? '').trim();
          const commentId = String(args.commentId ?? '').trim();
          if (!feedId || !commentId || !replyText) return ctx.fail('feedId, commentId and replyText are required');

          const classification = classifyCreatorComment(inboundText, cfg.autonomyLevel);
          if (classification.requiresOwnerReview && args.ownerApproved !== true) {
            return ctx.fail(`comment reply requires owner confirmation: ${classification.reason}`, { classification });
          }

          if (platform === 'douyin' && douyinCli && douyinCli.policyFor('engage') !== 'browser_only') {
            const engagePolicy = douyinCli.policyFor('engage');
            const cliRes = await douyinCli.replyComment({ awemeId: feedId, commentId, text: replyText });
            if (cliRes.ok) {
              return ctx.ok({
                ok: true,
                channel: 'douyin_cli',
                provider: cliRes.provider,
                classification,
                recommendedNextDelayMs: sampleCommentReplyDelayMs(),
                result: cliRes.data ?? cliRes.rawStdout,
              });
            }
            if (cliRes.stage === 'RISK_CONTROL') {
              const check = ctx.cookieMonitor.recordCheck({
                platform: 'douyin',
                healthy: false,
                captchaDetected: true,
                reason: cliRes.error || 'douyin_cli_risk_control',
              });
              if (check.shouldAlertWeChat && check.alertText) {
                await ctx.opts.sendOwnerWeChat?.({
                  ...(cfg.ownerWeChatChatId ? { chatId: cfg.ownerWeChatChatId } : {}),
                  text: check.alertText,
                }).catch(() => undefined);
              }
              return ctx.fail(cliRes.error || 'douyin CLI reply_comment triggered risk control', {
                channel: 'douyin_cli',
                stage: 'RISK_CONTROL',
                submitted: cliRes.submitted,
              });
            }
            if (!shouldFallbackToBrowser(engagePolicy, cliRes)) {
              return ctx.fail(cliRes.error || 'douyin CLI reply_comment failed', {
                channel: 'douyin_cli',
                stage: cliRes.stage,
                submitted: cliRes.submitted,
              });
            }
          }

          if (platform === 'xiaohongshu' && xhsCli && xhsCli.policyFor('engage') !== 'mcp_only') {
            const engagePolicy = xhsCli.policyFor('engage');
            const cliRes = await xhsCli.replyComment({ noteId: feedId, commentId, text: replyText });
            if (cliRes.ok) {
              return ctx.ok({
                ok: true,
                channel: 'xhs_cli',
                provider: cliRes.provider,
                classification,
                recommendedNextDelayMs: sampleCommentReplyDelayMs(),
                result: cliRes.data ?? cliRes.rawStdout,
              });
            }
            if (cliRes.stage === 'RISK_CONTROL') {
              await recordXhsRiskControl(cliRes.error);
              return ctx.fail(cliRes.error || 'xiaohongshu CLI reply_comment triggered risk control', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: 'RISK_CONTROL',
                submitted: cliRes.submitted,
              });
            }
            if (!shouldFallbackXhsToMcp(engagePolicy, cliRes)) {
              return ctx.fail(cliRes.error || 'xiaohongshu CLI reply_comment failed', {
                channel: 'xhs_cli',
                provider: cliRes.provider,
                stage: cliRes.stage,
                submitted: cliRes.submitted,
              });
            }
          }

          const res = platform === 'xiaohongshu'
            ? await ctx.getXhsAdapter().replyCommentInFeed({
                feedId,
                commentId,
                content: replyText,
                ...(typeof args.xsecToken === 'string' ? { xsecToken: args.xsecToken } : {}),
              })
            : await ctx.getDouyinAdapter().replyComment({ awemeId: feedId, commentId, text: replyText });
          if (!res.ok) return ctx.fail(res.error || 'reply_comment failed');
          return ctx.ok({ ok: true, classification, recommendedNextDelayMs: sampleCommentReplyDelayMs(), result: res.data ?? res.rawText });
        }

        return ctx.fail(`unsupported engage action: ${action}`);
      },

      creator_analytics: async (args) => {
        const track = args.track === 'xhs-coffee' || args.track === 'douyin-companion' ? args.track : undefined;
        const tasks = ctx.store.listTasks(track);
        let douyinCliAnalytics: unknown;
        const douyinCli = track !== 'xhs-coffee' ? ctx.getDouyinCliAdapter() : null;
        if (douyinCli && douyinCli.policyFor('analytics') !== 'browser_only') {
          const liveRes = await douyinCli.fetchAnalytics();
          douyinCliAnalytics = liveRes.ok
            ? { ok: true, provider: liveRes.provider, data: liveRes.data }
            : { ok: false, provider: liveRes.provider, stage: liveRes.stage, error: liveRes.error };
        }
        return ctx.ok({
          totalTasks: tasks.length,
          publishedCount: tasks.filter((t) => t.status === 'PUBLISHED').length,
          roleplayStyleWeights: computeRoleplayStyleWeights(tasks),
          ...(douyinCliAnalytics ? { douyinCliAnalytics } : {}),
        });
      },
  };
}
