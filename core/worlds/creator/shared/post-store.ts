/**
 * Unified Dual-Track Creator Post Store (`workspace/creator-ops/<track>/posts/<taskId>/post_task.json`),
 * 100% backward-compatible with legacy `workspace/douyin-ops/<taskId>/post_task.json`.
 *
 * Hardened in Phase C0-v3:
 * - Normalizes all image keys (`raw_03`, `raw_03_v4`, `final_03`, `final_03_recheck`) into canonical
 *   storyboard slot keys (`slot_03`) via `normalizeCreatorSlotKey` so versioned keys cannot bypass the
 *   2-round retry cap (`MAX_QA_EDIT_ROUNDS_PER_IMAGE`).
 * - Persists `slotHistory` with per-slot attempt logs and `failedPromptDigests`, blocking duplicate
 *   failed prompt resubmissions via `checkPromptDuplicate`.
 * - Preserves real-byte SHA-256 `computePostContentHash` and READY -> QA/DRAFT demotion invariants.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import type { OperationExperienceLog, ScoredExperienceRecord } from '../../../growth/operation-experience.ts';
import { normalizeTags, sanitizeTaskId, type DouyinCommentItem, type DouyinMetricsSnapshot } from '../../../browser/douyin-ops.ts';
import type { CreatorPhotoStyleId, CreatorRoleplaySlot, CreatorStoryboardId } from '../prompt-builder.ts';
import type { CreatorAlbumCoherencePageResult, CreatorAlbumCoherenceResult, CreatorVisionQaResult } from './vision-qa.ts';
import type {
  CreatorArtDirectionBrief,
  CreatorSlotRenderSpec,
  CreatorVisualThemeId,
} from './design-tokens.ts';

export type CreatorTrack = 'xhs-coffee' | 'douyin-companion';
export type CreatorPlatform = 'xiaohongshu' | 'douyin';

export type CreatorPostStatus =
  | 'DRAFT'
  | 'GENERATING'
  | 'QA'
  | 'MANUAL_INTERVENTION'
  | 'WAITING_QUOTA'
  | 'READY'
  | 'PUBLISHING'
  | 'UNDER_REVIEW'
  | 'PUBLISHED'
  | 'FAILED'
  | 'UNKNOWN';

export const MAX_QA_EDIT_ROUNDS_PER_IMAGE = 2;

export interface CreatorSlotAttemptRecord {
  attempt: number;
  at: string;
  imageKey: string;
  imagePath: string;
  imageDigest?: string;
  promptDigest?: string;
  mode: 'single' | 'two_step' | 'edit';
  passed: boolean;
  failedDimensions: string[];
  correctionStrategy?: string;
}

export interface CreatorSlotHistory {
  /** Canonical slot identifier: e.g. "slot_01", "slot_02", "slot_03". */
  slotKey: string;
  attempts: number;
  failedPromptDigests: string[];
  latestImagePath?: string;
  latestThreadUrl?: string;
  records: CreatorSlotAttemptRecord[];
}

export interface CreatorPostTask {
  taskId: string;
  track: CreatorTrack;
  platform: CreatorPlatform;
  targetAccount: string;
  targetAccountRef?: string;
  topic: string;
  title: string;
  body: string;
  tags: string[];
  finalImagePaths: string[];
  rawImagePaths?: string[];
  processedImagePaths?: string[];
  /** Clean text-free base images keyed by canonical slot (`slot_01`, `slot_02`, ...) for 1s Satori overlay re-render. */
  cleanBaseImagePaths?: Record<string, string>;
  /** Current Satori overlay texts keyed by canonical slot (`slot_01`, `slot_02`, ...). */
  overlayTexts?: Record<string, string>;
  /** Per-slot graphic design render specs keyed by canonical slot (`slot_01`, ...) for lossless 1s re-rendering. */
  slotRenderSpecs?: Record<string, CreatorSlotRenderSpec>;
  /** Optional whole-post visual art direction brief from storyboard director. */
  artDirection?: CreatorArtDirectionBrief;
  /** Optional primary visual theme ID used for this post. */
  visualThemeId?: CreatorVisualThemeId;
  /** Optional deduplicated list of template IDs rendered in this post. */
  templateIdsUsed?: string[];
  /** Optional persisted `storyboard.json` path from `creator_storyboard`. */
  storyboardPath?: string;
  /** Optional Douyin series pill badge (e.g. `陪伴切片`). */
  seriesTag?: string;
  /** Optional Douyin BGM mood tag (e.g. `深夜治愈钢琴`). */
  bgmMood?: string;
  /** Publishing media format (`images` default; `video` when a narrated MP4 is rendered for Douyin). */
  publishMediaMode?: 'images' | 'video';
  /** Rendered narrated graphic-video MP4 path (`final/narrated_video.mp4`). */
  finalVideoPath?: string;
  /** Per-slide Xi voiceover lines used to synthesize the narrated video or Jianying draft. */
  voiceoverLines?: string[];
  /** Generated SRT subtitle path synced to Xi's voiceover. */
  voiceoverSrtPath?: string;
  /** Generated voiceover timeline JSON path. */
  voiceoverTimelinePath?: string;
  /** Local BGM audio file mixed into the narrated video. */
  bgmPath?: string;
  /** Audio volume & ducking parameters used when mixing voiceover and BGM. */
  audioMix?: { voiceGainDb: number; bgmGainDb: number; bgmDucking: boolean };
  /** Exported Jianying lightweight draft directory path (Route C). */
  jianyingDraftPath?: string;
  /** Optional contact-sheet album coherence final review result (aggregated across all pages). */
  albumCoherenceQa?: CreatorAlbumCoherenceResult;
  /** Optional per-page contact-sheet coherence review results when paginated. */
  albumCoherencePages?: CreatorAlbumCoherencePageResult[];
  contactSheetPath?: string;
  reviewPackHtmlPath?: string;
  geminiThreadUrl?: string;
  roleplay?: CreatorRoleplaySlot;
  storyboardId?: CreatorStoryboardId;
  styleId?: CreatorPhotoStyleId;
  qaReports?: Record<string, CreatorVisionQaResult>;
  qaEditAttempts?: Record<string, number>;
  slotHistory?: Record<string, CreatorSlotHistory>;
  /** Same-day outfit consistency locks keyed by `timelineDay` (e.g. `day_1`, `day_2`). */
  sameDayOutfits?: Record<string, { ownerOutfit?: string; xiOutfit?: string }>;
  /** Task-level locked coffee/prop product slugs inherited across slots unless `allowGearChange=true`. */
  lockedProductSlugs?: string[];
  /** Task-level locked scene slug inherited across slots unless `allowGearChange=true`. */
  lockedSceneSlug?: string;
  /** Latest `promptRefId` generated per canonical slot (`slot_01`, `slot_02`, ...) for automatic QA reference pairing. */
  latestPromptRefBySlot?: Record<string, string>;
  /** Locked image generation backend for the entire task (`flow` | `gemini`) to prevent mid-episode style drift (v3). */
  lockedImageBackend?: 'flow' | 'gemini';
  /** Episode-level visual bible (anchor casual outfit, color palette, world tone) for Douyin story videos (v3). */
  visualBible?: { anchorOutfitEn?: string; paletteEn?: string; worldToneEn?: string };
  /** Persisted audio health inspection report after voiceover/render (v3). */
  audioHealthReport?: Record<string, unknown>;
  /** Calibration mode state & publish gate metadata (v3). */
  calibrationState?: Record<string, unknown>;
  manualInterventionReason?: string;
  /** Reason recorded when an autonomous Douyin task is auto-dropped to FAILED (zero-deadlock policy). */
  autoDropReason?: string;
  music?: string;
  aiDisclosure: boolean;
  status: CreatorPostStatus;
  contentHash?: string;
  scheduledAt?: string;
  postId?: string;
  postUrl?: string;
  reviewStatus?: string;
  publishedAt?: string;
  review24hDoneAt?: string;
  review72hDoneAt?: string;
  metricsSnapshots: DouyinMetricsSnapshot[];
  comments: DouyinCommentItem[];
  experienceLessonsUsed?: string[];
  experienceIdsUsed?: string[];
  sourceGrowthNodeIds?: string[];
  sourceGrowthCategory?: string;
  sourceRecipeIds?: string[];
  updatedAt?: string;
}

