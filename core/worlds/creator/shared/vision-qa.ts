/**
 * Eight-dimension "Xi First-Pass Review" (曦 8 维缺陷枚举视觉初审) hard QA gate for generated 2.5D creator images.
 *
 * Upgraded in v7.4:
 * - Adds 8th hard dimension `sceneRealismAndPlausibility` to block subject occlusion by 2D Xi or props,
 *   illogical/garbled scale LCD readings, unrealistic coffee bloom/pour physics, and cluttered AI scenes.
 * - Adds `MISSING_2D_XI` and `OWNER_CLOTHING_2D_BLEED` to `xiStylePurity`, with deterministic missing-Xi
 *   guard when `castMode === 'owner_and_xi'`.
 * - Replaces noisy VLM continuous scoring with deterministic defect-catalog scoring (`QA_DEFECT_CATALOG`),
 *   ensuring identical defect sets always produce identical scores and pass/fail verdicts.
 * - Derives structured `correctionPlan` (`none | targeted_edit | rewrite_prompt | two_step_fallback`)
 *   with `lockedSlots` and `patchSlots` to prevent retry oscillation.
 * - Remains 100% backward-compatible with `v3_7dim`, `v2_6dim`, and `v1_4dim_compat` QA JSON records.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { WeChatVisionEndpoint } from '../../wechat/vision.ts';
import { callCreatorSidecar } from './sidecar-llm.ts';
import { readImageDimensions } from './upscaler.ts';

const execFileAsync = promisify(execFile);

/** Raw images up to 4 MB are sent losslessly; larger assets (e.g. 13.6 MB 4K PNG) are transcoded for Vision only. */
export const VISION_DIRECT_MAX_BYTES = 4 * 1024 * 1024;
export const VISION_HARD_MAX_BYTES = 20 * 1024 * 1024;
export const VISION_TRANSCODE_MAX_EDGE = 2048;
export const VISION_TRANSCODE_JPEG_QUALITY = 92;

export type CreatorQaDimensionKey =
  | 'anatomyAndHands'
  | 'physicsAndSceneLogic'
  | 'spatialBlending'
  | 'assetFidelity'
  | 'xiStylePurity'
  | 'textAndArtifacts'
  | 'xiExpressionAndIntent'
  | 'sceneRealismAndPlausibility';

export type CreatorQaDefectCode =
  | 'HAND_EXTRA_OR_FUSED_FINGERS'
  | 'OWNER_EYES_WAXY_OR_SQUINT'
  | 'LIMB_CLIPPING_OR_INPAINT_SEAM'
  | 'HAND_SLIGHT_SOFTNESS'
  | 'OWNER_LOOKS_AT_XI'
  | 'DRY_GROUNDS_STEAM'
  | 'DUPLICATE_GEAR_OR_STAGED_PROPS'
  | 'WHITE_STICKER_BORDER'
  | 'MISSING_CONTACT_SHADOW'
  | 'OCCLUSION_ERROR_FLOATING'
  | 'SHADOW_SLIGHTLY_SOFT'
  | 'COMPOSITION_DISSONANCE_OR_BAD_PLACEMENT'
  | 'XI_ACCESSORY_MIRRORED'
  | 'XI_IDENTITY_DRIFT'
  | 'OWNER_FACE_OR_GEAR_DISTORTED'
  | 'XI_3D_OR_COSPLAY_BLEED'
  | 'FORBIDDEN_WHALE_OR_MAID'
  | 'XI_FORM_MISMATCH'
  | 'MISSING_2D_XI'
  | 'OWNER_CLOTHING_2D_BLEED'
  | 'GARBLED_TEXT_OR_WATERMARK'
  | 'MINOR_DUST_ARTIFACT'
  | 'XI_BLANK_STIFF_EXPRESSION'
  | 'XI_INTENT_MISMATCH'
  | 'XI_OUTFIT_LOCKED_TO_JELLYFISH'
  | 'XI_EXPRESSION_SLIGHTLY_SUBTLE'
  | 'SUBJECT_OCCLUDED_BY_XI_OR_PROP'
  | 'SCALE_OR_DEVICE_READING_ILLOGICAL'
  | 'COFFEE_PHYSICS_OR_BLOOM_UNREALISTIC'
  | 'CLUTTERED_OR_IMPLAUSIBLE_SCENE'
  | 'MINOR_REALISM_IMPERFECTION';

export interface QaDefectCatalogEntry {
  dimension: CreatorQaDimensionKey;
  severity: 'BLOCKER' | 'MINOR';
  deduction: number;
  labelZh: string;
}

export const QA_DEFECT_CATALOG: Record<CreatorQaDefectCode, QaDefectCatalogEntry> = {
  HAND_EXTRA_OR_FUSED_FINGERS: { dimension: 'anatomyAndHands', severity: 'BLOCKER', deduction: 35, labelZh: '真人手部多指/缺指/粘连畸变' },
  OWNER_EYES_WAXY_OR_SQUINT: { dimension: 'anatomyAndHands', severity: 'BLOCKER', deduction: 30, labelZh: '真人眼部蜡像感/失焦/异常半睁' },
  LIMB_CLIPPING_OR_INPAINT_SEAM: { dimension: 'anatomyAndHands', severity: 'BLOCKER', deduction: 30, labelZh: '2D 曦或人物与实体器具/桌面/杯具穿模、透视遮挡穿帮、边缘生硬截断或重绘接缝框' },
  HAND_SLIGHT_SOFTNESS: { dimension: 'anatomyAndHands', severity: 'MINOR', deduction: 10, labelZh: '景深导致手部轻微柔和但结构完整' },

  OWNER_LOOKS_AT_XI: { dimension: 'physicsAndSceneLogic', severity: 'BLOCKER', deduction: 50, labelZh: '主理人看曦、与曦对视或向曦递物' },
  DRY_GROUNDS_STEAM: { dimension: 'physicsAndSceneLogic', severity: 'BLOCKER', deduction: 35, labelZh: '干咖啡粉冒热蒸汽' },
  DUPLICATE_GEAR_OR_STAGED_PROPS: { dimension: 'physicsAndSceneLogic', severity: 'BLOCKER', deduction: 30, labelZh: '多余电子秤/重复分享壶/刻意摆拍水果' },

  WHITE_STICKER_BORDER: { dimension: 'spatialBlending', severity: 'MINOR', deduction: 5, labelZh: '深色背景下肉眼可见的明显粗白贴纸框（轻微抗锯齿/高光勿报）' },
  MISSING_CONTACT_SHADOW: { dimension: 'spatialBlending', severity: 'MINOR', deduction: 5, labelZh: '接触面阴影偏浅或缺失' },
  OCCLUSION_ERROR_FLOATING: { dimension: 'spatialBlending', severity: 'MINOR', deduction: 15, labelZh: '肉眼明显悬浮或前后景严重错位' },
  SHADOW_SLIGHTLY_SOFT: { dimension: 'spatialBlending', severity: 'MINOR', deduction: 5, labelZh: '已有接触阴影但对比度略浅' },
  COMPOSITION_DISSONANCE_OR_BAD_PLACEMENT: { dimension: 'spatialBlending', severity: 'BLOCKER', deduction: 35, labelZh: '2D 曦比例/位置生硬违和，与实景未能相辅相成或破坏构图美感' },

  XI_ACCESSORY_MIRRORED: { dimension: 'assetFidelity', severity: 'MINOR', deduction: 15, labelZh: '左右发饰小偏差或镜像错位（左新月+麻花辫 / 右双蓝夹+星环）' },
  XI_IDENTITY_DRIFT: { dimension: 'assetFidelity', severity: 'BLOCKER', deduction: 35, labelZh: '曦核心人设严重漂移（发色非银白渐淡冰蓝长发、缺失头顶发光星环/左新月发夹、雪白垂耳突变为直立狐/猫耳或变成无关灰发短发路人 Q 版）' },
  OWNER_FACE_OR_GEAR_DISTORTED: { dimension: 'assetFidelity', severity: 'BLOCKER', deduction: 30, labelZh: '主理人五官/发型严重失真或咖啡器具（手冲壶/滤杯/电子秤/磨豆机/杯具）与参考图外形明显不符或结构畸变' },

  XI_3D_OR_COSPLAY_BLEED: { dimension: 'xiStylePurity', severity: 'BLOCKER', deduction: 40, labelZh: '曦出现 3D CGI、塑料手办感或真人 Coser 肤质' },
  FORBIDDEN_WHALE_OR_MAID: { dimension: 'xiStylePurity', severity: 'BLOCKER', deduction: 45, labelZh: '出现鲸鱼/鱼鳍/鱼尾/女仆围裙元素' },
  XI_FORM_MISMATCH: { dimension: 'xiStylePurity', severity: 'BLOCKER', deduction: 35, labelZh: '与本帧 xiForm（normal/chibi）严重不符' },
  MISSING_2D_XI: { dimension: 'xiStylePurity', severity: 'BLOCKER', deduction: 50, labelZh: 'owner_and_xi 模式下漏画 2D 曦（画面呈纯写实）' },
  OWNER_CLOTHING_2D_BLEED: { dimension: 'xiStylePurity', severity: 'BLOCKER', deduction: 35, labelZh: '真人皮肤或衣物边缘出现 2D 漫画黑线/赛璐璐串味' },

  GARBLED_TEXT_OR_WATERMARK: { dimension: 'textAndArtifacts', severity: 'BLOCKER', deduction: 40, labelZh: '错字、乱码、截图时间或平台水印' },
  MINOR_DUST_ARTIFACT: { dimension: 'textAndArtifacts', severity: 'MINOR', deduction: 10, labelZh: '轻微局部杂点' },

  XI_BLANK_STIFF_EXPRESSION: { dimension: 'xiExpressionAndIntent', severity: 'BLOCKER', deduction: 25, labelZh: '曦五官僵硬违和或神态偏呆滞（软维提醒）' },
  XI_INTENT_MISMATCH: { dimension: 'xiExpressionAndIntent', severity: 'BLOCKER', deduction: 20, labelZh: '情绪/动作与 expectedIntent 有偏差（软维提醒）' },
  XI_OUTFIT_LOCKED_TO_JELLYFISH: { dimension: 'xiExpressionAndIntent', severity: 'BLOCKER', deduction: 40, labelZh: '明确要求日常换装却偷跑回水母原皮裙，或未按 expectedXiOutfit 换装' },
  XI_EXPRESSION_SLIGHTLY_SUBTLE: { dimension: 'xiExpressionAndIntent', severity: 'MINOR', deduction: 10, labelZh: '神态自然但情绪张力略克制' },

  SUBJECT_OCCLUDED_BY_XI_OR_PROP: { dimension: 'sceneRealismAndPlausibility', severity: 'BLOCKER', deduction: 35, labelZh: '2D 曦躯干/裙摆/肢体或杂物大面积遮挡在用核心咖啡器具（允许小面积轻微边缘遮挡）' },
  SCALE_OR_DEVICE_READING_ILLOGICAL: { dimension: 'sceneRealismAndPlausibility', severity: 'BLOCKER', deduction: 30, labelZh: '电子秤/计时器/温度计屏幕读数违背常理、数字乱码或明显 AI 假读数' },
  COFFEE_PHYSICS_OR_BLOOM_UNREALISTIC: { dimension: 'sceneRealismAndPlausibility', severity: 'BLOCKER', deduction: 30, labelZh: '咖啡冲煮物理反常理（注水断流/无水流或萃泡死板成泥糊、干粉冒烟、液面或冰块悬浮畸变、滤纸/粉层穿帮）' },
  CLUTTERED_OR_IMPLAUSIBLE_SCENE: { dimension: 'sceneRealismAndPlausibility', severity: 'BLOCKER', deduction: 25, labelZh: '台面脏乱穿帮、器皿摆放违背生活常理或明显 AI 违和感' },
  MINOR_REALISM_IMPERFECTION: { dimension: 'sceneRealismAndPlausibility', severity: 'MINOR', deduction: 10, labelZh: '轻微整洁度或局部细节小瑕疵' },
};

export type CreatorQaChannel = 'vision_sidecar' | 'manual_blind_json';
export type CorrectionStrategy = 'none' | 'targeted_edit' | 'rewrite_prompt' | 'two_step_fallback';

export interface CreatorQaCorrectionPlan {
  strategy: CorrectionStrategy;
  lockedSlots: string[];
  patchSlots: string[];
  reason: string;
  actionableDirective: string;
}

export interface CreatorQaDimensionScore {
  pass: boolean;
  score: number;
  note: string;
  observed?: string;
  defects?: string[];
}

export type CreatorQaTierVerdict = 'PASS' | 'SOFT_WARN_PASS' | 'HARD_FAIL';

export const HARD_QA_DIMENSIONS: readonly CreatorQaDimensionKey[] = [
  'anatomyAndHands',
  'physicsAndSceneLogic',
  'spatialBlending',
  'assetFidelity',
  'xiStylePurity',
  'textAndArtifacts',
  'sceneRealismAndPlausibility',
];

export const SOFT_QA_DIMENSIONS: readonly CreatorQaDimensionKey[] = [
  'xiExpressionAndIntent',
];

