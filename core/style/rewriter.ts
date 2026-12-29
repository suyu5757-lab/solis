/**
 * Two-Stage WeChat Style-Rewriter Router (Stage 2 post-processor):
 * - Stage 1 (cloud primary model + dynamic real-group exemplars) decides WHAT to say
 *   with full context reasoning, tool/image understanding, and serious-topic empathy.
 * - Stage 2 (this module) decides WHETHER to route the draft to a local MLX LoRA
 *   Style-Rewriter and strictly validates the rewritten expression before delivery:
 *   - Deterministic bypass for serious/sensitive turns, long/technical/structured replies,
 *     pure stickers, JSON/open-loop payloads, or already ultra-short replies.
 *   - Post-rewrite safety guard rejecting topic drift, repetition spam, `[大哭]` system
 *     emoji tags, dropped numbers/key tokens, banned-phrase injection, or polarity flips.
 *   - Any bypass, timeout, offline error, or guard rejection falls back cleanly to Stage 1.
 */
import type { WeChatIntentMode } from '../worlds/wechat/context-window.ts';
import {
  isWeChatSilentStageDirection,
  mergeWeChatBannedPhrases,
  sanitizeWeChatPlainText,
} from '../worlds/wechat/style.ts';
import { appendStyleRewriteAudit, type StyleRewriteAuditChannel } from './audit.ts';

export const WECHAT_STYLE_REWRITER_SYSTEM_PROMPT =
  '你是微信群聊风格改写路由。只改写表达方式，严禁改变原意、立场、核心事实或编造新话题。\n'
  + '把草稿改成熟人微信随口打字的大白话：每条 3–15 字，句尾不加句号“。”，有两三层意思就用换行拆成 2–3 条短气泡；'
  + '保留原稿的冷淡、嫌弃、不耐烦或犀利吐槽语气，严禁把负向或平淡原稿磨平改软成礼貌/甜腻/正能量腔；'
  + '去掉客服腔、端着的礼貌套话和小红书文案词；严禁 Markdown 和 [大哭] 类系统表情词；如果草稿已经够自然简短，直接原样输出。';

export type StyleRewriteMode = 'off' | 'selective' | 'always';

export type WeChatStyleRouteDecision =
  | { action: 'rewrite'; cleanDraft: string; stickerTag: string }
  | { action: 'bypass'; reason: string };

export interface WeChatStyleRewriteValidation {
  accepted: boolean;
  reason?: string;
  cleanedText?: string;
}

export interface WeChatStyleRewriteResult {
  text: string;
  rewritten: boolean;
  route: 'rewritten' | 'bypass' | 'fallback';
  reason?: string;
  latencyMs?: number;
  timeoutMs?: number;
  draftChars?: number;
}

export interface WeChatStyleRewriteAuditOptions {
  enabled: boolean;
  channel: StyleRewriteAuditChannel;
  turnId?: string;
  chunkIdx?: number;
}

export interface WeChatStyleRewriteParams {
  draftText: string;
  baseUrl: string;
  model?: string;
  mode?: StyleRewriteMode;
  lengthMode?: 'short' | 'clear';
  preservePunctuation?: boolean;
  intentMode?: WeChatIntentMode | string;
  purpose?: string;
  lastUserText?: string;
  extraBanned?: readonly string[];
  timeoutMs?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  audit?: WeChatStyleRewriteAuditOptions;
}

