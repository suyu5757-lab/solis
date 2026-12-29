/**
 * WeChat private-chat review package formatter, anti-chitchat command parser,
 * and zero-dependency single-page visual review pack (`review-pack.html`) generator.
 *
 * Security Invariant:
 * - Casual replies in WeChat ("好的", "嗯", "好看", "知道了") MUST NEVER trigger publication.
 * - Only an explicit command keyword combined with an explicit task identifier (`#xhs_01`, `#dy_01`)
 *   issues a one-time publish release ticket bound to `(account, taskId, contentHash)`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { CreatorCopyAuditResult } from '../../shared/copy-guard.ts';
import { resolveFinalImageQaReport, type CreatorPostStore, type CreatorPostTask } from '../../shared/post-store.ts';
import { QA_DIMENSION_LABELS_ZH, type CreatorQaDimensionKey } from '../../shared/vision-qa.ts';
import type { StoryboardContract } from '../douyin/storyboard-planner.ts';
import { formatSrtTimestamp, type VoiceoverTimeline } from '../douyin/voiceover-engine.ts';

export type WeChatReviewCommand =
  | { action: 'publish_now'; taskId: string }
  | { action: 'schedule'; taskId: string; scheduleText: string }
  | { action: 'edit_overlay_text'; taskId: string; slotIndex: number; newText: string }
  | { action: 'edit_image'; taskId: string; imageIndex: number; instruction: string }
  | { action: 'hold'; taskId: string };

const KNOWN_TASK_ID_RE = /#((?:xhs|dy|creator|task)_[a-zA-Z0-9_-]{1,60})/g;
const GENERIC_TASK_ID_RE = /#([a-zA-Z][a-zA-Z0-9_-]{1,63})/g;
const TRAILING_PUNCT_RE = /[!！。.~～\s]+$/;

function extractTaskIdToken(text: string): { taskId: string; rawToken: string } | null {
  const known = [...text.matchAll(KNOWN_TASK_ID_RE)];
  if (known.length > 0) {
    const pick = known.at(-1)!;
    return { taskId: pick[1]!, rawToken: pick[0]! };
  }
  const generic = [...text.matchAll(GENERIC_TASK_ID_RE)];
  if (generic.length > 0) {
    const pick = generic.at(-1)!;
    return { taskId: pick[1]!, rawToken: pick[0]! };
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toFileUrl(filePath: string): string {
  const abs = resolve(filePath);
  return `file://${encodeURI(abs)}`;
}

/**
 * Parses an owner WeChat message strictly for explicit creator review commands.
 * Returns `null` for all casual chat, acknowledgments, or messages missing an explicit `#taskId`.
 */