export type CreatorQaDimensionsMap =
  Record<Exclude<CreatorQaDimensionKey, 'sceneRealismAndPlausibility'>, CreatorQaDimensionScore> & {
    sceneRealismAndPlausibility?: CreatorQaDimensionScore;
  };

export interface CreatorVisionQaResult {
  passed: boolean;
  dimensions: CreatorQaDimensionsMap;
  failedDimensions: CreatorQaDimensionKey[];
  /** Soft-tier dimensions flagged yellow for human review without hard-blocking retry budget (P1-E). */
  softWarnings?: CreatorQaDimensionKey[];
  qaTierVerdict?: CreatorQaTierVerdict;
  /** Actionable single-turn edit instruction for Gemini `mode="edit"` or rewrite guidance when `passed` is false. */
  editInstruction: string;
  /** Recommends falling back to two-step compositing when severe style bleed or gear distortion occurs. */
  recommendTwoStepFallback: boolean;
  correctionPlan?: CreatorQaCorrectionPlan;
  rawSummary: string;
  channel?: CreatorQaChannel | 'manual_hot_recovery' | 'programmatic_card_verified';
  /** Cast mode evaluated for this frame (used by task-level ready gates to distinguish real_scene vs owner_and_xi). */
  castMode?: 'owner_and_xi' | 'solo_xi' | 'story_scene' | 'real_scene';
  /** SHA-256 hex digest of the evaluated image bytes for tamper detection. */
  imageDigest?: string;
  /** Audit marker when digest is refreshed by deterministic local Satori overlay rerender. */
  digestUpdatedBy?: string;
  digestUpdatedAt?: string;
  schemaVersion?: 'v4_8dim' | 'v3_7dim' | 'v2_6dim' | 'v1_4dim_compat';
}

export interface LabeledQaReferenceInput {
  path: string;
  label: string;
}

export const DEFAULT_QA_THRESHOLDS: Record<CreatorQaDimensionKey, number> = {
  anatomyAndHands: 80,
  physicsAndSceneLogic: 80,
  spatialBlending: 65,
  assetFidelity: 75,
  xiStylePurity: 75,
  textAndArtifacts: 85,
  xiExpressionAndIntent: 75,
  sceneRealismAndPlausibility: 80,
};

export const QA_DIMENSION_LABELS_ZH: Record<CreatorQaDimensionKey, string> = {
  anatomyAndHands: '手部/眼部/穿模/截断',
  physicsAndSceneLogic: '物理常识/隐形伴侣/自然度',
  spatialBlending: '融合/无白边/阴影遮挡',
  assetFidelity: '人物/配饰/器具保真',
  xiStylePurity: '曦 2D 纯净度（豁免 Q/正常切换）',
  textAndArtifacts: '文字/水印/伪影',
  xiExpressionAndIntent: '曦神态灵动/分镜意图/换装履约',
  sceneRealismAndPlausibility: '画面常理/主体无遮挡/反AI感',
};

const ALL_DIM_KEYS: readonly CreatorQaDimensionKey[] = [
  'anatomyAndHands',
  'physicsAndSceneLogic',
  'spatialBlending',
  'assetFidelity',
  'xiStylePurity',
  'textAndArtifacts',
  'xiExpressionAndIntent',
  'sceneRealismAndPlausibility',
];

export function inferReferenceLabelFromFilename(filePath: string, index: number): string {
  const name = basename(filePath).toLowerCase();
  if (name.includes('xi_douyin_daily')) return '曦日常常服锚点基准';
  if (name.includes('xi_head')) return '曦头肩与左右发饰基准';
  if (name.includes('xi_chibi')) return '曦 Q 版二头身基准';
  if (name.includes('xi_jellyfish')) return '曦星月水母原皮基准';
  if (name.includes('xi_casual') || name.includes('xi_basebody')) return '曦素体比例基准';
  if (name.includes('owner_')) return '主理人写实素体基准';
  if (name.includes('scene_')) return '场景空镜基准';
  if (name.includes('whitebg')) return '真实咖啡器具白底基准';
  return `参考锚点图 ${index + 1} (${basename(filePath)})`;
}