const STICKER_TAG_RE = /\[STICKER:[^\]\r\n]*\]/g;
const WECHAT_SYS_EMOJI_TAG_RE = /\[[^\s\[\]]{1,12}\]/;
const URL_RE = /https?:\/\/\S+|www\.\S+/i;
const PATH_RE = /(?:^|[\s(])(?:\/[A-Za-z0-9._-]+){2,}/;
const STRUCTURED_LIST_RE = /(?:^|\n)\s*(?:\d+[.、)]|[-•*])\s+/g;
const STIFF_SHORT_DRAFT_RE = /[。！!～~…—]|(?:辛苦|建议|推荐|不妨|其实还好|比较清爽|稍微有点|放心了|整体口碑|太好了|收到啦|好的，|不好意思哦|祝你|加油哦|请注意|记得哦)/;
const SELECTIVE_STIFF_RE = /(?:辛苦|建议|推荐|不妨|其实还好|比较清爽|稍微有点|放心了|整体口碑|太好了|收到啦|好的，|不好意思哦|祝你|加油哦|请注意|记得哦)/;

function isAlreadyCleanShortDraft(text: string, extraBanned?: readonly string[]): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 3) return false;
  const compactLen = lines.reduce((sum, l) => sum + l.length, 0);
  if (lines.length === 1 && compactLen > 14) return false;
  if (lines.length > 1 && (compactLen > 45 || lines.some((l) => l.length > 18))) return false;
  if (STIFF_SHORT_DRAFT_RE.test(text)) return false;
  const banned = mergeWeChatBannedPhrases(extraBanned);
  for (const phrase of banned) {
    if (text.includes(phrase)) return false;
  }
  return true;
}

function extractStickerSuffix(text: string): { cleanDraft: string; stickerTag: string } {
  const matches = text.match(STICKER_TAG_RE) ?? [];
  const stickerTag = matches[0] ?? '';
  const cleanDraft = text.replace(STICKER_TAG_RE, '').trim();
  return { cleanDraft, stickerTag };
}

