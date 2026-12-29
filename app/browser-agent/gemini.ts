/// <reference lib="dom" />

import { currentElementLabel } from './targets.ts';

const visible = (element: HTMLElement): boolean =>
  !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);

export interface GeminiUserTurnBaseline {
  count: number;
  last: HTMLElement | null;
}

export type GeminiImageTaskStatus = 'prompt_submitted' | 'generating' | 'image_available' | 'waiting_quota' | 'unknown' | 'failed';

export interface GeminiQuotaEvidence {
  limited: boolean;
  reason?: string;
  resetHint?: string;
}

export interface GeminiProDemotedEvidence {
  demoted: boolean;
  reason?: string;
  detectedModel?: string;
}

const GEMINI_QUOTA_RE = /reached your (?:image )?limit|usage limit|image generation limit|quota exceeded|已达到.{0,12}(?:限额|上限)|配额已满|达到.{0,10}上限|重置时间/u;
const GEMINI_RESET_TIME_RE = /(?:重置时间|resets?\s+(?:at|in)|try again\s+(?:at|after))\s*[:：]?\s*([0-9]{1,2}:[0-9]{2}(?:\s*(?:am|pm))?|\d+\s*(?:分钟|小时|minutes?|hours?))/iu;
const GEMINI_PRO_DEMOTED_RE = /due to high demand|experiencing high demand|high demand right now|temporarily (?:switched|using another model|unavailable)|switched to (?:another|a different) model|won'?t count toward your|需求(?:量)?(?:很|较)高|现在需求很高|当前需求(?:很|较)高|使用人数较多|换了个别的模型|不计入你的额度|暂时切换|临时切换|已为您切换|改用其他模型|切换至.{0,16}(?:模型|hydrogen)/iu;
const GEMINI_WEAK_MODEL_RE = /\bhydrogen\b/i;

/** Detects Gemini Pro high-demand demotion banners or fallback to weak model (e.g. Hydrogen). */
export function geminiProDemotedEvidence(
  doc: Document,
  url: string,
  responses?: HTMLElement[],
): GeminiProDemotedEvidence {
  if (!isGeminiPage(url)) return { demoted: false };
  const noticeSelectors = [
    '[role="alert"]',
    '[role="status"]',
    '.banner',
    '.toast',
    '.mat-mdc-snack-bar-container',
    '[data-test-id*="banner"]',
    '[data-test-id*="notice"]',
    '[data-test-id*="demot"]',
    '[data-test-id*="fallback"]',
  ].join(', ');
  const noticeEls = Array.from(doc.querySelectorAll<HTMLElement>(noticeSelectors)).filter(visible);
  const respEls = responses ? responses.filter(visible) : geminiModelTurns(doc).slice(-2).filter(visible);
  const scanEls = [...noticeEls, ...respEls];
  for (let i = scanEls.length - 1; i >= 0; i--) {
    const el = scanEls[i]!;
    if (el.closest('user-query, [data-test-id="user-query"], .user-query-container')) continue;
    const raw = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 800) continue;
    if (GEMINI_PRO_DEMOTED_RE.test(raw)) {
      const weakMatch = GEMINI_WEAK_MODEL_RE.exec(raw);
      return {
        demoted: true,
        reason: `pro_demoted_high_demand: ${raw.slice(0, 180)}`,
        ...(weakMatch ? { detectedModel: weakMatch[0] } : {}),
      };
    }
  }
  const modelChromeSelectors = [
    'bard-mode-switcher',
    'button[aria-label*="模式选择器"]',
    'button[aria-label*="Mode selector" i]',
    '[data-test-id*="mode"]',
    '[data-test-id*="model-badge"]',
    '[data-test-id*="model-name"]',
    '.model-badge',
    '.response-footer',
    '[class*="model-name"]',
    '[class*="model-label"]',
  ].join(', ');
  const chromeEls = Array.from(doc.querySelectorAll<HTMLElement>(modelChromeSelectors)).filter(visible);
  for (let i = chromeEls.length - 1; i >= 0; i--) {
    const el = chromeEls[i]!;
    if (el.closest('user-query, [data-test-id="user-query"], .user-query-container')) continue;
    const raw = [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 240) continue;
    const weakMatch = GEMINI_WEAK_MODEL_RE.exec(raw);
    if (weakMatch) {
      return {
        demoted: true,
        detectedModel: weakMatch[0],
        reason: `pro_demoted_high_demand (weak model ${weakMatch[0]}): ${raw.slice(0, 140)}`,
      };
    }
  }
  return { demoted: false };
}