function guessMime(filePath: string, bytes?: Buffer): string {
  if (bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  }
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

export interface PreparedVisionImage {
  dataUrl: string;
  mime: string;
  bytes: number;
  transcoded: boolean;
}

/**
 * Prepares a local image file as a Vision API `data:` URL without ever mutating the original file.
 */
export async function prepareVisionImageDataUrl(
  filePath: string,
  opts: {
    directMaxBytes?: number;
    hardMaxBytes?: number;
    maxEdgePx?: number;
    jpegQuality?: number;
  } = {},
): Promise<{ ok: true; image: PreparedVisionImage } | { ok: false; reason: string }> {
  if (!filePath || !existsSync(filePath)) {
    return { ok: false, reason: `image file not found: ${filePath || '(empty)'}` };
  }
  const size = statSync(filePath).size;
  if (size < 64) {
    return { ok: false, reason: `image file too small (${size} bytes): ${filePath}` };
  }
  const directMaxBytes = opts.directMaxBytes ?? VISION_DIRECT_MAX_BYTES;
  const hardMaxBytes = opts.hardMaxBytes ?? VISION_HARD_MAX_BYTES;
  const maxEdgePx = opts.maxEdgePx ?? VISION_TRANSCODE_MAX_EDGE;
  const jpegQuality = opts.jpegQuality ?? VISION_TRANSCODE_JPEG_QUALITY;

  if (size <= directMaxBytes) {
    const rawBuf = readFileSync(filePath);
    const mime = guessMime(filePath, rawBuf);
    const b64 = rawBuf.toString('base64');
    return { ok: true, image: { dataUrl: `data:${mime};base64,${b64}`, mime, bytes: size, transcoded: false } };
  }

  if (process.platform === 'darwin') {
    const tempOut = join(tmpdir(), `coopanion-qa-${randomUUID()}.jpg`);
    try {
      await execFileAsync('/usr/bin/sips', [
        '-Z', String(maxEdgePx),
        '-s', 'format', 'jpeg',
        '-s', 'formatOptions', String(jpegQuality),
        filePath,
        '--out', tempOut,
      ], { timeout: 15_000 });
      if (existsSync(tempOut)) {
        const outBytes = statSync(tempOut).size;
        if (outBytes >= 64 && outBytes <= hardMaxBytes) {
          const b64 = readFileSync(tempOut).toString('base64');
          return { ok: true, image: { dataUrl: `data:image/jpeg;base64,${b64}`, mime: 'image/jpeg', bytes: outBytes, transcoded: true } };
        }
      }
    } catch { /* fall through to raw check below */ } finally {
      try { if (existsSync(tempOut)) unlinkSync(tempOut); } catch { /* ignore */ }
    }
  }

  if (size <= hardMaxBytes) {
    const rawBuf = readFileSync(filePath);
    const mime = guessMime(filePath, rawBuf);
    const b64 = rawBuf.toString('base64');
    return { ok: true, image: { dataUrl: `data:${mime};base64,${b64}`, mime, bytes: size, transcoded: false } };
  }
  return { ok: false, reason: `image exceeds max Vision payload limit (${size} > ${hardMaxBytes} bytes): ${filePath}` };
}

export function buildCreatorQaPrompt(opts: {
  expectedText?: string;
  productAnchors?: string[];
  roleplay?: string;
  xiForm?: 'normal' | 'chibi' | 'auto';
  expectedIntent?: string;
  expectedXiOutfit?: string;
  castMode?: 'owner_and_xi' | 'solo_xi' | 'story_scene' | 'real_scene';
}): string {
  const isRealScene = opts.castMode === 'real_scene';
  const expectedTextClause = opts.expectedText?.trim()
    ? `画面预期中文大字/参数为：「${opts.expectedText.trim()}」（需清晰正确、无乱码错字；背景道具如笔记本、书脊、杯身、便利贴上的模糊小字或不可辨认笔迹属自然生活纹理，严禁误判）。`
    : '画面预期为无前景悬浮大字原图（背景道具如摊开的笔记本、书脊、杯身、便利贴、屏幕等处模糊/看不清的微弱笔迹或装饰线条均属正常生活细节，完全豁免、严禁标记；仅在画面出现明显前景悬浮乱码文字、错字字幕或平台水印时标记 GARBLED_TEXT_OR_WATERMARK）。';
  const productClause = opts.productAnchors?.length
    ? `器具外观锚点（须与参考图核对造型、材质与结构）：${opts.productAnchors.join('；')}。`
    : '须对照参考图核对咖啡器具（手冲壶/滤杯/分享壶/电子秤/磨豆机/杯具）的外形与结构是否合理一致。';
  const xiFormClause = isRealScene
    ? '本帧为纯实拍 real_scene 模式（预期无 2D 曦）。'
    : (opts.xiForm && opts.xiForm !== 'auto'
      ? `本帧预期曦形态：${opts.xiForm === 'chibi' ? 'chibi（Q 版二头身 15cm 迷你比例，必须对照曦 Q 版参考图核对银白渐冰蓝长发、头顶星环、左新月发夹与雪白垂耳，严禁变成无关短发/灰发/直立狐猫耳路人 Q 版）' : 'normal（约 6.5 头身正常比例）'}。`
      : '本帧曦形态允许 normal 或 chibi，以画面构图相辅相成为准。');
  const castModeClause = isRealScene
    ? '本帧为 real_scene 纯写实实拍模式：预期画面中不出现 2D 曦，严禁标记 MISSING_2D_XI、XI_IDENTITY_DRIFT 或第 7 维曦神态缺陷；重点严查写实主理人五官/手部、咖啡器具还原度、冲煮物理常理、电子秤读数与无乱码水印。'
    : (opts.castMode === 'owner_and_xi'
      ? '本帧为 owner_and_xi 双人 2.5D 模式：画面中必须同时存在写实主理人与 2D 赛璐璐角色「曦」；若整图呈纯写实、漏画 2D 曦，必须在 xiStylePurity 中标记 MISSING_2D_XI；若真人皮肤或衣物边缘被染上 2D 漫画黑线/赛璐璐串味，必须标记 OWNER_CLOTHING_2D_BLEED。'
      : '');
  const intentClause = isRealScene
    ? '纯实拍帧豁免第 7 维，输出空数组 []。'
    : (opts.expectedIntent?.trim()
      ? `本帧预期神态与动作意图（expectedIntent）：${opts.expectedIntent.trim()}（自然生动的二次元神态视为通过；五官僵硬违和或情绪与画面明显冲突时须标记）。`
      : '自然生动的二次元神态与松弛姿态视为通过；五官明显僵硬违和时须标记。');
  const outfitClause = isRealScene
    ? ''
    : (opts.expectedXiOutfit?.trim()
      ? `本帧预期曦穿搭（expectedXiOutfit）：${opts.expectedXiOutfit.trim()}（明确要求日常换装却偷跑回星月水母原皮礼裙、或与指定穿搭明显不符时必须标记 XI_OUTFIT_LOCKED_TO_JELLYFISH）。`
      : '穿搭符合当前场景氛围即可，自由换装属正常表现。');

  return [
    '你是「曦（8 维实图硬伤审稿官）」。【图片 0】是待验收成品图，后续带标签附图为参考基准图。',
    '【严格核对与实事求是原则】请先逐项对照参考图核查：曦的发色/雪白垂耳/星环发夹身份、主理人五官与手部结构、咖啡器具造型一致性、2D 曦与实景器具是否存在穿模/透视遮挡错误、曦的位置比例是否与照片相辅相成（而非生硬贴图或破坏观感）、以及冲煮水流/萃泡/电子秤读数是否合乎常理。只要肉眼存在明确硬伤，必须果断在对应维度输出标准 BLOCKER 枚举码，严禁和稀泥放行；若核查无硬伤，则输出空数组 `[]`。',
    '【枚举约束】`defects` 只能原样选用下列对应维度的大写英文枚举码，严禁自造字段名或跨维度混填；无缺陷输出 `[]`。当 `xiForm="chibi"` 时，允许 Q 版可爱的简化小手，但发色/雪白垂耳/星环/左新月发夹与防穿模红线仍须严格核对。',
    '【白边降噪规则】正常手机尺寸下肉眼看不出的 1–3px 浅色抗锯齿、2D 赛璐璐轮廓高光、白发或浅色衣裙边缘溢色以及自然景深虚化不属缺陷，严禁误报 `WHITE_STICKER_BORDER`；但对肉眼可见的穿模、生硬贴图违和、人设漂移与器具失真必须如实拦截。',
    '请严格只输出纯 JSON（不要 Markdown 代码块、不要主观打分），对以下 8 个维度逐项给出 `observed`（<=45 字，必须具体写出你实际看到的发色耳型/构图融合/器具与遮挡核查结论）与命中的标准缺陷码数组 `defects`：',
    '1. anatomyAndHands 可用缺陷码：HAND_EXTRA_OR_FUSED_FINGERS | OWNER_EYES_WAXY_OR_SQUINT | LIMB_CLIPPING_OR_INPAINT_SEAM（含 2D 曦/人物与实体器具穿模、透视遮挡穿帮、边缘生硬截断或重绘接缝） | HAND_SLIGHT_SOFTNESS',
    '2. physicsAndSceneLogic 可用缺陷码：OWNER_LOOKS_AT_XI（绝对红线：主理人看曦/对视/递物） | DRY_GROUNDS_STEAM | DUPLICATE_GEAR_OR_STAGED_PROPS',
    '3. spatialBlending 可用缺陷码：COMPOSITION_DISSONANCE_OR_BAD_PLACEMENT（BLOCKER：2D 曦比例/位置生硬违和、像贴纸般破坏照片观感，未能与实景相辅相成） | WHITE_STICKER_BORDER（仅限深色背景一眼可见粗白贴纸框） | MISSING_CONTACT_SHADOW | OCCLUSION_ERROR_FLOATING（肉眼明显悬浮或前后景错位） | SHADOW_SLIGHTLY_SOFT',
    `4. assetFidelity 可用缺陷码：XI_IDENTITY_DRIFT（BLOCKER：须核对银白渐冰蓝长发、头顶星环、左新月发夹、雪白垂耳；出现直立狐/猫耳或灰发短发路人 Q 版必报） | OWNER_FACE_OR_GEAR_DISTORTED（BLOCKER：主理人五官失真或咖啡器具与参考图明显不符/结构畸变） | XI_ACCESSORY_MIRRORED（左新月+麻花辫/右双蓝夹+星环错位）。${productClause}`,
    `5. xiStylePurity 可用缺陷码：XI_3D_OR_COSPLAY_BLEED | FORBIDDEN_WHALE_OR_MAID | XI_FORM_MISMATCH | MISSING_2D_XI（漏画 2D 曦） | OWNER_CLOTHING_2D_BLEED（真人衣物/皮肤染上 2D 黑线串味）。${xiFormClause}${castModeClause}`,
    `6. textAndArtifacts 可用缺陷码：GARBLED_TEXT_OR_WATERMARK | MINOR_DUST_ARTIFACT。${expectedTextClause}`,
    `7. xiExpressionAndIntent（第 7 维）可用缺陷码：XI_BLANK_STIFF_EXPRESSION | XI_INTENT_MISMATCH | XI_OUTFIT_LOCKED_TO_JELLYFISH | XI_EXPRESSION_SLIGHTLY_SUBTLE。${intentClause}${outfitClause}`,
    '8. sceneRealismAndPlausibility（第 8 维，画面常理/主体无遮挡/反AI感）可用缺陷码：SUBJECT_OCCLUDED_BY_XI_OR_PROP（2D 曦躯干/裙摆/肢体或杂物大面积遮挡正在使用的滤杯/分享壶/手冲壶/冷萃瓶/电子秤等核心器具；小面积轻微边缘遮挡可接受、勿误报） | SCALE_OR_DEVICE_READING_ILLOGICAL（电子秤/计时器/温度计屏幕读数违背常理、数字乱码或明显 AI 假读数） | COFFEE_PHYSICS_OR_BLOOM_UNREALISTIC（注水断流/无水流或萃泡死板成泥糊、干粉冒烟、液面或冰块悬浮畸变、滤纸/粉层穿帮） | CLUTTERED_OR_IMPLAUSIBLE_SCENE（台面脏乱穿帮、器皿摆放违背生活常理或明显 AI 违和感） | MINOR_REALISM_IMPERFECTION（轻微整洁度小瑕疵）。',
    opts.roleplay ? `本帧角色扮演位：${opts.roleplay}。` : '',
    'JSON 输出格式：',
    '{"anatomyAndHands":{"observed":"...","defects":[]},"physicsAndSceneLogic":{"observed":"...","defects":[]},"spatialBlending":{"observed":"...","defects":[]},"assetFidelity":{"observed":"...","defects":[]},"xiStylePurity":{"observed":"...","defects":[]},"textAndArtifacts":{"observed":"...","defects":[]},"xiExpressionAndIntent":{"observed":"...","defects":[]},"sceneRealismAndPlausibility":{"observed":"...","defects":[]},"editInstruction":"若无硬伤 BLOCKER 必须留空字符串；若存在硬伤，只写核心硬伤修复建议","summary":"1 句总评"}',
  ].filter(Boolean).join('\n');
}

/**
 * Deterministically derives a structured `correctionPlan` from 8-dimension QA results.
 */
export function deriveCorrectionPlan(
  dimensions: CreatorQaDimensionsMap,
  failedDimensions: CreatorQaDimensionKey[],
  editInstruction: string,
): CreatorQaCorrectionPlan {
  if (failedDimensions.length === 0) {
    return {
      strategy: 'none',
      lockedSlots: ['sceneAction', 'ownerStyling', 'xiStyling', 'xiExpression', 'xiAction', 'spatialArrangement', 'productAnchors'],
      patchSlots: [],
      reason: 'All 8 dimensions passed.',
      actionableDirective: '',
    };
  }

  const allDefects = new Set(
    failedDimensions.flatMap((k) => dimensions[k]?.defects ?? []),
  );

  const severeTwoStepTrigger =
    allDefects.has('XI_3D_OR_COSPLAY_BLEED')
    || allDefects.has('MISSING_2D_XI')
    || allDefects.has('OWNER_CLOTHING_2D_BLEED')
    || (failedDimensions.includes('assetFidelity') && failedDimensions.includes('xiStylePurity'))
    || (failedDimensions.includes('anatomyAndHands') && failedDimensions.includes('spatialBlending'));

  const hasAnyBlocker = failedDimensions.some((dim) =>
    (dimensions[dim]?.defects ?? []).some((code) => {
      const entry = QA_DEFECT_CATALOG[code as CreatorQaDefectCode];
      return entry ? entry.severity === 'BLOCKER' : code === 'unknownBlocker';
    }),
  );

  const onlyLocalMinorSpatialOrAccessory =
    !hasAnyBlocker
    && failedDimensions.length === 1
    && (failedDimensions[0] === 'spatialBlending' || failedDimensions[0] === 'assetFidelity');

  const strategy: CorrectionStrategy = severeTwoStepTrigger
    ? 'two_step_fallback'
    : onlyLocalMinorSpatialOrAccessory
      ? 'targeted_edit'
      : 'rewrite_prompt';

  const patchSlots = new Set<string>();
  const lockedSlots = new Set<string>([
    'sceneAction',
    'ownerStyling',
    'xiStyling',
    'xiExpression',
    'xiAction',
    'spatialArrangement',
    'productAnchors',
  ]);

  const unlock = (slot: string) => {
    lockedSlots.delete(slot);
    patchSlots.add(slot);
  };

  if (allDefects.has('XI_BLANK_STIFF_EXPRESSION') || allDefects.has('XI_INTENT_MISMATCH')) {
    unlock('xiExpression');
    unlock('xiAction');
  }
  if (allDefects.has('XI_OUTFIT_LOCKED_TO_JELLYFISH')) {
    unlock('xiStyling');
  }
  if (allDefects.has('WHITE_STICKER_BORDER') || allDefects.has('MISSING_CONTACT_SHADOW') || allDefects.has('OCCLUSION_ERROR_FLOATING')) {
    unlock('spatialArrangement');
  }
  if (allDefects.has('COMPOSITION_DISSONANCE_OR_BAD_PLACEMENT')) {
    unlock('spatialArrangement');
    unlock('xiAction');
  }
  if (allDefects.has('OWNER_LOOKS_AT_XI') || allDefects.has('HAND_EXTRA_OR_FUSED_FINGERS') || allDefects.has('OWNER_EYES_WAXY_OR_SQUINT') || allDefects.has('DRY_GROUNDS_STEAM')) {
    unlock('sceneAction');
  }
  if (allDefects.has('DUPLICATE_GEAR_OR_STAGED_PROPS') || allDefects.has('OWNER_FACE_OR_GEAR_DISTORTED')) {
    unlock('productAnchors');
    unlock('sceneAction');
  }
  if (allDefects.has('XI_ACCESSORY_MIRRORED') || allDefects.has('XI_IDENTITY_DRIFT') || allDefects.has('XI_FORM_MISMATCH') || allDefects.has('XI_3D_OR_COSPLAY_BLEED') || allDefects.has('FORBIDDEN_WHALE_OR_MAID')) {
    unlock('xiStyling');
    unlock('xiAction');
  }
  if (allDefects.has('MISSING_2D_XI')) {
    unlock('xiStyling');
    unlock('xiAction');
    unlock('spatialArrangement');
  }
  if (allDefects.has('OWNER_CLOTHING_2D_BLEED')) {
    unlock('ownerStyling');
    unlock('spatialArrangement');
  }
  if (allDefects.has('SUBJECT_OCCLUDED_BY_XI_OR_PROP')) {
    unlock('spatialArrangement');
    unlock('xiAction');
  }
  if (allDefects.has('SCALE_OR_DEVICE_READING_ILLOGICAL') || allDefects.has('COFFEE_PHYSICS_OR_BLOOM_UNREALISTIC') || allDefects.has('CLUTTERED_OR_IMPLAUSIBLE_SCENE')) {
    unlock('sceneAction');
    unlock('productAnchors');
  }
  if (patchSlots.size === 0) {
    // Fallback when legacy numeric scores failed without defect codes
    if (failedDimensions.includes('xiExpressionAndIntent')) { unlock('xiExpression'); unlock('xiAction'); }
    if (failedDimensions.includes('spatialBlending')) unlock('spatialArrangement');
    if (failedDimensions.includes('anatomyAndHands') || failedDimensions.includes('physicsAndSceneLogic')) unlock('sceneAction');
    if (failedDimensions.includes('assetFidelity') || failedDimensions.includes('xiStylePurity')) unlock('xiStyling');
    if (failedDimensions.includes('sceneRealismAndPlausibility')) { unlock('sceneAction'); unlock('spatialArrangement'); }
  }

  return {
    strategy,
    lockedSlots: [...lockedSlots],
    patchSlots: [...patchSlots],
    reason: `Failed dimensions: ${failedDimensions.join(', ')}; defects: ${[...allDefects].join(', ') || 'unspecified'}.`,
    actionableDirective: editInstruction,
  };
}

function normalizeNumericDim(raw: unknown, threshold: number): CreatorQaDimensionScore {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const score = Math.max(0, Math.min(100, Math.round(Number(obj.score) || 0)));
  const pass = obj.pass === true && score >= threshold;
  const note = typeof obj.note === 'string' ? obj.note.trim().slice(0, 200) : '';
  return { pass, score, note };
}

function scoreDefectCatalogDim(
  dimKey: CreatorQaDimensionKey,
  raw: unknown,
  threshold: number,
): CreatorQaDimensionScore {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const observed = typeof obj.observed === 'string'
    ? obj.observed.trim().slice(0, 120)
    : (typeof obj.note === 'string' ? obj.note.trim().slice(0, 120) : '');
  const rawDefects = Array.isArray(obj.defects)
    ? obj.defects.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map((d) => d.trim())
    : [];

  let deduction = 0;
  let hasBlocker = false;
  const normalizedDefects: string[] = [];

  for (const code of rawDefects) {
    const normalizedCode = code.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const entry = QA_DEFECT_CATALOG[code as CreatorQaDefectCode]
      ?? QA_DEFECT_CATALOG[normalizedCode as CreatorQaDefectCode];
    if (entry) {
      if (entry.dimension !== dimKey) continue;
      const canonical = (code in QA_DEFECT_CATALOG ? code : normalizedCode) as CreatorQaDefectCode;
      if (!normalizedDefects.includes(canonical)) {
        normalizedDefects.push(canonical);
        deduction += entry.deduction;
        if (entry.severity === 'BLOCKER') hasBlocker = true;
      }
    } else {
      // Only inspect the emitted defect code itself (never `observed`, which often contains
      // negated Chinese phrases like "无穿模" / "主理人未看曦" / "无3D感").
      const hitsSevereRedline = /(?:多指|缺指|粘连|穿模|3d|水母|女仆|乱码|水印|看曦|对视|遮挡|假读数|乱码读数|漏画曦|缺曦|2d串味|漫画线|extra.?finger|fused.?finger|clipping|cosplay|jellyfish|maid|garble|watermark|look.+xi|occlud|missing.+xi)/i.test(code);
      if (hitsSevereRedline) {
        if (!normalizedDefects.includes('unknownBlocker')) {
          normalizedDefects.push('unknownBlocker');
        }
        deduction += 30;
        hasBlocker = true;
      } else {
        // Pragmatic default: unknown free-form defect string treated as unknownMinor (-10, non-blocking)
        if (!normalizedDefects.includes('unknownMinor')) {
          normalizedDefects.push('unknownMinor');
        }
        deduction += 10;
      }
    }
  }

  // If VLM explicitly flagged pass:false with empty defects, treat as unknownBlocker for safety.
  if (obj.pass === false && normalizedDefects.length === 0) {
    normalizedDefects.push('unknownBlocker');
    deduction += 30;
    hasBlocker = true;
  }

  const score = Math.max(0, Math.min(100, 100 - deduction));
  const pass = !hasBlocker && score >= threshold;
  const defectSummary = normalizedDefects.length
    ? normalizedDefects.map((c) => QA_DEFECT_CATALOG[c as CreatorQaDefectCode]?.labelZh ?? c).join('；')
    : '';
  const note = [observed, defectSummary ? `[${defectSummary}]` : ''].filter(Boolean).join(' ').slice(0, 200) || (pass ? '通过' : '未通过');

  return {
    pass,
    score,
    note,
    ...(observed ? { observed } : {}),
    defects: normalizedDefects,
  };
}

function isLegacy4DimPayload(parsed: Record<string, unknown>): boolean {
  const hasV2 = 'anatomyAndHands' in parsed || 'physicsAndSceneLogic' in parsed || 'spatialBlending' in parsed;
  const hasV1 = 'ownerRealismConsistency' in parsed || 'xi2dPurityConsistency' in parsed || 'shadowAndProductFidelity' in parsed;
  return !hasV2 && hasV1;
}

function isV3DefectCatalogPayload(parsed: Record<string, unknown>): boolean {
  for (const key of ALL_DIM_KEYS) {
    const val = parsed[key];
    if (val && typeof val === 'object' && Array.isArray((val as Record<string, unknown>).defects)) {
      return true;
    }
  }
  return false;
}

const MISSING_2D_XI_TEXT_RE =
  /(?:(?<!没有|未|无)(?:漏画了?|缺失|缺少)\s*(?:任何)?(?:2D|二次元|动漫)?\s*(?:角色|人物|少女|女生|曦)|(?:未见到?|未出现|画面中?(?:没有|无|不见))\s*(?:任何)?(?:2D|二次元|动漫)?\s*(?:角色|人物|少女|女生|曦)|(?<!非|不是)纯写实(?:风格|照片|画面)|missing\s*(?:2d\s*)?(?:anime\s*)?(?:xi|character)\b|no\s*(?:2d\s*)?(?:anime\s*)?(?:xi|character)\b)/i;

export function parseCreatorQaJson(
  rawText: string,
  thresholds: Record<CreatorQaDimensionKey, number> = DEFAULT_QA_THRESHOLDS,
  opts: {
    channel?: CreatorQaChannel;
    imageDigest?: string;
    allowSoftPass?: boolean;
    castMode?: 'owner_and_xi' | 'solo_xi' | 'story_scene' | 'real_scene';
  } = {},
): CreatorVisionQaResult | null {
  const cleaned = String(rawText ?? '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const legacy = isLegacy4DimPayload(parsed);
    const hasDim8 = 'sceneRealismAndPlausibility' in parsed;
    const isV3 = !legacy && (isV3DefectCatalogPayload(parsed) || 'xiExpressionAndIntent' in parsed);

    let dimensions: Record<CreatorQaDimensionKey, CreatorQaDimensionScore>;
    let schemaVersion: 'v4_8dim' | 'v3_7dim' | 'v2_6dim' | 'v1_4dim_compat';

    if (legacy) {
      schemaVersion = 'v1_4dim_compat';
      const owner = normalizeNumericDim(parsed.ownerRealismConsistency, thresholds.assetFidelity);
      const xi = normalizeNumericDim(parsed.xi2dPurityConsistency, thresholds.xiStylePurity);
      const shadow = normalizeNumericDim(parsed.shadowAndProductFidelity, thresholds.spatialBlending);
      const text = normalizeNumericDim(parsed.textAndNumberAccuracy, thresholds.textAndArtifacts);
      dimensions = {
        anatomyAndHands: { ...owner, note: owner.note || '兼容旧 4 维：由主理人写实维度映射' },
        physicsAndSceneLogic: { ...shadow, note: shadow.note || '兼容旧 4 维：由阴影/器具维度映射' },
        spatialBlending: shadow,
        assetFidelity: owner,
        xiStylePurity: xi,
        textAndArtifacts: text,
        xiExpressionAndIntent: { pass: true, score: 100, note: '兼容旧 4 维记录（豁免第 7 维）' },
        sceneRealismAndPlausibility: { pass: true, score: 100, note: '兼容旧 4 维记录（豁免第 8 维）' },
      };
    } else if (isV3DefectCatalogPayload(parsed)) {
      schemaVersion = hasDim8 ? 'v4_8dim' : 'v3_7dim';
      dimensions = {
        anatomyAndHands: scoreDefectCatalogDim('anatomyAndHands', parsed.anatomyAndHands, thresholds.anatomyAndHands),
        physicsAndSceneLogic: scoreDefectCatalogDim('physicsAndSceneLogic', parsed.physicsAndSceneLogic, thresholds.physicsAndSceneLogic),
        spatialBlending: scoreDefectCatalogDim('spatialBlending', parsed.spatialBlending, thresholds.spatialBlending),
        assetFidelity: scoreDefectCatalogDim('assetFidelity', parsed.assetFidelity, thresholds.assetFidelity),
        xiStylePurity: scoreDefectCatalogDim('xiStylePurity', parsed.xiStylePurity, thresholds.xiStylePurity),
        textAndArtifacts: scoreDefectCatalogDim('textAndArtifacts', parsed.textAndArtifacts, thresholds.textAndArtifacts),
        xiExpressionAndIntent: scoreDefectCatalogDim('xiExpressionAndIntent', parsed.xiExpressionAndIntent, thresholds.xiExpressionAndIntent),
        sceneRealismAndPlausibility: hasDim8
          ? scoreDefectCatalogDim('sceneRealismAndPlausibility', parsed.sceneRealismAndPlausibility, thresholds.sceneRealismAndPlausibility)
          : { pass: true, score: 100, note: '兼容旧 7 维记录（豁免第 8 维）', defects: [] },
      };
    } else {
      schemaVersion = hasDim8 ? 'v4_8dim' : (isV3 ? 'v3_7dim' : 'v2_6dim');
      dimensions = {
        anatomyAndHands: normalizeNumericDim(parsed.anatomyAndHands, thresholds.anatomyAndHands),
        physicsAndSceneLogic: normalizeNumericDim(parsed.physicsAndSceneLogic, thresholds.physicsAndSceneLogic),
        spatialBlending: normalizeNumericDim(parsed.spatialBlending, thresholds.spatialBlending),
        assetFidelity: normalizeNumericDim(parsed.assetFidelity, thresholds.assetFidelity),
        xiStylePurity: normalizeNumericDim(parsed.xiStylePurity, thresholds.xiStylePurity),
        textAndArtifacts: normalizeNumericDim(parsed.textAndArtifacts, thresholds.textAndArtifacts),
        xiExpressionAndIntent: 'xiExpressionAndIntent' in parsed
          ? normalizeNumericDim(parsed.xiExpressionAndIntent, thresholds.xiExpressionAndIntent)
          : { pass: true, score: 100, note: '兼容旧 6 维记录（豁免第 7 维）' },
        sceneRealismAndPlausibility: hasDim8
          ? normalizeNumericDim(parsed.sceneRealismAndPlausibility, thresholds.sceneRealismAndPlausibility)
          : { pass: true, score: 100, note: '兼容旧记录（豁免第 8 维）' },
      };
    }

    // Pure real_scene frames intentionally have zero 2D Xi: exempt MISSING_2D_XI and Xi-only dimensions.
    if (opts.castMode === 'real_scene') {
      const xiDefects = (dimensions.xiStylePurity.defects ?? []).filter((d) => d !== 'MISSING_2D_XI' && d !== 'XI_FORM_MISMATCH');
      if (xiDefects.length === 0) {
        dimensions.xiStylePurity = { pass: true, score: 100, note: 'real_scene 纯实拍帧豁免 2D 曦出镜检查', defects: [] };
      }
      dimensions.xiExpressionAndIntent = { pass: true, score: 100, note: 'real_scene 纯实拍帧豁免第 7 维曦神态检查', defects: [] };
    }

    // Deterministic missing-Xi guard for `owner_and_xi`: even if the VLM wrote an observation
    // noting that 2D Xi is absent / image is pure photoreal without emitting `MISSING_2D_XI`,
    // force-inject `MISSING_2D_XI` so pure photoreal images never slip through.
    if (opts.castMode === 'owner_and_xi') {
      const xiDim = dimensions.xiStylePurity;
      const existingDefects = xiDim.defects ?? [];
      if (!existingDefects.includes('MISSING_2D_XI')) {
        const probeText = [
          xiDim.observed ?? '',
          xiDim.note ?? '',
          dimensions.assetFidelity.observed ?? '',
          dimensions.assetFidelity.note ?? '',
          typeof parsed.summary === 'string' ? parsed.summary : '',
        ].join(' ');
        if (MISSING_2D_XI_TEXT_RE.test(probeText)) {
          const updatedDefects = [...existingDefects, 'MISSING_2D_XI'];
          const updatedScore = Math.max(0, xiDim.score - QA_DEFECT_CATALOG.MISSING_2D_XI.deduction);
          const tag = `[${QA_DEFECT_CATALOG.MISSING_2D_XI.labelZh}]`;
          dimensions.xiStylePurity = {
            ...xiDim,
            pass: false,
            score: updatedScore,
            defects: updatedDefects,
            note: [xiDim.note, tag].filter(Boolean).join(' ').slice(0, 200),
          };
        }
      }
    }

    const allowSoftPass = opts.allowSoftPass ?? true;
    const rawFailedDimensions = ALL_DIM_KEYS.filter((key) => !dimensions[key].pass);
    const isObjectiveSoftFailure = (dim: CreatorQaDimensionKey): boolean => {
      const defects = dimensions[dim]?.defects ?? [];
      if (defects.includes('XI_OUTFIT_LOCKED_TO_JELLYFISH')) return true;
      if (!allowSoftPass && defects.includes('XI_BLANK_STIFF_EXPRESSION')) return true;
      return false;
    };
    const hardFailedDimensions = rawFailedDimensions.filter((dim) =>
      HARD_QA_DIMENSIONS.includes(dim) || isObjectiveSoftFailure(dim),
    );
    const softWarnings = rawFailedDimensions.filter((dim) => !hardFailedDimensions.includes(dim));
    const softPassApplied = hardFailedDimensions.length === 0 && softWarnings.length > 0;
    const failedDimensions = softPassApplied ? [] : rawFailedDimensions;
    const passed = failedDimensions.length === 0;
    const qaTierVerdict: CreatorQaTierVerdict = !passed
      ? 'HARD_FAIL'
      : softPassApplied
        ? 'SOFT_WARN_PASS'
        : 'PASS';
    const editInstruction = passed
      ? ''
      : (typeof parsed.editInstruction === 'string' && parsed.editInstruction.trim()
        ? parsed.editInstruction.trim().slice(0, 400)
        : `保持其他区域不变，修复以下未达标项：${failedDimensions.map((k) => `${QA_DIMENSION_LABELS_ZH[k]}(${dimensions[k].note || '未达标'})`).join('；')}`);
    const correctionPlan = deriveCorrectionPlan(dimensions, failedDimensions, editInstruction);
    const recommendTwoStepFallback = parsed.recommendTwoStepFallback === true
      || correctionPlan.strategy === 'two_step_fallback';
    const rawSummary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 240) : '';
    return {
      passed,
      dimensions,
      failedDimensions,
      ...(softWarnings.length ? { softWarnings } : {}),
      qaTierVerdict,
      editInstruction,
      recommendTwoStepFallback,
      correctionPlan,
      rawSummary,
      channel: opts.channel ?? 'vision_sidecar',
      ...(opts.castMode ? { castMode: opts.castMode } : {}),
      ...(opts.imageDigest ? { imageDigest: opts.imageDigest } : {}),
      schemaVersion,
    };
  } catch {
    return null;
  }
}