export function parseWeChatCreatorReviewCommand(rawText: string): WeChatReviewCommand | null {
  const text = String(rawText ?? '').trim().replace(TRAILING_PUNCT_RE, '').trim();
  if (!text) return null;

  const token = extractTaskIdToken(text);
  if (!token) return null;
  const { taskId, rawToken } = token;

  const withoutTask = text.replace(new RegExp(`\\s*${escapeRegExp(rawToken)}\\s*`), ' ').trim();

  // 1. Edit overlay text ONLY (MUST precede `edit_image` so `改图2字：...` does not fall into Gemini redraw):
  // Requires explicit colon or replacement verb (`:` / `：` / `改成` / `改为` / `换成`) to avoid matching casual feedback like `改图2字 调小一点`.
  const editOverlayMatch = /^(?:改图|改第)\s*(\d+)\s*(?:张图?|图)?\s*(?:字幕|文字|字)(?:\s*[:：]\s*|\s*(?:改成|改为|换成)\s*)(.+)$/i.exec(withoutTask);
  if (editOverlayMatch) {
    const slotIndex = Number(editOverlayMatch[1]);
    const newText = editOverlayMatch[2]!.trim();
    if (Number.isInteger(slotIndex) && slotIndex >= 1 && slotIndex <= 40 && newText.length >= 1) {
      return { action: 'edit_overlay_text', taskId, slotIndex, newText };
    }
    return null;
  }

  // 2. Edit specific image: `改图2：把曦往电子秤左边挪一点 #xhs_01` or `改图2 #xhs_01：...` or `#xhs_01 改图2：...`
  const editMatch = /^(?:改图|重画图|微调图)\s*(\d+)\s*[:：,\s]\s*(.+)$/i.exec(withoutTask);
  if (editMatch) {
    const imageIndex = Number(editMatch[1]);
    const instruction = editMatch[2]!.trim();
    if (Number.isInteger(imageIndex) && imageIndex >= 1 && imageIndex <= 40 && instruction.length >= 2) {
      return { action: 'edit_image', taskId, imageIndex, instruction };
    }
    return null;
  }

  // 2. Schedule publish: `定时 20:00 #xhs_01` or `#xhs_01 定时明天 09:30`
  const scheduleMatch = /^(?:定时|排期|预约发布)\s+(.+)$/i.exec(withoutTask);
  if (scheduleMatch) {
    const scheduleText = scheduleMatch[1]!.trim();
    if (scheduleText) {
      return { action: 'schedule', taskId, scheduleText };
    }
    return null;
  }

  // 3. Hold / postpone: `先搁着 #xhs_01`, `#xhs_01 暂缓`, `先不发 #xhs_01`
  if (/^(?:先搁着|搁着|暂缓|先不发|取消发布|取消)$/i.test(withoutTask)) {
    return { action: 'hold', taskId };
  }

  // 4. Explicit immediate publish: `发吧 #xhs_01`, `#xhs_01 发吧`, `确认发布 #xhs_01`, `直接发 #dy_01`
  if (/^(?:发吧|确认发布|发布|放行|直接发|就发吧)$/i.test(withoutTask)) {
    return { action: 'publish_now', taskId };
  }

  return null;
}

/**
 * Formats a concise WeChat review message paired with `contact_sheet.png` and `review-pack.html`.
 */
export function formatWeChatReviewPackage(
  task: CreatorPostTask,
  opts?: { preferredPublishTime?: string; aiDisclosure?: boolean },
): string {
  const platformLabel = task.platform === 'xiaohongshu' ? '小红书（曦视角 · 咖啡日常）' : '抖音（曦视角 · 日常陪伴）';
  const titleLen = [...task.title].length;
  const titleWarn = task.platform === 'xiaohongshu' && titleLen > 20 ? '（⚠超20字）' : '';
  const finalCount = task.finalImagePaths.length;
  const finalQaReports = finalCount > 0
    ? task.finalImagePaths
        .map((p, idx) => resolveFinalImageQaReport(task, p, idx).report)
        .filter((q): q is NonNullable<typeof q> => Boolean(q))
    : Object.values(task.qaReports ?? {});
  const qaPassCount = finalQaReports.filter((q) => q.passed).length;
  const qaTotalCount = finalCount > 0 ? finalCount : finalQaReports.length;
  const qaSummary = qaTotalCount > 0 && finalQaReports.length > 0
    ? `曦 8 维初审：${qaPassCount}/${qaTotalCount} 通过`
    : '曦 8 维初审：待核验';
  const tagsLine = task.tags.length ? task.tags.map((t) => `#${t}`).join(' ') : '（无标签）';

  return [
    `【审稿包 #${task.taskId}】${platformLabel}`,
    `角色/剧本/风格：${task.roleplay ?? '未指定'} · ${task.storyboardId ?? '未指定'} · ${task.styleId ?? '未指定'}`,
    `标题（${titleLen}字${titleWarn}）：${task.title || '（待填写）'}`,
    `正文：${task.body || '（待填写）'}`,
    `标签：${tagsLine}`,
    ...(task.music ? [`配乐：${task.music}`] : []),
    ...(task.platform === 'xiaohongshu' && opts?.preferredPublishTime ? [`建议发布窗口：${opts.preferredPublishTime}`] : []),
    ...(task.platform === 'xiaohongshu' && typeof opts?.aiDisclosure === 'boolean' ? [`AI声明：${opts.aiDisclosure ? '开启' : '关闭'}`] : []),
    `图数：${task.finalImagePaths.length} 张 · ${qaSummary}`,
    ...(task.albumCoherenceQa ? [`整组互文终审：${task.albumCoherenceQa.passed ? 'PASS' : `FAIL (${task.albumCoherenceQa.blockers.join(', ')})`}`] : []),
    ...(task.reviewPackHtmlPath ? [`一页式审稿单：${task.reviewPackHtmlPath}`] : []),
    `放行口令（防闲聊误触）：回复「发吧 #${task.taskId}」立即发布｜「定时 20:00 #${task.taskId}」定时发布｜「改图2字：你的新字幕 #${task.taskId}」1秒无损改字（请使用冒号或“改成”）｜「改图2：具体修改意见 #${task.taskId}」局部精修｜「先搁着 #${task.taskId}」暂缓`,
  ].join('\n');
}

