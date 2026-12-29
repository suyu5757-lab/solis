/**
 * Which video and which share control a page means (`entry.ts` calls these with the page's document).
 *
 * A feed keeps several videos and several share buttons in one document, so "the first share button
 * on the page" can belong to a different video than the one playing. These functions anchor on the
 * video element itself and walk up to the smallest container that also holds a share control; two
 * candidates in that container are reported as ambiguous rather than picked.
 *
 * Semantic card boundaries work across sites. Known class and `data-e2e` patterns add candidate
 * boundaries; if the page uses different markup, these functions fail closed instead of widening to
 * a feed-wide ancestor. Page labels are untrusted input and cannot reach the host through this module.
 */

const SHARE_CANDIDATE = '[data-e2e*="share" i], [class*="share" i], [aria-label*="分享"], [title*="分享"], [aria-label*="share" i], [title*="share" i]';
const SHARE_PANEL = '[data-e2e*="share-container" i], [class*="share-popover" i], [class*="share-panel" i], [class*="share-dropdown" i], [role="tooltip"]';

/** Recognizable card boundaries; an arbitrary common ancestor such as `main` is not a card. */
const CARD_MARKER = /(?:^|[-_\s])(?:video|aweme)[-_\s]?(?:card|item)(?:$|[-_\s])|feed-active-video/i;

function isCardBoundary(element: HTMLElement): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === 'article' || tag === 'li' || element.getAttribute('role') === 'article') return true;
  if (element.hasAttribute('data-e2e-vid') || element.hasAttribute('data-aweme-id')) return true;
  return CARD_MARKER.test(`${element.getAttribute('data-e2e') ?? ''} ${String(element.className ?? '')}`);
}

/** The nearest recognizable card that owns this video. No page-wide fallback is safe. */
function videoCard(video: HTMLVideoElement): HTMLElement | null {
  for (let node = video.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth++) {
    if (!isCardBoundary(node)) continue;
    const videos = Array.from(node.querySelectorAll<HTMLVideoElement>('video')).filter(visible);
    if (videos.length === 1 && videos[0] === video) return node;
  }
  return null;
}

/** A control's visible box; zero in a document that never laid out. */
const visible = (element: HTMLElement): boolean =>
  !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);

const clickable = (element: HTMLElement): boolean =>
  getComputedStyle(element).cursor === 'pointer'
  || ['a', 'button'].includes(element.tagName.toLowerCase())
  || element.hasAttribute('tabindex')
  || typeof element.onclick === 'function';

/** Share controls outside an open panel, outermost only: an icon and its count are one control. */
export function shareCandidates(doc: Document): HTMLElement[] {
  const candidates = Array.from(doc.querySelectorAll<HTMLElement>(SHARE_CANDIDATE)).filter((element) =>
    visible(element) && clickable(element) && !element.closest(SHARE_PANEL));
  return candidates.filter((element) => !candidates.some((other) => other !== element && other.contains(element)));
}

/** The video the page is playing, else the largest one on screen. */
export function pickedVideo(doc: Document): HTMLVideoElement | null {
  const all = Array.from(doc.querySelectorAll('video')).filter(visible);
  const playing = all.filter((video) => !video.paused && video.currentTime > 0);
  const pool = playing.length ? playing : all;
  return pool.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0] ?? null;
}

export type VideoChoice = { ok: true; video: HTMLVideoElement } | { ok: false; reason: 'none' | 'ambiguous' };

/**
 * The one video the page means: a single playing one, or a single one at all. Two candidates are
 * ambiguous rather than ranked, because acting on the wrong card is not recoverable on a feed.
 */
export function chosenVideo(doc: Document): VideoChoice {
  const all = Array.from(doc.querySelectorAll('video')).filter(visible);
  if (!all.length) return { ok: false, reason: 'none' };
  const playing = all.filter((video) => !video.paused && video.currentTime > 0);
  if (playing.length === 1) return { ok: true, video: playing[0]! };
  const pool = playing.length ? playing : all;
  if (pool.length === 1) return { ok: true, video: pool[0]! };
  // Douyin feed preloads adjacent slides; when paused, anchor unambiguously on the active slide.
  const activeFeed = pool.filter((video) => Boolean(video.closest('[data-e2e="feed-active-video"]')));
  if (activeFeed.length === 1) return { ok: true, video: activeFeed[0]! };
  // On a dedicated /video/<id> detail page, prefer the dominant main player over small sidebar thumbnails.
  if (/\/video\/\d{5,24}/.test(doc.location?.pathname ?? '')) {
    const ranked = [...pool]
      .map((video) => {
        const rect = video.getBoundingClientRect();
        return { video, area: rect.width * rect.height };
      })
      .sort((a, b) => b.area - a.area);
    if (ranked[0] && ranked[1] && ranked[0].area > 0 && ranked[0].area >= ranked[1].area * 2) {
      return { ok: true, video: ranked[0].video };
    }
  }
  return { ok: false, reason: 'ambiguous' };
}