/**
 * Zero-cost fallback channel (Plan A): parses and validates isomorphic 8-dimension (or legacy 7/6/4-dim) JSON
 * returned from an independent Gemini web blind-review session.
 */
export function importManualBlindQaJson(
  rawJson: string,
  opts: {
    thresholds?: Record<CreatorQaDimensionKey, number>;
    imageDigest?: string;
    allowSoftPass?: boolean;
    castMode?: 'owner_and_xi' | 'solo_xi' | 'story_scene' | 'real_scene';
  } = {},
): CreatorVisionQaResult | null {
  return parseCreatorQaJson(rawJson, opts.thresholds ?? DEFAULT_QA_THRESHOLDS, {
    channel: 'manual_blind_json',
    allowSoftPass: opts.allowSoftPass ?? true,
    ...(opts.imageDigest ? { imageDigest: opts.imageDigest } : {}),
    ...(opts.castMode ? { castMode: opts.castMode } : {}),
  });
}

export async function evaluateCreatorImageQuality(params: {
  candidateImagePath: string;
  referenceImagePaths?: string[];
  labeledReferences?: LabeledQaReferenceInput[];
  expectedText?: string;
  productAnchors?: string[];
  roleplay?: string;
  xiForm?: 'normal' | 'chibi' | 'auto';
  expectedIntent?: string;
  expectedXiOutfit?: string;
  castMode?: 'owner_and_xi' | 'solo_xi' | 'story_scene' | 'real_scene';
  imageDigest?: string;
  allowSoftPass?: boolean;
  endpoint: WeChatVisionEndpoint;
  thresholds?: Record<CreatorQaDimensionKey, number>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<CreatorVisionQaResult | null> {
  const preparedCandidate = await prepareVisionImageDataUrl(params.candidateImagePath, {
    directMaxBytes: 1_500_000,
    maxEdgePx: 1600,
    jpegQuality: 88,
  });
  if (!preparedCandidate.ok) return null;

  const content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
    {
      type: 'text',
      text: buildCreatorQaPrompt({
        expectedText: params.expectedText,
        productAnchors: params.productAnchors,
        roleplay: params.roleplay,
        xiForm: params.xiForm,
        expectedIntent: params.expectedIntent,
        expectedXiOutfit: params.expectedXiOutfit,
        castMode: params.castMode,
      }),
    },
    { type: 'text', text: '【图片 0：待验收成品图（Candidate Image — 请重点审查此图）】' },
    { type: 'image_url', image_url: { url: preparedCandidate.image.dataUrl } },
  ];

  const labeledRefs: LabeledQaReferenceInput[] = params.labeledReferences?.length
    ? params.labeledReferences.slice(0, 8)
    : (params.referenceImagePaths ?? []).slice(0, 8).map((p, idx) => ({
        path: p,
        label: inferReferenceLabelFromFilename(p, idx),
      }));

  const missingRefs: string[] = [];
  for (let i = 0; i < labeledRefs.length; i++) {
    const ref = labeledRefs[i]!;
    const preparedRef = await prepareVisionImageDataUrl(ref.path, {
      directMaxBytes: 900_000,
      maxEdgePx: 1024,
      jpegQuality: 85,
    });
    if (!preparedRef.ok) {
      missingRefs.push(preparedRef.reason);
      continue;
    }
    content.push({ type: 'text', text: `【参考图 ${i + 1}：${ref.label}】` });
    content.push({ type: 'image_url', image_url: { url: preparedRef.image.dataUrl } });
  }
  if (missingRefs.length > 0) {
    const failNote = `参考图加载失败，拒绝盲评：${missingRefs.join('；')}`;
    const failedScore: CreatorQaDimensionScore = { pass: false, score: 0, note: failNote.slice(0, 200), defects: [] };
    const dims: Record<CreatorQaDimensionKey, CreatorQaDimensionScore> = {
      anatomyAndHands: failedScore,
      physicsAndSceneLogic: failedScore,
      spatialBlending: failedScore,
      assetFidelity: failedScore,
      xiStylePurity: failedScore,
      textAndArtifacts: { pass: true, score: 100, note: '未进入文字复检（先修复缺失参考图）', defects: [] },
      xiExpressionAndIntent: failedScore,
      sceneRealismAndPlausibility: failedScore,
    };
    const failedDims: CreatorQaDimensionKey[] = [
      'anatomyAndHands',
      'physicsAndSceneLogic',
      'spatialBlending',
      'assetFidelity',
      'xiStylePurity',
      'xiExpressionAndIntent',
      'sceneRealismAndPlausibility',
    ];
    return {
      passed: false,
      dimensions: dims,
      failedDimensions: failedDims,
      editInstruction: '',
      recommendTwoStepFallback: false,
      correctionPlan: deriveCorrectionPlan(dims, failedDims, ''),
      rawSummary: failNote.slice(0, 240),
      channel: 'vision_sidecar',
      ...(params.imageDigest ? { imageDigest: params.imageDigest } : {}),
      schemaVersion: 'v4_8dim',
    };
  }

  const baseUrl = params.endpoint.baseUrl.replace(/\/+$/, '');
  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = Math.max(5_000, Math.min(120_000, params.timeoutMs ?? 90_000));

  const tokenBudgets = [5120, 6144];
  for (let attempt = 0; attempt < tokenBudgets.length; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Coopanion/1.0',
          ...(params.endpoint.apiKey ? { authorization: `Bearer ${params.endpoint.apiKey}` } : {}),
          ...(params.endpoint.headers ?? {}),
        },
        signal: ctrl.signal,
        body: JSON.stringify({
          model: params.endpoint.model,
          max_tokens: tokenBudgets[attempt],
          temperature: 0.1,
          reasoning_effort: 'low',
          messages: [{ role: 'user', content }],
        }),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn(`[creator-qa] Vision endpoint HTTP ${res.status}: ${errBody.slice(0, 240)}`);
        return null;
      }
      const json = await res.json() as {
        choices?: Array<{
          message?: {
            content?: string | Array<{ type?: string; text?: string }>;
            reasoning_content?: string;
          };
        }>;
      };
      const msgContent = json.choices?.[0]?.message?.content;
      const raw = (Array.isArray(msgContent)
        ? msgContent.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
        : String(msgContent ?? '')
      ).trim();
      if (!raw) {
        console.warn(`[creator-qa] Vision endpoint returned empty message.content (attempt ${attempt + 1})`, {
          hasReasoning: Boolean(json.choices?.[0]?.message?.reasoning_content),
        });
        continue;
      }
      const parsed = parseCreatorQaJson(raw, params.thresholds ?? DEFAULT_QA_THRESHOLDS, {
        channel: 'vision_sidecar',
        allowSoftPass: params.allowSoftPass ?? true,
        ...(params.imageDigest ? { imageDigest: params.imageDigest } : {}),
        ...(params.castMode ? { castMode: params.castMode } : {}),
      });
      if (parsed) return parsed;
      console.warn(`[creator-qa] Vision endpoint returned unparseable JSON (attempt ${attempt + 1}): ${raw.slice(0, 240)}`);
    } catch (err) {
      console.warn(`[creator-qa] Vision request error (attempt ${attempt + 1}): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export type AlbumCoherenceBlockerCode =
  | 'COPY_EMOTION_CONTRADICTION'
  | 'SEVERE_CONTINUITY_BREAK';

export interface CreatorAlbumCoherenceResult {
  passed: boolean;
  blockers: AlbumCoherenceBlockerCode[];
  notes: string[];
  failingSlots?: number[];
  summary: string;
  checkedAt: string;
  contactSheetDigest?: string;
}

export interface CreatorAlbumCoherencePageResult {
  pageIndex: number;
  contactSheetPath: string;
  slotNumbers?: number[];
  qa: CreatorAlbumCoherenceResult;
}

const VALID_ALBUM_BLOCKERS = new Set<AlbumCoherenceBlockerCode>([
  'COPY_EMOTION_CONTRADICTION',
  'SEVERE_CONTINUITY_BREAK',
]);

export function parseAlbumCoherenceJson(
  rawText: string,
  contactSheetDigest?: string,
  opts: { requireStoryBooleans?: boolean; isModeAStoryWorld?: boolean } = {},
): CreatorAlbumCoherenceResult | null {
  const cleaned = String(rawText ?? '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const rawBlockers = Array.isArray(parsed.blockers)
      ? parsed.blockers.filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
      : [];
    const blockers: AlbumCoherenceBlockerCode[] = [];
    for (const code of rawBlockers) {
      const normalized = code.trim().toUpperCase() as AlbumCoherenceBlockerCode;
      if (VALID_ALBUM_BLOCKERS.has(normalized) && !blockers.includes(normalized)) {
        blockers.push(normalized);
      }
    }
    const notes = Array.isArray(parsed.notes)
      ? parsed.notes.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim().slice(0, 160))
      : [];
    // v3/v4 hard boolean continuity checks for story_video contact sheet (Fail-Closed when requireStoryBooleans=true)
    const isExplicitFalse = (v: unknown): boolean =>
      v === false || (typeof v === 'string' && /^(?:false|no|0)$/i.test(v.trim()));
    const boolChecks: Array<[key: string, label: string, fallbackKey?: string]> = [
      ['hairLengthConsistent', '跨帧发长/银白渐冰蓝发色不一致'],
      ['earsConsistent', '跨帧雪白垂耳缺失或突变为直立耳/人耳'],
      ['haloConsistent', '跨帧头顶悬浮双星环缺失或漂移'],
      ['artStyleConsistent', '跨帧方向A扁平硬阴影画风漂移或混入厚涂/3D/写实照片感'],
    ];
    if (opts.isModeAStoryWorld === true) {
      boolChecks.push(['xiPresenceMatchesPlan', '实际含曦/无曦帧与分镜计划不符或纯故事帧出现曦串场', 'middleFramesZeroXiCameo']);
    }
    if (opts.isModeAStoryWorld === true || 'npcCostumeAndPropConsistent' in parsed) {
      // Fail closed when explicitly false; allow omitted only for legacy mock payloads without this field
      const npcVal = parsed.npcCostumeAndPropConsistent;
      if (isExplicitFalse(npcVal)) {
        if (!blockers.includes('SEVERE_CONTINUITY_BREAK')) {
          blockers.push('SEVERE_CONTINUITY_BREAK');
        }
        notes.push(`npcCostumeAndPropConsistent=${String(npcVal)}: NPC 跨帧服装或核心道具发生穿帮/突变`);
      }
    }
    for (const [key, label, fallbackKey] of boolChecks) {
      const val = parsed[key] !== undefined ? parsed[key] : (fallbackKey ? parsed[fallbackKey] : undefined);
      const failed = opts.requireStoryBooleans === true ? val !== true : isExplicitFalse(val);
      if (failed) {
        if (!blockers.includes('SEVERE_CONTINUITY_BREAK')) {
          blockers.push('SEVERE_CONTINUITY_BREAK');
        }
        notes.push(`${key}=${val === undefined ? 'missing' : String(val)}: ${label}`);
      }
    }
    const summary = typeof parsed.summary === 'string'
      ? parsed.summary.trim().slice(0, 240)
      : (blockers.length ? '整组互文终审发现阻断项' : '整组互文与连贯性通过');
    return {
      passed: blockers.length === 0,
      blockers,
      notes,
      summary,
      checkedAt: new Date().toISOString(),
      ...(contactSheetDigest ? { contactSheetDigest } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Lightweight 1-call album coherence final review on `contact_sheet.png` (Phase C1.5-4).
 * Strictly limits `BLOCKER` verdicts to `COPY_EMOTION_CONTRADICTION` and `SEVERE_CONTINUITY_BREAK`
 * so minor artistic variations never false-kill a ready post.
 */
export async function evaluateCreatorAlbumCoherence(params: {
  contactSheetPath: string;
  title: string;
  body: string;
  overlayTexts?: Record<string, string>;
  lockedProductSlugs?: string[];
  productAnchors?: string[];
  continuityLock?: {
    ownerOutfit?: string;
    xiOutfit?: string;
    environment?: string;
    lighting?: string;
    sameDayOutfits?: Record<string, { ownerOutfit?: string; xiOutfit?: string }>;
  };
  /** True for `story_video` ("Xi's Multi-Role Theater" / v4 Mode A): enforces cross-frame Xi core identity anchors on anchor frames and 2D storybook coherence on middle frames. */
  isStoryVideo?: boolean;
  /** Per-frame roles from StoryboardContract (v4 Mode A partitioned coherence review). */
  frameKinds?: StoryFrameKind[];
  /** 1-based slide numbers rendered on this contact-sheet page (e.g. [1..16] on page 1, [1,2,17] on page 2). */
  slotNumbers?: number[];
  /** Current 1-based contact-sheet page index when paginated (>16 slides). */
  pageIndex?: number;
  /** Total contact-sheet pages for this task. */
  totalPages?: number;
  /** Total slide count across the entire video. */
  totalSlides?: number;
  /** Explicitly marks v4 Mode A (Xi anchor opening/closing + zero-Xi middle story-world illustration frames). */
  isModeAStoryWorld?: boolean;
  /** Optional official Xi head/daily reference sheet attached alongside `contact_sheet.png`. */
  xiIdentityReferencePath?: string;
  contactSheetDigest?: string;
  endpoint: WeChatVisionEndpoint;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<CreatorAlbumCoherenceResult | null> {
  const prepared = await prepareVisionImageDataUrl(params.contactSheetPath, {
    directMaxBytes: 1_500_000,
    maxEdgePx: 1600,
    jpegQuality: 88,
  });
  if (!prepared.ok) return null;

  const preparedXiRef = params.xiIdentityReferencePath && existsSync(params.xiIdentityReferencePath)
    ? await prepareVisionImageDataUrl(params.xiIdentityReferencePath, {
        directMaxBytes: 1_500_000,
        maxEdgePx: 1400,
        jpegQuality: 88,
      })
    : null;

  const isModeA = params.isModeAStoryWorld === true || Boolean(params.frameKinds?.includes('story_world_illustration'));

  const formatSlotList = (nums: number[]): string => {
    if (nums.length === 0) return '';
    if (nums.length === 1) return `#${nums[0]}`;
    const isContiguous = nums.every((n, i) => i === 0 || n === nums[i - 1]! + 1);
    if (isContiguous && nums.length >= 3) {
      return `#${nums[0]}..#${nums[nums.length - 1]}`;
    }
    return nums.map((n) => `#${n}`).join('、');
  };

  const hasPaginatedContext = Boolean(params.totalPages && params.totalPages > 1 && params.slotNumbers?.length);
  const pageSlots = params.slotNumbers ?? [];
  const alignedKinds = params.frameKinds && params.frameKinds.length === pageSlots.length ? params.frameKinds : undefined;
  const pageAnchorSlots: number[] = [];
  const pageMiddleSlots: number[] = [];
  let pageHasClosingAnchor = !hasPaginatedContext;
  if (alignedKinds) {
    pageHasClosingAnchor = false;
    for (let i = 0; i < pageSlots.length; i++) {
      const kind = alignedKinds[i];
      const slotNum = pageSlots[i]!;
      if (kind === 'xi_anchor_opening' || kind === 'xi_anchor_closing' || kind === 'xi_story_observer' || kind === 'xi_reaction_cut') {
        pageAnchorSlots.push(slotNum);
        if (kind === 'xi_anchor_closing') pageHasClosingAnchor = true;
      } else if (kind === 'story_world_illustration') {
        pageMiddleSlots.push(slotNum);
      }
    }
  }
  const anchorLabel = pageAnchorSlots.length ? formatSlotList(pageAnchorSlots) : '计划含曦帧';
  const middleLabel = pageMiddleSlots.length ? formatSlotList(pageMiddleSlots) : '计划无曦故事帧';
  const lastSlotOnPage = pageSlots.length ? pageSlots[pageSlots.length - 1]! : undefined;
  const totalSlidesCount = params.totalSlides ?? (pageSlots.length ? Math.max(...pageSlots) : undefined);

  const modeAPaginationNotice = hasPaginatedContext
    ? `【多页拼图分页说明（第 ${params.pageIndex ?? 1}/${params.totalPages} 页，全片共 ${totalSlidesCount ?? '?'} 帧）】本页拼图包含 ${formatSlotList(pageSlots)}。其中计划含曦帧为 ${anchorLabel}（含首尾主播、隐形观察员或吐槽特写），计划无曦故事帧为 ${middleLabel}。严禁把分页最后一格 #${lastSlotOnPage ?? '?'} 误当作全片尾帧。`
    : '';
  const modeAAnchorSubject = hasPaginatedContext
    ? (pageAnchorSlots.length
        ? `本页计划含曦帧（${anchorLabel}）`
        : '本页无含曦帧（本项直接填 true）')
    : `全部计划含曦帧（${anchorLabel}）`;

  const overlayLines = params.overlayTexts
    ? Object.entries(params.overlayTexts).map(([k, v]) => `- ${k}: ${v}`).join('\n')
    : '';
  const sameDayLines = params.continuityLock?.sameDayOutfits
    ? Object.entries(params.continuityLock.sameDayOutfits)
        .map(([day, outfits]) => {
          const parts = [
            outfits.ownerOutfit ? `主理人：${outfits.ownerOutfit}` : '',
            outfits.xiOutfit ? `曦：${outfits.xiOutfit}` : '',
          ].filter(Boolean);
          return parts.length ? `- ${day}: ${parts.join('；')}` : '';
        })
        .filter(Boolean)
        .join('\n')
    : '';
  const lockedGearLine = params.lockedProductSlugs?.length
    ? `任务锁定咖啡器具清单（跨图外观/材质须保持一致）：${params.lockedProductSlugs.join('、')}`
    : '';
  const productAnchorLine = params.productAnchors?.length
    ? `咖啡器具外观锚点：${params.productAnchors.join('；')}`
    : '';
  const prompt = params.isStoryVideo && isModeA
    ? [
        '你是《人类观察日记》v5.1 故事优先弹性分镜（全片统一方向 A 潮流平面扁平硬阴影日漫画风 + 头尾曦锚点与中段纯故事世界为主）有声故事视频的整组连贯性终审官。请对照【图片 1：整组故事分镜拼图 contact_sheet.png】与【参考图：曦方向 A 常服基准】以及配套文案，核查以下 6 项布尔硬指标：',
        modeAPaginationNotice,
        '【v5.1 与方向 A 统一画风规范】全片（开头、中段纯故事帧、按需穿插的含曦观察员/轻反应帧、结尾）必须统一为方向 A 现代潮流扁平几何日漫画风：纯平哑光色块、锐利几何硬边缘投影、清晰粗细黑墨线，严禁厚涂油画/柔光喷枪渐变/3D 光泽感混入。含曦帧锁定米白拉链短夹克（朱红拉链头）+ 深炭灰圆领内搭 + 灰青百褶短裙 + 深炭灰中筒袜运动鞋。',
        '请先对以下 6 项布尔硬指标做客观 true/false 判断（任意项为 false 必须在 blockers 中输出 SEVERE_CONTINUITY_BREAK）：',
        `- \`hairLengthConsistent\`：${modeAAnchorSubject}均保持银白渐淡冰蓝及腰长发且日常常服（米白拉链短夹克+炭灰内搭+灰青百褶裙）一致。`,
        `- \`earsConsistent\`：${modeAAnchorSubject}均保持雪白柔软垂耳（无缺失或突变为直立耳/人耳）。`,
        `- \`haloConsistent\`：${modeAAnchorSubject}均保持头顶悬浮深蓝+发光冰蓝双星环完整清晰、未被顶边裁切。`,
        `- \`xiPresenceMatchesPlan\`：严格按实际分镜计划核对——计划无曦的纯故事帧（${middleLabel}）绝无曦/垂耳/双星环串场；计划含曦帧（${anchorLabel}）曦自然出镜且人设常服一致（隐形观察员帧不要求人类与曦对视）。`,
        '- `artStyleConsistent`：全片所有帧（开头、中段、结尾）统一保持方向 A 纯平哑光色块 + 锐利几何硬阴影 + 清晰黑墨线的现代潮流日漫画风，无底部纯白/纯黑硬截断横条（绝无厚涂油画、柔光喷枪渐变、纯真人照片或 3D 塑料光泽混入）。',
        '- `npcCostumeAndPropConsistent`：同一故事 NPC 在不同镜头间的发型、核心服装款式颜色与随身道具保持连贯一致，严禁出现服装瞬移（如无端多出/消失白大褂、背包、眼镜等）。',
        '此外，若全片情绪与标题/正文严重拧巴，在 `blockers` 输出 `COPY_EMOTION_CONTRADICTION`。',
        `标题：${params.title}`,
        `正文：${params.body}`,
        overlayLines ? `各图字幕：\n${overlayLines}` : '',
        '请严格只输出纯 JSON：{"hairLengthConsistent":true,"earsConsistent":true,"haloConsistent":true,"xiPresenceMatchesPlan":true,"artStyleConsistent":true,"npcCostumeAndPropConsistent":true,"blockers":[],"notes":["可选简短建议"],"summary":"1句整组总评"}',
      ].filter(Boolean).join('\n')
    : params.isStoryVideo
      ? [
          '你是《人间观察》2D 有声故事视频的整组连贯性终审官（v3 布尔硬检）。请对照【图片 1：整组故事分镜拼图 contact_sheet.png】与【参考图：曦官方身份基准】以及配套文案，逐项核查全片每一帧的 4 项布尔硬指标与满版构图完整性。',
          '【有界扮演豁免】不同分镜之间允许叠加剧情外套或手持道具（bounded_roleplay），但曦的头部身份与纯 2D 日漫赛璐璐画风必须全程统一。',
          '请先对以下 4 项布尔硬指标做客观 true/false 判断（只要任意 1 帧违背，对应项必须填 false 且在 blockers 中输出 SEVERE_CONTINUITY_BREAK）：',
          '- `hairLengthConsistent`：全片所有帧均保持银白渐淡冰蓝及腰长发（无剪短发、无性转、无发色跑偏）。',
          '- `earsConsistent`：全片未遮挡帧均保持雪白柔软垂耳（绝无缺失或突变为直立狐耳/猫耳/人耳）。',
          '- `haloConsistent`：全片未遮挡帧均保持头顶悬浮深蓝+发光冰蓝双星环。',
          '- `artStyleConsistent`：全片所有帧保持统一纯 2D 日漫赛璐璐画风且无底部硬截断横条/暗带（绝无 3D 塑料感或写实照片混入）。',
          '此外，若全片情绪与标题/正文严重拧巴，在 `blockers` 输出 `COPY_EMOTION_CONTRADICTION`。',
          `标题：${params.title}`,
          `正文：${params.body}`,
          overlayLines ? `各图字幕：\n${overlayLines}` : '',
          '请严格只输出纯 JSON：{"hairLengthConsistent":true,"earsConsistent":true,"haloConsistent":true,"artStyleConsistent":true,"blockers":[],"notes":["可选简短建议"],"summary":"1句整组总评"}',
        ].filter(Boolean).join('\n')
      : [
          '你是曦图文整组终审官。请审视这张整组拼图（contact_sheet.png）与配套文案，严格把关跨图一致性与整体观感。',
          '防误杀铁律：仅在出现以下两种严重硬伤时才在 `blockers` 数组中输出对应大写英文码，其余轻微风格/构图差异一律放行（输出空数组 `[]`）：',
          '1. `COPY_EMOTION_CONTRADICTION`：画面人物情绪/氛围与标题/正文/图上字幕出现明显拧巴或截然相反。',
          '2. `SEVERE_CONTINUITY_BREAK`：同一时间线（同一天/同一 `timelineDay`）的写真照片内出现以下任一跨图断裂：①主理人的脸型/发型/穿搭发生明显换人或突变；②锁定咖啡器具（手冲壶/滤杯/电子秤/磨豆机/杯具）跨图外形或材质完全变成另一套器具；③2D 曦的穿搭款式颜色或核心人设（银白渐冰蓝长发、头顶星环、左新月发夹、雪白垂耳——严禁同组内部分帧突变为直立狐耳/猫耳或灰发短发路人 Q 版）发生严重漂移；④同组内某帧 2D 曦穿模或比例位置严重破坏整组视觉和谐。注意：明确跨天切换（`day_1` 到 `day_2`）、穿插 1 张纯实拍空镜/器具特写（real_scene）以及程序化卡片/信息图属于正常叙事节奏，严禁误判。',
          `标题：${params.title}`,
          `正文：${params.body}`,
          overlayLines ? `各图字幕：\n${overlayLines}` : '',
          lockedGearLine,
          productAnchorLine,
          params.continuityLock?.ownerOutfit ? `预期主理人统一穿搭：${params.continuityLock.ownerOutfit}` : '',
          params.continuityLock?.xiOutfit ? `预期曦统一穿搭：${params.continuityLock.xiOutfit}` : '',
          sameDayLines ? `按天锁定穿搭表（同日内需一致，跨日允许换装）：\n${sameDayLines}` : '',
          params.continuityLock?.environment ? `预期统一场景：${params.continuityLock.environment}` : '',
          '请严格只输出纯 JSON：{"blockers":[],"notes":["可选简短建议"],"summary":"1句整组总评"}',
        ].filter(Boolean).join('\n');

  const messageContent: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
    { type: 'text', text: prompt },
    { type: 'text', text: '【图片 1：整组故事分镜/图文拼图 contact_sheet.png】' },
    { type: 'image_url', image_url: { url: prepared.image.dataUrl } },
  ];
  if (preparedXiRef?.ok) {
    messageContent.push({
      type: 'text',
      text: isModeA
        ? `【参考图：曦方向 A 常服锚点基准（仅用于核对${hasPaginatedContext ? `本页计划含曦帧 ${anchorLabel}` : '全部计划含曦帧'}的曦人设与常服一致性；计划无曦的纯故事帧 ${middleLabel} 严禁要求出现曦）】`
        : '【参考图：曦官方头肩三视图与核心身份锚点基准（请将拼图中每一帧的曦与本图逐项核对发色、雪白垂耳、双星环与星眸）】',
    });
    messageContent.push({ type: 'image_url', image_url: { url: preparedXiRef.image.dataUrl } });
  }

  const sidecarRes = await callCreatorSidecar({
    profile: 'album_coherence',
    endpoint: params.endpoint,
    messages: [{ role: 'user', content: messageContent }],
    ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });
  if (!sidecarRes.ok || !sidecarRes.content) {
    console.warn(`[creator-album-coherence] Sidecar failed: ${sidecarRes.error || 'empty_content'}`);
    return null;
  }
  const parsed = parseAlbumCoherenceJson(sidecarRes.content, params.contactSheetDigest, {
    requireStoryBooleans: params.isStoryVideo === true,
    isModeAStoryWorld: isModeA,
  });
  if (!parsed) {
    console.warn(`[creator-album-coherence] Sidecar returned unparseable JSON: ${sidecarRes.content.slice(0, 240)}`);
  }
  return parsed;
}