export function platformForTrack(track: CreatorTrack): CreatorPlatform {
  return track === 'xhs-coffee' ? 'xiaohongshu' : 'douyin';
}

/**
 * Normalizes any image key (`raw_03`, `raw_03_v4`, `final_03`, `final_03_recheck`, `slot_3`)
 * into a canonical storyboard slot key (`slot_03`) so renamed retry versions cannot bypass
 * the per-slot retry cap.
 */
export function normalizeCreatorSlotKey(imageKey: string, explicitSlotKey?: string): string {
  const candidate = (explicitSlotKey?.trim() || imageKey.trim()).toLowerCase();
  if (!candidate) return 'slot_01';
  const explicitMatch = /^slot[_-]?(\d+)$/i.exec(candidate);
  if (explicitMatch?.[1]) {
    return `slot_${explicitMatch[1].padStart(2, '0')}`;
  }
  const numberedPrefix = /^(?:raw|final|processed|cover|frame|img|image|step[ab]?)[_-]?(\d+)(?:[_-].*)?$/i.exec(candidate);
  if (numberedPrefix?.[1]) {
    return `slot_${numberedPrefix[1].padStart(2, '0')}`;
  }
  const anySlotNum = /(?:^|[_-])(\d{1,2})(?:$|[_-](?:v\d+|recheck|edit|retry|cover|upscaled|final|raw))/i.exec(candidate);
  if (anySlotNum?.[1]) {
    return `slot_${anySlotNum[1].padStart(2, '0')}`;
  }
  return candidate.replace(/[^a-z0-9_-]+/g, '_');
}

/** Computes SHA-256 hex digest of a file's raw bytes, or `null` if the file does not exist. */
export function computeFileSha256(filePath: string): string | null {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    if (!statSync(filePath).isFile()) return null;
    const bytes = readFileSync(filePath);
    return createHash('sha256').update(bytes).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Resolves the QA report for a finalized image path (`final_XX.<ext>`):
 * 1. Looks up `final_XX` or filename stem under `task.qaReports`.
 * 2. When no key matches OR the key-matched report carries a stale `imageDigest !== liveSha`,
 *    falls back to matching any passing QA report whose `imageDigest` equals the live file's SHA-256.
 *    This keeps tamper detection intact (unverified modified bytes still fail) while unblocking
 *    `sync_final` renames even when an older failed/stale report existed under `final_XX`.
 */
export function resolveFinalImageQaReport(
  task: Pick<CreatorPostTask, 'qaReports'>,
  imgPath: string,
  index: number,
): { key: string; report?: CreatorVisionQaResult; liveSha: string | null } {
  const key = `final_${String(index + 1).padStart(2, '0')}`;
  const stemKey = basename(imgPath, extname(imgPath));
  const liveSha = existsSync(imgPath) ? computeFileSha256(imgPath) : null;
  let report = task.qaReports?.[key] ?? task.qaReports?.[stemKey];
  if (liveSha && task.qaReports && (!report || (report.imageDigest && report.imageDigest !== liveSha))) {
    const digestMatch = Object.values(task.qaReports).find(
      (r) => Boolean(r && r.passed === true && r.imageDigest === liveSha),
    );
    if (digestMatch) report = digestMatch;
  }
  return { key, ...(report ? { report } : {}), liveSha };
}

/**
 * Removes sibling image files for the same `final_XX` slot with outdated extensions
 * (e.g. deletes stale `final_02.png` when syncing `final_02.jpg`).
 */
export function cleanupStaleFinalSlotFiles(finalDir: string, slotIndex: number, keepPath: string): string[] {
  const removed: string[] = [];
  if (!existsSync(finalDir)) return removed;
  const prefix = `final_${String(slotIndex).padStart(2, '0')}.`;
  const keepAbs = resolve(keepPath);
  for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
    const candidate = join(finalDir, `${prefix}${ext}`);
    if (resolve(candidate) === keepAbs) continue;
    if (existsSync(candidate)) {
      try {
        unlinkSync(candidate);
        removed.push(candidate);
      } catch { /* non-fatal cleanup */ }
    }
  }
  return removed;
}

