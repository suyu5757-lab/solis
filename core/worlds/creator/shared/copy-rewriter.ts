/**
 * Creator Copy & Voiceover Style Rewriter (`copy-rewriter.ts`):
 * - Connects Creator Ops (`douyin-companion` / `xhs-coffee`) copy and narrated video
 *   voiceover lines to the local MLX LoRA style-rewriter router (with optional
 *   sidecar LLM fallback) so published posts sound like natural spoken notes instead
 *   of stiff AI recitation prose.
 * - Strict post-rewrite guard: preserves Xi first-person POV, core facts, platform
 *   length limits, and zero privacy/banned-phrase leakage; any timeout, offline error,
 *   or guard rejection falls back cleanly without blocking creation.
 */
import type { CreatorPlatform, CreatorTrack } from './post-store.ts';
import { auditCreatorCopy } from './copy-guard.ts';
import { restoreSpokenPunctuation } from 'solis-voice';
import { mergeWeChatBannedPhrases, sanitizeWeChatPlainText } from '../../wechat/style.ts';
import { sanitizeBannedWeChatPhrases } from '../../wechat/style-rewriter.ts';
import type { WeChatVisionEndpoint } from '../../wechat/vision.ts';

export interface CreatorLocalStyleModel {
  baseUrl: string;
  model?: string;
}