/**
 * Deterministic zero-VLM QA record for locally rendered programmatic graphics
 * (`styled_card`, `infographic`, `collage`, `creative_canvas`).
 * Verifies the file exists, is a non-empty valid PNG with readable dimensions,
 * binds its live SHA-256 `imageDigest`, and marks all 8 dimensions PASS so
 * `validateTaskReadyGates` accepts it while keeping byte-tamper protection intact.
 */
export function buildProgrammaticCardPassQa(
  filePath: string,
  opts: { label?: string } = {},
): CreatorVisionQaResult | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 128) return null;
    const bytes = readFileSync(filePath);
    // Strict PNG magic signature check
    if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      return null;
    }
    const dims = readImageDimensions(filePath);
    if (!dims || dims.width < 64 || dims.height < 64) return null;
    const imageDigest = createHash('sha256').update(bytes).digest('hex');
    const summary = opts.label?.trim()
      ? `程序化设计卡片已核验（${opts.label.trim()}，${dims.width}×${dims.height} PNG）`
      : `程序化设计卡片已核验（${dims.width}×${dims.height} PNG）`;
    const passDim: CreatorQaDimensionScore = { pass: true, score: 100, note: summary, defects: [] };
    return {
      passed: true,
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
      qaTierVerdict: 'PASS',
      editInstruction: '',
      recommendTwoStepFallback: false,
      rawSummary: summary,
      channel: 'programmatic_card_verified',
      imageDigest,
      digestUpdatedBy: 'programmatic_card_renderer',
      digestUpdatedAt: new Date().toISOString(),
      schemaVersion: 'v4_8dim',
    };
  } catch {
    return null;
  }
}