export function computePostContentHash(input: {
  track: CreatorTrack;
  targetAccount: string;
  title: string;
  body: string;
  tags?: readonly string[];
  finalImagePaths?: readonly string[];
  finalVideoPath?: string;
}): string {
  const imageFingerprints = (input.finalImagePaths ?? []).map((p) => {
    const sha = computeFileSha256(p);
    return sha ? `sha256:${sha}` : `path:${p}`;
  });
  const parts: unknown[] = [
    input.track,
    input.targetAccount.trim().toLowerCase(),
    input.title.trim(),
    input.body.trim(),
    [...(input.tags ?? [])].sort(),
    imageFingerprints,
  ];
  if (input.finalVideoPath?.trim()) {
    const videoSha = computeFileSha256(input.finalVideoPath);
    parts.push(videoSha ? `video-sha256:${videoSha}` : `video-path:${input.finalVideoPath}`);
  }
  const payload = JSON.stringify(parts);
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 24);
}

export class CreatorPostStore {
  private readonly creatorRoot: string;
  private readonly legacyDouyinRoot: string;

  constructor(workspaceDir: string) {
    const resolved = resolve(workspaceDir);
    this.creatorRoot = join(resolved, 'creator-ops');
    this.legacyDouyinRoot = join(resolved, 'douyin-ops');
  }

  private trackPostsDir(track: CreatorTrack): string {
    return join(this.creatorRoot, track, 'posts');
  }

  taskDir(track: CreatorTrack, taskId: string): string {
    return join(this.trackPostsDir(track), sanitizeTaskId(taskId));
  }

  taskFile(track: CreatorTrack, taskId: string): string {
    return join(this.taskDir(track, taskId), 'post_task.json');
  }

  private legacyTaskFile(taskId: string): string {
    return join(this.legacyDouyinRoot, sanitizeTaskId(taskId), 'post_task.json');
  }