export type ShareTarget = { ok: true; element: HTMLElement } | { ok: false; reason: 'none' | 'ambiguous' };

/** The share control of the playing video, or why there is not exactly one. */
export function shareTarget(doc: Document): ShareTarget {
  const candidates = shareCandidates(doc);
  if (!candidates.length) return { ok: false, reason: 'none' };
  const choice = chosenVideo(doc);
  if (!choice.ok) {
    // one candidate on a page with no video at all is still the page's own share control
    return choice.reason === 'none' && candidates.length === 1 ? { ok: true, element: candidates[0]! } : { ok: false, reason: 'ambiguous' };
  }
  const card = videoCard(choice.video);
  if (!card) return { ok: false, reason: 'ambiguous' };
  const inside = candidates.filter((candidate) => card.contains(candidate));
  return inside.length === 1 ? { ok: true, element: inside[0]! } : { ok: false, reason: 'ambiguous' };
}

/** The video's own link and title, when the page carries one near the playing video. */
export interface VideoIdentityEvidence {
  url: string;
  title: string;
  itemId: string;
  authorRef: string;
  authorLabel: string;
  contentSnippet: string;
  containerIdentity: string;
  playing: boolean;
  observedAt: number;
}

export function videoEvidence(doc: Document): VideoIdentityEvidence | null {
  const choice = chosenVideo(doc);
  if (!choice.ok) return null;
  let card = videoCard(choice.video);
  const pageVideoId = (doc.location?.pathname ?? '').match(/\/video\/(\d{5,24})/)?.[1] ?? '';
  if (!card && pageVideoId) {
    card = choice.video.closest<HTMLElement>('[data-e2e="feed-active-video"], [data-e2e="video-detail"], main') ?? doc.body;
  }
  if (!card) return null;
  const links = Array.from(card.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .filter((anchor) => /\/video\/|\/watch\?|\/v\//.test(anchor.getAttribute('href') ?? ''));
  let videoUrl = '';
  let title = '';
  let itemId = '';
  if (links.length === 1) {
    const link = links[0]!;
    videoUrl = link.href.slice(0, 500);
    title = (link.getAttribute('aria-label') || link.getAttribute('title') || link.innerText || '')
      .replace(/\s+/g, ' ').trim().slice(0, 120);
    try {
      const url = new URL(link.href);
      itemId = url.pathname.match(/\/video\/([^/]+)/)?.[1] ?? url.searchParams.get('item_id') ?? '';
    } catch { /* the anchor's href is still preserved below */ }
  } else if (links.length === 0 || pageVideoId) {
    // Douyin recommendation feed slides carry `data-e2e-vid`; detail pages carry `/video/<id>` in location.
    const vidHost = card.hasAttribute('data-e2e-vid')
      ? card
      : (card.querySelector<HTMLElement>('[data-e2e-vid], [data-aweme-id]') ?? card.closest<HTMLElement>('[data-e2e-vid], [data-aweme-id]'));
    const rawVid = (vidHost?.getAttribute('data-e2e-vid') || vidHost?.getAttribute('data-aweme-id') || pageVideoId || '').trim();
    if (!/^\d{5,24}$/.test(rawVid)) return null;
    itemId = rawVid;
    videoUrl = `${doc.location.origin}/video/${itemId}`;
    const descEl = card.querySelector<HTMLElement>('[data-e2e="video-desc"], [data-e2e="feed-video-desc"], [class*="video-info-detail" i]')
      ?? (pageVideoId ? doc.querySelector<HTMLElement>('[data-e2e="video-desc"], h1') : null);
    title = (descEl?.innerText || descEl?.textContent || (pageVideoId ? doc.title : '')).replace(/\s+/g, ' ').trim().slice(0, 120);
  } else {
    return null;
  }
  const collectAuthors = (scope: ParentNode) => Array.from(scope.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .filter((anchor) => visible(anchor) && !anchor.closest('[data-e2e*="comment" i], [class*="comment-list" i], [class*="commentList" i]'))
    .flatMap((anchor) => {
      try {
        const url = new URL(anchor.href);
        if (url.origin !== doc.location.origin || !/^\/user\/[^/]+\/?$/.test(url.pathname)) return [];
        const label = (anchor.getAttribute('aria-label') || anchor.getAttribute('title') || anchor.innerText || anchor.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (/^(?:我的|我的主页|个人主页|my profile|profile)$/i.test(label) || /^\/user\/self\/?$/i.test(url.pathname)) return [];
        return [{ ref: `${url.origin}${url.pathname.replace(/\/$/, '')}`, label }];
      } catch { return []; }
    });
  const detailAuthorScope = pageVideoId
    ? doc.querySelector<HTMLElement>('[data-e2e="user-info"], [data-e2e="video-author"]')
    : null;
  let authors = detailAuthorScope ? collectAuthors(detailAuthorScope) : collectAuthors(card);
  if (!authors.length && detailAuthorScope) {
    authors = collectAuthors(card);
  }
  const uniqueAuthors = [...new Map(authors.map((author) => [author.ref, author])).values()];
  const author = uniqueAuthors.length === 1 ? uniqueAuthors[0]! : null;
  const nicknameEl = card.querySelector<HTMLElement>('[data-e2e="feed-video-nickname"], [data-e2e="video-author-name"], [class*="account-name" i]')
    ?? (pageVideoId ? doc.querySelector<HTMLElement>('[data-e2e="user-info"] [data-e2e*="nickname" i], [data-e2e="video-author-name"]') : null);
  const nicknameFallback = (nicknameEl?.innerText || nicknameEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const authorLabel = author?.label || nicknameFallback;
  const containerIdentity = [
    card.tagName.toLowerCase(), card.getAttribute('data-e2e') ?? '', card.id, card.getAttribute('role') ?? '',
  ].join(':');
  const contentSnippet = (title || authorLabel || itemId).slice(0, 240);
  return {
    url: videoUrl,
    title: title || contentSnippet.slice(0, 120),
    itemId,
    authorRef: author?.ref ?? '',
    authorLabel,
    contentSnippet,
    containerIdentity,
    playing: !choice.video.paused && choice.video.currentTime > 0,
    observedAt: Date.now(),
  };
}

/** A logged-in account link only when the page names it explicitly and the destination is unique. */
export function accountEvidence(doc: Document): { ref: string; label: string } | null {
  const labeled = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .filter((anchor) => visible(anchor) && /^(?:我的|我的主页|个人主页|my profile|profile)$/i.test(
      (anchor.getAttribute('aria-label') || anchor.getAttribute('title') || anchor.innerText || '').replace(/\s+/g, ' ').trim(),
    ))
    .flatMap((anchor) => {
      try {
        const url = new URL(anchor.href);
        if (url.origin !== doc.location.origin || !/^\/user\/[^/]+\/?$/.test(url.pathname)) return [];
        return [{ ref: `${url.origin}${url.pathname.replace(/\/$/, '')}`, label: (anchor.getAttribute('aria-label') || anchor.getAttribute('title') || anchor.innerText || '').replace(/\s+/g, ' ').trim() }];
      } catch { return []; }
    });
  const uniqueLabeled = [...new Map(labeled.map((item) => [item.ref, item])).values()];
  if (uniqueLabeled.length === 1) return uniqueLabeled[0]!;
  if (uniqueLabeled.length > 1) return null;

  // Douyin video detail pages omit the left-nav "我的" label and instead render the signed-in profile link
  // directly at `/user/self` (often hosting the user's nickname/avatar dropdown).
  if (/(?:^|\.)douyin\.com$/i.test(doc.location.hostname)) {
    const selfLinks = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href]'))
      .filter(visible)
      .flatMap((anchor) => {
        try {
          const url = new URL(anchor.href);
          if (url.origin !== doc.location.origin || !/^\/user\/self\/?$/i.test(url.pathname)) return [];
          const rawLabel = (anchor.getAttribute('aria-label') || anchor.getAttribute('title') || anchor.innerText || '').trim();
          const firstLine = rawLabel.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
          if (/^(?:登录|立即登录|注册|sign in|log in)$/i.test(firstLine)) return [];
          const label = firstLine && firstLine.length <= 40 ? firstLine : '我的主页';
          return [{ ref: `${url.origin}/user/self`, label }];
        } catch { return []; }
      });
    const uniqueSelf = [...new Map(selfLinks.map((item) => [item.ref, item])).values()];
    if (uniqueSelf.length === 1) return uniqueSelf[0]!;
  }
  return null;
}

/** Whether a share panel with share destinations is open on the page. */
export function sharePanelOpen(doc: Document): boolean {
  return Array.from(doc.querySelectorAll<HTMLElement>(SHARE_PANEL))
    .some((element) => visible(element) && /分享|复制|链接|微信|QQ|微博|动态/.test(element.innerText || ''));
}