export type StorySceneDefectCode =
  | 'XI_IDENTITY_DRIFT'
  | 'LIMB_CLIPPING_OR_INPAINT_SEAM'
  | 'SEVERE_DISTORTION_OR_GRID'
  | 'XI_3D_OR_COSPLAY_BLEED'
  | 'FORBIDDEN_WHALE_OR_MAID'
  | 'GARBLED_TEXT_OR_WATERMARK'
  | 'SCENE_SEVERE_MISMATCH'
  | 'XI_INTENT_MISMATCH';

export type StoryFrameKind =
  | 'xi_anchor_opening'
  | 'xi_anchor_closing'
  | 'story_world_illustration'
  | 'xi_story_observer'
  | 'xi_reaction_cut';

export interface StorySceneQaInput {
  frameKind?: StoryFrameKind;
  expectedScene?: string;
  voiceoverLine?: string;
  storyStyle?: string;
  xiStoryRole?: string;
  xiRoleCostume?: string;
  xiExpression?: string;
}

/**
 * Objective boolean QA prompt for `castMode="story_scene"` frames (v4 Mode A):
 * - `story_world_illustration` (middle frames): 7-item zero-Xi storybook checklist (forbids Xi cameo/cosplay + enforces cast/action match).
 * - `xi_anchor_opening` / `xi_anchor_closing` (or legacy omitted `frameKind`): 8-item Xi daily anchor checklist (enforces expression & intent).
 */