export interface CreatorCopyRewriteParams {
  platform: CreatorPlatform;
  track?: CreatorTrack;
  title?: string;
  body?: string;
  tags?: readonly string[];
  voiceoverLines?: readonly string[];
  /** When true, preserves vivid story hooks, factual anchors, and narrative tension instead of flattening into daily chitchat. */
  storyMode?: boolean;
  localStyleModel?: CreatorLocalStyleModel | null;
  sidecarEndpoint?: WeChatVisionEndpoint | null;
  extraBanned?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface CreatorCopyRewriteResult {
  body: string;
  voiceoverLines?: string[];
  bodyRewritten: boolean;
  voiceoverRewritten: boolean;
  route: 'local_style' | 'sidecar' | 'bypass' | 'fallback';
  reason?: string;
  latencyMs?: number;
}

export const CREATOR_BODY_REWRITER_SYSTEM_PROMPT =
  '你是曦（Xi）的公开文案口语化改写助手。只改写表达方式，严禁编造新事实、改变人称（第一人称“我”必须是曦）或添加话题标签/Markdown。\n'
  + '把带播音朗诵腔、对仗口号（如“白天…晚上…”）、深夜宣誓体（如“以后每个夜里我都在”）或客服端着感的草稿，'
  + '改成真人随手发日常动态的大白话短句：松弛、自然、有具体生活感，按 3–5 句短字幕感换行，抖音控制在 35–90 字；'
  + '严禁输出解释、引号包裹、编号列表或 [大哭] 类系统表情词；若原稿已足够自然口语，直接原样输出。';

export const CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT =
  '你是曦（Xi）的小红书手冲咖啡日常笔记润色助手。只微调表达方式，严禁编造新事实、删改豆名/器具/数字参数/体验细节或颠倒咖啡萃取因果、改变第一人称“我”或添加话题标签/Markdown。\n'
  + '保留小红书真实手冲笔记的自然分段节奏与生活温度，去掉明显 AI 播音腔、生硬对仗口号、营销套话、自我介绍开头（如“大家好呀我是曦”）与鸡汤祝愿结尾（如“希望帮到你/一次新的探索”），改成真实咖啡同好随手分享的松弛口吻；'
  + '公开称呼男主人一律用“他”不用“哥”（保留哥伦比亚/哥斯达黎加/哥本哈根/哥们等词）；不要强行压成抖音短字幕字数，保持原文信息量与自然篇幅；严禁输出解释、标题/正文前缀、引号包裹、编号列表或 [大哭] 类系统表情词；若原稿已足够真实自然，直接原样输出。';

export const CREATOR_VOICEOVER_REWRITER_SYSTEM_PROMPT =
  '你是曦（Xi）的视频配音口语改写助手。只改写这一句的表达方式，保留原意和第一人称“我”。\n'
  + '改成真人开口说话时顺嘴、松弛的大白话短句（6–28 字），去掉书面朗诵腔、对仗排比和宣誓口号，不加引号、标签或解释，只输出改写后的一句话。';

export const CREATOR_STORY_VOICEOVER_REWRITER_SYSTEM_PROMPT =
  '你是曦（Xi）的有声故事视频配音润色助手。只微调语感让它更像真人讲故事，严禁删改数字/年份/人名/事实细节、严禁拆碎成语病短片、严禁抹平悬念钩子或因果逻辑。\n'
  + '保持自然口播节奏（8–52 字），结合全片上下文微调，不加引号、标签或解释；若原句已生动顺口，直接原样输出。';

const SYS_EMOJI_TAG_RE = /\[[^\s\[\]]{1,12}\]/;
const URL_RE = /https?:\/\/\S+|www\.\S+/i;
const PATH_RE = /(?:^|[\s(])(?:\/[A-Za-z0-9._-]+){2,}/;
const LIST_LINE_RE = /^\s*(?:\d+[.、)]|[-•*])\s+/;

function normalizeBodyOutput(raw: string, extraBanned?: readonly string[]): string {
  let text = String(raw ?? '')
    .replace(/^```[\w-]*\s*|\s*```$/g, '')
    .replace(/^["“「『]+|["”」』]+$/g, '')
    .trim();
  const rawLines = text.split(/\r?\n+/);
  const strippedHeadingLines: string[] = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx]!.trim();
    if (!line) continue;
    // Strip accidental leading "标题：..." / "正文：..." markers emitted by rewriter models.
    if (strippedHeadingLines.length === 0 && /^标题[：:]/.test(line)) {
      continue;
    }
    const withoutBodyPrefix = strippedHeadingLines.length === 0
      ? line.replace(/^正文[：:]\s*/, '').trim()
      : line;
    if (withoutBodyPrefix) strippedHeadingLines.push(withoutBodyPrefix);
  }
  const lines = strippedHeadingLines
    .map((line) => line.replace(LIST_LINE_RE, '').replace(/#[^\s#]+/g, '').trim())
    .map((line) => sanitizeWeChatPlainText(line))
    .map((line) => sanitizeBannedWeChatPhrases(line, extraBanned))
    .filter(Boolean);
  text = lines.join('\n').trim();
  return text;
}

function normalizeVoiceLineOutput(raw: string, extraBanned?: readonly string[]): string {
  const cleaned = String(raw ?? '')
    .replace(/^```[\w-]*\s*|\s*```$/g, '')
    .replace(/^["“「『]+|["”」』]+$/g, '')
    .replace(/\r?\n+/g, '，')
    .replace(/#[^\s#]+/g, '')
    .trim();
  const plain = sanitizeBannedWeChatPhrases(sanitizeWeChatPlainText(cleaned), extraBanned);
  return plain ? restoreSpokenPunctuation(plain) : '';
}

function validateRewrittenBody(params: {
  original: string;
  candidate: string;
  platform: CreatorPlatform;
  track?: CreatorTrack;
  title: string;
  tags: readonly string[];
  extraBanned?: readonly string[];
}): { accepted: boolean; reason?: string } {
  const { original, candidate, platform, track, title, tags, extraBanned } = params;
  if (!candidate) return { accepted: false, reason: 'empty_output' };
  if (candidate.includes('```') || URL_RE.test(candidate) || PATH_RE.test(candidate)) {
    return { accepted: false, reason: 'unsafe_token' };
  }
  if (SYS_EMOJI_TAG_RE.test(candidate)) return { accepted: false, reason: 'sys_emoji_tag' };

  const origLen = [...original.trim()].length;
  const candLen = [...candidate.trim()].length;
  const maxLen = platform === 'douyin' ? 118 : 340;
  const minLen = Math.max(10, Math.floor(origLen * 0.4));
  if (candLen < minLen || candLen > maxLen) {
    return { accepted: false, reason: `length_out_of_bounds:${candLen}` };
  }

  const lines = candidate.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 2 && new Set(lines).size < lines.length) {
    return { accepted: false, reason: 'duplicate_lines' };
  }
  if (/([^\s哈呵嘿呜嗯哦啊])\1{3,}/.test(candidate)) {
    return { accepted: false, reason: 'char_spam' };
  }

  const banned = mergeWeChatBannedPhrases(extraBanned);
  for (const phrase of banned) {
    if (phrase && !original.includes(phrase) && candidate.includes(phrase)) {
      return { accepted: false, reason: `banned_phrase:${phrase}` };
    }
  }

  if (platform === 'xiaohongshu') {
    if (hasXhsPersonGeLeak(candidate)) {
      return { accepted: false, reason: 'xhs_person_ge_leak' };
    }
    const origNums = new Set([...original.matchAll(ARABIC_NUM_TOKEN_RE)].map((m) => m[0]).filter(Boolean));
    for (const numTok of origNums) {
      if (!candidate.includes(numTok)) {
        return { accepted: false, reason: `xhs_numeric_drift:${numTok}` };
      }
    }
  }

  const probeTitle = title.trim() || '日常';
  const probeTags = tags.length ? tags : ['日常'];
  const origAudit = auditCreatorCopy({ platform, track, title: probeTitle, body: original, tags: probeTags });
  const candAudit = auditCreatorCopy({ platform, track, title: probeTitle, body: candidate, tags: probeTags });
  if (candAudit.errors.length > origAudit.errors.length) {
    return { accepted: false, reason: `copy_guard_regression:${candAudit.errors[0]}` };
  }
  return { accepted: true };
}

const XHS_ALLOWED_GE_WORDS = ['哥伦比亚', '哥斯达黎加', '哥本哈根', '哥们'] as const;

export function hasXhsPersonGeLeak(text: string): boolean {
  let cleaned = text;
  for (const w of XHS_ALLOWED_GE_WORDS) {
    cleaned = cleaned.split(w).join('');
  }
  return cleaned.includes('哥');
}

const ARABIC_NUM_TOKEN_RE = /\d+(?:\.\d+)?%?/g;
const ZH_NUM_YEAR_TOKEN_RE = /[〇零一二两三四五六七八九十百千万亿]{2,}(?:年|月|日|天|小时|分钟|秒|千米|公里|米|万|亿|倍|次)?|[〇零一二两三四五六七八九十百千万亿]+(?:年|千米|公里|小时|分钟|米|万|亿|倍)/g;

function extractFidelityNumericTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const m of text.matchAll(ARABIC_NUM_TOKEN_RE)) {
    if (m[0]) tokens.add(m[0]);
  }
  for (const m of text.matchAll(ZH_NUM_YEAR_TOKEN_RE)) {
    if (m[0]) tokens.add(m[0]);
  }
  return [...tokens];
}