/** Detects visible Gemini image/Pro quota limit banners or response notices on gemini.google.com. */
export function geminiQuotaBanner(doc: Document, url: string): GeminiQuotaEvidence {
  if (!isGeminiPage(url)) return { limited: false };
  const candidates = Array.from(doc.querySelectorAll<HTMLElement>(
    '[role="alert"], [role="status"], .banner, .toast, .mat-mdc-snack-bar-container, [data-test-id*="limit"], [data-test-id*="quota"], model-response, [data-test-id="model-response"]',
  )).filter(visible);
  let fallback: GeminiQuotaEvidence | null = null;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const raw = (candidates[i]!.innerText || candidates[i]!.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 600) continue;
    if (GEMINI_QUOTA_RE.test(raw.toLowerCase())) {
      const resetMatch = GEMINI_RESET_TIME_RE.exec(raw);
      if (resetMatch?.[1]) {
        return { limited: true, reason: raw.slice(0, 200), resetHint: resetMatch[1].trim() };
      }
      if (!fallback) fallback = { limited: true, reason: raw.slice(0, 200) };
    }
  }
  return fallback ?? { limited: false };
}

export interface GeminiImageTaskEvidence {
  status: GeminiImageTaskStatus;
  imageCount: number;
  imageSizes: Array<{ width: number; height: number }>;
  reason?: string;
}

export interface GeminiActiveAccountInfo {
  signedIn: boolean;
  email: string;
  authUserIndex: number;
  isPro: boolean;
  label: string;
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

/** Reads the currently active Google account email, `/u/{N}` slot index, and Pro badge on gemini.google.com. */
export function geminiActiveAccount(doc: Document, url: string): GeminiActiveAccountInfo {
  let authUserIndex = 0;
  try {
    const parsed = new URL(url);
    const slot = parsed.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    if (slot) authUserIndex = Math.max(0, Number.parseInt(slot[1]!, 10) || 0);
  } catch { /* ignore */ }
  if (!isGeminiPage(url)) {
    return { signedIn: false, email: '', authUserIndex, isPro: false, label: '' };
  }
  const accountSelectors = [
    'a[href*="SignOutOptions"]',
    'a[aria-label*="Google 账号"]',
    'a[aria-label*="Google 帳戶"]',
    'a[aria-label*="Google Account" i]',
    'button[aria-label*="Google 账号"]',
    'button[aria-label*="Google Account" i]',
    '[aria-label*="@"]',
  ].join(', ');
  let email = '';
  let label = '';
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(accountSelectors))) {
    const text = [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const match = text.match(EMAIL_RE);
    if (match) {
      email = match[0].toLowerCase();
      label = text.slice(0, 140);
      break;
    }
  }
  // Detect visible Pro / Advanced / Ultra badge in Gemini top chrome (avoid matching user prompt text).
  const chromeSelectors = [
    'header',
    'nav',
    '[role="banner"]',
    'top-bar-actions',
    'bard-mode-switcher',
    '.gb_d',
    '.bard-logo',
    '.gds-label-m',
    '.pill-label',
    '[data-test-id*="pill"]',
    '[data-test-id*="badge"]',
    '[data-test-id*="plan"]',
    '[data-test-id*="mode"]',
    '[data-test-id*="logo"]',
    '[data-test-id*="upgrade"]',
    '[data-test-id*="upsell"]',
    'a[href*="one.google.com"]',
    'button[aria-label*="Pro" i]',
    'button[aria-label*="Ultra" i]',
    'button[aria-label*="Advanced" i]',
    'button[aria-label*="升级"]',
    'button[aria-label*="Upgrade" i]',
    'a[href*="/students"]',
    'button[aria-label*="模式选择器"]',
    'button[aria-label*="Mode selector" i]',
    'button[aria-label*="Neon" i]',
    'button[aria-label*="Carbon" i]',
    '[role="menuitem"][aria-label*="思考等级"]',
  ].join(', ');
  const chromeEls = Array.from(doc.querySelectorAll<HTMLElement>(chromeSelectors)).filter(visible);
  const chromeText = chromeEls
    .map((el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent].filter(Boolean).join(' '))
    .join(' ')
    .replace(/\s+/g, ' ');
  const hasUpgradeCta = /升级到\s*(?:google\s*ai\s*)?(?:pro|advanced|ultra)|升级\s*(?:pro|advanced)|试用\s*gemini\s*advanced|upgrade\s+to\s+(?:google\s*ai\s*)?(?:pro|advanced|ultra)|try\s+gemini\s+advanced/i.test(chromeText);
  const hasProBadge = /\b(?:gemini\s+advanced|google\s+ai\s+pro|gemini\s+pro|ai\s+ultra|pro|ultra|advanced)\b/i.test(chromeText);
  const hasProTierSignal = hasProBadge
    || /\b(?:neon|carbon)\b/i.test(chromeText)
    || /思考等级|学生/u.test(chromeText);
  const isPro = Boolean(email) && !hasUpgradeCta && hasProTierSignal;
  return {
    signedIn: Boolean(email),
    email,
    authUserIndex,
    isPro,
    label,
  };
}