export function buildStorySceneQaPrompt(opts: StorySceneQaInput = {}): string {
  const sceneClause = opts.expectedScene?.trim()
    ? `预期舞台与画面内容：${opts.expectedScene.trim()}。`
    : '画面应为清晰完整的单幅 9:16 方向 A 潮流扁平硬阴影现代日漫故事帧。';
  const voiceoverClause = opts.voiceoverLine?.trim()
    ? `本帧对应口播台词：「${opts.voiceoverLine.trim()}」（画面核心物象与舞台需直观服务于这句口播）。`
    : '';
  const styleClause = opts.storyStyle?.trim() ? `预期画风基调：${opts.storyStyle.trim()}。` : '';

  if (opts.frameKind === 'story_world_illustration') {
    return [
      '你是《人间观察》v5.0 方向 A（现代潮流扁平几何日漫）纯故事帧的「7 项客观 YES/NO 布尔硬检官」。【图片 0】是待验收纯故事帧（后续附图为 NPC 定妆卡或同场景连戏锚点）。',
      '【抓大放小 / 拒绝吹毛求疵原则】请站在普通观众刷手机竖屏视频的肉眼观感审图：只拦截真正破坏观感、人设串场、画风跑偏或与剧情严重背离的硬伤；对次要背景细节、景深或合理风格化简化一律放行，严禁吹毛求疵！',
      '【方向 A 画风与零曦红线】本帧采用现代日本潮流扁平几何日漫画风（纯平哑光色块、锐利几何硬边缘投影、清晰粗细黑墨线，零柔光喷枪渐变、零厚涂油画笔触、零 3D 光泽），专门表现故事世界角色、物件与场景，故意不出现讲述者「曦」。若出现银白发垂耳双星环的「曦」串场或 Cosplay，必须判 false！',
      '请对以下 7 项客观事实逐项输出 true（YES）或 false（NO）；仅在存在肉眼明显硬伤时判 false：',
      '1. `noUnwantedXiCameo`：画面专注于故事世界角色与场景，未出现讲述者「曦」（无银白渐冰蓝长发/雪白垂耳/双星环角色串场或 Cosplay；违背时同步输出 XI_IDENTITY_DRIFT）。',
      '2. `pure2dAnimeStyle`：方向 A 扁平几何潮流日漫画风纯净——画面为纯平哑光色块、锐利几何硬阴影与清晰粗细黑墨线；若退化为柔光喷枪厚涂油画、纯真人实拍照片或 3D 塑料光泽感，判 false。',
      '3. `fullBleedNoBottomBar`：完整单幅 9:16 满画幅自然延伸至底边，无四宫格切分、无底部纯白或纯黑/暗灰硬截断带（违背时同步输出 SCENE_SEVERE_MISMATCH）。',
      '4. `scenePlausibilityAndAnatomy`：主体人物肢体手指与空间透视自然无明显畸变穿模，画面核心物象与预期分镜及口播台词大体契合（无伤大雅的次要背景细节放行；仅严重畸变或完全跑题时判 false 并同步输出 SCENE_SEVERE_MISMATCH）。',
      '5. `noGarbledTextOrWatermark`：无醒目抢眼的前景悬浮乱码大字、错字字幕、漫画对白气泡或明显平台水印。**强豁免**：① 剧情有意展示的清晰短道具词/品牌刊头（如杂志封面 "VOGUE"、路牌/店招等）100% 合法放行；② 报纸、书本、笔记本、屏幕等场景道具上的抽象几何线条或装饰性纹理 100% 放行、严禁判 false！',
      '6. `storyWorldStyleConsistent`：与附带的 NPC 定妆卡或同场景连戏锚点保持一致的方向 A 扁平硬阴影画风、色调与 NPC 服装外观（无服装瞬移或画风割裂）；若无参考图且自身方向 A 画风统一则填 true。',
      '7. `castAndActionMatch`：故事主角外貌/年龄/着装与预期分镜及角色台账大体一致，画面动作能传达本帧剧情意图（仅主角明显换人、服装突变或剧情完全跑偏时判 false 并同步输出 SCENE_SEVERE_MISMATCH）。',
      sceneClause,
      voiceoverClause,
      styleClause,
      '请严格只输出纯 JSON：{"checklist":{"noUnwantedXiCameo":true,"pure2dAnimeStyle":true,"fullBleedNoBottomBar":true,"scenePlausibilityAndAnatomy":true,"noGarbledTextOrWatermark":true,"storyWorldStyleConsistent":true,"castAndActionMatch":true},"defects":[],"observed":"<=30字简评","editInstruction":"无硬伤留空；有硬伤写1句修复提示"}',
    ].filter(Boolean).join('\n');
  }

  const isObserverOrReaction = opts.frameKind === 'xi_story_observer' || opts.frameKind === 'xi_reaction_cut';
  const roleLabel = opts.xiStoryRole?.trim() || (isObserverOrReaction ? 'narrator_observer' : 'anchor_narrator');
  const costumeLabel = opts.xiRoleCostume?.trim() || '米白拉链短夹克（朱红拉链头）+ 深炭灰圆领内搭 + 灰青百褶短裙 + 深炭灰中筒袜 + 运动鞋';
  const exprClause = opts.xiExpression?.trim() ? `预期神态表现：${opts.xiExpression.trim()}。` : '';
  const observerRule = isObserverOrReaction
    ? '【Mode B 隐形剧场观察员说明】本帧允许曦以隐形观察员身份出现在故事空间前景/角落或吐槽反应特写中，人类角色自然沉浸于故事场景且不与曦对视（绝不要求人类看曦）；重点核查曦的身份常服一致性与自然融入度。'
    : '';
  return [
    `你是《人间观察》v5.0 方向 A（现代潮流扁平几何日漫）含曦镜头（${opts.frameKind || 'xi_anchor'}）的「8 项客观 YES/NO 布尔硬检官」。【图片 0】是待验收帧，【参考图 1】是曦方向 A 常服三视图基准（xi_douyin_daily_ref.png）。`,
    '【抓大放小 / 拒绝吹毛求疵原则】请站在普通观众刷手机竖屏视频的肉眼观感审图：只拦截真正影响观感、画风跑偏或曦人设常服崩坏的硬伤；对次要背景杂物、抽象装饰线条或合理透视遮挡一律放行，严禁吹毛求疵！',
    observerRule,
    `【方向 A 常服锁定说明】本帧角色 ${roleLabel}，常服锁定「${costumeLabel}」。在常服基准上适度手持道具 100% 合法；严禁退化成柔光厚涂或偷跑回星月水母礼服。`,
    '请对以下 8 项客观事实逐项输出 true（YES）或 false（NO）；仅在存在肉眼明显硬伤时判 false：',
    '1. `hasDroopingSnowWhiteEars`：曦清晰出镜且保留雪白柔软垂耳（无漏画、无直立狐耳/猫耳/普通人耳；违背时同步输出 XI_IDENTITY_DRIFT）。',
    '2. `hasDoubleBlueStarHalo`：头顶上方悬浮双星环（含小星/水滴细节）结构完整清晰可见且未被顶边裁切（在暖光/朱红光下星环局部泛柔和反光属正常受光，不判错；缺失、单环或被顶边裁切时判 false 并同步输出 XI_IDENTITY_DRIFT）。',
    '3. `hairAndAccessoriesFaithful`：银白渐淡冰蓝及腰长发（无剪短发/性转）、蓝粉星眸、左金色弯月发卡+细麻花辫、右双冰蓝发卡+深蓝丝带（侧身自然遮挡丝带不判错），且常服与新三视图一致（米白拉链短夹克带朱红拉链头 + 深炭灰圆领内搭 + 灰青百褶短裙 + 深炭灰中筒袜运动鞋；严禁偷跑回浅雾灰针织开衫或水母礼服）。',
    '4. `pure2dAnimeStyle`：人物与背景统一保持方向 A 现代潮流扁平几何日漫画风（纯平哑光色块、锐利几何硬边缘投影、清晰粗细黑墨线）；严禁出现柔光喷枪厚涂油画、3D CGI 塑料光泽、真人感或违规鲸鱼尾/鱼鳍/女仆围裙。',
    '5. `fullBleedNoBottomBar`：完整单幅 9:16 满画幅自然延伸至底边，无四宫格切分、无底部任意颜色（深黑/暗灰/纯白/模糊暗带）硬截断（违背时同步输出 SCENE_SEVERE_MISMATCH）。',
    '6. `scenePlausibilityAndAnatomy`：主体人物手指肢体自然无明显畸变穿模，核心舞台氛围（及隐形观察员自然融入度，不要求人类与曦对视）与预期分镜大体契合。',
    '7. `noGarbledTextOrWatermark`：画面无醒目抢眼的前景悬浮乱码大字、错字字幕、漫画对白气泡或明显平台水印。**强豁免**：书本、屏幕、桌面等背景道具上抽象线条或装饰纹理 100% 放行、严禁判 false！',
    '8. `xiExpressionAndIntentPass`：曦的面部微表情、眼神朝向与姿态生动自然，大体契合预期神态与口播氛围（仅明显面瘫僵硬或情绪截然相反时判 false 并同步输出 XI_INTENT_MISMATCH）。',
    sceneClause,
    voiceoverClause,
    exprClause,
    styleClause,
    '请严格只输出纯 JSON：{"checklist":{"hasDroopingSnowWhiteEars":true,"hasDoubleBlueStarHalo":true,"hairAndAccessoriesFaithful":true,"pure2dAnimeStyle":true,"fullBleedNoBottomBar":true,"scenePlausibilityAndAnatomy":true,"noGarbledTextOrWatermark":true,"xiExpressionAndIntentPass":true},"defects":[],"observed":"<=30字简评","editInstruction":"无硬伤留空；有硬伤写1句修复提示"}',
  ].filter(Boolean).join('\n');
}

const VALID_STORY_SCENE_DEFECTS = new Set<StorySceneDefectCode>([
  'XI_IDENTITY_DRIFT',
  'LIMB_CLIPPING_OR_INPAINT_SEAM',
  'SEVERE_DISTORTION_OR_GRID',
  'XI_3D_OR_COSPLAY_BLEED',
  'FORBIDDEN_WHALE_OR_MAID',
  'GARBLED_TEXT_OR_WATERMARK',
  'SCENE_SEVERE_MISMATCH',
  'XI_INTENT_MISMATCH',
]);

/**
 * Parses v4 Mode A middle-frame 7-item checklist or Xi anchor 8-item objective YES/NO boolean checklist
 * (plus backward-compatible `defects` array) into a standard `CreatorVisionQaResult`.
 */