function isJsonPayload(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

/**
 * Deterministic Stage-2 routing gate: decides whether a Stage-1 draft should be
 * sent to the local Style-Rewriter LoRA or passed through unchanged.
 */
export function decideWeChatStyleRewriteRoute(opts: {
  draftText: string;
  mode?: StyleRewriteMode;
  lengthMode?: 'short' | 'clear';
  intentMode?: WeChatIntentMode | string;
  purpose?: string;
  extraBanned?: readonly string[];
}): WeChatStyleRouteDecision {
  if (opts.mode === 'off') return { action: 'bypass', reason: 'mode_off' };
  const raw = String(opts.draftText ?? '').trim();
  if (!raw) return { action: 'bypass', reason: 'empty' };
  if (opts.purpose === 'learn_sticker') return { action: 'bypass', reason: 'non_chat_purpose' };
  if (opts.intentMode === 'serious') return { action: 'bypass', reason: 'serious_intent' };
  if (opts.lengthMode === 'clear') return { action: 'bypass', reason: 'clear_length_mode' };
  if (isJsonPayload(raw)) return { action: 'bypass', reason: 'structured_json' };

  const { cleanDraft, stickerTag } = extractStickerSuffix(raw);
  if (!cleanDraft) return { action: 'bypass', reason: 'pure_sticker' };
  if (isWeChatSilentStageDirection(cleanDraft)) return { action: 'bypass', reason: 'silent_direction' };

  const normalized = sanitizeWeChatPlainText(cleanDraft);
  if (normalized.length <= 4) return { action: 'bypass', reason: 'already_short' };
  if (normalized.length > 110) return { action: 'bypass', reason: 'too_long' };
  if (normalized.includes('```') || URL_RE.test(normalized) || PATH_RE.test(normalized)) {
    return { action: 'bypass', reason: 'technical_content' };
  }
  const listMatches = normalized.match(STRUCTURED_LIST_RE);
  if (listMatches && listMatches.length >= 2) {
    return { action: 'bypass', reason: 'structured_list' };
  }
  if (opts.mode === 'selective') {
    const banned = mergeWeChatBannedPhrases(opts.extraBanned);
    const hasBanned = banned.some((phrase) => normalized.includes(phrase));
    if (!hasBanned && !SELECTIVE_STIFF_RE.test(normalized)) {
      return { action: 'bypass', reason: 'selective_clean' };
    }
  } else if (isAlreadyCleanShortDraft(normalized, opts.extraBanned)) {
    return { action: 'bypass', reason: 'already_clean_short' };
  }

  return { action: 'rewrite', cleanDraft: normalized, stickerTag };
}

function extractCriticalNumbers(text: string): string[] {
  const nums = text.match(/\d+(?:\.\d+)?%?/g) ?? [];
  // Keep multi-digit numbers, decimals, percentages, or time/price numbers
  return [...new Set(nums.filter((n) => n.length >= 2 || n.includes('%') || n.includes('.')))];
}

function hasExcessiveRepetition(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return true;
  if (lines.length > 4) return true;
  // Duplicate identical lines (e.g., "好\n好\n好")
  const uniqueLines = new Set(lines);
  if (lines.length >= 2 && uniqueLines.size < lines.length) return true;
  // Repeated single CJK char 4+ times except laughter (哈哈/呵呵)
  if (/([^\s哈呵嘿呜嗯哦啊])\1{3,}/.test(text)) return true;
  return false;
}

const STRONG_NEG_START_RE = /^(?:不行|不能|别|不要|来不及|不好|没门|千万别|算了别|少来|滚|闭嘴)/;
const STRONG_POS_START_RE = /^(?:可以|完全可以|来得及|行啊|没问题|当然可以|好呀|好哒|太好了)/;
const SHARP_NEGATIVE_TONE_RE = /(?:干嘛|有病吧|烦不烦|无语|离谱|少来这套|懒得理你|你是变态吗|滚一边去|别闹了|手拿开|别碰我|好烦|真烦|闭嘴|瞎扯|糊弄|嫌弃|别烦我|没完没了)/;
const FLAT_NEUTRAL_TONE_RE = /^(?:哦|行吧|一般|随便|看着办|懒得管|拉倒|也就那样|无所谓|再说吧)(?:[，,。!！\s]|$)/;
const TONE_SOFTENING_INJECTION_RE = /(?:没关系|不好意思|辛苦了|加油|抱抱|乖啦|好哒|好的呀|没事哒|别生气嘛|亲亲|么么|开心一点|别难过|慢慢来|理解你|谢谢你|太棒了|真不错|哈哈好呀|嘿嘿|人家|讨厌啦|小傻瓜)/;
const POLITE_AFFIRMATIVE_START_RE = /^(?:好的|好呀|好哒|嗯嗯|明白|收到|没关系|没事)/;
const HALLUCINATED_STATE_TERMS = [
  '吃剩', '剩菜', '剩饭', '馊了', '过期', '发霉', '拉肚子', '发烧', '分手', '辞职', '退货', '赔钱',
  '告白', '表白', '求婚', '离婚', '结婚',
] as const;
const CJK_FILLER_CHARS = new Set([
  '的', '了', '啊', '吧', '呀', '呢', '吗', '嘛', '就', '也', '还', '那', '这', '我', '你', '他', '她', '咱', '们', '个', '是', '在', '有', '不', '一', '点', '哈', '呵', '嗯', '哦',
]);

function extractContentCjkSet(text: string): Set<string> {
  const chars = text.match(/[\u4e00-\u9fff]/g) ?? [];
  const out = new Set<string>();
  for (const ch of chars) {
    if (!CJK_FILLER_CHARS.has(ch)) out.add(ch);
  }
  return out;
}

const REPEATED_SUBJECT_STUTTER_RE = /(^|[，,。！？!?\n])\s*([我你他她])[^，,。！？!?\n]{1,12}[，,\n]\s*\2(?![们自])/;
const EMOTION_NEG_STATE_RE = /(?:气没消|没消气|不哄|不想理|懒得理)/;
const EMOTION_POS_STATE_RE = /(?:没气了|消气了|原谅你了|不生气了|和好了)/;

function hasDirectPolarityFlip(original: string, rewritten: string): boolean {
  const orig = original.trim();
  const rew = rewritten.trim();
  if (STRONG_NEG_START_RE.test(orig) && STRONG_POS_START_RE.test(rew)) return true;
  if (STRONG_POS_START_RE.test(orig) && STRONG_NEG_START_RE.test(rew)) return true;
  if (EMOTION_NEG_STATE_RE.test(orig) && EMOTION_POS_STATE_RE.test(rew)) return true;
  if (EMOTION_POS_STATE_RE.test(orig) && EMOTION_NEG_STATE_RE.test(rew)) return true;
  return false;
}

/** Detects when Stage-2 softens a sharp negative or flat neutral Stage-1 draft into polite/sweet/positive fluff. */
export function hasToneSofteningDrift(original: string, rewritten: string): boolean {
  const orig = original.trim();
  const rew = rewritten.trim();
  if (!orig || !rew) return false;
  if (SHARP_NEGATIVE_TONE_RE.test(orig)) {
    const keptSharp = SHARP_NEGATIVE_TONE_RE.test(rew);
    if (!keptSharp && (TONE_SOFTENING_INJECTION_RE.test(rew) || POLITE_AFFIRMATIVE_START_RE.test(rew) || STRONG_POS_START_RE.test(rew))) {
      return true;
    }
  }
  if (FLAT_NEUTRAL_TONE_RE.test(orig)) {
    const keptFlat = FLAT_NEUTRAL_TONE_RE.test(rew);
    if (!keptFlat && (TONE_SOFTENING_INJECTION_RE.test(rew) || /[！!]{2,}|太好了|好开心|真棒/.test(rew))) {
      return true;
    }
  }
  return false;
}

/**
 * Post-rewrite safety guard: strictly validates the rewritten expression against
 * semantic preservation, repetition, emoji-tag hygiene, length bounds, and banned phrases.
 */
export function validateWeChatStyleRewrite(
  originalDraft: string,
  rewrittenRaw: string,
  extraBanned?: readonly string[],
  opts?: { preservePunctuation?: boolean },
): WeChatStyleRewriteValidation {
  const orig = sanitizeWeChatPlainText(originalDraft).trim();
  // Strip accidental quote/prefix wrappers or trailing periods on short bubbles
  let rew = sanitizeWeChatPlainText(rewrittenRaw)
    .replace(/^(?:改写[：:]|输出[：:]|回复[：:])\s*/i, '')
    .replace(STICKER_TAG_RE, '')
    .trim();

  if (!rew) return { accepted: false, reason: 'empty_rewrite' };
  if (isWeChatSilentStageDirection(rew)) return { accepted: false, reason: 'silent_stage_direction' };
  if (WECHAT_SYS_EMOJI_TAG_RE.test(rew)) return { accepted: false, reason: 'wechat_emoji_tag_leak' };
  if (/[《》]|【待改写草稿】|【对方刚说】/.test(rew)) return { accepted: false, reason: 'prompt_leak' };

  // Strip trailing Chinese periods on short WeChat bubbles unless caller preserves spoken punctuation
  const lines = rew
    .split('\n')
    .map((line) => (opts?.preservePunctuation ? line.trim() : line.trim().replace(/。+$/g, '').trim()))
    .filter(Boolean);
  rew = lines.join('\n').trim();

  if (!rew) return { accepted: false, reason: 'empty_after_trim' };
  if (hasExcessiveRepetition(rew)) return { accepted: false, reason: 'repetition_or_too_many_bubbles' };

  const maxLen = Math.max(Math.ceil(orig.length * 1.65), orig.length + 18);
  const minRatio = orig.length >= 30 ? 0.48 : orig.length >= 10 ? 0.3 : 0.25;
  const minLen = Math.max(2, Math.floor(orig.length * minRatio));
  if (rew.length > maxLen) return { accepted: false, reason: 'length_explosion' };
  if (rew.length < minLen) return { accepted: false, reason: 'severe_truncation' };

  // Preserve question intent when the original draft ends with a question mark
  if (/[?？]\s*$/.test(orig) && !/[?？]/.test(rew)) {
    return { accepted: false, reason: 'dropped_question_mark' };
  }

  // Reject newly introduced adjacent repeated-subject stutters (e.g. "我额度没了，我窗口被关了")
  if (REPEATED_SUBJECT_STUTTER_RE.test(rew) && !REPEATED_SUBJECT_STUTTER_RE.test(orig)) {
    return { accepted: false, reason: 'repeated_subject_stutter' };
  }

  // Preserve critical numbers/amounts/times from Stage 1
  for (const num of extractCriticalNumbers(orig)) {
    if (!rew.includes(num)) {
      return { accepted: false, reason: `dropped_number:${num}` };
    }
  }

  // Reject fabricated state-changing facts not present in the Stage-1 draft
  for (const term of HALLUCINATED_STATE_TERMS) {
    if (rew.includes(term) && !orig.includes(term)) {
      return { accepted: false, reason: `hallucinated_fact:${term}` };
    }
  }

  // Reject total topic drift on substantial drafts when virtually no substantive CJK chars survive
  const origCjk = extractContentCjkSet(orig);
  const rewCjk = extractContentCjkSet(rew);
  if (origCjk.size >= 8 && rewCjk.size >= 4) {
    let shared = 0;
    for (const ch of rewCjk) {
      if (origCjk.has(ch)) shared += 1;
    }
    const overlap = shared / Math.min(origCjk.size, rewCjk.size);
    if (overlap < 0.15) {
      return { accepted: false, reason: 'topic_drift' };
    }
  }

  // Reject any rewrite that contains banned AI/copywriting phrases (even if Stage-1 draft had them)
  const banned = mergeWeChatBannedPhrases(extraBanned);
  for (const phrase of banned) {
    if (rew.includes(phrase)) {
      return { accepted: false, reason: `banned_phrase:${phrase}` };
    }
  }

  if (hasDirectPolarityFlip(orig, rew)) {
    return { accepted: false, reason: 'polarity_flip' };
  }
  if (hasToneSofteningDrift(orig, rew)) {
    return { accepted: false, reason: 'tone_softening_drift' };
  }

  return { accepted: true, cleanedText: rew };
}

const BANNED_PHRASE_FALLBACK_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  ['确实有点东西', '确实挺厉害'],
  ['有点东西', '挺厉害'],
  ['稳当不踩雷', '挺靠谱'],
  ['不踩雷', '不会错'],
  ['闭眼冲', '直接买就行'],
  ['质感拉满', '看着挺好'],
  ['直接拿捏', '搞定了'],
  ['报复性摆烂', '彻底摆烂'],
  ['直接起飞', '太顺了'],
  ['把场子找回来', '扳回来'],
  ['可以躺了', '可以歇着了'],
  ['盒子饭', '盒饭'],
  ['缓劲儿', '缓口气'],
  ['行了行了', '行吧'],
  ['要我说', '我觉得'],
];

