/// <reference lib="dom" />
/**
 * Pure DOM parsers for Google Flow (`labs.google/fx/tools/flow` & `flow.google.com`).
 * Zero side effects; unit-testable with jsdom / happy-dom.
 */

export type FlowMediaType = 'image' | 'video';
export type FlowMode = 't2i' | 'i2i' | 't2v' | 'i2v' | 'r2v';

export interface FlowAccountInfo {
  email: string;
  slotIndex: number | null;
  signedIn: boolean;
}

export interface FlowSettingsSnapshot {
  mediaType: FlowMediaType | 'unknown';
  model: string;
  aspectRatio: string;
}

export type FlowErrorSignal =
  | 'credits_exhausted'
  | 'quota_exhausted'
  | 'permission_denied'
  | 'needs_human_verification'
  | 'account_mismatch'
  | 'policy_refusal'
  | 'generic_error';

export interface FlowErrorCheck {
  hasError: boolean;
  needsHumanVerification: boolean;
  signals: FlowErrorSignal[];
  reason: string;
}

export interface FlowLibraryItem {
  id: string;
  mediaType: FlowMediaType;
  url: string;
  posterUrl?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  completed: boolean;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

export function isGoogleFlowPage(url: string): boolean {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === 'flow.google.com') return true;
    if (host === 'labs.google' && /^\/fx\/(?:[a-z-]+\/)?tools\/flow(?:\/|$)/i.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function hasRealLayout(doc: Document | null | undefined): boolean {
  const win = doc?.defaultView;
  if (!win) return false;
  const ua = typeof win.navigator?.userAgent === 'string' ? win.navigator.userAgent : '';
  if (/jsdom|happy-dom/i.test(ua)) return false;
  return win.innerWidth > 0 && win.innerHeight > 0;
}

function visible(el: Element | null): el is HTMLElement {
  if (!el) return false;
  if (typeof HTMLElement !== 'undefined' && !(el instanceof HTMLElement)) return false;
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden || htmlEl.getAttribute?.('aria-hidden') === 'true') return false;
  const style = htmlEl.style;
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  if (typeof htmlEl.getBoundingClientRect === 'function' && hasRealLayout(htmlEl.ownerDocument)) {
    const rect = htmlEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
  }
  return true;
}

const SEARCH_INPUT_HINT_RE = /(?:搜索|search|filter|查找)/i;

export function isSearchInputElement(el: Element | null): boolean {
  if (!el) return false;
  const type = String(el.getAttribute?.('type') ?? '').trim().toLowerCase();
  const role = String(el.getAttribute?.('role') ?? '').trim().toLowerCase();
  if (type === 'search' || role === 'searchbox') return true;

  const hints = [
    el.getAttribute?.('aria-label'),
    el.getAttribute?.('placeholder'),
    el.getAttribute?.('name'),
    el.getAttribute?.('data-testid'),
  ].filter(Boolean).join(' ');
  if (hints && SEARCH_INPUT_HINT_RE.test(hints)) return true;

  if (typeof el.closest === 'function') {
    const searchAncestor = el.closest('[role="search"], [aria-label*="搜索"], [aria-label*="search" i]');
    if (searchAncestor) return true;
  }

  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    const vh = el.ownerDocument?.defaultView?.innerHeight ?? 0;
    if (rect.top > 0 && rect.top < 140 && (vh <= 0 || rect.top < vh * 0.35)) {
      return true;
    }
  }

  return false;
}