export function parseStorySceneQaJson(
  rawText: string,
  opts: { imageDigest?: string; requireChecklist?: boolean; frameKind?: StoryFrameKind } = {},
): CreatorVisionQaResult | null {
  const cleaned = String(rawText ?? '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const rawDefects = Array.isArray(parsed.defects)
      ? parsed.defects.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      : [];
    const defects: StorySceneDefectCode[] = [];
    const pushDefect = (code: StorySceneDefectCode) => {
      if (!defects.includes(code)) defects.push(code);
    };
    for (const raw of rawDefects) {
      const norm = raw.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_') as StorySceneDefectCode;
      if (VALID_STORY_SCENE_DEFECTS.has(norm)) {
        pushDefect(norm);
      }
    }

    const isMiddleStoryWorld = opts.frameKind === 'story_world_illustration';
    const hasChecklistObj = Boolean(parsed.checklist && typeof parsed.checklist === 'object' && !Array.isArray(parsed.checklist));
    const rawChecklist = hasChecklistObj ? (parsed.checklist as Record<string, unknown>) : parsed;
    const strictMode = opts.requireChecklist === true || hasChecklistObj;
    const isExplicitFalse = (v: unknown): boolean =>
      v === false || (typeof v === 'string' && /^(?:false|no|0)$/i.test(v.trim()));
    const failedBoolItems: string[] = [];
    const checkBool = (key: string, defectCode: StorySceneDefectCode) => {
      const val = rawChecklist[key];
      const failed = strictMode ? val !== true : isExplicitFalse(val);
      if (failed) {
        failedBoolItems.push(val === undefined ? `${key}(missing)` : key);
        pushDefect(defectCode);
      }
    };
    if (isMiddleStoryWorld) {
      checkBool('noUnwantedXiCameo', 'XI_IDENTITY_DRIFT');
      checkBool('pure2dAnimeStyle', 'XI_3D_OR_COSPLAY_BLEED');
      checkBool('fullBleedNoBottomBar', 'SCENE_SEVERE_MISMATCH');
      checkBool('scenePlausibilityAndAnatomy', 'SCENE_SEVERE_MISMATCH');
      checkBool('noGarbledTextOrWatermark', 'GARBLED_TEXT_OR_WATERMARK');
      checkBool('storyWorldStyleConsistent', 'SCENE_SEVERE_MISMATCH');
      checkBool('castAndActionMatch', 'SCENE_SEVERE_MISMATCH');
    } else {
      checkBool('hasDroopingSnowWhiteEars', 'XI_IDENTITY_DRIFT');
      checkBool('hasDoubleBlueStarHalo', 'XI_IDENTITY_DRIFT');
      checkBool('hairAndAccessoriesFaithful', 'XI_IDENTITY_DRIFT');
      checkBool('pure2dAnimeStyle', 'XI_3D_OR_COSPLAY_BLEED');
      checkBool('fullBleedNoBottomBar', 'SCENE_SEVERE_MISMATCH');
      checkBool('scenePlausibilityAndAnatomy', 'SCENE_SEVERE_MISMATCH');
      checkBool('noGarbledTextOrWatermark', 'GARBLED_TEXT_OR_WATERMARK');
      checkBool('xiExpressionAndIntentPass', 'XI_INTENT_MISMATCH');
    }

    const observed = typeof parsed.observed === 'string' ? parsed.observed.trim().slice(0, 140) : '';
    const hasIdentityDrift = defects.includes('XI_IDENTITY_DRIFT');
    const hasDistortion = defects.includes('SEVERE_DISTORTION_OR_GRID') || defects.includes('LIMB_CLIPPING_OR_INPAINT_SEAM');
    const has3dBleed = defects.includes('XI_3D_OR_COSPLAY_BLEED');
    const hasWhaleOrMaid = defects.includes('FORBIDDEN_WHALE_OR_MAID');
    const hasTextArtifact = defects.includes('GARBLED_TEXT_OR_WATERMARK');
    const hasMismatch = defects.includes('SCENE_SEVERE_MISMATCH');
    const hasIntentMismatch = defects.includes('XI_INTENT_MISMATCH');

    const exemptDim = (label: string): CreatorQaDimensionScore => ({
      pass: true,
      score: 100,
      note: `story_scene 小剧场帧自动豁免（${label}）`,
      defects: [],
    });

    const styleDefects: string[] = [];
    if (has3dBleed) styleDefects.push('XI_3D_OR_COSPLAY_BLEED');
    if (hasWhaleOrMaid) styleDefects.push('FORBIDDEN_WHALE_OR_MAID');

    const dimensions: Record<CreatorQaDimensionKey, CreatorQaDimensionScore> = {
      anatomyAndHands: hasDistortion
        ? { pass: false, score: 50, note: '存在严重人体/画面畸变、穿模或四宫格分栏割裂', observed, defects: ['LIMB_CLIPPING_OR_INPAINT_SEAM'] }
        : { pass: true, score: 100, note: observed || '单幅 2D 构图与人体自然完整', observed, defects: [] },
      physicsAndSceneLogic: hasMismatch
        ? { pass: false, score: 55, note: '画面与预期故事舞台/角色动作严重不符、画风断裂或底部任意色块/暗带硬截断', observed, defects: ['SCENE_SEVERE_MISMATCH'] }
        : { pass: true, score: 100, note: observed || '符合故事舞台逻辑', observed, defects: [] },
      spatialBlending: exemptDim('全 2D 剧场画风无 2.5D 融合白边校验'),
      assetFidelity: hasIdentityDrift
        ? {
            pass: false,
            score: 50,
            note: isMiddleStoryWorld
              ? '中段纯绘本帧违规出现曦串场或 Cosplay（noUnwantedXiCameo=false）'
              : `曦核心身份锚点未通过（${failedBoolItems.filter((k) => k.includes('Ear') || k.includes('Halo') || k.includes('hair')).join(', ') || 'XI_IDENTITY_DRIFT'}）`,
            observed,
            defects: ['XI_IDENTITY_DRIFT'],
          }
        : {
            pass: true,
            score: 100,
            note: observed || (isMiddleStoryWorld ? '中段纯绘本帧无曦串场且故事世界纯净' : '曦清晰出镜且发色垂耳发饰双星环身份锚点一致'),
            observed,
            defects: [],
          },
      xiStylePurity: styleDefects.length > 0
        ? { pass: false, score: 50, note: '出现厚涂油画/柔光渐变/3D 塑料感/真人感或违规元素', observed, defects: styleDefects }
        : { pass: true, score: 100, note: '方向 A 现代潮流扁平几何日漫画风纯净', defects: [] },
      textAndArtifacts: hasTextArtifact
        ? { pass: false, score: 50, note: '出现前景乱码文字、黑板重复标注或水印', observed, defects: ['GARBLED_TEXT_OR_WATERMARK'] }
        : { pass: true, score: 100, note: '无乱码文字与水印', defects: [] },
      xiExpressionAndIntent: isMiddleStoryWorld
        ? exemptDim('纯故事帧无曦出镜')
        : hasIntentMismatch
          ? { pass: false, score: 50, note: '曦微表情/肢体表演僵硬或与预期神态意图不符（xiExpressionAndIntentPass=false）', observed, defects: ['XI_INTENT_MISMATCH'] }
          : { pass: true, score: 100, note: observed || '曦神态灵动自然且契合本帧表演意图', observed, defects: [] },
      sceneRealismAndPlausibility: exemptDim('方向 A 扁平日漫故事画风无写实台面/读数校验'),
    };

    const failedDimensions = ALL_DIM_KEYS.filter((k) => !dimensions[k].pass);
    const passed = failedDimensions.length === 0;
    const editInstruction = passed
      ? ''
      : (typeof parsed.editInstruction === 'string' && parsed.editInstruction.trim()
        ? parsed.editInstruction.trim().slice(0, 300)
        : (isMiddleStoryWorld
          ? `重绘为单幅完整无文字的 9:16 方向 A 现代潮流扁平几何日漫纯故事静帧（纯平哑光色块+锐利几何硬阴影+清晰黑墨线），聚焦故事世界角色与场景，严禁出现讲述者曦（修复：${defects.join(', ')}）`
          : `重绘为单幅完整无文字的 9:16 方向 A 现代潮流扁平几何日漫精画，严格继承 Ref 1 常服与纯平哑光硬阴影黑墨线质感，保留银白渐冰蓝长发、雪白垂耳、发饰与完整未裁切双星环（修复：${defects.join(', ')}）`));

    const patchSlots: string[] = [];
    if (hasIdentityDrift || styleDefects.length > 0) patchSlots.push(isMiddleStoryWorld ? 'sceneAction' : 'xiStyling');
    if (hasIntentMismatch) patchSlots.push('xiExpression');
    if (hasDistortion || hasMismatch || hasTextArtifact || patchSlots.length === 0) patchSlots.push('sceneAction');

    return {
      passed,
      dimensions,
      failedDimensions,
      softWarnings: [],
      qaTierVerdict: passed ? 'PASS' : 'HARD_FAIL',
      editInstruction,
      recommendTwoStepFallback: false,
      correctionPlan: {
        strategy: passed ? 'none' : 'rewrite_prompt',
        lockedSlots: passed ? ['sceneAction', 'xiStyling'] : [],
        patchSlots: passed ? [] : [...new Set(patchSlots)],
        reason: passed
          ? (isMiddleStoryWorld ? 'Story world middle-frame 6-item boolean QA passed.' : 'Story scene 7-item boolean QA passed.')
          : `Story scene hard defect: ${defects.join(', ')}${failedBoolItems.length ? ` [${failedBoolItems.join(', ')}]` : ''}`,
        actionableDirective: editInstruction,
      },
      rawSummary: observed || (passed
        ? (isMiddleStoryWorld ? '中段纯绘本帧 6 项布尔硬检通过' : '故事帧 7 项布尔硬检通过')
        : `故事帧硬伤：${defects.join(', ')}`),
      channel: 'vision_sidecar',
      ...(opts.imageDigest ? { imageDigest: opts.imageDigest } : {}),
      schemaVersion: 'v4_8dim',
    };
  } catch {
    return null;
  }
}

/**
 * Objective boolean Vision QA for `castMode="story_scene"` frames (supports v4 Mode A middle storybook vs Xi anchor).
 */
export async function evaluateStorySceneQuality(params: {
  candidateImagePath: string;
  frameKind?: StoryFrameKind;
  expectedScene?: string;
  voiceoverLine?: string;
  storyStyle?: string;
  xiStoryRole?: string;
  xiRoleCostume?: string;
  xiExpression?: string;
  referenceImagePaths?: string[];
  imageDigest?: string;
  endpoint: WeChatVisionEndpoint;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<CreatorVisionQaResult | null> {
  const preparedCandidate = await prepareVisionImageDataUrl(params.candidateImagePath, {
    directMaxBytes: 1_500_000,
    maxEdgePx: 1400,
    jpegQuality: 85,
  });
  if (!preparedCandidate.ok) return null;

  const isMiddleStoryWorld = params.frameKind === 'story_world_illustration';
  const content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
    {
      type: 'text',
      text: buildStorySceneQaPrompt({
        frameKind: params.frameKind,
        expectedScene: params.expectedScene,
        voiceoverLine: params.voiceoverLine,
        storyStyle: params.storyStyle,
        xiStoryRole: params.xiStoryRole,
        xiRoleCostume: params.xiRoleCostume,
        xiExpression: params.xiExpression,
      }),
    },
    { type: 'text', text: isMiddleStoryWorld ? '【图片 0：待验收中段纯 2D 故事绘本帧】' : '【图片 0：待快检「曦的小剧场」曦锚点帧】' },
    { type: 'image_url', image_url: { url: preparedCandidate.image.dataUrl } },
  ];

  const refPaths = (params.referenceImagePaths ?? []).filter((p) => Boolean(p && existsSync(p))).slice(0, 2);
  for (let i = 0; i < refPaths.length; i++) {
    const preparedRef = await prepareVisionImageDataUrl(refPaths[i]!, {
      directMaxBytes: 1_500_000,
      maxEdgePx: 1400,
      jpegQuality: 88,
    });
    if (!preparedRef.ok) continue;
    const refLabel = isMiddleStoryWorld
      ? '故事世界画风锚点（slot_02）'
      : inferReferenceLabelFromFilename(refPaths[i]!, i);
    content.push({ type: 'text', text: `【参考图 ${i + 1}：${refLabel}】` });
    content.push({ type: 'image_url', image_url: { url: preparedRef.image.dataUrl } });
  }

  const sidecarRes = await callCreatorSidecar({
    profile: 'vision_qa',
    endpoint: params.endpoint,
    messages: [{ role: 'user', content }],
    ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });
  if (!sidecarRes.ok || !sidecarRes.content) {
    console.warn(`[creator-story-qa] Sidecar failed: ${sidecarRes.error || 'empty_content'}`);
    return null;
  }
  const parsed = parseStorySceneQaJson(sidecarRes.content, {
    imageDigest: params.imageDigest,
    requireChecklist: true,
    ...(params.frameKind ? { frameKind: params.frameKind } : {}),
  });
  if (!parsed) {
    console.warn(`[creator-story-qa] Sidecar returned unparseable JSON: ${sidecarRes.content.slice(0, 240)}`);
  }
  return parsed;
}