export function isGeminiPage(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && host === 'gemini.google.com';
  } catch { return false; }
}

/** The visible prompt composer on gemini.google.com (Quill rich-textarea or contenteditable textbox). */
export function geminiComposer(doc: Document, url: string): HTMLElement | null {
  if (!isGeminiPage(url)) return null;
  const preferred = Array.from(doc.querySelectorAll<HTMLElement>(
    'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea',
  )).filter((element) => {
    if (!visible(element) || (element as HTMLTextAreaElement).disabled || element.getAttribute('aria-disabled') === 'true') return false;
    const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : '';
    const label = [
      element.getAttribute('aria-label'),
      element.getAttribute('placeholder'),
      element.getAttribute('data-placeholder'),
    ].filter(Boolean).join(' ').toLowerCase();
    return type !== 'search' && !/^(?:search|搜索|查找)/.test(label);
  });
  return preferred.length >= 1 ? preferred[preferred.length - 1]! : null;
}

export const geminiUserTurns = (doc: Document): HTMLElement[] => {
  const queries = Array.from(doc.querySelectorAll<HTMLElement>('user-query, [data-test-id="user-query"], .user-query-container'));
  return queries.filter((el) => visible(el) && !queries.some((other) => other !== el && other.contains(el)));
};

export const geminiModelTurns = (doc: Document): HTMLElement[] => {
  const responses = Array.from(doc.querySelectorAll<HTMLElement>('model-response, [data-test-id="model-response"], .response-container'));
  return responses.filter((el) => visible(el) && !responses.some((other) => other !== el && other.contains(el)));
};

export function geminiUserTurnBaseline(doc: Document, url: string): GeminiUserTurnBaseline | null {
  if (!isGeminiPage(url)) return null;
  const turns = geminiUserTurns(doc);
  return { count: turns.length, last: turns.at(-1) ?? null };
}

export function geminiSubmittedUserTurn(
  doc: Document,
  url: string,
  prompt: string,
  baseline: GeminiUserTurnBaseline,
): { submitted: false } | { submitted: true; turn: HTMLElement; index: number; marker: string } {
  if (!isGeminiPage(url)) return { submitted: false };
  const turns = geminiUserTurns(doc);
  const turn = turns.at(-1);
  if (!turn || turns.length <= baseline.count || turn === baseline.last) return { submitted: false };
  const text = (turn.innerText || turn.textContent || '').replace(/\s+/g, ' ').trim();
  const expected = prompt.replace(/\s+/g, ' ').trim();
  if (!expected) return { submitted: false };
  // Gemini sometimes adds minor UI labels ("You said") around the user query; accept exact or substring match.
  const matched = text === expected || text.includes(expected) || (expected.length >= 16 && text.includes(expected.slice(0, 32)));
  if (!matched) return { submitted: false };
  return {
    submitted: true,
    turn,
    index: turns.length - 1,
    marker: turn.id || turn.getAttribute('data-message-id') || `gemini-user-${turns.length - 1}`,
  };
}