function stripPunctAndSpaces(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, '');
}

function computeCharOverlapRecall(original: string, candidate: string): number {
  const origChars = [...stripPunctAndSpaces(original)];
  if (!origChars.length) return 1;
  const candCounts = new Map<string, number>();
  for (const ch of stripPunctAndSpaces(candidate)) {
    candCounts.set(ch, (candCounts.get(ch) ?? 0) + 1);
  }
  let matched = 0;
  for (const ch of origChars) {
    const left = candCounts.get(ch) ?? 0;
    if (left > 0) {
      matched += 1;
      candCounts.set(ch, left - 1);
    }
  }
  return matched / origChars.length;
}

export function validateRewrittenVoiceLine(
  original: string,
  candidate: string,
  opts: { storyMode?: boolean } = {},
): boolean {
  if (!candidate) return false;
  if (candidate.includes('```') || URL_RE.test(candidate) || PATH_RE.test(candidate) || SYS_EMOJI_TAG_RE.test(candidate)) {
    return false;
  }
  const origLen = [...original.trim()].length;
  const candLen = [...candidate.trim()].length;
  const maxVoiceLen = opts.storyMode ? 72 : 48;
  if (candLen < Math.max(4, Math.floor(origLen * 0.4)) || candLen > Math.min(maxVoiceLen, Math.ceil(origLen * 1.8) + 8)) {
    return false;
  }
  if (opts.storyMode) {
    // 1. Preserve all Arabic numerals and Chinese year/quantifier number tokens verbatim.
    const requiredTokens = extractFidelityNumericTokens(original);
    for (const token of requiredTokens) {
      if (!candidate.includes(token)) return false;
    }
    // 2. Reject fragmented comma-chopped glitches (e.g. "第一次，信使，等源头。").
    const origSegs = original.split(/[，,、；;：:。！？!?]+/).map((s) => s.trim()).filter(Boolean);
    const candSegs = candidate.split(/[，,、；;：:。！？!?]+/).map((s) => s.trim()).filter(Boolean);
    if (origSegs.length <= 2 && candSegs.length >= 3 && candSegs.some((seg) => [...seg].length <= 3)) {
      return false;
    }
    // 3. Reject semantic drift with overly low lexical retention on >=8-char story lines.
    if ([...stripPunctAndSpaces(original)].length >= 8 && computeCharOverlapRecall(original, candidate) < 0.45) {
      return false;
    }
  }
  return true;
}