/**
 * Deterministic safety net for Stage-1 drafts that contain banned AI/copywriting phrases
 * when the local Style-Rewriter is bypassed, offline, or falls back.
 */
export function sanitizeBannedWeChatPhrases(text: string, extraBanned?: readonly string[]): string {
  let out = text;
  const banned = new Set(mergeWeChatBannedPhrases(extraBanned));
  for (const [bad, good] of BANNED_PHRASE_FALLBACK_REPLACEMENTS) {
    if (banned.has(bad) || [...banned].some((p) => bad.includes(p))) {
      if (out.includes(bad)) out = out.split(bad).join(good);
    }
  }
  return out;
}

export const DEFAULT_STYLE_REWRITER_TIMEOUT_MS = 6_000;

const lastWarmupAtByUrl = new Map<string, number>();

/**
 * Lightweight keep-alive warmup for the local MLX LoRA style-rewriter router:
 * probes `/models` first, then executes a 1-token `/chat/completions` call (unless `probeOnly: true`)
 * so cold KV-cache/Metal kernels stay resident without causing tail-latency timeouts.
 */
export async function warmupWeChatStyleRewriter(opts: {
  baseUrl: string;
  model?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  probeOnly?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; skipped?: boolean; warmed?: boolean; latencyMs?: number }> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  if (!base) return { ok: false, skipped: true, warmed: false };
  const minIntervalMs = typeof opts.minIntervalMs === 'number' ? Math.max(0, opts.minIntervalMs) : 5 * 60_000;
  const now = Date.now();
  const prev = lastWarmupAtByUrl.get(base) ?? 0;
  if (now - prev < minIntervalMs) return { ok: true, skipped: true, warmed: false };
  lastWarmupAtByUrl.set(base, now);
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 4_000);
  const probeCtrl = new AbortController();
  const probeTimer = setTimeout(() => probeCtrl.abort(), timeoutMs);
  const startedAt = Date.now();
  let modelsOk = false;
  try {
    const res = await fetchFn(`${base}/models`, { method: 'GET', signal: probeCtrl.signal });
    modelsOk = res.ok;
  } catch {
    return { ok: false, warmed: false, latencyMs: Date.now() - startedAt };
  } finally {
    clearTimeout(probeTimer);
  }
  if (!modelsOk) return { ok: false, warmed: false, latencyMs: Date.now() - startedAt };
  if (opts.probeOnly) return { ok: true, warmed: false, latencyMs: Date.now() - startedAt };
  const warmCtrl = new AbortController();
  const warmTimer = setTimeout(() => warmCtrl.abort(), Math.max(timeoutMs, 6_000));
  try {
    const warmRes = await fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: warmCtrl.signal,
      body: JSON.stringify({
        model: opts.model || 'local-wechat-rewriter',
        max_tokens: 1,
        temperature: 0,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    return { ok: warmRes.ok, warmed: warmRes.ok, latencyMs: Date.now() - startedAt };
  } catch {
    return { ok: false, warmed: false, latencyMs: Date.now() - startedAt };
  } finally {
    clearTimeout(warmTimer);
  }
}

/**
 * Executes Stage-2 Style-Rewriter routing against a localhost OpenAI-compatible MLX LoRA server.
 * Always falls back cleanly to `draftText` (with banned-phrase cleanup) on bypass, timeout, server offline, or guard rejection.
 */
export async function rewriteWeChatStyleWithLocalRouter(
  params: WeChatStyleRewriteParams,
): Promise<WeChatStyleRewriteResult> {
  const model = params.model || 'local-wechat-rewriter';
  const emitAudit = (result: WeChatStyleRewriteResult): WeChatStyleRewriteResult => {
    if (params.audit?.enabled) {
      appendStyleRewriteAudit(
        {
          channel: params.audit.channel,
          turnId: params.audit.turnId,
          chunkIdx: params.audit.chunkIdx,
          route: result.route,
          model,
          latencyMs: result.latencyMs,
          fallbackReason: result.route === 'rewritten' ? undefined : result.reason,
          raw: params.draftText,
          rewritten: result.text,
        },
        true,
      );
    }
    return result;
  };

  const fallbackText = sanitizeBannedWeChatPhrases(params.draftText, params.extraBanned);
  if (params.mode === 'off') {
    return emitAudit({
      text: fallbackText,
      rewritten: fallbackText !== params.draftText,
      route: fallbackText !== params.draftText ? 'rewritten' : 'bypass',
      reason: 'mode_off',
    });
  }
  const decision = decideWeChatStyleRewriteRoute({
    draftText: params.draftText,
    mode: params.mode,
    lengthMode: params.lengthMode,
    intentMode: params.intentMode,
    purpose: params.purpose,
    extraBanned: params.extraBanned,
  });
  if (decision.action === 'bypass') {
    return emitAudit({
      text: fallbackText,
      rewritten: fallbackText !== params.draftText,
      route: fallbackText !== params.draftText ? 'rewritten' : 'bypass',
      reason: decision.reason,
    });
  }

  const base = params.baseUrl.replace(/\/+$/, '');
  const timeoutMs = Math.max(500, Math.min(15_000, params.timeoutMs ?? DEFAULT_STYLE_REWRITER_TIMEOUT_MS));
  const fetchFn = params.fetchImpl ?? fetch;

  const bannedHits = mergeWeChatBannedPhrases(params.extraBanned).filter((p) => decision.cleanDraft.includes(p));
  const ctxLine = (params.lastUserText ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const bannedLine = bannedHits.length > 0 ? `\n【必须改掉的禁用词】${bannedHits.join('、')}` : '';
  const userContent = ctxLine
    ? `【对方刚说】${ctxLine}\n【待改写草稿】${decision.cleanDraft}${bannedLine}`
    : `【待改写草稿】${decision.cleanDraft}${bannedLine}`;

  if (params.signal?.aborted) {
    return emitAudit({
      text: fallbackText,
      rewritten: fallbackText !== params.draftText,
      route: 'fallback',
      reason: 'aborted',
      latencyMs: 0,
    });
  }

  const maxTokens = typeof params.maxTokens === 'number' && Number.isFinite(params.maxTokens)
    ? Math.max(16, Math.min(160, Math.round(params.maxTokens)))
    : 96;
  const startedAt = Date.now();
  const ctrl = new AbortController();
  let abortedByCaller = false;
  let timedOut = false;
  const onCallerAbort = (): void => {
    abortedByCaller = true;
    ctrl.abort();
  };
  if (params.signal) {
    if (params.signal.aborted) {
      abortedByCaller = true;
      ctrl.abort();
    } else {
      params.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        temperature: 0.35,
        top_p: 0.85,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: WECHAT_STYLE_REWRITER_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
    });
    if (!res.ok) {
      return emitAudit({
        text: fallbackText,
        rewritten: fallbackText !== params.draftText,
        route: 'fallback',
        reason: `http_${res.status}`,
        latencyMs: Date.now() - startedAt,
        timeoutMs,
        draftChars: params.draftText.length,
      });
    }
    const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
    const rewrittenRaw = String(json.choices?.[0]?.message?.content ?? '').trim();
    const guard = validateWeChatStyleRewrite(decision.cleanDraft, rewrittenRaw, params.extraBanned, { preservePunctuation: params.preservePunctuation });
    if (!guard.accepted || !guard.cleanedText) {
      return emitAudit({
        text: fallbackText,
        rewritten: fallbackText !== params.draftText,
        route: 'fallback',
        reason: `guard_${guard.reason ?? 'rejected'}`,
        latencyMs: Date.now() - startedAt,
        timeoutMs,
        draftChars: params.draftText.length,
      });
    }
    const finalText = decision.stickerTag
      ? `${guard.cleanedText}${decision.stickerTag}`
      : guard.cleanedText;
    return emitAudit({
      text: finalText,
      rewritten: true,
      route: 'rewritten',
      latencyMs: Date.now() - startedAt,
      timeoutMs,
      draftChars: params.draftText.length,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return emitAudit({
      text: fallbackText,
      rewritten: fallbackText !== params.draftText,
      route: 'fallback',
      reason: abortedByCaller
        ? 'aborted'
        : (timedOut || msg.toLowerCase().includes('abort'))
          ? 'timeout'
          : `error:${msg.slice(0, 80)}`,
      latencyMs: Date.now() - startedAt,
      timeoutMs,
      draftChars: params.draftText.length,
    });
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onCallerAbort);
  }
}