function cleanText(el: Element | null | undefined): string {
  return String(el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function flowActiveAccount(doc: Document, url = ''): FlowAccountInfo {
  let slotIndex: number | null = null;
  try {
    const parsed = new URL(url || doc.URL || 'https://labs.google/fx/tools/flow');
    const authuser = parsed.searchParams.get('authuser');
    if (authuser && /^\d+$/.test(authuser)) {
      slotIndex = Number.parseInt(authuser, 10);
    }
  } catch {
    // ignore invalid url
  }

  const selectors = [
    'a[aria-label*="Google Account" i]',
    'button[aria-label*="Google Account" i]',
    'a[aria-label*="Google 账号"]',
    'button[aria-label*="Google 账号"]',
    'button[aria-label*="@"]',
    'a[aria-label*="@"]',
    '[data-email]',
  ];

  for (const sel of selectors) {
    const nodes = Array.from(doc.querySelectorAll(sel));
    for (const node of nodes) {
      const candidates = [
        node.getAttribute('data-email'),
        node.getAttribute('aria-label'),
        node.getAttribute('title'),
        node.textContent,
      ];
      for (const text of candidates) {
        const match = String(text ?? '').match(EMAIL_RE);
        if (match) {
          return {
            email: match[0].toLowerCase(),
            slotIndex,
            signedIn: true,
          };
        }
      }
    }
  }

  const bodyText = cleanText(doc.body).slice(0, 2000);
  const signedOut = /\b(?:sign in|log in)\b|登录\s*Google/i.test(bodyText);
  return {
    email: '',
    slotIndex,
    signedIn: !signedOut,
  };
}

export function flowCreditsRemaining(doc: Document): number | null {
  const candidates = Array.from(
    doc.querySelectorAll('[data-testid*="credit" i], [aria-label*="credit" i], [aria-label*="积分"], button, span, div'),
  );
  for (const el of candidates) {
    if (el.children.length > 3) continue;
    const text = [el.getAttribute('aria-label'), el.textContent].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) continue;
    const m = text.match(/(\d{1,6}(?:,\d{3})*)\s*(?:credits?|ai\s*credits?|积分)/i)
      ?? text.match(/(?:credits?|积分)\s*[:：]?\s*(\d{1,6}(?:,\d{3})*)/i);
    if (m) {
      const n = Number.parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export function flowCurrentSettings(doc: Document): FlowSettingsSnapshot {
  const activeLabels: string[] = [];
  const selected = Array.from(
    doc.querySelectorAll('[aria-selected="true"], [aria-pressed="true"], [aria-checked="true"], [data-state="active"]'),
  );
  for (const el of selected) {
    const t = [el.getAttribute('aria-label'), cleanText(el)].filter(Boolean).join(' ').trim();
    if (t) activeLabels.push(t);
  }
  const combined = activeLabels.join(' | ');
  const bodySnippet = cleanText(doc.body).slice(0, 3000);

  let mediaType: FlowMediaType | 'unknown' = 'unknown';
  if (/(?:video|veo|frames to video|ingredients to video|视频)/i.test(combined)) {
    mediaType = 'video';
  } else if (/(?:image|imagen|nano banana|图片)/i.test(combined)) {
    mediaType = 'image';
  }

  const modelMatch = (combined || bodySnippet).match(
    /\b(Veo\s*3(?:\.\d+)?(?:\s*(?:Fast|Quality))?|Veo\s*2|Imagen\s*[34](?:\s*Fast)?|Nano\s*Banana(?:\s*(?:3(?:\.\d+)?|Pro|2(?:\.\d+)?(?:\s*Lite)?))?)\b/i,
  );
  const aspectMatch = (combined || bodySnippet).match(/\b(9:16|16:9|1:1|3:4|4:3)\b/);

  return {
    mediaType,
    model: modelMatch ? modelMatch[1].replace(/\s+/g, ' ').trim() : '',
    aspectRatio: aspectMatch ? aspectMatch[1] : '',
  };
}

export function flowErrorSignals(doc: Document, url = '', expectedEmail = ''): FlowErrorCheck {
  const signals = new Set<FlowErrorSignal>();
  const reasons: string[] = [];

  if (expectedEmail.trim()) {
    const active = flowActiveAccount(doc, url);
    if (active.email && active.email !== expectedEmail.trim().toLowerCase()) {
      signals.add('account_mismatch');
      reasons.push(`active account ${active.email} does not match expected ${expectedEmail.trim().toLowerCase()}`);
    }
  }

  const alertNodes = Array.from(
    doc.querySelectorAll('[role="alert"], [role="alertdialog"], [aria-live="assertive"], .error-banner, [data-testid*="error" i]'),
  ).filter((el) => visible(el));
  const alertText = alertNodes.map((el) => cleanText(el)).filter(Boolean).join(' | ');
  const bodyHead = cleanText(doc.body).slice(0, 4000);
  const inspectText = `${alertText} ${bodyHead}`.trim();

  const credits = flowCreditsRemaining(doc);
  if (
    credits === 0 ||
    /(?:insufficient\s*credits|out\s*of\s*credits|not\s*enough\s*credits|0\s*credits|积分不足)/i.test(inspectText)
  ) {
    signals.add('credits_exhausted');
    reasons.push('Flow credits exhausted');
  }

  if (
    /(?:quota\s*exceeded|daily\s*limit|rate\s*limit|too\s*many\s*requests|429|resource_exhausted|额度已用完|达到上限)/i.test(alertText || inspectText)
  ) {
    signals.add('quota_exhausted');
    reasons.push('Flow quota or rate limit reached');
  }

  if (
    /(?:error\s*(?:code)?\s*[:#]?\s*(?:253|403)|permission\s*denied|not\s*available\s*in\s*your\s*(?:country|region)|access\s*denied|无权限|地区不可用)/i.test(alertText)
  ) {
    signals.add('permission_denied');
    reasons.push(alertText.slice(0, 160) || 'Flow permission or region error');
  }

  const challengeEl = doc.querySelector('[data-challenge], [data-verification-modal], [aria-label*="verify you are human" i]');
  const verificationText = /(?:verify\s*(?:that\s*)?you(?:'re|\s*are)\s*human|human\s*verification\s*required|unusual\s*traffic|请完成人机验证|人机验证)/i.test(inspectText);
  if (challengeEl || verificationText) {
    signals.add('needs_human_verification');
    reasons.push('Human verification challenge detected; pausing for user action');
  }

  if (
    /(?:violates?\s*(?:our\s*)?(?:policy|policies|guidelines)|safety\s*(?:filter|policy)|unable\s*to\s*generate|内容不符合|无法生成)/i.test(alertText)
  ) {
    signals.add('policy_refusal');
    reasons.push(alertText.slice(0, 160) || 'Prompt refused by Flow safety policy');
  }

  if (alertText && signals.size === 0 && /(?:error|failed|something\s*went\s*wrong|出错|失败)/i.test(alertText)) {
    signals.add('generic_error');
    reasons.push(alertText.slice(0, 160));
  }

  const list = Array.from(signals);
  return {
    hasError: list.length > 0,
    needsHumanVerification: signals.has('needs_human_verification'),
    signals: list,
    reason: reasons.join('; '),
  };
}

function pickLowestComposer(candidates: Element[]): HTMLElement | null {
  const valid = candidates.filter((el): el is HTMLElement => visible(el) && !isSearchInputElement(el));
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0]!;
  valid.sort((a, b) => {
    const ra = typeof a.getBoundingClientRect === 'function' ? a.getBoundingClientRect() : { top: 0, height: 0 };
    const rb = typeof b.getBoundingClientRect === 'function' ? b.getBoundingClientRect() : { top: 0, height: 0 };
    if (rb.top !== ra.top) return rb.top - ra.top;
    const aTall = ra.height >= 20 ? 1 : 0;
    const bTall = rb.height >= 20 ? 1 : 0;
    if (bTall !== aTall) return bTall - aTall;
    return rb.height - ra.height;
  });
  return valid[0]!;
}

export function flowComposer(doc: Document, url = ''): HTMLElement | null {
  if (url && !isGoogleFlowPage(url)) return null;

  // Priority 1: Flow 2026 rich-text prompt composer (`[role="textbox"][contenteditable="true"]`).
  const richHit = pickLowestComposer(Array.from(doc.querySelectorAll('[role="textbox"][contenteditable="true"]')));
  if (richHit) return richHit;

  // Priority 2: Explicit prompt/describe textarea (strictly excluding search/filter inputs).
  const explicitPromptTextareas = [
    'textarea[placeholder*="prompt" i]',
    'textarea[placeholder*="describe" i]',
    'textarea[placeholder*="提示"]',
    'textarea[placeholder*="描述"]',
    'textarea[aria-label*="prompt" i]',
    'textarea[aria-label*="describe" i]',
    'textarea[aria-label*="提示"]',
    'textarea[aria-label*="描述"]',
  ];
  for (const sel of explicitPromptTextareas) {
    const hit = pickLowestComposer(Array.from(doc.querySelectorAll(sel)));
    if (hit) return hit;
  }

  // Priority 3: Fallback visible non-search contenteditable or textarea (lowest on screen wins).
  const fallbackHit = pickLowestComposer(Array.from(doc.querySelectorAll('[contenteditable="true"], textarea')));
  return fallbackHit;
}

export function flowListLibraryItems(doc: Document, url = ''): FlowLibraryItem[] {
  if (url && !isGoogleFlowPage(url)) return [];
  const items: FlowLibraryItem[] = [];
  const seen = new Set<string>();

  const videos = Array.from(doc.querySelectorAll('video'));
  for (let i = 0; i < videos.length; i++) {
    const v = videos[i];
    const src = v.currentSrc || v.src || v.querySelector('source')?.getAttribute('src') || '';
    if (!src || !/^(?:https:|blob:|data:)/i.test(src) || seen.has(src)) continue;
    seen.add(src);
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : undefined;
    items.push({
      id: v.getAttribute('data-id') || `flow-video-${i + 1}`,
      mediaType: 'video',
      url: src,
      posterUrl: v.poster || undefined,
      width: v.videoWidth || undefined,
      height: v.videoHeight || undefined,
      durationSec: duration,
      completed: v.readyState >= 1 || /\.mp4(?:[?#]|$)/i.test(src) || src.startsWith('https://'),
    });
  }

  const images = Array.from(doc.querySelectorAll('img'));
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const src = img.currentSrc || img.src || '';
    if (!src || !/^(?:https:|blob:|data:image\/)/i.test(src) || seen.has(src)) continue;
    // Skip tiny UI icons and avatars.
    const w = img.naturalWidth || img.width || Number.parseInt(img.getAttribute('width') || '0', 10) || 0;
    const h = img.naturalHeight || img.height || Number.parseInt(img.getAttribute('height') || '0', 10) || 0;
    if ((w > 0 && w < 128) || (h > 0 && h < 128)) continue;
    if (/(?:avatar|profile|logo|icon|lh3\.googleusercontent\.com\/a\/|gstatic\.com\/aitestkitchen\/website\/flow\/zero_state)/i.test(src)) continue;
    seen.add(src);
    items.push({
      id: img.getAttribute('data-id') || `flow-image-${i + 1}`,
      mediaType: 'image',
      url: src,
      width: w || undefined,
      height: h || undefined,
      completed: img.complete !== false,
    });
  }

  return items;
}
