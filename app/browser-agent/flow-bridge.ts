/// <reference lib="dom" />
/**
 * In-page bridge for Google Flow (`labs.google/fx/tools/flow` & `flow.google.com`).
 * Mirrors `app/browser-agent/gemini-bridge.ts` and attaches Flow helpers to `window.__cooBrowserAgent`.
 *
 * Hard invariants:
 * - Never clicks any account logout / exit button.
 * - Never attempts to solve or bypass reCAPTCHA / human verification challenges.
 */
import {
  flowActiveAccount,
  flowComposer,
  flowCreditsRemaining,
  flowCurrentSettings,
  flowErrorSignals,
  flowListLibraryItems,
  isGoogleFlowPage,
  type FlowLibraryItem,
  type FlowMediaType,
  type FlowMode,
} from './flow.ts';

export const FLOW_MIN_POLL_ELAPSED_MS = 3500;
const FLOW_INLINE_CONFIRM_DELAY_MS = 10_000;
const SUBMIT_ARIA_RE = /^(?:开始生成|生成|generate|create)$/i;
const AGENT_SETTINGS_RE = /(?:智能体设置|agent\s*settings)/i;
const POLICY_PRIMARY_RE = /(?:此生成内容可能违反了我们的政策|违反了我们的政策|违反了.*政策|violated\s+our\s+policies|against\s+our\s+policies|unable\s+to\s+generate|content\s+policy)/i;
const POLICY_UNBILLED_RE = /(?:本次生成不计费|not\s+charged\s+for\s+this\s+generation|no\s+credits\s+were\s+used)/i;
const POLICY_FAILURE_RE = new RegExp(`${POLICY_PRIMARY_RE.source}|${POLICY_UNBILLED_RE.source}`, 'i');

export function countFlowPolicyFailureCards(doc: Document): number {
  if (!doc || typeof doc.querySelectorAll !== 'function') return 0;
  const visible = (el: HTMLElement): boolean => {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return false;
    return true;
  };
  const textOf = (el: HTMLElement): string => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const candidates = Array.from(doc.querySelectorAll<HTMLElement>('article, section, li, div, p, span, [role="alert"], [role="status"], [role="listitem"]'))
    .filter((el) => visible(el))
    .filter((el) => {
      const t = textOf(el);
      return t.length > 0 && t.length <= 500 && POLICY_FAILURE_RE.test(t);
    });
  if (candidates.length === 0) return 0;
  const leaves = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
  const roots = new Set<HTMLElement>();
  for (const leaf of leaves) {
    let cur: HTMLElement = leaf;
    for (let depth = 0; depth < 3; depth++) {
      const parent = cur.parentElement;
      if (!parent || parent === doc.body || parent === doc.documentElement) break;
      const parentText = textOf(parent);
      if (parentText.length > 320) break;
      const primaryCount = leaves.filter((l) => parent.contains(l) && POLICY_PRIMARY_RE.test(textOf(l))).length;
      const unbilledCount = leaves.filter((l) => parent.contains(l) && POLICY_UNBILLED_RE.test(textOf(l))).length;
      if (primaryCount > 1 || unbilledCount > 1) break;
      cur = parent;
    }
    roots.add(cur);
  }
  const uniqueCards = [...roots].filter((el) => ![...roots].some((other) => other !== el && other.contains(el)));
  return uniqueCards.length;
}

interface FlowTaskRuntime {
  taskId: string;
  mediaType: FlowMediaType;
  mode: FlowMode;
  prompt: string;
  aspectRatio?: string;
  baselineUrls: Set<string>;
  excludedUrls: Set<string>;
  baselinePolicyFailureCount: number;
  startedAt: number;
  confirmClicked: boolean;
}