const isGeneratedImg = (image: HTMLImageElement): boolean => {
  if (!visible(image) || image.naturalWidth < 128 || image.naturalHeight < 128) return false;
  const src = image.currentSrc || image.src || '';
  if (!src || /avatar|profile|logo|icon|sparkle|googleusercontent\.com\/a\//i.test(`${image.alt} ${image.className} ${src}`)) return false;
  return true;
};

const collectDeep = <T extends Element>(root: Document | ShadowRoot | Element, match: (el: Element) => el is T): T[] => {
  const out: T[] = [];
  const walk = (node: Document | ShadowRoot | Element) => {
    for (const el of Array.from(node.querySelectorAll('*'))) {
      if (match(el)) out.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(root);
  return out;
};

const isGeminiDownloadButtonEl = (el: Element): el is HTMLElement => {
  if (el.nodeType !== 1 || typeof el.matches !== 'function' || !el.matches('button, a, [role="button"]')) return false;
  if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return false;
  const label = [
    el.getAttribute('aria-label'),
    el.getAttribute('title'),
    el.getAttribute('data-tooltip'),
    (el as HTMLElement).innerText,
    el.textContent,
  ].filter(Boolean).join(' ').replace(/[\s\u200b]+/g, ' ').trim().toLowerCase();
  if (!label || /发起新对话|新对话|new chat|settings|设置|帮助|help|copy|复制|share|分享/.test(label)) return false;
  return /(?:download|save)(?: full(?:-|\s)size)?(?: image)?|(?:下载|下載|保存|儲存)(?:完整尺寸(?:的)?|原图|原圖)?(?:图片|圖片|图像|圖像)?/i.test(label);
};

export function geminiImageTaskEvidence(doc: Document, url: string, turn: HTMLElement | null): GeminiImageTaskEvidence {
  if (!isGeminiPage(url) || !turn?.isConnected) return { status: 'unknown', imageCount: 0, imageSizes: [] };
  const DOCUMENT_POSITION_FOLLOWING = 4;
  const follows = (candidate: HTMLElement): boolean =>
    !!(turn.compareDocumentPosition(candidate) & DOCUMENT_POSITION_FOLLOWING);
  const nextUserTurn = geminiUserTurns(doc).find(follows) ?? null;
  const beforeNextUser = (candidate: HTMLElement): boolean =>
    !nextUserTurn || !!(candidate.compareDocumentPosition(nextUserTurn) & DOCUMENT_POSITION_FOLLOWING);

  const responses = geminiModelTurns(doc).filter((candidate) => follows(candidate) && beforeNextUser(candidate));
  if (nextUserTurn && !responses.length) return { status: 'unknown', imageCount: 0, imageSizes: [] };

  const images = responses
    .flatMap((resp) => collectDeep(resp, (el): el is HTMLImageElement => el.tagName === 'IMG'))
    .filter(isGeneratedImg);
  const downloadButtons = responses
    .flatMap((resp) => collectDeep(resp, isGeminiDownloadButtonEl))
    .filter(visible);
  if (images.length || downloadButtons.length) {
    return {
      status: 'image_available',
      imageCount: Math.max(images.length, downloadButtons.length),
      imageSizes: images.map((img) => ({ width: img.naturalWidth, height: img.naturalHeight })),
    };
  }

  const demoted = geminiProDemotedEvidence(doc, url, responses);
  if (demoted.demoted) {
    return {
      status: 'waiting_quota',
      imageCount: 0,
      imageSizes: [],
      reason: demoted.reason || 'pro_demoted_high_demand',
    };
  }

  const responseText = responses.map((r) => (r.innerText || r.textContent || '')).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const threadToolLimit = /工具调用次数已达上限|tool\s*call\s*limit|本次图片未能生成/u.test(responseText);
  if (threadToolLimit) {
    return {
      status: 'failed',
      imageCount: 0,
      imageSizes: [],
      reason: `thread_tool_call_limit (open a fresh Gemini chat for this slot): ${responseText.slice(0, 180)}`,
    };
  }
  if (GEMINI_QUOTA_RE.test(responseText)) {
    return { status: 'waiting_quota', imageCount: 0, imageSizes: [], reason: responseText.slice(0, 200) };
  }
  const pageQuota = geminiQuotaBanner(doc, url);
  if (pageQuota.limited) {
    return { status: 'waiting_quota', imageCount: 0, imageSizes: [], reason: pageQuota.reason };
  }
  const hardFail = /can(?:not|'t) (?:generate|create|help with that|fulfill)|unable to (?:generate|create|fulfill)|encountered an error|something went wrong|text-based ai|language model|我只是一个(?:文本|语言)\s*(?:ai|模型)|我只是(?:文本|语言)\s*(?:ai|模型)|作为(?:一个)?(?:文本|语言)\s*(?:ai|模型)|在这方面没法帮到你|无法为您提供这方面|理解不了这个问题|无法生成|不能生成|未能生成|暂时无法生成|生成.{0,12}失败|图片生成请求失败/iu.test(responseText);
  if (hardFail) {
    return { status: 'failed', imageCount: 0, imageSizes: [], reason: responseText.slice(0, 200) };
  }
  const titleFail = /图片生成(?:请求)?失败|无法生成|image generation failed/iu.test(doc.title || '');
  if (titleFail && responses.length > 0) {
    return { status: 'failed', imageCount: 0, imageSizes: [], reason: `page_title_error: ${(doc.title || '').slice(0, 120)}` };
  }

  const labelOf = (el: HTMLElement): string => [
    el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent,
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();

  const stopVisible = Array.from(doc.querySelectorAll<HTMLElement>('button, [role="button"]'))
    .some((el) => visible(el) && /stop response|stop generating|停止回答|停止生成/u.test(labelOf(el)));
  const busy = responses.some((resp) => resp.getAttribute('aria-busy') === 'true'
    || !!resp.querySelector('[aria-busy="true"], [role="progressbar"], .loading-indicator, mat-progress-spinner, mat-progress-bar, .image-loader, .shimmer, generated-image'))
    || /creating image|generating image|正在生成(?:图片|图像)|加载中|loading/u.test(responseText);
  if (stopVisible || busy) return { status: 'generating', imageCount: 0, imageSizes: [] };
  if (responses.length) return { status: 'unknown', imageCount: 0, imageSizes: [] };
  return { status: 'prompt_submitted', imageCount: 0, imageSizes: [] };
}

export function geminiImageMediaMatchesTurn(doc: Document, url: string, turn: HTMLElement | null, mediaUrl: string): boolean {
  if (!isGeminiPage(url) || !turn?.isConnected || !/^https?:\/\//i.test(mediaUrl)) return false;
  const follows = (candidate: HTMLElement): boolean =>
    !!(turn.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING);
  const nextUserTurn = geminiUserTurns(doc).find(follows) ?? null;
  const beforeNextUser = (candidate: HTMLElement): boolean =>
    !nextUserTurn || !!(candidate.compareDocumentPosition(nextUserTurn) & Node.DOCUMENT_POSITION_FOLLOWING);
  const matching = geminiModelTurns(doc)
    .filter((candidate) => follows(candidate) && beforeNextUser(candidate))
    .flatMap((resp) => Array.from(resp.querySelectorAll<HTMLImageElement>('img')))
    .filter((img) => isGeneratedImg(img) && (img.currentSrc || img.src) === mediaUrl);
  return matching.length >= 1;
}

const isGeminiSaveLabel = (value: string): boolean => {
  const label = value.replace(/[\s\u200b]+/g, ' ').trim().toLowerCase();
  return /^(?:download|save)(?: full(?:-|\s)size)?(?: image)?$/.test(label)
    || /^(?:下载|下載|保存|儲存)(?:完整尺寸(?:的)?|原图|原圖)?(?:图片|圖片|图像|圖像)?$/.test(label);
};

export function isGeminiImageSaveTarget(doc: Document, url: string, element: HTMLElement): boolean {
  if (!isGeminiPage(url) || !visible(element) || (element as HTMLButtonElement).disabled) return false;
  if (!element.matches('button, a, [role="button"]') || !isGeminiSaveLabel(currentElementLabel(element))) return false;
  let region: HTMLElement | null = element;
  for (let depth = 0; region && depth < 10 && region !== doc.body; depth++, region = region.parentElement) {
    if (Array.from(region.querySelectorAll<HTMLImageElement>('img')).some(isGeneratedImg)) return true;
    if (region.matches('model-response, [role="dialog"]')) break;
  }
  return false;
}