  private readJsonFile(file: string, fallbackTrack: CreatorTrack): CreatorPostTask | null {
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CreatorPostTask>;
      if (!parsed || typeof parsed.taskId !== 'string') return null;
      const track: CreatorTrack = parsed.track === 'xhs-coffee' || parsed.track === 'douyin-companion'
        ? parsed.track
        : fallbackTrack;
      return {
        taskId: parsed.taskId,
        track,
        platform: parsed.platform === 'xiaohongshu' || parsed.platform === 'douyin'
          ? parsed.platform
          : platformForTrack(track),
        targetAccount: typeof parsed.targetAccount === 'string' ? parsed.targetAccount : '',
        ...(typeof parsed.targetAccountRef === 'string' && parsed.targetAccountRef ? { targetAccountRef: parsed.targetAccountRef } : {}),
        topic: typeof parsed.topic === 'string' ? parsed.topic : '',
        title: typeof parsed.title === 'string' ? parsed.title : '',
        body: typeof parsed.body === 'string' ? parsed.body : '',
        tags: Array.isArray(parsed.tags) ? normalizeTags(parsed.tags) : [],
        finalImagePaths: Array.isArray(parsed.finalImagePaths)
          ? parsed.finalImagePaths.filter((p): p is string => typeof p === 'string' && !!p.trim())
          : [],
        ...(Array.isArray(parsed.rawImagePaths) ? { rawImagePaths: parsed.rawImagePaths.filter((p): p is string => typeof p === 'string') } : {}),
        ...(Array.isArray(parsed.processedImagePaths) ? { processedImagePaths: parsed.processedImagePaths.filter((p): p is string => typeof p === 'string') } : {}),
        ...(parsed.cleanBaseImagePaths && typeof parsed.cleanBaseImagePaths === 'object' ? { cleanBaseImagePaths: parsed.cleanBaseImagePaths } : {}),
        ...(parsed.overlayTexts && typeof parsed.overlayTexts === 'object' ? { overlayTexts: parsed.overlayTexts } : {}),
        ...(parsed.slotRenderSpecs && typeof parsed.slotRenderSpecs === 'object' ? { slotRenderSpecs: parsed.slotRenderSpecs } : {}),
        ...(parsed.artDirection && typeof parsed.artDirection === 'object' ? { artDirection: parsed.artDirection } : {}),
        ...(typeof parsed.visualThemeId === 'string' && parsed.visualThemeId ? { visualThemeId: parsed.visualThemeId } : {}),
        ...(Array.isArray(parsed.templateIdsUsed) ? { templateIdsUsed: parsed.templateIdsUsed.filter((t): t is string => typeof t === 'string' && !!t.trim()) } : {}),
        ...(typeof parsed.storyboardPath === 'string' && parsed.storyboardPath ? { storyboardPath: parsed.storyboardPath } : {}),
        ...(typeof parsed.seriesTag === 'string' && parsed.seriesTag ? { seriesTag: parsed.seriesTag } : {}),
        ...(typeof parsed.bgmMood === 'string' && parsed.bgmMood ? { bgmMood: parsed.bgmMood } : {}),
        ...(parsed.publishMediaMode === 'images' || parsed.publishMediaMode === 'video' ? { publishMediaMode: parsed.publishMediaMode } : {}),
        ...(typeof parsed.finalVideoPath === 'string' && parsed.finalVideoPath ? { finalVideoPath: parsed.finalVideoPath } : {}),
        ...(Array.isArray(parsed.voiceoverLines) ? { voiceoverLines: parsed.voiceoverLines.filter((l): l is string => typeof l === 'string') } : {}),
        ...(typeof parsed.voiceoverSrtPath === 'string' && parsed.voiceoverSrtPath ? { voiceoverSrtPath: parsed.voiceoverSrtPath } : {}),
        ...(typeof parsed.voiceoverTimelinePath === 'string' && parsed.voiceoverTimelinePath ? { voiceoverTimelinePath: parsed.voiceoverTimelinePath } : {}),
        ...(typeof parsed.bgmPath === 'string' && parsed.bgmPath ? { bgmPath: parsed.bgmPath } : {}),
        ...(parsed.audioMix && typeof parsed.audioMix === 'object' ? { audioMix: parsed.audioMix } : {}),
        ...(typeof parsed.jianyingDraftPath === 'string' && parsed.jianyingDraftPath ? { jianyingDraftPath: parsed.jianyingDraftPath } : {}),
        ...(parsed.albumCoherenceQa && typeof parsed.albumCoherenceQa === 'object' ? { albumCoherenceQa: parsed.albumCoherenceQa } : {}),
        ...(Array.isArray(parsed.albumCoherencePages) ? { albumCoherencePages: parsed.albumCoherencePages } : {}),
        ...(typeof parsed.contactSheetPath === 'string' && parsed.contactSheetPath ? { contactSheetPath: parsed.contactSheetPath } : {}),
        ...(typeof parsed.reviewPackHtmlPath === 'string' && parsed.reviewPackHtmlPath ? { reviewPackHtmlPath: parsed.reviewPackHtmlPath } : {}),
        ...(typeof parsed.geminiThreadUrl === 'string' && parsed.geminiThreadUrl ? { geminiThreadUrl: parsed.geminiThreadUrl } : {}),
        ...(parsed.roleplay ? { roleplay: parsed.roleplay } : {}),
        ...(parsed.storyboardId ? { storyboardId: parsed.storyboardId } : {}),
        ...(parsed.styleId ? { styleId: parsed.styleId } : {}),
        ...(parsed.qaReports && typeof parsed.qaReports === 'object' ? { qaReports: parsed.qaReports } : {}),
        ...(parsed.qaEditAttempts && typeof parsed.qaEditAttempts === 'object' ? { qaEditAttempts: parsed.qaEditAttempts } : {}),
        ...(parsed.slotHistory && typeof parsed.slotHistory === 'object' ? { slotHistory: parsed.slotHistory } : {}),
        ...(parsed.sameDayOutfits && typeof parsed.sameDayOutfits === 'object' ? { sameDayOutfits: parsed.sameDayOutfits } : {}),
        ...(Array.isArray(parsed.lockedProductSlugs) ? { lockedProductSlugs: parsed.lockedProductSlugs.filter((s): s is string => typeof s === 'string' && !!s.trim()) } : {}),
        ...(typeof parsed.lockedSceneSlug === 'string' && parsed.lockedSceneSlug.trim() ? { lockedSceneSlug: parsed.lockedSceneSlug.trim() } : {}),
        ...(parsed.latestPromptRefBySlot && typeof parsed.latestPromptRefBySlot === 'object' ? { latestPromptRefBySlot: parsed.latestPromptRefBySlot } : {}),
        ...(parsed.lockedImageBackend === 'flow' || parsed.lockedImageBackend === 'gemini' ? { lockedImageBackend: parsed.lockedImageBackend } : {}),
        ...(parsed.visualBible && typeof parsed.visualBible === 'object' ? { visualBible: parsed.visualBible } : {}),
        ...(parsed.audioHealthReport && typeof parsed.audioHealthReport === 'object' ? { audioHealthReport: parsed.audioHealthReport } : {}),
        ...(parsed.calibrationState && typeof parsed.calibrationState === 'object' ? { calibrationState: parsed.calibrationState } : {}),
        ...(typeof parsed.manualInterventionReason === 'string' && parsed.manualInterventionReason ? { manualInterventionReason: parsed.manualInterventionReason } : {}),
        ...(typeof parsed.autoDropReason === 'string' && parsed.autoDropReason ? { autoDropReason: parsed.autoDropReason } : {}),
        ...(typeof parsed.music === 'string' && parsed.music.trim() ? { music: parsed.music.trim() } : {}),
        aiDisclosure: parsed.aiDisclosure === true,
        status: (parsed.status as CreatorPostStatus) || 'DRAFT',
        ...(typeof parsed.contentHash === 'string' && parsed.contentHash ? { contentHash: parsed.contentHash } : {}),
        ...(typeof parsed.scheduledAt === 'string' && parsed.scheduledAt ? { scheduledAt: parsed.scheduledAt } : {}),
        ...(typeof parsed.postId === 'string' && parsed.postId ? { postId: parsed.postId } : {}),
        ...(typeof parsed.postUrl === 'string' && parsed.postUrl ? { postUrl: parsed.postUrl } : {}),
        ...(typeof parsed.reviewStatus === 'string' && parsed.reviewStatus ? { reviewStatus: parsed.reviewStatus } : {}),
        ...(typeof parsed.publishedAt === 'string' && parsed.publishedAt ? { publishedAt: parsed.publishedAt } : {}),
        ...(typeof parsed.review24hDoneAt === 'string' && parsed.review24hDoneAt ? { review24hDoneAt: parsed.review24hDoneAt } : {}),
        ...(typeof parsed.review72hDoneAt === 'string' && parsed.review72hDoneAt ? { review72hDoneAt: parsed.review72hDoneAt } : {}),
        metricsSnapshots: Array.isArray(parsed.metricsSnapshots) ? parsed.metricsSnapshots : [],
        comments: Array.isArray(parsed.comments) ? parsed.comments : [],
        ...(Array.isArray(parsed.experienceLessonsUsed) ? { experienceLessonsUsed: parsed.experienceLessonsUsed } : {}),
        ...(Array.isArray(parsed.experienceIdsUsed) ? { experienceIdsUsed: parsed.experienceIdsUsed } : {}),
        ...(Array.isArray(parsed.sourceGrowthNodeIds) ? { sourceGrowthNodeIds: parsed.sourceGrowthNodeIds.filter((x): x is string => typeof x === 'string' && !!x.trim()) } : {}),
        ...(typeof parsed.sourceGrowthCategory === 'string' && parsed.sourceGrowthCategory ? { sourceGrowthCategory: parsed.sourceGrowthCategory } : {}),
        ...(Array.isArray(parsed.sourceRecipeIds) ? { sourceRecipeIds: parsed.sourceRecipeIds.filter((x): x is string => typeof x === 'string' && !!x.trim()) } : {}),
        ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
      };
    } catch {
      return null;
    }
  }

  qaHistoryFile(track: CreatorTrack, taskId: string): string {
    return join(this.taskDir(track, taskId), 'qa_history.jsonl');
  }

  /** Appends a full QA or slot-attempt record to per-task `qa_history.jsonl` so `post_task.json` stays lean (< 8 KB receipts). */
  appendQaHistory(track: CreatorTrack, taskId: string, entry: Record<string, unknown>): void {
    const dir = this.taskDir(track, taskId);
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    appendFileSync(this.qaHistoryFile(track, taskId), `${line}\n`, 'utf8');
  }

  private compactQaReportsForStorage(qaReports?: Record<string, CreatorVisionQaResult>): Record<string, CreatorVisionQaResult> | undefined {
    if (!qaReports) return undefined;
    const passedSlots = new Set<string>();
    for (const [k, r] of Object.entries(qaReports)) {
      if (r?.passed) passedSlots.add(normalizeCreatorSlotKey(k));
    }
    const out: Record<string, CreatorVisionQaResult> = {};
    for (const [k, r] of Object.entries(qaReports)) {
      if (!r) continue;
      const slot = normalizeCreatorSlotKey(k);
      if (!r.passed && passedSlots.has(slot) && !/^final_\d+$/i.test(k)) {
        continue;
      }
      out[k] = {
        ...r,
        ...(typeof r.rawSummary === 'string' && r.rawSummary.length > 220 ? { rawSummary: `${r.rawSummary.slice(0, 217)}...` } : {}),
      };
    }
    return out;
  }

  private writeTask(task: CreatorPostTask): CreatorPostTask {
    const dir = this.taskDir(task.track, task.taskId);
    mkdirSync(join(dir, 'raw'), { recursive: true });
    mkdirSync(join(dir, 'processed'), { recursive: true });
    mkdirSync(join(dir, 'final'), { recursive: true });
    const compactedQa = this.compactQaReportsForStorage(task.qaReports);
    const next: CreatorPostTask = {
      ...task,
      ...(compactedQa ? { qaReports: compactedQa } : {}),
      contentHash: computePostContentHash(task),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(this.taskFile(task.track, task.taskId), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next;
  }

  getTask(taskId: string, track?: CreatorTrack): CreatorPostTask | null {
    const id = sanitizeTaskId(taskId);
    if (track) {
      const direct = this.readJsonFile(this.taskFile(track, id), track);
      if (direct) return direct;
      if (track === 'douyin-companion') {
        return this.readJsonFile(this.legacyTaskFile(id), 'douyin-companion');
      }
      return null;
    }
    return this.readJsonFile(this.taskFile('xhs-coffee', id), 'xhs-coffee')
      ?? this.readJsonFile(this.taskFile('douyin-companion', id), 'douyin-companion')
      ?? this.readJsonFile(this.legacyTaskFile(id), 'douyin-companion');
  }

  listTasks(track?: CreatorTrack): CreatorPostTask[] {
    const tracks: CreatorTrack[] = track ? [track] : ['xhs-coffee', 'douyin-companion'];
    const byKey = new Map<string, CreatorPostTask>();
    for (const tr of tracks) {
      const root = this.trackPostsDir(tr);
      if (existsSync(root)) {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const task = this.readJsonFile(join(root, entry.name, 'post_task.json'), tr);
          if (task) byKey.set(`${task.track}:${task.taskId}`, task);
        }
      }
    }
    if (!track || track === 'douyin-companion') {
      if (existsSync(this.legacyDouyinRoot)) {
        for (const entry of readdirSync(this.legacyDouyinRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const key = `douyin-companion:${entry.name}`;
          if (byKey.has(key)) continue;
          const task = this.readJsonFile(join(this.legacyDouyinRoot, entry.name, 'post_task.json'), 'douyin-companion');
          if (task) byKey.set(key, task);
        }
      }
    }
    return [...byKey.values()].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  }

  /** Checks whether an identical account + contentHash has already been published or is in-flight. */
  hasPublishedDuplicate(task: Pick<CreatorPostTask, 'track' | 'targetAccount' | 'title' | 'body' | 'tags' | 'finalImagePaths'>): CreatorPostTask | null {
    const hash = computePostContentHash(task);
    for (const existing of this.listTasks(task.track)) {
      if (!['PUBLISHING', 'UNDER_REVIEW', 'PUBLISHED'].includes(existing.status)) continue;
      if (existing.targetAccount.trim().toLowerCase() === task.targetAccount.trim().toLowerCase()
        && (existing.contentHash || computePostContentHash(existing)) === hash) {
        return existing;
      }
    }
    return null;
  }

  /**
   * Checks whether `promptDigest` was already submitted and failed for `slotKey` on this task.
   * Prevents burning Pro quota by blindly re-submitting identical failed prompts.
   */
  checkPromptDuplicate(
    track: CreatorTrack,
    taskId: string,
    slotKeyOrImageKey: string,
    promptDigest: string,
  ): { duplicate: boolean; slotKey: string; failedCount: number } {
    const slotKey = normalizeCreatorSlotKey(slotKeyOrImageKey);
    const task = this.getTask(taskId, track);
    const history = task?.slotHistory?.[slotKey];
    const digests = history?.failedPromptDigests ?? [];
    const normalized = promptDigest.trim().toLowerCase();
    return {
      duplicate: Boolean(normalized && digests.includes(normalized)),
      slotKey,
      failedCount: digests.length,
    };
  }

  /**
   * Records a QA evaluation attempt in `slotHistory[slotKey]` and tracks failed `promptDigest`s.
   */
  recordSlotAttempt(
    track: CreatorTrack,
    taskId: string,
    input: {
      imageKey: string;
      slotKey?: string;
      imagePath: string;
      imageDigest?: string;
      promptDigest?: string;
      mode?: 'single' | 'two_step' | 'edit';
      passed: boolean;
      failedDimensions: string[];
      correctionStrategy?: string;
      threadUrl?: string;
    },
  ): { task: CreatorPostTask; slotKey: string; history: CreatorSlotHistory } {
    const id = sanitizeTaskId(taskId);
    const existing = this.getTask(id, track);
    if (!existing) throw new Error(`task not found: ${taskId}`);
    const slotKey = normalizeCreatorSlotKey(input.imageKey, input.slotKey);
    const prevHistory: CreatorSlotHistory = existing.slotHistory?.[slotKey] ?? {
      slotKey,
      attempts: 0,
      failedPromptDigests: [],
      records: [],
    };
    const nextAttempt = prevHistory.attempts + 1;
    const failedPromptDigests = [...prevHistory.failedPromptDigests];
    const normPromptDigest = input.promptDigest?.trim().toLowerCase();
    if (!input.passed && normPromptDigest && !failedPromptDigests.includes(normPromptDigest)) {
      failedPromptDigests.push(normPromptDigest);
    }
    const record: CreatorSlotAttemptRecord = {
      attempt: nextAttempt,
      at: new Date().toISOString(),
      imageKey: input.imageKey,
      imagePath: input.imagePath,
      ...(input.imageDigest ? { imageDigest: input.imageDigest } : {}),
      ...(normPromptDigest ? { promptDigest: normPromptDigest } : {}),
      mode: input.mode ?? 'single',
      passed: input.passed,
      failedDimensions: [...input.failedDimensions],
      ...(input.correctionStrategy ? { correctionStrategy: input.correctionStrategy } : {}),
    };
    this.appendQaHistory(track, id, {
      type: 'slot_attempt',
      slotKey,
      ...record,
    });
    const boundedRecords = [...prevHistory.records, record].slice(-6);
    const nextHistory: CreatorSlotHistory = {
      slotKey,
      attempts: nextAttempt,
      failedPromptDigests,
      latestImagePath: input.imagePath,
      ...(input.threadUrl ? { latestThreadUrl: input.threadUrl } : (prevHistory.latestThreadUrl ? { latestThreadUrl: prevHistory.latestThreadUrl } : {})),
      records: boundedRecords,
    };
    const slotHistory = { ...(existing.slotHistory ?? {}), [slotKey]: nextHistory };
    const task = this.updateTask(track, id, { slotHistory });
    return { task, slotKey, history: nextHistory };
  }

  initTask(
    input: {
      taskId: string;
      track: CreatorTrack;
      targetAccount?: string;
      topic?: string;
      title?: string;
      body?: string;
      tags?: string[];
      roleplay?: CreatorRoleplaySlot;
      storyboardId?: CreatorStoryboardId;
      styleId?: CreatorPhotoStyleId;
      music?: string;
      aiDisclosure?: boolean;
      sourceGrowthNodeIds?: string[];
      sourceGrowthCategory?: string;
      sourceRecipeIds?: string[];
    },
    experienceLog: OperationExperienceLog | null,
  ): {
    task: CreatorPostTask;
    taskFile: string;
    recalledLessons: ScoredExperienceRecord[];
    existed: boolean;
  } {
    const id = sanitizeTaskId(input.taskId);
    const provider = platformForTrack(input.track);
    const keywords = [input.topic, input.title, input.roleplay, input.styleId, ...(input.tags ?? [])]
      .filter((v): v is string => typeof v === 'string' && !!v.trim());
    const NON_METHODOLOGY_EXPERIENCE_CATEGORIES = new Set([
      'douyin_browse_comment',
      'douyin_comment_reply',
      'xhs_comment_reply',
      'image_save',
      'browser_navigation',
    ]);
    const SINGLE_ACTION_RECEIPT_RE = /^(?:已在|已发送|已浏览|已点赞|已评论|已回复评论|已保存图片|已刷到|浏览抖音并)/;
    const rawRecalledLessons = experienceLog
      ? experienceLog.recallRelevant({
          provider: [provider],
          domain: ['self-growth', 'skill-methods', 'project-functional'],
          keywords,
          limit: 12,
          deduplicate: true,
        })
      : [];
    const recalledLessons = rawRecalledLessons
      .filter((r) => !NON_METHODOLOGY_EXPERIENCE_CATEGORIES.has(r.category) && !SINGLE_ACTION_RECEIPT_RE.test(r.lesson.trim()))
      .slice(0, 6);
    const formattedLessons = experienceLog ? recalledLessons.map((r) => experienceLog.formatLesson(r)) : [];
    const lessonIds = recalledLessons.map((r) => r.id);
    const cleanNodeIds = input.sourceGrowthNodeIds?.map((s) => s.trim()).filter(Boolean).slice(0, 5);
    const cleanCategory = input.sourceGrowthCategory?.trim();
    const cleanRecipeIds = input.track === 'douyin-companion'
      ? input.sourceRecipeIds?.map((s) => s.trim()).filter(Boolean).slice(0, 5)
      : undefined;

    const existing = this.getTask(id, input.track);
    if (existing) {
      const merged: CreatorPostTask = {
        ...existing,
        ...(input.targetAccount ? { targetAccount: input.targetAccount.trim() } : {}),
        ...(input.topic ? { topic: input.topic.trim() } : {}),
        ...(input.title ? { title: input.title.trim() } : {}),
        ...(input.body ? { body: input.body.trim() } : {}),
        ...(input.tags?.length ? { tags: normalizeTags(input.tags) } : {}),
        ...(input.roleplay ? { roleplay: input.roleplay } : {}),
        ...(input.storyboardId ? { storyboardId: input.storyboardId } : {}),
        ...(input.styleId ? { styleId: input.styleId } : {}),
        ...(input.music ? { music: input.music.trim() } : {}),
        ...(typeof input.aiDisclosure === 'boolean' ? { aiDisclosure: input.aiDisclosure } : {}),
        ...(cleanNodeIds?.length ? { sourceGrowthNodeIds: cleanNodeIds } : {}),
        ...(cleanCategory ? { sourceGrowthCategory: cleanCategory } : {}),
        ...(cleanRecipeIds?.length ? { sourceRecipeIds: cleanRecipeIds } : {}),
        ...(formattedLessons.length && !existing.experienceLessonsUsed?.length ? { experienceLessonsUsed: formattedLessons } : {}),
        ...(lessonIds.length && !existing.experienceIdsUsed?.length ? { experienceIdsUsed: lessonIds } : {}),
      };
      const saved = this.writeTask(merged);
      return { task: saved, taskFile: this.taskFile(saved.track, saved.taskId), recalledLessons, existed: true };
    }

    const created: CreatorPostTask = {
      taskId: id,
      track: input.track,
      platform: provider,
      targetAccount: input.targetAccount?.trim() ?? '',
      topic: input.topic?.trim() ?? '',
      title: input.title?.trim() ?? '',
      body: input.body?.trim() ?? '',
      tags: normalizeTags(input.tags),
      finalImagePaths: [],
      ...(input.roleplay ? { roleplay: input.roleplay } : {}),
      ...(input.storyboardId ? { storyboardId: input.storyboardId } : {}),
      ...(input.styleId ? { styleId: input.styleId } : {}),
      ...(input.music ? { music: input.music.trim() } : {}),
      ...(cleanNodeIds?.length ? { sourceGrowthNodeIds: cleanNodeIds } : {}),
      ...(cleanCategory ? { sourceGrowthCategory: cleanCategory } : {}),
      ...(cleanRecipeIds?.length ? { sourceRecipeIds: cleanRecipeIds } : {}),
      aiDisclosure: input.track === 'douyin-companion' ? input.aiDisclosure !== false : input.aiDisclosure === true,
      status: 'DRAFT',
      metricsSnapshots: [],
      comments: [],
      ...(formattedLessons.length ? { experienceLessonsUsed: formattedLessons } : {}),
      ...(lessonIds.length ? { experienceIdsUsed: lessonIds } : {}),
    };
    const saved = this.writeTask(created);
    return { task: saved, taskFile: this.taskFile(saved.track, saved.taskId), recalledLessons, existed: false };
  }

  updateTask(track: CreatorTrack, taskId: string, patch: Partial<Omit<CreatorPostTask, 'taskId' | 'track' | 'platform'>>): CreatorPostTask {
    const id = sanitizeTaskId(taskId);
    const existing = this.getTask(id, track) ?? {
      taskId: id,
      track,
      platform: platformForTrack(track),
      targetAccount: '',
      topic: '',
      title: '',
      body: '',
      tags: [],
      finalImagePaths: [],
      aiDisclosure: track === 'douyin-companion',
      status: 'DRAFT' as CreatorPostStatus,
      metricsSnapshots: [],
      comments: [],
    };

    const nextTags = Array.isArray(patch.tags) ? normalizeTags(patch.tags) : existing.tags;
    const imagesMutated = Array.isArray(patch.finalImagePaths)
      && JSON.stringify(patch.finalImagePaths) !== JSON.stringify(existing.finalImagePaths);
    const videoMutated = typeof patch.finalVideoPath === 'string'
      && patch.finalVideoPath.trim() !== (existing.finalVideoPath ?? '').trim();
    const copyMutated = (typeof patch.title === 'string' && patch.title.trim() !== existing.title.trim())
      || (typeof patch.body === 'string' && patch.body.trim() !== existing.body.trim())
      || (Array.isArray(patch.tags) && JSON.stringify(nextTags) !== JSON.stringify(existing.tags));

    let nextStatus: CreatorPostStatus = patch.status ?? existing.status;
    if (existing.status === 'READY' && (!patch.status || patch.status === 'READY')) {
      if (imagesMutated || videoMutated) {
        nextStatus = 'QA';
      } else if (copyMutated) {
        nextStatus = 'DRAFT';
      }
    }

    const next: CreatorPostTask = {
      ...existing,
      ...patch,
      taskId: id,
      track,
      platform: platformForTrack(track),
      tags: nextTags,
      status: nextStatus,
    };
    return this.writeTask(next);
  }

  /**
   * Increments the per-slot QA refinement attempt counter (normalized via `normalizeCreatorSlotKey`).
   * When a canonical slot exceeds `MAX_QA_EDIT_ROUNDS_PER_IMAGE` (2 retry rounds), the task is
   * automatically moved to `MANUAL_INTERVENTION` to halt automatic retry loops.
   */
  recordQaEditAttempt(
    track: CreatorTrack,
    taskId: string,
    imageKey: string,
    reason?: string,
    explicitSlotKey?: string,
  ): { task: CreatorPostTask; slotKey: string; attempts: number; limitExceeded: boolean } {
    const id = sanitizeTaskId(taskId);
    const existing = this.getTask(id, track);
    if (!existing) throw new Error(`task not found: ${taskId}`);
    const slotKey = normalizeCreatorSlotKey(imageKey, explicitSlotKey);
    const prev = existing.qaEditAttempts?.[slotKey] ?? 0;
    const attempts = prev + 1;
    const qaEditAttempts = { ...(existing.qaEditAttempts ?? {}), [slotKey]: attempts };
    const limitExceeded = attempts >= MAX_QA_EDIT_ROUNDS_PER_IMAGE;
    const task = this.updateTask(track, id, {
      qaEditAttempts,
      ...(limitExceeded
        ? {
            status: 'MANUAL_INTERVENTION',
            manualInterventionReason: reason || `槽位 ${slotKey}（${imageKey}）连续精修/重抽超过 ${MAX_QA_EDIT_ROUNDS_PER_IMAGE} 轮仍未通过，已停止自动循环并转人工处理。`,
          }
        : { status: 'QA' }),
    });
    return { task, slotKey, attempts, limitExceeded };
  }

  /**
   * Hot-recovers a task from `MANUAL_INTERVENTION` without rewriting post_task.json by hand (P1-E).
   * - `approve_artifact`: hashes and adopts a verified local artifact (e.g. `slot_01_v5.png`),
   *   records a passing QA entry bound to its SHA-256, resets the slot retry counter, and moves status to `QA`.
   * - `reset_slot` / `resume_qa`: resets retry counter(s), clears `manualInterventionReason`, and returns status to `QA`.
   */
  recoverFromManualIntervention(
    track: CreatorTrack,
    taskId: string,
    opts: {
      slotKey?: string;
      artifactPath?: string;
      recoveryMode?: 'approve_artifact' | 'reset_slot' | 'resume_qa';
      note?: string;
    } = {},
  ): {
    task: CreatorPostTask;
    slotKey: string;
    recoveryMode: 'approve_artifact' | 'reset_slot' | 'resume_qa';
    approvedArtifactPath?: string;
    imageDigest?: string;
  } {
    const id = sanitizeTaskId(taskId);
    const existing = this.getTask(id, track);
    if (!existing) throw new Error(`task not found: ${taskId}`);
    const slotKey = normalizeCreatorSlotKey(opts.slotKey || 'slot_01');
    const mode = opts.recoveryMode ?? (opts.artifactPath ? 'approve_artifact' : 'reset_slot');
    const qaEditAttempts = { ...(existing.qaEditAttempts ?? {}) };
    if (opts.slotKey) {
      qaEditAttempts[slotKey] = 0;
    } else {
      for (const k of Object.keys(qaEditAttempts)) qaEditAttempts[k] = 0;
    }

    const nextReports = { ...(existing.qaReports ?? {}) };
    const nextCleanBases = { ...(existing.cleanBaseImagePaths ?? {}) };
    let approvedArtifactPath: string | undefined;
    let imageDigest: string | undefined;

    if (mode === 'approve_artifact') {
      const src = opts.artifactPath?.trim() || '';
      if (!src || !existsSync(src)) {
        throw new Error(`artifactPath does not exist for approve_artifact: ${src || '(empty)'}`);
      }
      const processedDir = join(this.taskDir(track, id), 'processed');
      mkdirSync(processedDir, { recursive: true });
      const ext = extname(src) || '.png';
      const dest = join(processedDir, `approved_${slotKey}${ext}`);
      if (resolve(src) !== resolve(dest)) copyFileSync(src, dest);
      approvedArtifactPath = dest;
      imageDigest = computeFileSha256(dest) ?? undefined;
      nextCleanBases[slotKey] = dest;

      const summary = opts.note?.trim()
        ? `人工热恢复采纳终版素材：${opts.note.trim()}`
        : `人工热恢复采纳 ${basename(src)} 作为 ${slotKey} 达标素材`;
      const passDim = { pass: true, score: 100, note: summary, defects: [] as string[] };
      const qaEntry: CreatorVisionQaResult = {
        schemaVersion: 'v4_8dim',
        passed: true,
        qaTierVerdict: 'PASS',
        dimensions: {
          anatomyAndHands: passDim,
          physicsAndSceneLogic: passDim,
          spatialBlending: passDim,
          assetFidelity: passDim,
          xiStylePurity: passDim,
          textAndArtifacts: passDim,
          xiExpressionAndIntent: passDim,
          sceneRealismAndPlausibility: passDim,
        },
        failedDimensions: [],
        softWarnings: [],
        editInstruction: '',
        recommendTwoStepFallback: false,
        rawSummary: summary,
        channel: 'manual_hot_recovery',
        ...(imageDigest ? { imageDigest } : {}),
        digestUpdatedBy: 'manual_intervention_recovery',
        digestUpdatedAt: new Date().toISOString(),
      };
      nextReports[slotKey] = qaEntry;
      const slotNumMatch = /^slot_(\d+)$/.exec(slotKey);
      if (slotNumMatch?.[1]) {
        nextReports[`final_${slotNumMatch[1]}`] = qaEntry;
      }
    }

    const task = this.updateTask(track, id, {
      status: 'QA',
      manualInterventionReason: '',
      qaEditAttempts,
      qaReports: nextReports,
      ...(Object.keys(nextCleanBases).length ? { cleanBaseImagePaths: nextCleanBases } : {}),
    });

    if (mode === 'approve_artifact' && approvedArtifactPath) {
      this.recordSlotAttempt(track, id, {
        imageKey: slotKey,
        slotKey,
        imagePath: approvedArtifactPath,
        ...(imageDigest ? { imageDigest } : {}),
        mode: 'edit',
        passed: true,
        failedDimensions: [],
        correctionStrategy: 'manual_intervention_approve_artifact',
      });
    }

    return {
      task: this.getTask(id, track) ?? task,
      slotKey,
      recoveryMode: mode,
      ...(approvedArtifactPath ? { approvedArtifactPath } : {}),
      ...(imageDigest ? { imageDigest } : {}),
    };
  }

  syncFinalImages(track: CreatorTrack, taskId: string, sourcePaths: readonly string[]): CreatorPostTask {
    const id = sanitizeTaskId(taskId);
    const existing = this.getTask(id, track);
    const destDir = join(this.taskDir(track, id), 'final');
    mkdirSync(destDir, { recursive: true });
    const synced: string[] = [];
    for (let i = 0; i < sourcePaths.length; i++) {
      const src = sourcePaths[i]!.trim();
      if (!src || !existsSync(src)) continue;
      const slotIndex = i + 1;
      const ext = extname(src) || '.png';
      const name = `final_${String(slotIndex).padStart(2, '0')}${ext}`;
      const dest = join(destDir, name);
      if (resolve(src) !== resolve(dest)) copyFileSync(src, dest);
      cleanupStaleFinalSlotFiles(destDir, slotIndex, dest);
      synced.push(dest);
    }
    if (!synced.length) throw new Error('no valid source images to sync into final/');
    const patch: Partial<Omit<CreatorPostTask, 'taskId' | 'track' | 'platform'>> = {
      finalImagePaths: synced,
      ...(existing?.status === 'READY' ? { status: 'QA' } : {}),
    };
    return this.updateTask(track, id, patch);
  }
}