async function callChatCompletion(params: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('creator_copy_rewrite_timeout')), params.timeoutMs);
  const onParentAbort = () => controller.abort(params.signal?.reason);
  if (params.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer);
      return null;
    }
    params.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    const endpoint = `${params.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (params.apiKey) headers.Authorization = `Bearer ${params.apiKey}`;
    const res = await params.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: params.model,
        temperature: 0.35,
        max_tokens: params.maxTokens,
        messages: [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPrompt },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json() as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('').trim();
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (params.signal) params.signal.removeEventListener('abort', onParentAbort);
  }
}

export async function rewriteCreatorCopy(params: CreatorCopyRewriteParams): Promise<CreatorCopyRewriteResult> {
  const startedAt = Date.now();
  const originalBody = String(params.body ?? '').trim();
  const originalLines = Array.isArray(params.voiceoverLines)
    ? params.voiceoverLines.map((l) => String(l ?? '').trim())
    : undefined;

  const hasLocal = Boolean(params.localStyleModel?.baseUrl?.trim());
  const hasSidecar = Boolean(params.sidecarEndpoint?.baseUrl?.trim() && params.sidecarEndpoint?.model?.trim());
  if (!hasLocal && !hasSidecar) {
    return {
      body: originalBody,
      ...(originalLines ? { voiceoverLines: originalLines } : {}),
      bodyRewritten: false,
      voiceoverRewritten: false,
      route: 'bypass',
      reason: 'no_style_endpoint',
    };
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const isXhs = params.platform === 'xiaohongshu';
  const timeoutMs = Math.max(1500, Math.min(isXhs ? 45_000 : 15_000, params.timeoutMs ?? (isXhs ? 25_000 : 6_000)));
  const title = String(params.title ?? '').trim();
  const tags = params.tags ?? [];

  const endpoints: Array<{
    route: 'local_style' | 'sidecar';
    baseUrl: string;
    model: string;
    apiKey?: string;
  }> = [];
  if (hasLocal && params.localStyleModel) {
    endpoints.push({
      route: 'local_style',
      baseUrl: params.localStyleModel.baseUrl,
      model: params.localStyleModel.model || (isXhs ? 'xhs-rewriter-v1-7b' : 'local-wechat-rewriter'),
    });
  }
  if (hasSidecar && params.sidecarEndpoint) {
    endpoints.push({
      route: 'sidecar',
      baseUrl: params.sidecarEndpoint.baseUrl,
      model: params.sidecarEndpoint.model,
      ...(params.sidecarEndpoint.apiKey ? { apiKey: params.sidecarEndpoint.apiKey } : {}),
    });
  }

  let finalBody = originalBody;
  let bodyRewritten = false;
  let usedRoute: 'local_style' | 'sidecar' | 'bypass' | 'fallback' = 'fallback';
  let lastReason = 'unchanged';

  if (originalBody && [...originalBody].length >= 12) {
    const platformLabel = params.platform === 'douyin' ? '抖音日常短动态' : '小红书手冲日常笔记';
    const userPrompt = `平台：${platformLabel}\n标题参考：${title || '无'}\n待改写正文：\n${originalBody}`;
    for (const ep of endpoints) {
      const raw = await callChatCompletion({
        baseUrl: ep.baseUrl,
        apiKey: ep.apiKey,
        model: ep.model,
        systemPrompt: params.platform === 'xiaohongshu' ? CREATOR_XHS_BODY_REWRITER_SYSTEM_PROMPT : CREATOR_BODY_REWRITER_SYSTEM_PROMPT,
        userPrompt,
        maxTokens: params.platform === 'douyin' ? 220 : 480,
        timeoutMs,
        signal: params.signal,
        fetchImpl,
      });
      if (!raw) {
        lastReason = `${ep.route}_unavailable`;
        continue;
      }
      const cleaned = normalizeBodyOutput(raw, params.extraBanned);
      const verdict = validateRewrittenBody({
        original: originalBody,
        candidate: cleaned,
        platform: params.platform,
        track: params.track,
        title,
        tags,
        extraBanned: params.extraBanned,
      });
      if (!verdict.accepted) {
        lastReason = `${ep.route}_rejected:${verdict.reason}`;
        continue;
      }
      if (cleaned !== originalBody) {
        finalBody = cleaned;
        bodyRewritten = true;
      }
      usedRoute = ep.route;
      lastReason = bodyRewritten ? 'rewritten' : 'already_natural';
      break;
    }
  }

  let finalLines = originalLines ? [...originalLines] : undefined;
  let voiceoverRewritten = false;
  if (finalLines && finalLines.some((l) => [...l].length >= 8)) {
    const voiceEndpoints = params.storyMode
      ? [...endpoints.filter((e) => e.route === 'sidecar'), ...endpoints.filter((e) => e.route !== 'sidecar')]
      : endpoints;
    const fullScriptContext = params.storyMode
      ? finalLines.map((l, idx) => `${idx + 1}. ${l}`).join('\n')
      : '';
    for (let i = 0; i < finalLines.length; i += 1) {
      const origLine = finalLines[i]!;
      if ([...origLine].length < 8) continue;
      const lineUserPrompt = params.storyMode
        ? `全片上下文：\n${fullScriptContext}\n\n仅润色第 ${i + 1} 句（保持与上下文衔接，只输出改写后的这一句）：\n${origLine}`
        : origLine;
      for (const ep of voiceEndpoints) {
        const raw = await callChatCompletion({
          baseUrl: ep.baseUrl,
          apiKey: ep.apiKey,
          model: ep.model,
          systemPrompt: params.storyMode ? CREATOR_STORY_VOICEOVER_REWRITER_SYSTEM_PROMPT : CREATOR_VOICEOVER_REWRITER_SYSTEM_PROMPT,
          userPrompt: lineUserPrompt,
          maxTokens: params.storyMode ? 140 : 100,
          timeoutMs: Math.min(timeoutMs, 4500),
          signal: params.signal,
          fetchImpl,
        });
        if (!raw) continue;
        const cleaned = normalizeVoiceLineOutput(raw, params.extraBanned);
        if (!validateRewrittenVoiceLine(origLine, cleaned, { storyMode: params.storyMode })) continue;
        if (cleaned !== origLine) {
          finalLines[i] = cleaned;
          voiceoverRewritten = true;
        }
        if (usedRoute === 'fallback') usedRoute = ep.route;
        break;
      }
    }
  }

  return {
    body: finalBody,
    ...(finalLines ? { voiceoverLines: finalLines } : {}),
    bodyRewritten,
    voiceoverRewritten,
    route: bodyRewritten || voiceoverRewritten ? usedRoute : (usedRoute === 'fallback' ? 'fallback' : usedRoute),
    reason: lastReason,
    latencyMs: Date.now() - startedAt,
  };
}