export function attachFlowBridge(
  agent: Record<string, unknown>,
  win: Window = window,
  doc: Document = document,
): Record<string, unknown> {
  if (agent.__flowAttached) return agent;
  agent.__flowAttached = true;
  const flowTasks = new Map<string, FlowTaskRuntime>();

  const hasRealLayout = (): boolean => {
    const ua = typeof win.navigator?.userAgent === 'string' ? win.navigator.userAgent : '';
    if (/jsdom|happy-dom/i.test(ua)) return false;
    return win.innerWidth > 0 && win.innerHeight > 0;
  };

  const isVisible = (el: HTMLElement): boolean => {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return false;
    if (hasRealLayout()) {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    return true;
  };

  const isEnabled = (el: HTMLElement): boolean =>
    !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true';

  const labelOf = (el: HTMLElement): string =>
    [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

  const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const bytesToBase64 = (buf: Uint8Array): string => {
    let bin = '';
    for (let i = 0; i < buf.length; i += 32768) {
      bin += String.fromCharCode(...buf.subarray(i, i + 32768));
    }
    return btoa(bin);
  };

  const findBottomSubmitButton = (): HTMLElement | null => {
    const all = Array.from(doc.querySelectorAll<HTMLElement>('button, [role="button"]'))
      .filter((el) => isVisible(el) && isEnabled(el))
      .filter((el) => SUBMIT_ARIA_RE.test(String(el.getAttribute('aria-label') || '').trim()));
    if (all.length === 0) return null;
    const lower = all.filter((el) => {
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { top: 0 };
      return r.top > 200;
    });
    return (lower.length > 0 ? lower : all).at(-1) ?? null;
  };

  const findVisibleButton = (pattern: RegExp, selector = 'button, [role="button"]'): HTMLElement | null =>
    Array.from(doc.querySelectorAll<HTMLElement>(selector))
      .filter((el) => isVisible(el) && isEnabled(el))
      .find((el) => pattern.test(labelOf(el))) ?? null;

  agent.flowInspect = (expectedEmail = '') => {
    const url = win.location.href;
    const onFlow = isGoogleFlowPage(url);
    const account = flowActiveAccount(doc, url);
    const credits = onFlow ? flowCreditsRemaining(doc) : null;
    const settings = onFlow ? flowCurrentSettings(doc) : { mediaType: 'unknown', model: '', aspectRatio: '' };
    const errors = onFlow ? flowErrorSignals(doc, url, expectedEmail) : { hasError: false, signals: [], reason: '', needsHumanVerification: false };
    const library = onFlow ? flowListLibraryItems(doc, url) : [];
    return {
      onFlow,
      url,
      account,
      creditsRemaining: credits,
      settings,
      errors,
      libraryCount: library.length,
    };
  };

  agent.flowReadyState = () => {
    const url = win.location.href;
    const onFlow = isGoogleFlowPage(url);
    const inProject = /\/project\/[^/]+/i.test(win.location.pathname);
    const hasComposer = onFlow ? Boolean(flowComposer(doc, url)) : false;
    const hasNewProjectBtn = onFlow
      ? Boolean(findVisibleButton(/(?:新建项目|new\s*project)/i, 'button, a, [role="button"]'))
      : false;
    return { onFlow, inProject, hasComposer, hasNewProjectBtn, url };
  };

  agent.flowComposerTextLength = () => {
    const composer = flowComposer(doc, win.location.href);
    if (!composer) return 0;
    const tag = composer.tagName?.toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      return ((composer as HTMLTextAreaElement).value || '').trim().length;
    }
    return String(composer.innerText || composer.textContent || '').trim().length;
  };

  agent.flowIsTurnDone = () => Boolean(findBottomSubmitButton());

  agent.flowEnterProject = async () => {
    const url = win.location.href;
    if (!isGoogleFlowPage(url)) return { ok: false, reason: 'not on Google Flow page' };
    // Dismiss first-run privacy / What's-New / image-rights modals if shown.
    for (let i = 0; i < 3; i++) {
      const modalBtn = findVisibleButton(/^(?:继续|开始使用|我同意|同意|continue|get started|got it|i agree|agree)$/i, 'button');
      if (!modalBtn) break;
      modalBtn.click();
      await sleepMs(600);
    }
    if (/\/project\/[^/]+/i.test(win.location.pathname)) {
      return { ok: true, inProject: true, url: win.location.href };
    }
    const newProjBtn = findVisibleButton(/(?:新建项目|new\s*project)/i, 'button, a, [role="button"]');
    if (newProjBtn) {
      newProjBtn.click();
      return { ok: true, clickedNewProject: true, url: win.location.href };
    }
    return { ok: false, inProject: false, reason: 'could not find New Project button on Flow dashboard' };
  };

  agent.flowPreparePrompt = async (
    prompt: string,
    opts: {
      mediaType?: FlowMediaType;
      mode?: FlowMode;
      model?: string;
      aspectRatio?: string;
      thinkingLevel?: string;
      skipSettingsInit?: boolean;
    } = {},
  ) => {
    const url = win.location.href;
    if (!isGoogleFlowPage(url)) return { ok: false, reason: 'the current page is not Google Flow' };
    const preErrors = flowErrorSignals(doc, url);
    if (preErrors.needsHumanVerification) {
      return { ok: false, status: 'NEEDS_HUMAN_VERIFICATION', reason: preErrors.reason, signals: preErrors.signals };
    }
    if (preErrors.hasError) {
      return { ok: false, status: 'failed', reason: preErrors.reason, signals: preErrors.signals };
    }

    // Dismiss any lingering popover / view-mode overlay before interacting.
    const KBEvent = (win as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent ?? globalThis.KeyboardEvent;
    if (KBEvent) doc.dispatchEvent(new KBEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleepMs(80);

    const clickMatchingControl = (pattern: RegExp): boolean => {
      const match = Array.from(doc.querySelectorAll<HTMLElement>('button, [role="tab"], [role="menuitem"], [role="option"], [role="radio"]'))
        .filter((el) => isVisible(el) && isEnabled(el))
        .filter((el) => !hasRealLayout() || el.getBoundingClientRect().left > 150)
        .find((el) => pattern.test(labelOf(el))) ?? null;
      if (!match) return false;
      match.click();
      return true;
    };

    if (opts.mediaType === 'image') {
      clickMatchingControl(/^(?:image|images|create image|图片|文生图|图生图)$/i);
      await sleepMs(100);
    } else if (opts.mediaType === 'video') {
      clickMatchingControl(/^(?:video|videos|text to video|frames to video|视频|文生视频|图生视频)$/i);
      await sleepMs(100);
    }

    if (opts.mode === 'i2v' || opts.mode === 'r2v') {
      clickMatchingControl(/(?:frames to video|ingredients to video|image to video|图生视频|首尾帧)/i);
      await sleepMs(100);
    }

    const desiredModel = typeof opts.model === 'string' ? opts.model.trim() : '';
    const desiredAspect = typeof opts.aspectRatio === 'string' && /^(?:9:16|16:9|1:1|3:4|4:3)$/.test(opts.aspectRatio.trim())
      ? opts.aspectRatio.trim()
      : '';
    const desiredThinking = typeof opts.thinkingLevel === 'string' && /^(?:low|medium|high)$/i.test(opts.thinkingLevel.trim())
      ? opts.thinkingLevel.trim().toLowerCase()
      : '';

    const pickOptionFromPopover = async (targetRe: RegExp): Promise<boolean> => {
      await sleepMs(220);
      const options = Array.from(
        doc.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], li, button'),
      ).filter((el) => isVisible(el) && isEnabled(el));
      const exact = options.find((el) => targetRe.test(labelOf(el)));
      if (!exact) return false;
      exact.click();
      await sleepMs(180);
      return true;
    };

    if (!opts.skipSettingsInit && (desiredModel || desiredAspect || desiredThinking)) {
      let openedSettings = false;
      const bodyHead = (doc.body?.innerText || doc.body?.textContent || '').slice(0, 4000);
      const settingsAlreadyOpen = /(?:图片默认设置|视频默认设置|image defaults|video defaults|生成前先确认)/i.test(bodyHead);
      if (!settingsAlreadyOpen) {
        // Strictly match "智能体设置" / "Agent settings" only — never generic "settings" / "设置" (top view-mode menu).
        const settingsBtn = findVisibleButton(AGENT_SETTINGS_RE, 'button, [role="button"]');
        if (settingsBtn) {
          settingsBtn.click();
          openedSettings = true;
          await sleepMs(350);
        }
      }

      if (openedSettings || settingsAlreadyOpen) {
        // Step 1: Set "生成前先确认" -> "永不 / Never" when present.
        const neverBtn = findVisibleButton(/^(?:永不|never)$/i, 'button, [role="radio"], [role="option"], [role="button"]');
        if (neverBtn) {
          neverBtn.click();
          await sleepMs(200);
        }

        // Step 2: Enter "图片默认设置 / Image defaults" or "视频默认设置 / Video defaults".
        const defaultsRe = opts.mediaType === 'video'
          ? /(?:视频默认设置|video\s*defaults)/i
          : /(?:图片默认设置|image\s*defaults)/i;
        const defaultsBtn = findVisibleButton(defaultsRe, 'button, [role="button"], [role="menuitem"]');
        if (defaultsBtn) {
          defaultsBtn.click();
          await sleepMs(300);
        }

        if (desiredModel) {
          const escaped = desiredModel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const targetRe = new RegExp(`^${escaped}(?:\\b|\\s|$)|${escaped}`, 'i');
          const modelTrigger = Array.from(
            doc.querySelectorAll<HTMLElement>('button, [role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]'),
          )
            .filter((el) => isVisible(el) && isEnabled(el))
            .find((el) => (opts.mediaType === 'video' ? /(?:Veo\s*[23])/i : /(?:Nano\s*Banana|Imagen\s*[34])/i).test(labelOf(el)));
          if (modelTrigger) {
            if (!new RegExp(`\\b${escaped}\\b`, 'i').test(labelOf(modelTrigger))) {
              modelTrigger.click();
              await pickOptionFromPopover(targetRe);
            }
          } else {
            clickMatchingControl(new RegExp(escaped, 'i'));
            await sleepMs(100);
          }
        }

        if (desiredAspect) {
          const escapedAspect = desiredAspect.replace(':', '\\:');
          const aspectRe = new RegExp(`\\b${escapedAspect}\\b`);
          const aspectTrigger = Array.from(
            doc.querySelectorAll<HTMLElement>('button, [role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]'),
          )
            .filter((el) => isVisible(el) && isEnabled(el))
            .find((el) => /\b(?:16:9|9:16|1:1|3:4|4:3)\b/.test(labelOf(el)));
          if (aspectTrigger) {
            if (!aspectRe.test(labelOf(aspectTrigger))) {
              aspectTrigger.click();
              await pickOptionFromPopover(aspectRe);
            }
          } else {
            clickMatchingControl(aspectRe);
            await sleepMs(100);
          }
        }

        if (opts.mediaType !== 'video' && desiredThinking) {
          const thinkingRe = desiredThinking === 'low'
            ? /^(?:low|低)$/i
            : desiredThinking === 'medium'
              ? /^(?:medium|中)$/i
              : /^(?:high|高|超级详尽)$/i;
          clickMatchingControl(thinkingRe);
          await sleepMs(150);
        }

        // Step 3: Navigate back to main canvas (arrow_back / 返回) up to 2 levels, then dismiss if settings panel still open.
        for (let step = 0; step < 2; step++) {
          const backBtn = findVisibleButton(/(?:arrow_back|返回|back)/i, 'button, [role="button"]');
          if (!backBtn) break;
          backBtn.click();
          await sleepMs(250);
        }
        const postSettingsHead = (doc.body?.innerText || doc.body?.textContent || '').slice(0, 4000);
        const settingsStillOpen = /(?:图片默认设置|视频默认设置|image defaults|video defaults|生成前先确认)/i.test(postSettingsHead);
        if (openedSettings && (settingsStillOpen || !flowComposer(doc, url))) {
          const closeBtn = findVisibleButton(/(?:智能体设置|agent\s*settings|关闭|close)/i, 'button, [role="button"]');
          if (closeBtn) {
            closeBtn.click();
            await sleepMs(200);
          } else {
            if (KBEvent) doc.dispatchEvent(new KBEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleepMs(150);
          }
        }
      }
    }

    const composer = flowComposer(doc, url);
    if (!composer) return { ok: false, reason: 'no visible Google Flow prompt input found' };
    composer.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    composer.focus({ preventScroll: true });
    const InEvent = (win as unknown as { InputEvent?: typeof InputEvent }).InputEvent ?? globalThis.InputEvent;
    const Ev = (win as unknown as { Event?: typeof Event }).Event ?? globalThis.Event;
    const tag = composer.tagName?.toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      (composer as HTMLTextAreaElement).value = prompt;
      if (InEvent) composer.dispatchEvent(new InEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      if (Ev) composer.dispatchEvent(new Ev('change', { bubbles: true }));
    } else if (composer.isContentEditable || composer.getAttribute('contenteditable') === 'true') {
      const inserted = typeof doc.execCommand === 'function'
        ? (doc.execCommand('selectAll', false), doc.execCommand('insertText', false, prompt))
        : false;
      if (!inserted) {
        composer.textContent = prompt;
        if (InEvent) composer.dispatchEvent(new InEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      }
    }
    await sleepMs(150);

    const submitEl = findBottomSubmitButton();
    const sr = submitEl ? submitEl.getBoundingClientRect() : null;
    const r = composer.getBoundingClientRect();
    const composerX = Math.round(r.left + Math.min(Math.max(r.width * 0.5, 20), 160));
    const composerY = Math.round(r.top + Math.max(r.height / 2, 10));
    return {
      ok: true,
      x: composerX,
      y: composerY,
      composerX,
      composerY,
      ...(sr ? { submitX: Math.round(sr.left + sr.width / 2), submitY: Math.round(sr.top + sr.height / 2) } : {}),
    };
  };

  agent.flowFindSubmitRect = () => {
    const el = findBottomSubmitButton();
    if (!el) return null;
    const sr = el.getBoundingClientRect();
    return { submitX: Math.round(sr.left + sr.width / 2), submitY: Math.round(sr.top + sr.height / 2) };
  };

  agent.flowCountPolicyFailureCards = () => countFlowPolicyFailureCards(doc);

  agent.flowSubmitTask = async (
    taskId: string,
    opts: {
      mediaType: FlowMediaType;
      mode: FlowMode;
      prompt: string;
      aspectRatio?: string;
      expectedEmail?: string;
      alreadyClicked?: boolean;
      excludedUrls?: string[];
      baselineUrls?: string[];
      baselinePolicyFailureCount?: number;
    },
  ) => {
    const url = win.location.href;
    if (!isGoogleFlowPage(url)) return { ok: false, submitted: false, reason: 'the current page is not Google Flow' };
    const preErrors = flowErrorSignals(doc, url, opts.expectedEmail || '');
    if (preErrors.needsHumanVerification) {
      return { ok: false, submitted: false, status: 'NEEDS_HUMAN_VERIFICATION', reason: preErrors.reason, signals: preErrors.signals };
    }
    if (preErrors.hasError) {
      return { ok: false, submitted: false, status: 'failed', reason: preErrors.reason, signals: preErrors.signals };
    }

    const baselinePolicyFailureCount = typeof opts.baselinePolicyFailureCount === 'number' && Number.isFinite(opts.baselinePolicyFailureCount)
      ? Math.max(0, Math.floor(opts.baselinePolicyFailureCount))
      : countFlowPolicyFailureCards(doc);
    const baselineUrls = new Set<string>(
      Array.isArray(opts.baselineUrls)
        ? opts.baselineUrls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : flowListLibraryItems(doc, url).map((item) => item.url),
    );
    const excludedUrls = new Set<string>(
      Array.isArray(opts.excludedUrls)
        ? opts.excludedUrls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : [],
    );
    for (const u of excludedUrls) baselineUrls.add(u);

    if (!opts.alreadyClicked) {
      const submitBtn = findBottomSubmitButton();
      if (!submitBtn) {
        return { ok: false, submitted: false, reason: 'could not find Google Flow generate button' };
      }
      submitBtn.click();
    }
    await sleepMs(400);

    const postErrors = flowErrorSignals(doc, win.location.href, opts.expectedEmail || '');
    if (postErrors.needsHumanVerification) {
      return { ok: false, submitted: false, status: 'NEEDS_HUMAN_VERIFICATION', reason: postErrors.reason, signals: postErrors.signals };
    }
    if (postErrors.hasError) {
      return { ok: false, submitted: false, status: 'failed', reason: postErrors.reason, signals: postErrors.signals };
    }

    flowTasks.set(taskId, {
      taskId,
      mediaType: opts.mediaType,
      mode: opts.mode,
      prompt: opts.prompt,
      ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
      baselineUrls,
      excludedUrls,
      baselinePolicyFailureCount,
      startedAt: Date.now(),
      confirmClicked: false,
    });
    while (flowTasks.size > 16) {
      const oldest = flowTasks.keys().next().value;
      if (oldest) flowTasks.delete(oldest);
    }

    return {
      ok: true,
      submitted: true,
      status: 'prompt_submitted',
      baselineCount: baselineUrls.size,
      creditsRemaining: flowCreditsRemaining(doc),
    };
  };

  agent.flowPollTask = (taskId: string, expectedEmail = '') => {
    const url = win.location.href;
    if (!isGoogleFlowPage(url)) {
      return { status: 'unknown', reason: 'not on Google Flow page', items: [] as FlowLibraryItem[] };
    }
    const errors = flowErrorSignals(doc, url, expectedEmail);
    if (errors.needsHumanVerification) {
      return {
        status: 'NEEDS_HUMAN_VERIFICATION',
        reason: errors.reason,
        signals: errors.signals,
        items: [] as FlowLibraryItem[],
      };
    }
    if (errors.hasError) {
      return {
        status: 'failed',
        reason: errors.reason,
        signals: errors.signals,
        items: [] as FlowLibraryItem[],
      };
    }

    const task = flowTasks.get(taskId);
    const elapsedMs = task ? Date.now() - task.startedAt : FLOW_MIN_POLL_ELAPSED_MS;
    const currentPolicyFailureCount = task ? countFlowPolicyFailureCards(doc) : 0;

    // Guard 1: Refuse premature media_available before 3.5s, while still failing fast on new policy-block cards.
    if (task && elapsedMs < FLOW_MIN_POLL_ELAPSED_MS) {
      if (currentPolicyFailureCount > task.baselinePolicyFailureCount) {
        return {
          status: 'failed',
          failureKind: 'policy_blocked',
          reason: 'POLICY_BLOCKED: 此生成内容可能违反了 Google Flow 政策（本次生成不计费）',
          items: [] as FlowLibraryItem[],
          creditsRemaining: flowCreditsRemaining(doc),
        };
      }
      return {
        status: 'generating',
        items: [] as FlowLibraryItem[],
        creditsRemaining: flowCreditsRemaining(doc),
      };
    }

    // Guard 2: Filter out all baselineUrls, explicitly excluded reference upload URLs (ignoring =s... size suffixes), and mismatched reference orientations.
    const normalizeFlowUrlKey = (raw: string): string => {
      try {
        const u = new URL(raw);
        return `${u.origin}${u.pathname.replace(/=[^/]*$/, '').replace(/\/+$/, '')}`;
      } catch {
        return raw.split('?')[0].replace(/=[^/]*$/, '').replace(/\/+$/, '');
      }
    };
    const matchesExpectedOrientation = (item: FlowLibraryItem, ratio?: string): boolean => {
      if (!ratio || item.mediaType !== 'image' || !item.width || !item.height) return true;
      const isPortraitRatio = ratio === '3:4' || ratio === '9:16' || ratio === '2:3';
      const isLandscapeRatio = ratio === '16:9' || ratio === '4:3';
      if (isPortraitRatio && item.width > item.height * 1.15) return false;
      if (isLandscapeRatio && item.height > item.width * 1.15) return false;
      return true;
    };
    const baselineKeys = task ? new Set([...task.baselineUrls].map(normalizeFlowUrlKey)) : new Set<string>();
    const excludedKeys = task ? new Set([...task.excludedUrls].map(normalizeFlowUrlKey)) : new Set<string>();
    const items = flowListLibraryItems(doc, url);
    const matchingNew = task
      ? items.filter((item) => {
          const key = normalizeFlowUrlKey(item.url);
          return item.mediaType === task.mediaType
            && !task.baselineUrls.has(item.url)
            && !task.excludedUrls.has(item.url)
            && !baselineKeys.has(key)
            && !excludedKeys.has(key)
            && matchesExpectedOrientation(item, task.aspectRatio)
            && item.completed;
        })
      : items.filter((item) => item.completed);

    if (matchingNew.length > 0) {
      return {
        status: 'media_available',
        items: matchingNew,
        creditsRemaining: flowCreditsRemaining(doc),
      };
    }

    if (task && currentPolicyFailureCount > task.baselinePolicyFailureCount) {
      return {
        status: 'failed',
        failureKind: 'policy_blocked',
        reason: 'POLICY_BLOCKED: 此生成内容可能违反了 Google Flow 政策（本次生成不计费）',
        items: [] as FlowLibraryItem[],
        creditsRemaining: flowCreditsRemaining(doc),
      };
    }

    // Guard 3: After 10s with no output, click an inline confirmation button once if Flow asks before generating.
    if (task && !task.confirmClicked && elapsedMs >= FLOW_INLINE_CONFIRM_DELAY_MS) {
      const bottomSubmit = findBottomSubmitButton();
      const confirmBtn = Array.from(doc.querySelectorAll<HTMLElement>('button, [role="button"]'))
        .filter((el) => el !== bottomSubmit && isVisible(el) && isEnabled(el))
        .find((el) => /^(?:立即生成|确认|继续|批准|approve|confirm|generate|生成)$/i.test(labelOf(el))) ?? null;
      if (confirmBtn) {
        task.confirmClicked = true;
        const cr = confirmBtn.getBoundingClientRect();
        confirmBtn.click();
        return {
          status: 'generating',
          confirmClicked: true,
          ...(cr.width > 0 && cr.height > 0
            ? { confirmRect: { x: Math.round(cr.left + cr.width / 2), y: Math.round(cr.top + cr.height / 2) } }
            : {}),
          items: [] as FlowLibraryItem[],
          creditsRemaining: flowCreditsRemaining(doc),
        };
      }
    }

    const hasProgress = Boolean(
      doc.querySelector('[role="progressbar"], .generating, [aria-busy="true"]'),
    ) || /(?:generating|rendering|queued|生成中|渲染中|\b\d{1,2}%\b)/i.test((doc.body?.textContent ?? '').slice(0, 4000));

    return {
      status: hasProgress ? 'generating' : (task ? 'generating' : 'unknown'),
      items: [] as FlowLibraryItem[],
      creditsRemaining: flowCreditsRemaining(doc),
    };
  };

  agent.flowListLibrary = () => flowListLibraryItems(doc, win.location.href);

  /**
   * Switches active account via Flow's top-right account avatar menu.
   * Hard red-line: strictly refuses to click any account exit control.
   */
  agent.flowSwitchAccountMenu = async (targetEmail: string) => {
    const url = win.location.href;
    if (!isGoogleFlowPage(url)) return { ok: false, reason: 'not on Google Flow page' };
    const want = String(targetEmail || '').trim().toLowerCase();
    if (!want) return { ok: false, reason: 'targetEmail is required' };

    const current = flowActiveAccount(doc, url);
    if (current.email === want) {
      return { ok: true, alreadyActive: true, email: current.email };
    }

    const isForbiddenControl = (text: string) =>
      /(?:sign\s*out|log\s*out|退出登录|退出账号|注销|remove\s*account)/i.test(text);

    const avatarTrigger = Array.from(
      doc.querySelectorAll<HTMLElement>(
        'a[aria-label*="Google Account" i], button[aria-label*="Google Account" i], a[aria-label*="Google 账号"], button[aria-label*="Google 账号"], button[aria-label*="@"]',
      ),
    ).find((el) => isVisible(el) && !isForbiddenControl(labelOf(el)));

    if (!avatarTrigger) {
      return { ok: false, reason: 'Google account avatar menu button not found' };
    }

    avatarTrigger.click();
    await sleepMs(350);

    // If a "Switch account" / "切换账号" submenu button is shown, open it first.
    const switchSub = Array.from(doc.querySelectorAll<HTMLElement>('button, a, [role="menuitem"]'))
      .filter((el) => isVisible(el) && !isForbiddenControl(labelOf(el)))
      .find((el) => /(?:switch\s*account|切换账号|其他账号|other\s*accounts)/i.test(labelOf(el)));
    if (switchSub) {
      switchSub.click();
      await sleepMs(300);
    }

    const candidates = Array.from(doc.querySelectorAll<HTMLElement>('button, a, [role="menuitem"], li'))
      .filter((el) => isVisible(el) && !isForbiddenControl(labelOf(el)));
    const match = candidates.find((el) => labelOf(el).toLowerCase().includes(want));
    if (!match) {
      const KBEvent = (win as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent ?? globalThis.KeyboardEvent;
      if (KBEvent) doc.dispatchEvent(new KBEvent('keydown', { key: 'Escape', bubbles: true }));
      return { ok: false, reason: `target account ${want} not found in Switch account menu` };
    }

    match.click();
    await sleepMs(500);
    return { ok: true, clicked: true, targetEmail: want };
  };

  /**
   * Streams signed CDN image or `.mp4` video bytes inside the authenticated Flow page context.
   */
  agent.flowFetchMediaBytes = async (mediaUrl: string, maxBytes = 80 * 1024 * 1024) => {
    const raw = String(mediaUrl || '').trim();
    if (!raw || !/^(?:https:|blob:|data:)/i.test(raw)) {
      return { ok: false, reason: 'invalid Flow media URL' };
    }
    // Upgrade Google Flow thumbnail URLs (`=s512-rw`, etc.) to original full-resolution `=s0` when possible.
    const fullResUrl = /^https:\/\/flow\.google\.com\/asb\/.+=s\d+(?:-[a-z0-9]+)*$/i.test(raw)
      ? raw.replace(/=s\d+(?:-[a-z0-9]+)*$/i, '=s0')
      : raw;
    try {
      let res = await fetch(fullResUrl, { credentials: 'include' });
      if (!res.ok && fullResUrl !== raw) {
        res = await fetch(raw, { credentials: 'include' });
      }
      if (!res.ok) {
        return { ok: false, reason: `HTTP ${res.status}`, status: res.status };
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase().split(';')[0]!.trim();
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0) return { ok: false, reason: 'empty media response' };
      if (buf.byteLength > maxBytes) {
        return { ok: false, reason: `media size ${buf.byteLength} exceeds maxBytes ${maxBytes}` };
      }
      return {
        ok: true,
        mime: ct || (raw.includes('.mp4') ? 'video/mp4' : 'application/octet-stream'),
        bytes: buf.byteLength,
        base64: bytesToBase64(buf),
      };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  };

  return agent;
}

const globalAgent = typeof window !== 'undefined'
  ? (window as unknown as { __cooBrowserAgent?: Record<string, unknown> }).__cooBrowserAgent
  : undefined;

if (globalAgent && !globalAgent.__flowAttached) {
  attachFlowBridge(globalAgent, window, document);
}