/**
 * Generates a zero-dependency single-page visual review pack (`review-pack.html`)
 * placing reference sheets, finalized images, per-image 7-dimension QA breakdowns,
 * and Xi-POV platform copy side-by-side for manual owner review.
 */
export function generateReviewPackHtml(params: {
  task: CreatorPostTask;
  outputPath: string;
  referenceImagePaths?: readonly string[];
  copyAudit?: CreatorCopyAuditResult;
  albumCoherenceWarning?: string;
  storyboard?: StoryboardContract | null;
  timeline?: VoiceoverTimeline | null;
  srtContent?: string;
}): { ok: boolean; outputPath: string } {
  const { task, outputPath, referenceImagePaths = [], copyAudit, albumCoherenceWarning, storyboard, timeline, srtContent } = params;
  const isStoryVideo = storyboard?.contentFormat === 'story_video' || Boolean(task.finalVideoPath) || Boolean(timeline);
  const platformLabel = task.platform === 'xiaohongshu'
    ? '小红书 · 曦视角咖啡生活'
    : (isStoryVideo ? '抖音 · 曦的小剧场有声故事视频' : '抖音 · 曦视角日常切片');
  const dimKeys: CreatorQaDimensionKey[] = [
    'anatomyAndHands',
    'physicsAndSceneLogic',
    'spatialBlending',
    'assetFidelity',
    'xiStylePurity',
    'textAndArtifacts',
    'xiExpressionAndIntent',
    'sceneRealismAndPlausibility',
  ];

  const refCards = referenceImagePaths
    .filter((p) => p && existsSync(p))
    .map((p) => `
      <figure class="ref-card">
        <img src="${toFileUrl(p)}" alt="${escapeHtml(basename(p))}" />
        <figcaption>${escapeHtml(basename(p))}</figcaption>
      </figure>`)
    .join('\n');

  const hasVideoFile = Boolean(task.finalVideoPath && existsSync(task.finalVideoPath));
  const mixSummaryParts: string[] = [];
  if (timeline) {
    mixSummaryParts.push(`总时长：${timeline.totalDurationSec.toFixed(2)}s`);
    mixSummaryParts.push(`TTS：${timeline.ttsModel} / ${timeline.ttsVoice}`);
  }
  if (task.bgmPath) {
    mixSummaryParts.push(`BGM：${basename(task.bgmPath)}`);
  } else if (storyboard?.bgmMood) {
    mixSummaryParts.push(`BGM 氛围：${storyboard.bgmMood}`);
  }
  if (task.audioMix) {
    mixSummaryParts.push(`人声增益：${task.audioMix.voiceGainDb}dB`);
    mixSummaryParts.push(`BGM 增益：${task.audioMix.bgmGainDb}dB`);
    mixSummaryParts.push(`闪避：${task.audioMix.bgmDucking ? '开启' : '关闭'}`);
  }
  const audioHealth = task.audioHealthReport as { passed?: boolean; maxSilenceGapSec?: number; meanVolumeDb?: number | null; issues?: string[] } | undefined;
  const audioHealthHtml = audioHealth
    ? `<div class="copy-audit ${audioHealth.passed === false ? 'fail-box' : 'pass-box'}" style="margin-top:10px;">
        <strong>音频健康体检：</strong>
        <span class="badge ${audioHealth.passed === false ? 'fail' : 'pass'}">${audioHealth.passed === false ? 'FAIL' : 'PASS'}</span>
        ${typeof audioHealth.maxSilenceGapSec === 'number' ? ` · 最大停顿 ${audioHealth.maxSilenceGapSec.toFixed(2)}s` : ''}
        ${typeof audioHealth.meanVolumeDb === 'number' ? ` · 均响度 ${audioHealth.meanVolumeDb.toFixed(1)}dB` : ''}
        ${Array.isArray(audioHealth.issues) && audioHealth.issues.length ? `<div class="err" style="margin-top:4px;">${escapeHtml(audioHealth.issues.join('；'))}</div>` : ''}
      </div>`
    : '';
  const narratedVideoSection = (hasVideoFile || isStoryVideo)
    ? `<section class="panel">
        <h2>有声成片预览与音频体检</h2>
        ${hasVideoFile
          ? `<div class="video-wrap"><video controls playsinline preload="metadata" src="${toFileUrl(task.finalVideoPath!)}"></video></div>`
          : '<p class="meta">尚未生成最终 MP4 成片（或路径不存在）。</p>'}
        ${mixSummaryParts.length ? `<p class="meta" style="margin-top:10px;">${escapeHtml(mixSummaryParts.join(' ｜ '))}</p>` : ''}
        ${audioHealthHtml}
      </section>`
    : '';

  const albumCoherenceSection = task.albumCoherenceQa
    ? `<section class="panel ${task.albumCoherenceQa.passed ? 'pass-box' : 'fail-box'}">
        <h2>整组连贯性终审（albumCoherenceQa）</h2>
        <p style="margin:0 0 6px;">
          <span class="badge ${task.albumCoherenceQa.passed ? 'pass' : 'fail'}">${task.albumCoherenceQa.passed ? 'PASS' : 'FAIL'}</span>
          <strong style="margin-left:8px;">${escapeHtml(task.albumCoherenceQa.summary)}</strong>
        </p>
        ${task.albumCoherenceQa.blockers.length ? `<p class="err" style="margin:4px 0;">阻断码：${escapeHtml(task.albumCoherenceQa.blockers.join(', '))}</p>` : ''}
        ${task.albumCoherenceQa.notes.length ? `<ul style="margin:6px 0 0;padding-left:18px;">${task.albumCoherenceQa.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>` : ''}
      </section>`
    : '';

  const cueRows: string[] = [];
  if (timeline?.slides?.length) {
    let seq = 1;
    for (const slide of timeline.slides) {
      const cues = slide.subtitleCues?.length
        ? slide.subtitleCues
        : (slide.subtitleText
            ? [{ text: slide.subtitleText, startSec: slide.speechStartSec, endSec: slide.speechEndSec, highlightTerms: slide.highlightTerms }]
            : []);
      for (const cue of cues) {
        cueRows.push(`<tr>
          <td>${seq}</td>
          <td><code>${escapeHtml(slide.slotKey)}</code></td>
          <td><code>${escapeHtml(formatSrtTimestamp(cue.startSec))} → ${escapeHtml(formatSrtTimestamp(cue.endSec))}</code></td>
          <td>${escapeHtml(cue.text)}</td>
          <td>${escapeHtml((cue.highlightTerms ?? []).join('、') || '—')}</td>
        </tr>`);
        seq += 1;
      }
    }
  }
  const subtitleTableSection = cueRows.length > 0
    ? `<section class="panel">
        <h2>字幕时间轴（SRT 明细，共 ${cueRows.length} 条）</h2>
        <table>
          <thead><tr><th>#</th><th>槽位</th><th>时间码</th><th>字幕文本</th><th>高亮词</th></tr></thead>
          <tbody>${cueRows.join('\n')}</tbody>
        </table>
      </section>`
    : (srtContent?.trim()
      ? `<section class="panel">
          <h2>字幕时间轴（SRT 原文）</h2>
          <pre class="copy-body" style="font-size:12px;overflow:auto;">${escapeHtml(srtContent.trim())}</pre>
        </section>`
      : '');

  const finalCards = task.finalImagePaths.map((imgPath, idx) => {
    const { key, report: qa } = resolveFinalImageQaReport(task, imgPath, idx);
    const sbSlide = storyboard?.slides.find((s) => s.slotIndex === idx + 1) ?? storyboard?.slides[idx];
    const tlSlide = timeline?.slides[idx];
    const slideStoryMetaParts: string[] = [];
    if (sbSlide?.xiStoryRole) slideStoryMetaParts.push(`角色：${sbSlide.xiStoryRole}`);
    if (sbSlide?.xiRoleCostume) slideStoryMetaParts.push(`戏服：${sbSlide.xiRoleCostume}`);
    if (tlSlide) {
      slideStoryMetaParts.push(`时长：${tlSlide.slideDurationSec.toFixed(2)}s（人声 ${tlSlide.speechDurationSec.toFixed(2)}s）`);
    }
    const effectiveSfx = tlSlide?.sfxCue || sbSlide?.sfxCue;
    if (effectiveSfx && effectiveSfx !== 'none') slideStoryMetaParts.push(`音效：${effectiveSfx}`);
    const voiceLine = tlSlide?.voiceText || sbSlide?.voiceoverLine || '';
    const storyMetaBlock = (slideStoryMetaParts.length > 0 || voiceLine)
      ? `<div class="story-meta">
          ${voiceLine ? `<p class="summary" style="margin:0 0 6px;"><strong>口播台词：</strong>${escapeHtml(voiceLine)}</p>` : ''}
          ${slideStoryMetaParts.length ? `<p class="meta">${escapeHtml(slideStoryMetaParts.join(' ｜ '))}</p>` : ''}
          ${tlSlide?.speechVerifyWarning ? `<p class="warn-txt" style="margin:4px 0 0;font-size:12px;">⚠ 语音核验提醒：${escapeHtml(tlSlide.speechVerifyWarning)}</p>` : ''}
        </div>`
      : '';
    const qaBadgeLabel = isStoryVideo ? '7 项布尔硬检' : '曦 8 维初审';
    const badge = qa
      ? (qa.passed ? `<span class="badge pass">${qaBadgeLabel} PASS</span>` : `<span class="badge fail">${qaBadgeLabel} FAIL</span>`)
      : '<span class="badge warn">未初审</span>';
    const dimRows = qa
      ? dimKeys.map((dk) => {
          const d = qa.dimensions[dk] ?? {
            pass: true,
            score: 100,
            note: dk === 'sceneRealismAndPlausibility' ? '兼容旧 7 维记录（豁免第 8 维）' : '兼容旧 6 维记录（豁免第 7 维）',
          };
          return `<tr>
            <td>${escapeHtml(QA_DIMENSION_LABELS_ZH[dk])}</td>
            <td class="${d.pass ? 'ok' : 'err'}">${d.pass ? 'PASS' : 'FAIL'} (${d.score})</td>
            <td>${escapeHtml(d.note || '—')}</td>
          </tr>`;
        }).join('\n')
      : '<tr><td colspan="3">尚无 8 维初审记录</td></tr>';
    return `
      <article class="final-card">
        <header>
          <strong>#${idx + 1} · ${escapeHtml(basename(imgPath))}</strong>
          ${badge}
        </header>
        <div class="final-body">
          <div class="img-wrap">
            <img src="${toFileUrl(imgPath)}" alt="${escapeHtml(key)}" />
          </div>
          <div class="qa-wrap">
            ${storyMetaBlock}
            <table>
              <thead><tr><th>初审维度</th><th>判定</th><th>说明</th></tr></thead>
              <tbody>${dimRows}</tbody>
            </table>
            ${qa?.rawSummary ? `<p class="summary">总评：${escapeHtml(qa.rawSummary)}</p>` : ''}
            ${qa?.channel ? `<p class="meta">初审通道：${escapeHtml(qa.channel)} · 摘要：${escapeHtml(qa.imageDigest?.slice(0, 12) ?? '未绑定')}</p>` : ''}
          </div>
        </div>
      </article>`;
  }).join('\n');

  const copyAuditBlock = copyAudit
    ? `<div class="copy-audit ${copyAudit.passed ? 'pass-box' : 'fail-box'}">
        <strong>文案自动核验：${copyAudit.passed ? 'PASS（曦视角 / 双平台 / 去 AI 味全通过）' : 'FAIL'}</strong>
        ${copyAudit.errors.length ? `<ul>${copyAudit.errors.map((e) => `<li class="err">${escapeHtml(e)}</li>`).join('')}</ul>` : ''}
        ${copyAudit.warnings.length ? `<ul>${copyAudit.warnings.map((w) => `<li class="warn-txt">${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
      </div>`
    : '';

  const storyHeaderParts: string[] = [];
  if (isStoryVideo) {
    storyHeaderParts.push(`栏目：${storyboard?.contentPillar ?? 'story_video'}`);
    storyHeaderParts.push(`画风：${storyboard?.storyStyle ?? 'anime_cinematic'}`);
    if (timeline) storyHeaderParts.push(`时长：${timeline.totalDurationSec.toFixed(1)}s`);
    const bgmMoodLabel = storyboard?.bgmMood || task.bgmMood;
    if (bgmMoodLabel) storyHeaderParts.push(`配乐氛围：${bgmMoodLabel}`);
  }
  const headerRightMeta = isStoryVideo
    ? storyHeaderParts.join(' ｜ ')
    : `角色：${task.roleplay ?? '未指定'} ｜ 剧本：${task.storyboardId ?? '未指定'} ｜ 风格：${task.styleId ?? '未指定'}`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>审稿单 #${escapeHtml(task.taskId)} · ${escapeHtml(platformLabel)}</title>
<style>
  :root { color-scheme: light; --bg: #f6f7fb; --card: #ffffff; --ink: #1e2433; --muted: #647088; --line: #e3e7f0; --pass: #15803d; --fail: #b91c1c; --warn: #b45309; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 28px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; background: var(--bg); color: var(--ink); line-height: 1.55; }
  h1, h2 { margin: 0 0 12px; }
  .header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 20px; padding-bottom: 14px; border-bottom: 2px solid var(--line); }
  .meta-bar { font-size: 13px; color: var(--muted); }
  .panel { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 18px 20px; margin-bottom: 20px; }
  .copy-title { font-size: 20px; font-weight: 700; margin-bottom: 10px; }
  .copy-body { white-space: pre-wrap; font-size: 15px; background: #fafbfe; border: 1px solid var(--line); border-radius: 8px; padding: 14px; }
  .tags { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; }
  .tag { background: #eef2ff; color: #3730a3; padding: 3px 10px; border-radius: 999px; font-size: 13px; }
  .video-wrap { display: flex; justify-content: center; background: #0f172a; border-radius: 10px; padding: 12px; }
  .video-wrap video { max-height: 540px; max-width: 100%; border-radius: 8px; }
  .story-meta { background: #f8fafc; border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
  .ref-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
  .ref-card { margin: 0; background: #fafbfe; border: 1px solid var(--line); border-radius: 8px; padding: 8px; }
  .ref-card img { width: 100%; height: 150px; object-fit: contain; background: #fff; border-radius: 4px; }
  .ref-card figcaption { margin-top: 6px; font-size: 12px; color: var(--muted); word-break: break-all; }
  .final-card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
  .final-card header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
  .final-body { display: grid; grid-template-columns: minmax(240px, 340px) 1fr; gap: 18px; align-items: start; }
  .img-wrap img { width: 100%; border-radius: 8px; border: 1px solid var(--line); display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { background: #f8f9fc; color: var(--muted); font-weight: 600; }
  .badge { padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .badge.pass { background: #dcfce7; color: var(--pass); }
  .badge.fail { background: #fee2e2; color: var(--fail); }
  .badge.warn { background: #fef3c7; color: var(--warn); }
  .ok { color: var(--pass); font-weight: 600; }
  .err { color: var(--fail); font-weight: 600; }
  .warn-txt { color: var(--warn); }
  .summary { margin: 10px 0 4px; font-size: 13px; }
  .meta { margin: 0; font-size: 12px; color: var(--muted); }
  .copy-audit { margin-top: 12px; padding: 10px 14px; border-radius: 8px; font-size: 13px; }
  .pass-box { background: #f0fdf4; border: 1px solid #bbf7d0; }
  .fail-box { background: #fef2f2; border: 1px solid #fecaca; }
  .cmd-box { background: #1e2433; color: #f8fafc; border-radius: 10px; padding: 14px 18px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  @media (max-width: 820px) { .final-body { grid-template-columns: 1fr; } }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1>人工复审单 #${escapeHtml(task.taskId)}</h1>
      <div class="meta-bar">${escapeHtml(platformLabel)} · 状态：${escapeHtml(task.status)} · 摘要：<code>${escapeHtml(task.contentHash ?? '')}</code></div>
    </div>
    <div class="meta-bar">${escapeHtml(headerRightMeta)}</div>
  </div>

  ${narratedVideoSection}
  ${albumCoherenceWarning ? `<div class="panel fail-box" style="border-color:#f59e0b;background:#fffbeb;"><strong class="warn-txt">⚠ 整组连贯性终审告警：</strong>${escapeHtml(albumCoherenceWarning)}</div>` : ''}
  ${albumCoherenceSection}

  <section class="panel">
    <h2>1. 曦视角平台文案</h2>
    <div class="copy-title">${escapeHtml(task.title || '（待填写标题）')}</div>
    <div class="copy-body">${escapeHtml(task.body || '（待填写正文）')}</div>
    <div class="tags">${task.tags.map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join('')}</div>
    ${task.music ? `<p class="meta" style="margin-top:8px;">配乐建议：${escapeHtml(task.music)}</p>` : ''}
    ${copyAuditBlock}
  </section>

  ${subtitleTableSection}
  ${refCards ? `<section class="panel"><h2>2. 参考素体与器具锚点</h2><div class="ref-grid">${refCards}</div></section>` : ''}

  <section>
    <h2>3. 成品图与曦 8 维初审明细（共 ${task.finalImagePaths.length} 张）</h2>
    ${finalCards}
  </section>

  <section class="panel">
    <h2>4. 主理人人工复审放行口令</h2>
    <div class="cmd-box">立即发布：发吧 #${escapeHtml(task.taskId)} &nbsp;|&nbsp; 定时：定时 20:00 #${escapeHtml(task.taskId)} &nbsp;|&nbsp; 改图：改图1：修改说明 #${escapeHtml(task.taskId)} &nbsp;|&nbsp; 暂缓：先搁着 #${escapeHtml(task.taskId)}</div>
  </section>
</body>
</html>
`;

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, html, 'utf8');
  return { ok: true, outputPath };
}

export interface CreatorPublishReleaseTicket {
  ticketId: string;
  taskId: string;
  account: string;
  contentHash: string;
  issuedByChatId: string;
  issuedAt: number;
  expiresAt: number;
  consumed: boolean;
  revoked?: boolean;
}

export interface CreatorPublishGrantLedgerOptions {
  /** Optional JSON file path so tickets & published dedup locks survive Core restarts. */
  ledgerFile?: string;
  /** Optional disk-backed CreatorPostStore for cross-checking published duplicates. */
  postStore?: CreatorPostStore;
}

/**
 * One-time publish release ticket ledger bound to `(taskId, account, contentHash)`
 * so an approved WeChat command can authorize exactly one public publish, with optional
 * disk persistence across Core restarts.
 */
export class CreatorPublishGrantLedger {
  private readonly tickets = new Map<string, CreatorPublishReleaseTicket>();
  private readonly publishedLocks = new Set<string>();
  private readonly ledgerFile?: string;
  private readonly postStore?: CreatorPostStore;

  constructor(opts: CreatorPublishGrantLedgerOptions = {}) {
    this.ledgerFile = opts.ledgerFile;
    this.postStore = opts.postStore;
    this.load();
  }

  private lockKey(account: string, contentHash: string): string {
    return `${account.trim().toLowerCase()}::${contentHash}`;
  }

  private load(): void {
    if (!this.ledgerFile || !existsSync(this.ledgerFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.ledgerFile, 'utf8')) as {
        tickets?: CreatorPublishReleaseTicket[];
        publishedLocks?: string[];
      };
      if (Array.isArray(parsed.tickets)) {
        for (const t of parsed.tickets) {
          if (t && typeof t.ticketId === 'string') this.tickets.set(t.ticketId, t);
        }
      }
      if (Array.isArray(parsed.publishedLocks)) {
        for (const lock of parsed.publishedLocks) {
          if (typeof lock === 'string' && lock) this.publishedLocks.add(lock);
        }
      }
    } catch { /* ignore malformed ledger */ }
  }

  private persist(): void {
    if (!this.ledgerFile) return;
    mkdirSync(dirname(this.ledgerFile), { recursive: true });
    writeFileSync(this.ledgerFile, `${JSON.stringify({
      tickets: [...this.tickets.values()].slice(-200),
      publishedLocks: [...this.publishedLocks.values()].slice(-500),
    }, null, 2)}\n`, 'utf8');
  }

  issueTicket(params: {
    taskId: string;
    account: string;
    contentHash: string;
    issuedByChatId: string;
    ttlMs?: number;
    now?: number;
  }): CreatorPublishReleaseTicket {
    const now = params.now ?? Date.now();
    const ticket: CreatorPublishReleaseTicket = {
      ticketId: randomUUID(),
      taskId: params.taskId,
      account: params.account,
      contentHash: params.contentHash,
      issuedByChatId: params.issuedByChatId,
      issuedAt: now,
      expiresAt: now + Math.max(60_000, params.ttlMs ?? 15 * 60_000),
      consumed: false,
    };
    this.tickets.set(ticket.ticketId, ticket);
    this.persist();
    return ticket;
  }

  /** Revokes all unconsumed release tickets for a task (e.g. after overlay text rerender mutates contentHash). */
  revokePendingTicketsForTask(taskId: string): number {
    let count = 0;
    for (const ticket of this.tickets.values()) {
      if (ticket.taskId === taskId && !ticket.consumed && !ticket.revoked) {
        ticket.revoked = true;
        count += 1;
      }
    }
    if (count > 0) this.persist();
    return count;
  }

  consumeTicket(ticketId: string, expected: { taskId: string; account: string; contentHash: string }, now = Date.now()): { ok: boolean; reason?: string } {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return { ok: false, reason: 'release_ticket_not_found' };
    if (ticket.revoked) return { ok: false, reason: 'release_ticket_revoked' };
    if (ticket.consumed) return { ok: false, reason: 'release_ticket_already_consumed' };
    if (now > ticket.expiresAt) return { ok: false, reason: 'release_ticket_expired' };
    if (ticket.taskId !== expected.taskId || ticket.account !== expected.account || ticket.contentHash !== expected.contentHash) {
      return { ok: false, reason: 'release_ticket_payload_mismatch' };
    }
    const key = this.lockKey(expected.account, expected.contentHash);
    if (this.publishedLocks.has(key)) {
      return { ok: false, reason: 'duplicate_account_content_locked' };
    }
    if (this.postStore) {
      const existingTask = this.postStore.getTask(expected.taskId);
      if (existingTask && this.postStore.hasPublishedDuplicate(existingTask)) {
        return { ok: false, reason: 'duplicate_account_content_locked' };
      }
    }
    ticket.consumed = true;
    this.publishedLocks.add(key);
    this.persist();
    return { ok: true };
  }
}
