/**
 * General browser navigation, inspection, interaction, screenshot, download & text-publish handlers (Step 2.4).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';
import type { ActionDispatchState, ActionReceiptCompletion, ActionReceiptEvidence, BrowserTaskIntent } from '../../action-receipts.ts';
import { coreText } from '../../i18n/index.ts';
import { CreatorPostStore } from '../../worlds/creator/post-store.ts';
import { validateTaskReadyGates } from '../../worlds/creator/world.ts';
import { hashContent, originOf, type ActionTarget } from '../actions.ts';
import { TEXT_MAX, WATCH_FRAMES_DEFAULT, WATCH_FRAMES_MAX, WATCH_MAX } from '../config.ts';
import { normalizeTags, recallDouyinLessonEntries, recallDouyinLessons, type DouyinPostTaskStatus } from '../douyin-ops.ts';
import { clickRefusal, isClipboardCopyControl, isFilePicker, isFinalPublishControl, isSearchField, isSendControl, isShareDismissControl, isShareDestinationControl, isWriteAction, removesState, targetStateToggle, typeRefusal } from '../guard.ts';
import type { AgentElement, PageState } from '../model-text.ts';
import { advanceDouyinUploadState, clipboardCopyConfirmed, commentReplyConfirmed, douyinUploadState, submissionStatus, type DouyinUploadState } from '../submission-status.ts';
import type { CreativeCanvasRenderRequest, CreativeCanvasRenderResult, VerifiedCreatorDouyinPublishRequest, VerifiedCreatorDouyinPublishResult } from '../world.ts';
import {
  asElement,
  asRecord,
  asState,
  asVideo,
  douyinVideoIdentity,
  fileInputId,
  fileName,
  httpUrl,
  isChatGPTPage,
  isDouyinCreatorPage,
  isDouyinPage,
  isGeminiPage,
  matchAutonomousExploreSite,
  normalLabel,
  normalizeUploadNotice,
  pcm16Wav,
  PRESS_KEYS,
  publicHostOf,
  uploadCompletion,
  uploadNoticeDigest,
  watchTimes,
  type BrowserActionAuthorization,
  type BrowserWorldRuntime,
  type ChatGPTImageTaskStatus,
  type ClickAnswer,
  type PlayAnswer,
  type Shot,
} from './shared.ts';
import { detectSiteRiskControlNotice, douyinDirectPublishAllowed, formatSiteBreakerNotice, observePendingDouyinUploads, siteAutonomousInteractAllowed } from './douyin.ts';

export async function open(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_open', ctx, async () => {
      const url = typeof args.url === 'string' ? args.url.trim() : '';
      if (!httpUrl(url)) return w.toast(w.t.failed('browser_open', 'the address must be a public http:// or https:// page'), true);
      return openUrl(w, url, w.t.opened(url), ctx, 'browser_open');
    });
  }

export async function search(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_search', ctx, async () => {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return w.toast(w.t.failed('browser_search', 'the query is empty'), true);
      const site = args.site === 'bilibili' ? 'bilibili' : args.site === 'douyin' ? 'douyin' : 'web';
      const url = site === 'bilibili'
        ? `https://search.bilibili.com/all?keyword=${encodeURIComponent(query)}`
        : site === 'douyin'
          ? `https://www.douyin.com/search/${encodeURIComponent(query)}`
          : `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
      const where = w.opts.modelLanguage() === 'en'
        ? site === 'bilibili' ? 'Bilibili' : site === 'douyin' ? 'Douyin' : 'the web'
        : site === 'bilibili' ? 'B站' : site === 'douyin' ? '抖音' : '网上';
      return openUrl(w, url, w.t.searched(query, where), ctx, 'browser_search');
    });
  }

export async function openUrl(w: BrowserWorldRuntime, url: string, lead: string, ctx: ToolCallContext, tool: string): Promise<ToolOutcome> {
    const blocked = w.begin(tool);
    if (blocked) return blocked;
    w.sharePanel = null;
    const state = asState(await w.call('open', {
      url,
      muted: !w.self.sound || w.isAutonomousExploreMuted(),
      background: w.isAutonomousExploreActive(),
    }, ctx.signal));
    if (!state) return w.toast(w.t.failed(tool, 'the browser returned no page'), true);
    await observePendingDouyinUploads(w, state, ctx.signal);
    return w.toast(w.full(state, lead));
  }

export async function read(w: BrowserWorldRuntime, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_read', ctx, async () => {
      const blocked = w.begin('browser_read');
      if (blocked) return blocked;
      const state = asState(await w.call('read', {}, ctx.signal));
      if (!state) return w.toast(w.t.failed('browser_read', 'the page returned no state'), true);
      await observePendingDouyinUploads(w, state, ctx.signal);
      return w.toast(w.full(state));
    });
  }

export async function text(w: BrowserWorldRuntime, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_text', ctx, async () => {
      const blocked = w.begin('browser_text');
      if (blocked) return blocked;
      const raw = asRecord(await w.call('text', {}, ctx.signal));
      if (!raw || typeof raw.text !== 'string') return w.toast(w.t.failed('browser_text', 'the page returned no text'), true);
      const body = raw.text.length > TEXT_MAX ? `${raw.text.slice(0, TEXT_MAX)}\n${w.t.truncated}` : raw.text;
      return w.toast([
        w.t.textPage,
        w.t.pageLine(String(raw.title ?? ''), String(raw.url ?? '')),
        body,
        w.t.video(asVideo(raw.video)),
      ].filter(Boolean).join('\n'));
    });
  }

export async function find(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_find', ctx, async () => {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return w.toast(w.t.failed('browser_find', 'the query is empty'), true);
      const blocked = w.begin('browser_find');
      if (blocked) return blocked;
      const state = asState(await w.call('read', {}, ctx.signal));
      if (!state) return w.toast(w.t.failed('browser_find', 'the page returned no state'), true);
      let hits = w.findLines(state.content.replace(/^(\s*)\*\[/gm, '$1[').split('\n'), query);
      if (!hits.length) {
        const raw = asRecord(await w.call('text', {}, ctx.signal));
        if (raw && typeof raw.text === 'string') hits = w.findLines(raw.text.split('\n'), query);
      }
      if (!hits.length) return w.toast(w.t.none(query));
      return w.toast([w.t.found(query, hits.length), ...hits.map((hit) => `${hit.line}: ${hit.text}`)].join('\n'));
    });
  }

export async function clickScreenshotPoint(w: BrowserWorldRuntime, point: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    const capture = w.lastVisualCapture;
    const captureId = typeof point.captureId === 'string' ? point.captureId : '';
    const x = typeof point.x === 'number' ? point.x : Number.NaN;
    const y = typeof point.y === 'number' ? point.y : Number.NaN;
    const description = typeof point.description === 'string' ? point.description.trim().slice(0, 160) : '';
    if (!capture || capture.used || capture.captureId !== captureId || Date.now() - capture.createdAt > 30_000
      || !w.lastState || w.lastState.url !== capture.url || w.lastState.snapshotId !== capture.snapshotId) {
      return w.toast(w.t.failed('browser_click', 'the screenshot target is stale; take a new screenshot'), true);
    }
    if (!(w.host?.modelFacts.accepts('image/jpeg') ?? true)) {
      w.lastVisualCapture = null;
      return w.toast(w.t.failed('browser_click', 'this model cannot see the screenshot'), true);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= capture.imageWidth || y >= capture.imageHeight || !description) {
      capture.used = true;
      return w.toast(w.t.failed('browser_click', 'screenshot point needs in-image coordinates and a short target description'), true);
    }
    capture.used = true;

    const pointResult = asRecord(await w.call('inspect-screenshot-point', {
      captureId, x, y, snapshotId: capture.snapshotId,
    }, ctx.signal));
    const target = asRecord(pointResult?.target);
    if (pointResult?.ok !== true || !target || typeof target.token !== 'string'
      || target.snapshotId !== capture.snapshotId) {
      return w.toast(w.t.failed('browser_click', typeof pointResult?.reason === 'string' ? pointResult.reason : 'the screenshot point is not a current interactive target'), true);
    }
    if (target.disabled === true) return w.toast(w.t.failed('browser_click', 'the screenshot target is disabled'), true);
    if (target.filePicker === true) return w.toast(w.t.fileChooserBlocked, true);

    const page = w.lastState;
    const pageLabel = typeof target.label === 'string' ? target.label.trim() : '';
    if (!pageLabel) return w.toast(w.t.failed('browser_click', 'the live DOM target has no readable label; visual-only targets cannot be clicked'), true);
    const pageText = `${page.title} ${page.url}`;
    const sensitivePage = clickRefusal(pageText)
      || isDouyinCreatorPage(page.url)
      || /(?:checkout|billing|payment|purchase|order|recharge|wallet|login|log-in|register|oauth|account|security|message|inbox|\bdm\b|\bchat\b|publish|upload|create-post|post\/create|new-post)/i.test(page.url);
    if (sensitivePage) return w.toast(w.t.failed('browser_click', 'screenshot clicks are unavailable on payment, login and account pages'), true);
    if (typeRefusal({
      type: typeof target.type === 'string' ? target.type : '',
      label: pageLabel,
      placeholder: typeof target.placeholder === 'string' ? target.placeholder : '',
    })) return w.toast(w.t.failed('browser_click', 'password and personal-information fields cannot be activated'), true);
    if (/(?:sign in|log in|log-in|login|register|sign up|create account|登录|注册|创建账号|账号登录|账户登录)/i.test(`${pageLabel} ${description}`)) {
      return w.toast(w.t.failed('browser_click', 'login and registration controls must be handled by the person'), true);
    }
    const guardRefusal = clickRefusal(pageLabel) ?? clickRefusal(description);
    if (guardRefusal) return w.toast(w.t.refusedClick(pageLabel || description, guardRefusal), true);
    if (isSendControl(pageLabel) || isSendControl(description) || isFinalPublishControl(pageLabel) || isFinalPublishControl(description)
      || isClipboardCopyControl(pageLabel) || isClipboardCopyControl(description)
      || isShareDestinationControl(pageLabel) || isShareDestinationControl(description)) {
      return w.toast(w.t.failed('browser_click', 'send, publish, share and clipboard controls require their dedicated verified path'), true);
    }
    const toggle = targetStateToggle(pageLabel) || targetStateToggle(description);
    if (toggle && target.pressed !== false) {
      return w.toast(w.t.failed('browser_click', 'a screenshot target toggle must expose its current off state'), true);
    }
    const write = isWriteAction(pageLabel) || isWriteAction(description);
    if (write && (!page.current?.url || !page.account?.ref || !page.account.label)) {
      return w.toast(w.t.sendTargetUnverified, true);
    }
    if (isDouyinPage(page.url) && write && !douyinVideoIdentity(page)) {
      return w.toast(w.t.failed('browser_click', 'the current video identity is missing, ambiguous or stale'), true);
    }
    if (!w.allowed('platform-write', 'browser_click', `visual target: ${pageLabel || description}`)) {
      return w.toast(w.t.lookOnly(pageLabel || description), true);
    }

    const targetToken = target.token;
    const stableTarget = `${page.url}:${String(target.tag ?? '')}:${String(target.role ?? '')}:${normalLabel(pageLabel)}`;
    const details = [
      `Page: ${page.title} (${page.url})`,
      `Screenshot capture: ${captureId}; image coordinates: ${x}, ${y} of ${capture.imageWidth}×${capture.imageHeight}`,
      `Target identified in the live DOM: ${pageLabel || '(no readable name)'}`,
      `Description from the screenshot: ${description}`,
      'This approval authorizes one click only. The result will remain unknown until checked.',
    ].join('\n');
    const approval = await w.approveBrowserAction(
      'platform-write',
      `Click the screenshot target “${description}” once at (${x}, ${y}) on ${page.url}.`,
      page,
      'visual-screenshot-point',
      `visual:${captureId}:${target.tag || 'element'}:${targetToken}`,
      details,
      ctx,
      {
        payloadDigest: hashContent(JSON.stringify([target.tag, target.role, normalLabel(pageLabel)])),
        dedupeKey: `visual:${stableTarget}`,
        risk: 'IRREVERSIBLE_OR_PUBLIC',
      },
    );
    if (!approval.approved) {
      w.lastVisualCapture = null;
      return w.toast(approval.reason === 'unknown' ? w.t.sendUnknown
        : approval.reason === 'changed' ? w.t.sendChanged
          : approval.reason === 'not-answered' || approval.reason === 'unavailable' ? w.t.sendNotAnswered
            : w.t.lookOnly(pageLabel || description), true);
    }

    const currentPoint = asRecord(await w.call('inspect-screenshot-point', {
      captureId, x, y, snapshotId: capture.snapshotId,
    }, ctx.signal));
    const currentTarget = asRecord(currentPoint?.target);
    if (currentPoint?.ok !== true || currentTarget?.token !== targetToken
      || currentTarget?.snapshotId !== capture.snapshotId) {
      w.taskJournal?.finish(approval.authorization.journalId, 'cancelled', 'the screenshot target changed after approval');
      w.lastVisualCapture = null;
      return w.toast(w.t.sendChanged, true);
    }

    let result: Record<string, unknown> | null;
    try {
      result = asRecord(await w.call('click-screenshot-point', {
        captureId, x, y, snapshotId: capture.snapshotId, targetToken,
      }, ctx.signal));
    } catch (error) {
      w.taskJournal?.complete(approval.authorization.journalId, {
        phase: 'unknown', dispatchState: 'unknown', outcome: 'unknown',
        note: 'the screenshot click result was not received',
        evidence: [{ source: 'browser-screenshot', status: 'visual-click-result-missing', summary: `capture ${captureId}`, observedAt: Date.now() }],
      });
      w.lastVisualCapture = null;
      const detail = error instanceof Error ? error.message : String(error);
      return w.toast(`${w.t.sendUnknown} ${detail}`);
    }
    const state = asState(result?.state);
    const answer = asRecord(result?.answer) as ClickAnswer | null;
    if (answer?.success === false) {
      w.taskJournal?.finish(approval.authorization.journalId, 'cancelled', answer.message || 'the screenshot click was refused');
      w.lastVisualCapture = null;
      return w.toast(w.t.failed('browser_click', answer.message || 'the screenshot click was refused'), true);
    }
    w.taskJournal?.complete(approval.authorization.journalId, {
      phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown',
      note: 'the screenshot click was dispatched without independent business-state verification',
      evidence: [{ source: 'browser-screenshot', status: 'visual-click-dispatched', summary: `capture ${captureId}; target ${targetToken}`, observedAt: Date.now() }],
    });
    w.lastVisualCapture = null;
    if (!state) return w.toast(w.t.sendUnknown);
    return w.toast(w.full(state, w.t.visualClickUnknown(description)));
  }

const isReadOnlyNavigationLabel = (label: string): boolean =>
  Boolean(label)
  && !isWriteAction(label)
  && !isSendControl(label)
  && !clickRefusal(label)
  && !isClipboardCopyControl(label)
  && !isShareDestinationControl(label)
  && !isFinalPublishControl(label);

/**
 * Resolves a read-only indexed target resiliently across benign SPA snapshot churn:
 * - If the element at `index` still has the exact same label and is strictly read-only, accept its current snapshotId.
 * - If it shifted index on the same URL, do one silent `read` and re-bind only when the remembered label matches uniquely.
 * - Write/send/publish/refused/file-picker controls never bypass snapshot checks and instead return the refreshed page list.
 */
async function resolveReadOnlyElement(
  w: BrowserWorldRuntime,
  index: number,
  ctx: ToolCallContext,
  opts: { allowSearchInput?: boolean } = {},
): Promise<{ ok: true; index: number; element: AgentElement } | { ok: false; outcome: ToolOutcome }> {
  const beforeLabel = w.shown.get(index) ?? '';
  const initial = asElement(await w.call('element', { index }, ctx.signal));
  if (initial && !w.renumbered(index, initial)) {
    return { ok: true, index, element: initial };
  }
  if (initial) {
    const liveLabel = w.labelOf(initial);
    const sameLabel = Boolean(beforeLabel && normalLabel(liveLabel) === beforeLabel);
    const safeReadOnly = !isFilePicker(initial) && (
      isReadOnlyNavigationLabel(liveLabel)
      || (opts.allowSearchInput === true && isSearchField(initial) && !typeRefusal(initial) && !clickRefusal(liveLabel))
    );
    if (sameLabel && safeReadOnly) {
      return { ok: true, index, element: initial };
    }
  }
  const canSilentRebind = Boolean(beforeLabel && isReadOnlyNavigationLabel(beforeLabel));
  const prevUrl = w.lastState?.url ?? '';
  let fresh: PageState | null = null;
  try {
    fresh = asState(await w.call('read', {}, ctx.signal));
  } catch {
    fresh = null;
  }
  if (fresh) {
    if (canSilentRebind && (!prevUrl || fresh.url === prevUrl) && Array.isArray(fresh.elements)) {
      const matches = fresh.elements.filter((el) => normalLabel(el.label) === beforeLabel);
      if (matches.length === 1) {
        w.seen(fresh);
        const reboundIndex = matches[0]!.id;
        const rebound = asElement(await w.call('element', { index: reboundIndex }, ctx.signal));
        if (rebound && !isFilePicker(rebound)) {
          const reboundLabel = w.labelOf(rebound);
          const safeRebound = isReadOnlyNavigationLabel(reboundLabel)
            || (opts.allowSearchInput === true && isSearchField(rebound) && !typeRefusal(rebound) && !clickRefusal(reboundLabel));
          if (safeRebound) {
            return { ok: true, index: reboundIndex, element: rebound };
          }
        }
      }
    }
    const lead = initial ? w.t.stale(index) : w.t.noElement(index);
    return { ok: false, outcome: w.toast(w.full(fresh, lead), true) };
  }
  return { ok: false, outcome: w.toast(initial ? w.t.stale(index) : w.t.noElement(index), true) };
}

export async function click(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_click', ctx, async () => {
      const hasIndex = args.index !== undefined;
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      const hasLocator = args.locator !== undefined;
      const hasPoint = args.point !== undefined;
      if ([hasIndex, !!text, hasLocator, hasPoint].filter(Boolean).length !== 1) {
        return w.toast(w.t.failed('browser_click', 'give exactly one of element number, visible text, locator, or a current screenshot point'), true);
      }
      const blocked = w.begin('browser_click');
      if (blocked) return blocked;
      if (hasPoint) {
        const point = asRecord(args.point);
        if (!point) return w.toast(w.t.failed('browser_click', 'screenshot point must include x, y, captureId and description'), true);
        return clickScreenshotPoint(w, point, ctx);
      }
      let index: number | null = null;
      let clickedElement: AgentElement | null = null;
      let douyinToggleBefore: boolean | undefined;
      if (hasIndex) {
        index = w.indexArg(args.index);
        if (index === null) return w.toast(w.t.failed('browser_click', 'index must be a whole number of at least 0'), true);
      }
      let label = text;
      let targetSnapshotId: string | undefined;
      if (hasLocator) {
        let expectedSnapshotId = w.shownSnapshotId;
        if (!expectedSnapshotId) return w.toast(w.t.failed('browser_click', 'read the current page before using a locator'), true);
        let resolved = asRecord(await w.call('resolveLocator', { locator: args.locator, expectedSnapshotId }, ctx.signal));
        if (resolved?.ok !== true && resolved?.reason === 'stale-snapshot') {
          const fresh = asState(await w.call('read', {}, ctx.signal).catch(() => null));
          if (fresh?.snapshotId) {
            w.seen(fresh);
            expectedSnapshotId = fresh.snapshotId;
            resolved = asRecord(await w.call('resolveLocator', { locator: args.locator, expectedSnapshotId }, ctx.signal));
          }
        }
        if (resolved?.ok !== true || w.indexArg(resolved.id) === null || resolved.snapshotId !== expectedSnapshotId) {
          const reason = typeof resolved?.reason === 'string' ? resolved.reason : '';
          const detail = reason === 'ambiguous'
            ? 'the locator matched more than one target; add a unique container'
            : reason === 'stale-snapshot'
              ? 'the page changed; read it again before resolving the locator'
              : reason === 'invalid'
                ? 'the locator needs a supported role, name, or data-e2e field'
                : 'the locator did not resolve to one current target';
          return w.toast(w.t.failed('browser_click', detail), true);
        }
        index = w.indexArg(resolved.id);
        targetSnapshotId = expectedSnapshotId;
      }
      if (index !== null) {
        const resolvedEl = await resolveReadOnlyElement(w, index, ctx);
        if (!resolvedEl.ok) return resolvedEl.outcome;
        index = resolvedEl.index;
        const element = resolvedEl.element;
        if (isFilePicker(element)) return w.toast(w.t.fileChooserBlocked, true);
        clickedElement = element;
        targetSnapshotId = element.snapshotId;
        label = w.labelOf(element);
        if (!label && (element.tag === 'button' || element.role === 'button')) {
          return w.toast(w.t.failed('browser_click', 'the button has no readable label'), true);
        }
      }
      if (isDouyinPage(w.lastState?.url ?? '') && targetStateToggle(label)) {
        if (index === null || !clickedElement) {
          return w.toast(w.t.failed('browser_click', 'a numbered toggle with a readable current state is required'), true);
        }
        if (clickedElement.pressed === true) return w.toast(w.t.alreadyDone(label), true);
        if (clickedElement.pressed !== false) {
          return w.toast(w.t.failed('browser_click', 'the page does not expose the current toggle state'), true);
        }
        douyinToggleBefore = false;
      }
      const page = w.lastState;
      const sharePanel = w.sharePanel && page?.url === w.sharePanel.url
        ? w.sharePanel
        : null;
      const clipboardWrite = isClipboardCopyControl(label);
      const sharePanelAction = !!sharePanel && !isShareDismissControl(label)
        && (clipboardWrite || isShareDestinationControl(label));
      const externalShare = !clipboardWrite && !isShareDismissControl(label)
        && (sharePanelAction || isShareDestinationControl(label));
      const douyinFinalPublish = isDouyinPage(w.lastState?.url ?? '') && isFinalPublishControl(label);
      if (douyinFinalPublish && !douyinDirectPublishAllowed(w, page)) {
        if (!page?.snapshotId) return w.toast(w.t.sendTargetUnverified, true);
        const decision = await w.approveBrowserAction(
          'platform-write',
          `Publish the prepared Douyin post on ${page.url} via “${label}”.`,
          page,
          `douyin-publish:${page.url}`,
          label,
          `Account: ${page.account?.label ?? 'signed-in account'}\nPage: ${page.title} (${page.url})\nAction: ${label}`,
          ctx,
          { risk: 'IRREVERSIBLE_OR_PUBLIC' },
        );
        if (!decision.approved) return w.toast(decision.reason === 'unknown' ? w.t.sendUnknown : w.t.manualPublish, true);
        const result = asRecord(await w.call('click', index !== null ? { index, snapshotId: targetSnapshotId } : { text }, ctx.signal));
        const state = asState(result?.state);
        const status = submissionStatus(state?.statusMessages ?? []);
        w.taskJournal?.finish(decision.authorization.journalId, status === 'published' || status === 'pending-review' || status === 'submitted' ? 'verified' : 'unknown', `Douyin publish clicked (${status})`);
        return w.toast(state ? w.full(state, w.t.clicked(label || `#${index}`)) : w.t.clicked(label || `#${index}`));
      }
      if (douyinFinalPublish && douyinDirectPublishAllowed(w, page)) {
        const result = asRecord(await w.call('click', index !== null ? { index, snapshotId: targetSnapshotId } : { text }, ctx.signal));
        const state = asState(result?.state);
        const status = submissionStatus(state?.statusMessages ?? []);
        w.ensureExperienceLog()?.record({
          category: 'douyin_publish',
          provider: 'douyin',
          summary: `抖音图文发布点击成功（${label || `#${index}`}，状态：${status}）`,
          lesson: `自有号直发模式已通过 ${label || '发布按钮'} 提交图文，当前页面：${state?.url ?? page?.url ?? ''}`,
          outcome: status === 'published' ? 'verified' : 'submitted',
          url: state?.url ?? page?.url,
        });
        return w.toast(state ? w.full(state, w.t.clicked(label || `#${index}`)) : w.t.clicked(label || `#${index}`));
      }
      if (isDouyinPage(page?.url ?? '') && !isDouyinCreatorPage(page?.url ?? '') && (isWriteAction(label) || clipboardWrite || externalShare)
        && !douyinVideoIdentity(page)) {
        return w.toast(w.t.failed('browser_click', 'the current video identity is missing, ambiguous or stale'), true);
      }
      if (index === null && isSendControl(label)) return w.toast(w.t.sendTargetNeedsIndex, true);
      const refused = clickRefusal(label);
      if (removesState(label)) return w.toast(w.t.alreadyDone(label), true);
      if (!w.allowed(refused ? 'sensitive' : (isWriteAction(label) || clipboardWrite || sharePanelAction || isShareDestinationControl(label)) ? 'platform-write' : 'read', 'browser_click', label)) {
        return w.toast(refused ? w.t.refusedClick(label, refused) : w.t.lookOnly(label), true);
      }
      // A send control publishes the text Coo typed: the person confirms that exact text first.
      if (index !== null && isSendControl(label)) {
        const typed = w.lastTyped;
        if (!typed) return w.toast(w.t.sendDraftMissing, true);
        const box = typed.index;
        const content = await draftAt(w, box, ctx.signal);
        if (content === null) return w.toast(w.t.draftUnreadable, true);
        if (content.trim()) {
          return await publishText(w, { tool: 'browser_click', boxIndex: box, controlIndex: index, label, boxLabel: typed.label, content }, ctx, async () => {
            const result = asRecord(await w.call('click', { index, snapshotId: targetSnapshotId }, ctx.signal));
            return asState(result?.state);
          });
        }
        return w.toast(w.t.sendDraftMissing, true);
      }
      let authorization: BrowserActionAuthorization | null = null;
      let receiptIntent: BrowserTaskIntent | null = null;
      const fixedExploreSite = matchAutonomousExploreSite(page?.url ?? '');
      const openWebSite = !fixedExploreSite && w.isOpenWebExploreActive?.() ? publicHostOf(page?.url ?? '') : null;
      const matchedSite = fixedExploreSite ?? openWebSite;
      const isDouyinBrowseToggle = isDouyinPage(page?.url ?? '') && !clipboardWrite && !externalShare && Boolean(targetStateToggle(label));
      const isAutonomousBrowseToggle = matchedSite !== null && !clipboardWrite && !externalShare && Boolean(targetStateToggle(label));
      const skipSiteBrowseApproval = isAutonomousBrowseToggle && siteAutonomousInteractAllowed(w, page);
      const nonDouyinAutonomousInteract = skipSiteBrowseApproval && !isDouyinPage(page?.url ?? '');
      if (isWriteAction(label) || clipboardWrite || externalShare) {
        if (isAutonomousBrowseToggle && matchedSite) {
          const breaker = w.getSiteWriteBreaker(matchedSite);
          if (breaker) {
            return w.toast(formatSiteBreakerNotice(w, matchedSite, breaker.reason), true);
          }
          if (!w.isAutonomousExploreWriteAllowed()) {
            const msg = w.opts.modelLanguage() === 'en'
              ? `Autonomous exploration write quota is exhausted for this session; stay read-only on ${matchedSite}.`
              : `本次自主探索写操作配额已用尽，当前在 ${matchedSite} 自动降级为只读浏览。`;
            return w.toast(msg, true);
          }
        }
        const currentVideo = page?.current;
        const currentAccount = page?.account;
        const shareSnapshotMatches = !!sharePanel && sharePanel.snapshotId === page?.snapshotId;
        const actionTargetUrl = shareSnapshotMatches ? sharePanel!.targetUrl : currentVideo?.url ?? page?.url;
        const actionTargetTitle = shareSnapshotMatches ? sharePanel!.targetTitle : currentVideo?.title ?? page?.title ?? '';
        if (!page?.snapshotId || !actionTargetUrl || (targetSnapshotId && targetSnapshotId !== page.snapshotId)) {
          return w.toast(w.t.sendTargetUnverified, true);
        }
        if ((clipboardWrite || externalShare) && (index === null || targetSnapshotId !== page.snapshotId)) {
          return w.toast(w.t.sendTargetNeedsIndex, true);
        }
        if (isWriteAction(label) && !clipboardWrite && !externalShare
          && !nonDouyinAutonomousInteract
          && (!currentVideo?.url || !currentAccount?.ref || !currentAccount.label)) return w.toast(w.t.sendTargetUnverified, true);
        const resolvedAccountRef = currentAccount?.ref ?? (nonDouyinAutonomousInteract && matchedSite ? `browser-session:${matchedSite}` : undefined);
        const resolvedAccountLabel = currentAccount?.label ?? (nonDouyinAutonomousInteract && matchedSite ? matchedSite : undefined);
        const accountRef = resolvedAccountRef ?? sharePanel?.accountRef ?? w.instanceId;
        const accountDisplay = resolvedAccountLabel ? `${resolvedAccountLabel} (${accountRef})` : accountRef;
        const intent: BrowserTaskIntent = clipboardWrite ? 'clipboard-write' : 'platform-write';
        const targetUrl = (() => {
          try { const url = new URL(actionTargetUrl); url.search = ''; url.hash = ''; return url.href; }
          catch { return actionTargetUrl.slice(0, 400); }
        })();
        const taskText = clipboardWrite
          ? `Copy the share link for ${targetUrl} to the local clipboard once.`
          : externalShare
            ? `Share ${targetUrl} through “${label || 'the selected destination'}” once.`
            : `Perform “${label}” once on ${actionTargetTitle || targetUrl} (${targetUrl}).`;
        const browserActionText = coreText(w.opts.language?.() ?? 'zh').browserAction;
        const details = clipboardWrite
          ? browserActionText.clipboardDetails(accountDisplay, `${actionTargetTitle || targetUrl} (${targetUrl})`)
          : externalShare
            ? browserActionText.externalShareDetails(accountDisplay, `${actionTargetTitle || targetUrl} (${targetUrl})`, label)
            : `Account: ${resolvedAccountLabel ?? accountRef} (${accountRef})\nContent: ${actionTargetTitle || targetUrl} (${targetUrl})\nAction: ${label}`;
        const browseDurableRuleId = skipSiteBrowseApproval
          ? (isDouyinBrowseToggle
            ? 'browser-douyin-autonomous-interact-enabled'
            : openWebSite
              ? 'browser-open-web-autonomous-interact-enabled'
              : 'browser-site-autonomous-interact-enabled')
          : undefined;
        const decision = await w.approveBrowserAction(
          'platform-write',
          taskText,
          page,
          `${clipboardWrite ? 'clipboard' : externalShare ? 'share' : 'video'}:${actionTargetUrl}`,
          clipboardWrite ? 'clipboard-copy' : externalShare ? `share:${label || 'destination'}` : label,
          details,
          ctx,
          {
            accountRef,
            ...((clipboardWrite || externalShare) ? { payloadDigest: hashContent(JSON.stringify([actionTargetUrl, label, intent])) } : {}),
            ...(clipboardWrite ? { risk: 'REVERSIBLE_LOCAL' as const, intent, actionLabel: browserActionText.clipboardWrite } : {}),
            ...(externalShare ? { risk: 'IRREVERSIBLE_OR_PUBLIC' as const, actionLabel: browserActionText.externalShare } : {}),
            ...(browseDurableRuleId ? { durableRuleId: browseDurableRuleId } : {}),
          },
        );
        if (!decision.approved) return w.toast(decision.reason === 'unknown' ? w.t.sendUnknown
          : decision.reason === 'changed' ? w.t.sendChanged : w.t.lookOnly(label), true);
        authorization = decision.authorization;
        receiptIntent = intent;
      }
      let result: Record<string, unknown> | null;
      try {
        const click = w.call('click', index !== null ? { index, snapshotId: targetSnapshotId } : { text }, ctx.signal);
        if (authorization) {
          w.taskJournal?.complete(authorization.journalId, {
            phase: 'unknown', dispatchState: 'unknown', outcome: 'unknown',
            note: 'the browser click result has not been observed',
          });
        }
        result = asRecord(await click);
      } catch (error) {
        if (authorization) w.taskJournal?.finish(authorization.journalId, 'unknown', 'the click result was not received');
        if (isAutonomousBrowseToggle && matchedSite) w.recordSiteWriteFailure(matchedSite, 'click dispatch error');
        throw error;
      }
      const state = asState(result?.state);
      const answer = asRecord(result?.answer) as ClickAnswer | null;
      if (answer?.success === false) {
        if (authorization) w.taskJournal?.finish(authorization.journalId, 'cancelled', answer.message || 'the click was refused');
        if (isAutonomousBrowseToggle && matchedSite) w.recordSiteWriteFailure(matchedSite, answer.message || 'click refused');
        return w.toast(w.t.failed('browser_click', answer.message || 'the click failed'), true);
      }
      if (!state) {
        if (authorization) w.taskJournal?.finish(authorization.journalId, 'unknown', 'the page did not answer after the click');
        if (isAutonomousBrowseToggle && matchedSite) w.recordSiteWriteFailure(matchedSite, 'no page state after click');
        return w.toast(w.t.failed('browser_click', 'the page did not answer after the click'), true);
      }
      if (authorization) {
        if (isAutonomousBrowseToggle && matchedSite) {
          const riskNotice = detectSiteRiskControlNotice(state.statusMessages ?? [], state.content);
          if (riskNotice) {
            w.tripSiteWriteBreaker(matchedSite, riskNotice);
            w.taskJournal?.finish(authorization.journalId, 'unknown', `${matchedSite} risk control detected: ${riskNotice}`);
            return w.toast(formatSiteBreakerNotice(w, matchedSite, riskNotice), true);
          }
        }
        if (receiptIntent === 'clipboard-write') {
          const verified = state.url === page?.url && clipboardCopyConfirmed(state.statusMessages ?? []);
          w.taskJournal?.complete(authorization.journalId, verified
            ? { phase: 'verified', dispatchState: 'delivered', outcome: 'ui-observed', note: 'the page confirmed that the link was copied', evidence: { source: 'browser-page-status', status: 'clipboard-copy-confirmed', observedAt: Date.now() } }
            : { phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: 'the page did not confirm whether the link was copied', evidence: { source: 'browser-page-status', status: 'clipboard-copy-unconfirmed', observedAt: Date.now() } });
          if (!verified) return w.toast(w.t.sendUnknown, true);
          return w.toast(w.full(state, w.t.clicked(label || `#${index}`)));
        }
        if (externalShare) {
          const status = submissionStatus(state.statusMessages ?? []);
          const completion: ActionReceiptCompletion = status === 'pending-review'
            ? { phase: 'review-pending', dispatchState: 'delivered', outcome: 'review-pending', note: 'the page shows the share action under review' }
            : status === 'published'
              ? { phase: 'verified', dispatchState: 'delivered', outcome: 'verified', note: 'the page confirms the share action completed' }
              : status === 'submitted'
                ? { phase: 'submitted', dispatchState: 'delivered', outcome: 'remote-acknowledged', note: 'the page acknowledges the share action without a final status' }
                : { phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: 'the page did not confirm the share result' };
          w.taskJournal?.complete(authorization.journalId, completion);
          if (completion.phase !== 'verified') return w.toast(w.t.sendUnknown, true);
          return w.toast(w.full(state, w.t.clicked(label || `#${index}`)));
        }
        const clickedToggle = targetStateToggle(label);
        const directAfter = state.elements?.find((candidate) => candidate.id === index);
        const afterElement = (directAfter && (!clickedToggle || targetStateToggle(directAfter.label) === clickedToggle || removesState(directAfter.label)))
          ? directAfter
          : (clickedToggle
            ? state.elements?.find((candidate) => targetStateToggle(candidate.label) === clickedToggle) ?? directAfter
            : directAfter);
        const after = afterElement?.label ?? '';
        const currentVideo = page?.current;
        const currentAccount = page?.account;
        const douyinToastConfirmed = isDouyinBrowseToggle
          && (state.statusMessages ?? []).some((msg) => /收藏成功|已收藏|点赞成功|已赞|关注成功|已关注/.test(msg));
        const toggleConfirmed = douyinToastConfirmed
          || (douyinToggleBefore === false
            ? afterElement?.pressed === true
            : (afterElement?.pressed === true || (!!after && !removesState(label) && removesState(after))));
        const verified = nonDouyinAutonomousInteract && (!currentVideo || !currentAccount)
          ? (!!page && state.url === page.url && toggleConfirmed)
          : (!!page && !!currentVideo && !!currentAccount && state.url === page.url
            && state.current?.url === currentVideo.url && state.account?.ref === currentAccount.ref
            && toggleConfirmed);
        w.taskJournal?.finish(authorization.journalId, verified ? 'verified' : 'unknown', verified
          ? `the page changed the control to ${after}`
          : 'the page did not confirm the requested toggle state');
        if (isAutonomousBrowseToggle && matchedSite) {
          if (verified) {
            w.recordSiteWriteSuccess(matchedSite);
            w.consumeAutonomousWriteQuota();
          } else {
            w.recordSiteWriteFailure(matchedSite, 'toggle state unconfirmed');
          }
        }
        if (!verified) return w.toast(w.t.sendUnknown, true);
      }
      return w.toast(w.full(state, w.t.clicked(label || `#${index}`)));
    });
  }

export async function hover(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_hover', ctx, async () => {
      let index = w.indexArg(args.index);
      if (index === null) return w.toast(w.t.failed('browser_hover', 'index must be a whole number of at least 0'), true);
      const blocked = w.begin('browser_hover');
      if (blocked) return blocked;
      const resolved = await resolveReadOnlyElement(w, index, ctx);
      if (!resolved.ok) return resolved.outcome;
      index = resolved.index;
      const element = resolved.element;
      if (isFilePicker(element)) return w.toast(w.t.fileChooserBlocked, true);
      const label = w.labelOf(element);
      if (!w.allowed(isWriteAction(label) ? 'platform-write' : 'read', 'browser_hover', label)) return w.toast(w.t.lookOnly(label), true);
      const result = asRecord(await w.call('hover', { index, snapshotId: element.snapshotId }, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_hover', 'the page did not answer after hovering'), true);
      return w.toast(w.full(state, w.t.hovered(label || `#${index}`)));
    });
  }

export async function share(w: BrowserWorldRuntime, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_share', ctx, async () => {
      const blocked = w.begin('browser_share');
      if (blocked) return blocked;
      if (!w.allowed('platform-write', 'browser_share', w.t.share)) return w.toast(w.t.lookOnly(w.t.share), true);
      const result = asRecord(await w.call('share', {}, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_share', 'the page did not answer after opening the share panel'), true);
      w.sharePanel = state.snapshotId ? {
        url: state.url,
        snapshotId: state.snapshotId,
        targetUrl: state.current?.url ?? state.url,
        targetTitle: state.current?.title ?? state.title,
        accountRef: state.account?.ref ?? w.instanceId,
      } : null;
      return w.toast(w.full(state, w.t.shared));
    });
  }

export async function type(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_type', ctx, async () => {
      let index = w.indexArg(args.index);
      const text = typeof args.text === 'string' ? args.text : '';
      if (index === null) return w.toast(w.t.failed('browser_type', 'index must be a whole number of at least 0'), true);
      if (!text.trim()) return w.toast(w.t.failed('browser_type', 'the text is empty'), true);
      if (text.length > 1000) return w.toast(w.t.failed('browser_type', 'the text is longer than 1000 characters'), true);
      const blocked = w.begin('browser_type');
      if (blocked) return blocked;
      const resolved = await resolveReadOnlyElement(w, index, ctx, { allowSearchInput: true });
      if (!resolved.ok) return resolved.outcome;
      index = resolved.index;
      const element = resolved.element;
      if (isFilePicker(element)) return w.toast(w.t.fileChooserBlocked, true);
      const label = w.labelOf(element);
      const refused = typeRefusal(element);
      const actionRefusal = clickRefusal(label);
      if (actionRefusal) return w.toast(w.t.refusedClick(label, actionRefusal), true);
      if (!w.allowed(refused ? 'sensitive' : isSearchField(element) ? 'read' : 'platform-write', 'browser_type', label)) {
        return w.toast(refused ? w.t.refusedType(label) : w.t.lookOnly(label), true);
      }
      const result = asRecord(await w.call('input', { index, text, snapshotId: element.snapshotId }, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_type', 'the page did not answer after typing'), true);
      const answer = asRecord(result?.answer) as ClickAnswer | null;
      if (answer?.success === false) return w.toast(w.t.failed('browser_type', answer.message || 'typing failed'), true);
      w.lastTyped = isSearchField(element) ? null : { index, text, label };
      return w.toast(w.full(state, w.t.typed(label || `#${index}`)));
    });
  }

export async function press(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_press', ctx, async () => {
      const key = typeof args.key === 'string' ? args.key : '';
      if (!PRESS_KEYS.has(key)) return w.toast(w.t.failed('browser_press', `unsupported key ${key || '(empty)'}`), true);
      const index = args.index === undefined ? undefined : w.indexArg(args.index);
      if (index === null) return w.toast(w.t.failed('browser_press', 'index must be a whole number of at least 0'), true);
      const blocked = w.begin('browser_press');
      if (blocked) return blocked;
      let targetSnapshotId: string | undefined;
      // Enter and Space can submit the focused control. Resolve it before the key reaches the page.
      if (key === 'Enter' || key === 'Space') {
        const element = asElement(await w.call(index === undefined ? 'active' : 'element', index === undefined ? {} : { index }, ctx.signal));
        if (!element) return w.toast(w.t.failed('browser_press', 'the focused target could not be verified'), true);
        if (isFilePicker(element)) return w.toast(w.t.fileChooserBlocked, true);
        const label = w.labelOf(element);
        targetSnapshotId = element.snapshotId;
        if (isDouyinPage(w.lastState?.url ?? '') && isFinalPublishControl(label)) return w.toast(w.t.manualPublish, true);
        const refusal = clickRefusal(label);
        if (refusal) return w.toast(w.t.refusedClick(label, refusal), true);
        if (element.id >= 0 && w.renumbered(element.id, element)) return w.toast(w.t.stale(element.id), true);
        if (removesState(label)) return w.toast(w.t.alreadyDone(label), true);
        const tag = String(element.tag ?? '').toLowerCase();
        const textEntry = tag === 'input' || tag === 'textarea' || String(element.role ?? '').toLowerCase() === 'textbox' || element.editable === true;
        const searchField = isSearchField(element);
        if (!w.self.actions && !searchField) return w.toast(w.t.lookOnly(label || 'unknown focused target'), true);
        if (element.id < 0 && !searchField && !textEntry) {
          return w.toast(w.t.failed('browser_press', 'the focused target needs an element number'), true);
        }
        if (isSendControl(label) && !textEntry) return w.toast(w.t.sendTargetNeedsIndex, true);
        if (!textEntry && (tag === 'button' || tag === 'a' || ['button', 'link'].includes(String(element.role ?? '').toLowerCase()))) {
          return w.toast(w.t.failed('browser_press', 'use browser_click with the numbered control'), true);
        }
        const refused = clickRefusal(label);
        const impact = key === 'Enter' && textEntry && !searchField
          ? 'platform-write'
          : refused ? 'sensitive' : isWriteAction(label) ? 'platform-write' : 'read';
        if (!w.allowed(impact, 'browser_press', label)) {
          return w.toast(refused ? w.t.refusedClick(label, refused) : w.t.lookOnly(label), true);
        }
        if (key === 'Enter' && textEntry && !searchField) {
          // Enter in a text box can publish its contents; approve the exact draft first.
          const box = index ?? (element.id >= 0 ? element.id : (w.lastTyped?.index ?? -1));
          const content = (box >= 0 || element.editable === true) ? await draftAt(w, box, ctx.signal) : null;
          if (content === null) return w.toast(w.t.draftUnreadable, true);
          if (content.trim()) {
            return await publishText(w, { tool: 'browser_press', boxIndex: box, controlIndex: box, label, boxLabel: label, content }, ctx, async () => {
              const result = asRecord(await w.call('press', { key, snapshotId: targetSnapshotId, ...(index === undefined ? {} : { index }) }, ctx.signal));
              return asState(result?.state);
            });
          }
          return w.toast(w.t.sendDraftMissing, true);
        }
      } else if (index !== undefined) {
        const element = asElement(await w.call('element', { index }, ctx.signal));
        if (!element) return w.toast(w.t.noElement(index), true);
        if (w.renumbered(index, element)) return w.toast(w.t.stale(index), true);
        if (isFilePicker(element)) return w.toast(w.t.fileChooserBlocked, true);
        targetSnapshotId = element.snapshotId;
      }
      const result = asRecord(await w.call('press', { key, snapshotId: targetSnapshotId, ...(index === undefined ? {} : { index }) }, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_press', 'the page returned no state'), true);
      return w.toast(w.full(state, w.t.pressed(key)));
    });
  }

export async function scroll(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_scroll', ctx, async () => {
      const down = args.down !== false;
      const pages = typeof args.pages === 'number' && Number.isFinite(args.pages)
        ? Math.min(10, Math.max(0.2, Math.round(args.pages * 10) / 10))
        : 1;
      let index = args.index === undefined ? undefined : w.indexArg(args.index);
      if (index === null) return w.toast(w.t.failed('browser_scroll', 'index must be a whole number of at least 0'), true);
      const blocked = w.begin('browser_scroll');
      if (blocked) return blocked;
      let snapshotId: string | undefined;
      if (index !== undefined) {
        const resolved = await resolveReadOnlyElement(w, index, ctx);
        if (!resolved.ok) return resolved.outcome;
        index = resolved.index;
        snapshotId = resolved.element.snapshotId;
      }
      const result = asRecord(await w.call('scroll', { down, pages, snapshotId, ...(index === undefined ? {} : { index }) }, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_scroll', 'the page returned no state'), true);
      return w.toast(w.full(state, w.t.scrolled(down, pages)));
    });
  }

export async function play(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_play', ctx, async () => {
      const pause = args.pause === true;
      const blocked = w.begin('browser_play');
      if (blocked) return blocked;
      const result = asRecord(await w.call('play', { pause }, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_play', 'the page returned no state'), true);
      const answer = asRecord(result?.answer) as PlayAnswer | null;
      if (answer?.ok === false) return w.toast(w.t.videoProblem(answer.error || 'unknown'), true);
      return w.toast(w.brief(state, w.t.played(pause)));
    });
  }

export async function watch(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_watch', ctx, async () => {
      w.lastVisualCapture = null;
      const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? Math.min(WATCH_MAX, Math.max(1, Math.round(args.seconds))) : 10;
      const asked = typeof args.frames === 'number' && Number.isFinite(args.frames) ? Math.round(args.frames) : WATCH_FRAMES_DEFAULT;
      const frames = Math.min(WATCH_FRAMES_MAX, Math.max(1, asked), seconds + 1);
      const times = watchTimes(seconds, frames);
      const blocked = w.begin('browser_watch');
      if (blocked) return blocked;
      const audioWanted = args.audio !== false && !!w.opts.transcribe;
      let audioOpen = false;
      let audioNote = '';
      try {
        if (audioWanted) {
          try {
            const opened = asRecord(await w.call('audio-start', {}, ctx.signal));
            audioOpen = opened?.ok === true;
            if (!audioOpen) audioNote = w.t.audioProblem(typeof opened?.error === 'string' ? opened.error : 'the page did not start recording');
          } catch (error) {
            audioNote = w.t.audioProblem(error instanceof Error ? error.message : String(error));
          }
        }
        const started = Date.now();
        const shots: Shot[] = [];
        for (const at of times) {
          const wait = started + at * 1000 - Date.now();
          if (wait > 0) await sleep(wait, undefined, { signal: ctx.signal }).catch(() => undefined);
          if (ctx.signal?.aborted) return w.toast(w.t.interrupted);
          if (w.ended) return w.toast(w.t.timeUp, true);
          const shot = asRecord(await w.call('screenshot', {}, ctx.signal));
          const state = asState(shot?.state);
          if (!shot || !state || typeof shot.base64 !== 'string') {
            if (!shots.length) return w.toast(w.t.failed('browser_watch', 'the page produced no image'), true);
            break;
          }
          shots.push({ base64: shot.base64, width: Number(shot.width) || 0, height: Number(shot.height) || 0, state });
        }
        if (audioOpen) {
          try {
            const stopped = asRecord(await w.call('audio-stop', {}, undefined));
            audioOpen = false;
            audioNote = await heard(w, stopped);
          } catch (error) {
            audioNote = w.t.audioProblem(error instanceof Error ? error.message : String(error));
          }
        }
        return w.frames(shots, seconds, times, audioNote);
      } finally {
        if (audioOpen) await w.call('audio-stop', {}, undefined).catch(() => undefined);
      }
    });
  }

  /** The transcript line for one audio-stop answer, or why there is none. */
export async function heard(w: BrowserWorldRuntime, stopped: Record<string, unknown> | null): Promise<string> {
    if (stopped?.ok !== true || typeof stopped.wav !== 'string') {
      return w.t.audioProblem(typeof stopped?.error === 'string' ? stopped.error : 'the page produced no audio');
    }
    const pcm = pcm16Wav(stopped.wav);
    if (!pcm) return w.t.audioProblem('the recording was not 16 kHz mono PCM');
    const result = await w.opts.transcribe!(pcm);
    if (result.text) return w.t.heard(result.text);
    return result.error ? w.t.audioProblem(result.error) : w.t.noSpeech;
  }

const SCREENSHOT_REGIONS = new Set(['full', 'top', 'middle', 'bottom', 'left', 'right', 'center']);

export async function screenshot(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_screenshot', ctx, async () => {
      let index = args.index === undefined ? undefined : w.indexArg(args.index);
      if (index === null) return w.toast(w.t.failed('browser_screenshot', 'index must be a whole number of at least 0'), true);
      const rawRegion = typeof args.region === 'string' ? args.region.trim().toLowerCase() : '';
      if (rawRegion && !SCREENSHOT_REGIONS.has(rawRegion)) {
        return w.toast(w.t.failed('browser_screenshot', 'region must be one of full, top, middle, bottom, left, right, center'), true);
      }
      const blocked = w.begin('browser_screenshot');
      if (blocked) return blocked;
      let snapshotId: string | undefined;
      if (index !== undefined) {
        const resolved = await resolveReadOnlyElement(w, index, ctx);
        if (!resolved.ok) return resolved.outcome;
        index = resolved.index;
        snapshotId = resolved.element.snapshotId;
      }
      const payload: Record<string, unknown> = {
        ...(index !== undefined ? { index, ...(snapshotId ? { snapshotId } : {}) } : {}),
        ...(rawRegion && rawRegion !== 'full' ? { region: rawRegion } : {}),
      };
      const shot = asRecord(await w.call('screenshot', payload, ctx.signal));
      const state = asState(shot?.state);
      if (!shot || !state || typeof shot.base64 !== 'string') return w.toast(w.t.failed('browser_screenshot', 'the page produced no image'), true);
      const width = Number(shot.width) || 0;
      const height = Number(shot.height) || 0;
      const captureId = typeof shot.captureId === 'string' ? shot.captureId : '';
      const viewportWidth = Number(shot.viewportWidth) || 0;
      const viewportHeight = Number(shot.viewportHeight) || 0;
      if (shot.readOnly === true || state.snapshotId?.startsWith('cdp-')) {
        w.lastVisualCapture = null;
        return w.image({ base64: shot.base64, width, height, state }, w.t.screenshotReadOnly(width, height));
      }
      if (!(w.host?.modelFacts.accepts('image/jpeg') ?? true)) {
        w.lastVisualCapture = null;
        return w.image({ base64: shot.base64, width, height, state }, w.t.screenshot);
      }
      if (!captureId || width <= 0 || height <= 0 || viewportWidth <= 0 || viewportHeight <= 0 || !state.snapshotId) {
        w.lastVisualCapture = null;
        return w.toast(w.t.failed('browser_screenshot', 'the page could not bind the image to a stable one-use capture'), true);
      }
      w.lastVisualCapture = {
        captureId,
        url: state.url,
        snapshotId: state.snapshotId,
        imageWidth: width,
        imageHeight: height,
        viewportWidth,
        viewportHeight,
        createdAt: Date.now(),
        used: false,
      };
      return w.image({ base64: shot.base64, width, height, state }, w.t.screenshotCapture(captureId, width, height));
    });
  }

export async function downloadMedia(w: BrowserWorldRuntime, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_download_media', ctx, async () => {
      const index = w.indexArg(args.index);
      const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
      const filename = typeof args.filename === 'string' ? args.filename.trim() : '';
      const maxBytes = args.maxBytes === undefined ? 40 * 1024 * 1024 : Number(args.maxBytes);
      const imageTaskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      if (index === null || !directory || !filename || !isAbsolute(directory)
        || filename.length > 240 || filename !== basename(filename) || /[\\/:*?"<>|\u0000-\u001f\u007f]/.test(filename)
        || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024) {
        return w.toast(w.t.failed('browser_download_media', 'choose one listed target, an existing absolute directory, a safe filename and a size limit from 1 byte to 1 GiB'), true);
      }
      const blocked = w.begin('browser_download_media');
      if (blocked) return blocked;
      const page = w.lastState;
      if (!page?.snapshotId) return w.toast(w.t.failed('browser_download_media', 'read the current page and its media list first'), true);
      const target = page.mediaTargets?.find((candidate) => candidate.index === index);
      if (!target) return w.toast(w.t.failed('browser_download_media', 'that media index is missing or belongs to an older page read'), true);
      if (!w.allowed('media-download', 'browser_download_media', `${target.mediaType} from ${target.host}`)) {
        return w.toast(w.t.lookOnly('download media'), true);
      }
      if (imageTaskId && w.chatGPTImageTasks.get(imageTaskId)?.status !== 'image_available') return w.toast(w.t.failed('browser_download_media', 'the image task has not produced a verified image'), true);
      let approval: BrowserActionAuthorization;
      {
        const actionText = coreText(w.opts.language?.() ?? 'zh').browserAction;
        const payloadDigest = hashContent(JSON.stringify([target.token, target.mediaType, target.host, imageTaskId, directory, filename, maxBytes]));
        const taskText = `Download one ${target.mediaType} from ${target.host} to ${resolve(directory)}/${filename}; maximum ${maxBytes} bytes.`;
        const decision = await w.approveBrowserAction(
          'media-download', taskText, page, `media:${target.token}`, `${target.mediaType}:${target.token}`,
          actionText.mediaDownloadDetails(target.label, target.mediaType, target.host, resolve(directory), filename, maxBytes),
          ctx, { actionLabel: actionText.mediaDownload, payloadDigest, dedupeKey: `${target.token}:${resolve(directory)}:${filename}:${maxBytes}`, risk: 'REVERSIBLE_LOCAL', ...(target.mediaType === 'image' ? { durableRuleId: 'browser-image-download-enabled' } : {}) },
        );
        if (!decision.approved) return w.toast(decision.reason === 'unknown' ? w.t.sendUnknown
          : decision.reason === 'changed' ? w.t.sendChanged : w.t.lookOnly('download media'), true);
        approval = decision.authorization;
      }
      let result: Record<string, unknown> | null;
      try {
        result = asRecord(await w.call('download-media', {
          index, token: target.token, snapshotId: page.snapshotId, directory, filename, maxBytes,
          ...(imageTaskId ? { imageTaskId } : {}),
        }, ctx.signal));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const boundary = /^MEDIA_DOWNLOAD_(NOT_DISPATCHED|FAILED|UNKNOWN):([^:]+):/.exec(message);
        if (boundary) {
          const status = boundary[1] === 'NOT_DISPATCHED' ? 'not_dispatched' : boundary[1] === 'FAILED' ? 'failed' : 'unknown';
          const dispatchState: ActionDispatchState = boundary[2] === 'delivered' ? 'delivered' : boundary[2] === 'unknown' ? 'unknown' : 'not-dispatched';
          const note = status === 'unknown' ? 'the Browser download result is unknown; inspect the destination before retrying'
            : status === 'not_dispatched' ? 'the approved target or destination changed before any download was dispatched'
              : 'the Browser download failed; review the destination before deciding whether to try again';
          const evidence = { source: 'browser-media-download', status, summary: `${target.mediaType} from ${target.host} to ${filename}`, observedAt: Date.now() };
          if (status === 'unknown') {
            w.taskJournal?.complete(approval.journalId, { phase: 'unknown', dispatchState, outcome: 'unknown', note, evidence });
          } else {
            w.taskJournal?.complete(approval.journalId, { phase: 'failed', dispatchState, outcome: 'failed', note, evidence });
          }
          return w.toast(w.t.failed('browser_download_media', note), true);
        }
        w.taskJournal?.finish(approval.journalId, 'unknown', 'the Browser download result was not received; inspect the destination before retrying', Date.now(), 'unknown', {
          source: 'browser-media-download', status: 'unknown', summary: `${target.mediaType} from ${target.host} to ${filename}`, observedAt: Date.now(),
        });
        return w.toast(w.t.failed('browser_download_media', 'the download result is unknown; inspect the destination before retrying'), true);
      }
      const path = typeof result?.path === 'string' ? result.path : '';
      const file = typeof result?.file === 'string' ? result.file : '';
      const mime = typeof result?.mime === 'string' ? result.mime : '';
      const digest = typeof result?.digest === 'string' ? result.digest : '';
      const bytes = Number(result?.bytes);
      const mediaType = typeof result?.mediaType === 'string' ? result.mediaType : '';
      const sourceHost = typeof result?.sourceHost === 'string' ? result.sourceHost : '';
      const stageStates = Array.isArray(result?.stages) ? result.stages.map((stage) => String(asRecord(stage)?.status ?? '')) : [];
      const allowedMime = new Set(['application/octet-stream', 'image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp',
        'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/x-msvideo']);
      const verified = result?.status === 'download_verified' && isAbsolute(path) && dirname(path) === resolve(directory)
        && basename(path) === filename && file === filename && sourceHost === target.host && mediaType === target.mediaType
        && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maxBytes && /^[a-f0-9]{64}$/.test(digest)
        && allowedMime.has(mime.toLowerCase().split(';')[0].trim())
        && ['downloading', 'saved_unverified', 'download_verified'].every((stage) => stageStates.includes(stage));
      if (!verified || !result) {
        w.taskJournal?.finish(approval.journalId, 'unknown', 'the returned file evidence did not match the approved target');
        return w.toast(w.t.failed('browser_download_media', 'the downloaded file did not match the approved target or verification result'), true);
      }
      for (const raw of result.stages as unknown[]) {
        const stage = asRecord(raw);
        if (!stage || !['downloading', 'saved_unverified', 'download_verified'].includes(String(stage.status))) continue;
        w.taskJournal?.observe(approval.journalId, [{
          source: 'browser-media-download',
          status: String(stage.status),
          summary: `${target.mediaType} from ${target.host} to ${filename}`,
          ...(stage.status === 'download_verified' ? { digest } : {}),
          observedAt: Number(stage.observedAt) || Date.now(),
        }]);
      }
      w.taskJournal?.finish(approval.journalId, 'verified', `saved ${path} (${bytes} bytes, ${mime}, sha256 ${digest})`, Date.now(), 'verified', {
        source: 'browser-media-download', status: 'download_verified', summary: `${sourceHost} → ${path} (${bytes} bytes, ${mime})`, digest, observedAt: Date.now(),
      });
      return w.toast(w.t.mediaDownloaded(file, path, sourceHost, mediaType, mime, bytes, digest));
    });
  }

export async function back(w: BrowserWorldRuntime, ctx: ToolCallContext): Promise<ToolOutcome> {
    return w.run('browser_back', ctx, async () => {
      const blocked = w.begin('browser_back');
      if (blocked) return blocked;
      const result = asRecord(await w.call('back', {}, ctx.signal));
      const state = asState(result?.state);
      if (!state) return w.toast(w.t.failed('browser_back', 'the page returned no state'), true);
      if (result?.back === false) return w.toast(w.brief(state, w.t.noBack));
      return w.toast(w.full(state));
    });
  }

export async function close(w: BrowserWorldRuntime): Promise<ToolOutcome> {
    w.finish(true);
    return w.toast(w.t.closed);
  }

  /* ---------- public writes ---------- */

  /** The live contents of one text box, or null when the page cannot say. */
export async function draftAt(w: BrowserWorldRuntime, index: number, signal?: AbortSignal): Promise<string | null> {
    try {
      const value = await w.call('draft', { index }, signal);
      return typeof value === 'string' ? value : null;
    } catch { return null; }
  }

  /**
   * One public write, start to finish: the person confirms this page, target and text; the record
   * reaches the disk before the input leaves; the box is re-read after the confirmation; and the
   * receipt is `verified` only when the page itself shows the box cleared. A dispatch that fails
   * after leaving is `unknown`, never a reason to press again.
   */
export async function publishText(w: BrowserWorldRuntime, input: { tool: string; boxIndex: number; controlIndex: number | null; label: string; boxLabel: string; content: string },
    ctx: ToolCallContext,
    dispatch: () => Promise<PageState | null>,
  ): Promise<ToolOutcome> {
    if (w.publishing) return w.toast(w.t.sendBusy, true);
    if (w.journalUnavailable || !w.journal || !w.ensureTaskJournal()) {
      console.warn('[browser] publishText journal unavailable:', {
        journalUnavailable: w.journalUnavailable,
        hasJournal: !!w.journal,
        hasTaskJournal: !!w.taskJournal,
        taskJournalFile: w.opts.taskJournalFile,
        journalFile: w.opts.journalFile,
      });
      return w.toast(w.t.sendJournalUnavailable, true);
    }
    w.publishing = true;
    try {
      const targetRefusal = clickRefusal(input.boxLabel) ?? clickRefusal(input.label);
      if (targetRefusal) return w.toast(w.t.refusedClick(input.boxLabel || input.label, targetRefusal), true);
      const page = w.lastState;
      const candidateReplies = page?.replyTargets?.filter((candidate) => candidate.boxId === input.boxIndex) ?? [];
      const replyLabel = /\b(?:reply|respond)\b|回复|回覆|回应/i.test(input.boxLabel);
      const isReply = replyLabel || candidateReplies.length > 0;
      if (isReply && candidateReplies.length !== 1) return w.toast(w.t.sendReplyUnverified, true);
      const replyTarget = isReply ? candidateReplies[0] : undefined;
      if (replyTarget?.needsExpand) return w.toast(w.t.sendReplyNeedsExpand, true);
      if (replyTarget && isDouyinPage(page?.url ?? '') && !replyTarget.authorRef) return w.toast(w.t.sendReplyUnverified, true);
      const previousReplyNotices = new Set((page?.statusMessages ?? [])
        .filter((message) => commentReplyConfirmed([message]))
        .map((message) => message.replace(/\s+/g, ' ').trim().toLowerCase()));
      if (replyTarget) {
        if (!w.replyJournal || w.replyJournalUnavailable) return w.toast(w.t.sendReplyJournalUnavailable, true);
        try {
          if (w.replyJournal.has(replyTarget.fingerprint)
            || w.actions.some((action) => action.target.commentFingerprint === replyTarget.fingerprint)
            || w.taskJournal?.hasUnresolvedComment(replyTarget.fingerprint)) {
            return w.toast(w.t.sendReplyDuplicate, true);
          }
        } catch {
          w.replyJournalUnavailable = true;
          return w.toast(w.t.sendReplyJournalUnavailable, true);
        }
      }
      const fixedTargetSite = matchAutonomousExploreSite(page?.url ?? '');
      const openWebTargetSite = !fixedTargetSite && w.isOpenWebExploreActive?.() ? publicHostOf(page?.url ?? '') : null;
      const matchedTargetSite = fixedTargetSite ?? openWebTargetSite;
      const nonDouyinAutonomousPublish = !replyTarget && !isDouyinPage(page?.url ?? '')
        && matchedTargetSite !== null && siteAutonomousInteractAllowed(w, page);
      const target: ActionTarget = {
        surface: 'browser',
        origin: originOf(page?.url ?? ''),
        url: page?.url ?? '',
        videoUrl: page?.current?.url || (nonDouyinAutonomousPublish ? (page?.url ?? '') : ''),
        videoTitle: page?.current?.title ?? page?.title ?? '',
        snapshotId: page?.snapshotId ?? '',
        accountRef: page?.account?.ref ?? (nonDouyinAutonomousPublish && matchedTargetSite ? `browser-session:${matchedTargetSite}` : undefined),
        accountLabel: page?.account?.label ?? (nonDouyinAutonomousPublish && matchedTargetSite ? matchedTargetSite : undefined),
        ...(replyTarget ? { commentFingerprint: replyTarget.fingerprint } : {}),
        control: input.label || `#${input.controlIndex ?? input.boxIndex}`,
      };
      if (!target.videoUrl || !target.snapshotId) return w.toast(w.t.sendTargetUnverified, true);
      if (!target.accountRef || !target.accountLabel) return w.toast(w.t.sendAccountUnverified, true);
      if (isDouyinPage(target.url) && !douyinVideoIdentity(page)) return w.toast(w.t.sendTargetUnverified, true);
      const contentDigest = hashContent(input.content);
      if (w.taskJournal?.hasLegacyTextCollision(target.videoUrl, contentDigest, replyTarget?.fingerprint)) {
        return w.toast(w.t.sendUnknown, true);
      }
      const where = [target.videoTitle, target.videoUrl].filter(Boolean).join(' — ');
      const approvalWhere = replyTarget
        ? `${where}\n回复对象：${replyTarget.author}${replyTarget.authorRef ? ` (${replyTarget.authorRef})` : ''}\n原评论：${replyTarget.context}`
        : where;
      const targetStillBound = async (): Promise<boolean> => {
        try {
          const current = asState(await w.call('read', {}, ctx.signal));
          if (!current || current.snapshotId !== target.snapshotId || !current.account || current.url !== target.url
            || current.current?.url !== target.videoUrl || current.account.ref !== target.accountRef
            || current.account.label !== target.accountLabel) return false;
          if (replyTarget && JSON.stringify(current.statusMessages ?? []) !== JSON.stringify(page?.statusMessages ?? [])) return false;
          const box = asElement(await w.call('element', { index: input.boxIndex }, ctx.signal));
          if (!box || isFilePicker(box) || w.renumbered(input.boxIndex, box)) return false;
          const currentReplies = current.replyTargets?.filter((candidate) => candidate.boxId === input.boxIndex) ?? [];
          if (replyTarget) {
            if (currentReplies.length !== 1 || currentReplies[0]?.fingerprint !== replyTarget.fingerprint
              || currentReplies[0]?.evidenceHash !== replyTarget.evidenceHash || currentReplies[0]?.needsExpand) return false;
          } else if (currentReplies.length || /\b(?:reply|respond)\b|回复|回覆|回应/i.test(input.boxLabel)) return false;
          if (input.controlIndex !== null) {
            const control = asElement(await w.call('element', { index: input.controlIndex }, ctx.signal));
            if (!control || isFilePicker(control) || w.renumbered(input.controlIndex, control)) return false;
            if (normalLabel(w.labelOf(control)) !== normalLabel(input.label)) return false;
            if (input.tool === 'browser_click') {
              const matches = current.elements?.filter((element) => normalLabel(element.label) === normalLabel(input.label)) ?? [];
              if (matches.length !== 1 || matches[0]?.id !== input.controlIndex) return false;
            }
          }
          return true;
        } catch { return false; }
      };
      const isDouyinTarget = isDouyinPage(target.url);
      if (matchedTargetSite) {
        const breaker = w.getSiteWriteBreaker(matchedTargetSite);
        if (breaker) {
          return w.toast(formatSiteBreakerNotice(w, matchedTargetSite, breaker.reason), true);
        }
        if (!w.isAutonomousExploreWriteAllowed()) {
          const msg = w.opts.modelLanguage() === 'en'
            ? `Autonomous exploration write quota is exhausted for this session; stay read-only on ${matchedTargetSite}.`
            : `本次自主探索写操作配额已用尽，当前在 ${matchedTargetSite} 自动降级为只读浏览。`;
          return w.toast(msg, true);
        }
      }
      const accountDisplay = `${target.accountLabel} (${target.accountRef})`;
      const taskText = `Send this exact text once on ${target.videoUrl}: ${input.content}`;
      const replyViaDirectPublish = !!replyTarget && douyinDirectPublishAllowed(w, page);
      const replyViaAutonomousInteract = !!replyTarget && !replyViaDirectPublish && siteAutonomousInteractAllowed(w, page);
      const skipTopLevelCommentApproval = !replyTarget && matchedTargetSite !== null && siteAutonomousInteractAllowed(w, page);
      const autonomousRuleId = isDouyinTarget
        ? 'browser-douyin-autonomous-interact-enabled'
        : openWebTargetSite
          ? 'browser-open-web-autonomous-interact-enabled'
          : 'browser-site-autonomous-interact-enabled';
      let journalId = '';
      {
        const decision = await w.approveBrowserAction(
          'platform-write',
          taskText,
          page!,
          `video:${target.videoUrl}`,
          'text-submit',
          `Account: ${accountDisplay}\nTarget: ${approvalWhere}\nControl: ${input.label || input.boxLabel}\nText: ${input.content}`,
          ctx,
          {
            accountRef: target.accountRef,
            dedupeKey: replyTarget?.fingerprint,
            commentFingerprint: replyTarget?.fingerprint,
            payloadDigest: contentDigest,
            risk: 'IRREVERSIBLE_OR_PUBLIC',
            ...(replyViaDirectPublish
              ? { durableRuleId: 'browser-douyin-direct-publish-enabled' }
              : (replyViaAutonomousInteract || skipTopLevelCommentApproval)
                ? { durableRuleId: autonomousRuleId }
                : {}),
          },
        );
        if (!decision.approved) return w.toast(decision.reason === 'unknown' ? w.t.sendUnknown
          : decision.reason === 'changed' ? w.t.sendChanged
            : decision.reason === 'not-answered' ? w.t.sendNotAnswered
              : decision.reason === 'not-approved' ? w.t.sendCancelled
                : w.t.sendJournalUnavailable, true);
        journalId = decision.authorization.journalId;
      }
      const finish = (result: ActionReceiptCompletion) => {
        if (!journalId) return;
        try { w.taskJournal?.complete(journalId, result); } catch { /* acting remains unresolved on disk */ }
      };

      // Re-resolve the page, editor, control and text after the grant reaches the journal.
      const stillBound = skipTopLevelCommentApproval
        ? (await draftAt(w, input.boxIndex, ctx.signal) === input.content)
        : (await targetStillBound() && await draftAt(w, input.boxIndex, ctx.signal) === input.content);
      if (!stillBound) {
        finish({ phase: 'cancelled', dispatchState: 'not-dispatched', outcome: 'cancelled', note: 'the target or the text changed after approval' });
        return w.toast(w.t.sendChanged, true);
      }

      let state: PageState | null = null;
      try {
        state = await dispatch();
      } catch {
        finish({ phase: 'unknown', dispatchState: 'unknown', outcome: 'unknown', note: 'the page did not answer after the input' });
        if (matchedTargetSite) w.recordSiteWriteFailure(matchedTargetSite, 'comment dispatch error');
        return w.toast(w.t.sendUnknown, true);
      }

      if (matchedTargetSite && state) {
        const riskNotice = detectSiteRiskControlNotice(state.statusMessages ?? [], state.content);
        if (riskNotice) {
          w.tripSiteWriteBreaker(matchedTargetSite, riskNotice);
          finish({ phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: `${matchedTargetSite} risk control detected: ${riskNotice}` });
          return w.toast(formatSiteBreakerNotice(w, matchedTargetSite, riskNotice), true);
        }
      }

      const after = await draftAt(w, input.boxIndex);
      const pageMatchesAfterPublish = Boolean(
        state
        && state.url === target.url
        && after === ''
        && (
          (nonDouyinAutonomousPublish && (!page?.current?.url || !page?.account?.ref))
          || (state.current?.url === target.videoUrl && state.account?.ref === target.accountRef)
        ),
      );
      if (pageMatchesAfterPublish && state) {
        const status = submissionStatus(state.statusMessages ?? []);
        const newReplyNotice = (state.statusMessages ?? []).some((message) => commentReplyConfirmed([message])
          && !previousReplyNotices.has(message.replace(/\s+/g, ' ').trim().toLowerCase()));
        const postedTextObserved = !replyTarget && (isDouyinTarget || nonDouyinAutonomousPublish) && status === null
          && input.content.trim().length >= 2 && state.content.includes(input.content.trim());
        const effectiveStatus = status ?? (postedTextObserved ? 'submitted' : null);
        if (replyTarget && (!newReplyNotice || (status !== 'submitted' && status !== 'pending-review' && status !== 'published'))) {
          finish({ phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: 'the reply box cleared without a page confirmation of the comment reply' });
          if (matchedTargetSite) w.recordSiteWriteFailure(matchedTargetSite, 'reply confirmation missing');
          return w.toast(w.t.sendUnknown, true);
        }
        if (replyTarget) {
          try { w.replyJournal!.add(replyTarget.fingerprint); }
          catch {
            finish({ phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: 'the page confirmed the reply but the duplicate guard could not be saved' });
            return w.toast(w.t.sendUnknown, true);
          }
        }
        if (effectiveStatus === 'pending-review') {
          finish({ phase: 'review-pending', dispatchState: 'delivered', outcome: 'review-pending', note: 'the page shows the submission under review' });
          if (matchedTargetSite) {
            w.recordSiteWriteSuccess(matchedTargetSite);
            w.consumeAutonomousWriteQuota();
          }
        } else if (effectiveStatus === 'published') {
          finish({ phase: 'verified', dispatchState: 'delivered', outcome: 'verified', note: 'the page shows the submitted item as published' });
          if (matchedTargetSite) {
            w.recordSiteWriteSuccess(matchedTargetSite);
            w.consumeAutonomousWriteQuota();
          }
        } else if (effectiveStatus === 'submitted' || newReplyNotice) {
          finish({
            phase: 'submitted',
            dispatchState: 'delivered',
            outcome: 'remote-acknowledged',
            note: postedTextObserved
              ? 'the comment box cleared and the submitted comment is visible on the page'
              : 'the page acknowledges the submission without a final review status',
          });
          if (matchedTargetSite) {
            w.recordSiteWriteSuccess(matchedTargetSite);
            w.consumeAutonomousWriteQuota();
          }
        } else {
          finish({ phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: 'the text box cleared but the page gave no submission status' });
          if (matchedTargetSite) w.recordSiteWriteFailure(matchedTargetSite, 'submission status unconfirmed');
        }
        if (replyTarget && isDouyinTarget) {
          w.ensureExperienceLog()?.record({
            category: 'douyin_comment_reply',
            provider: 'douyin',
            summary: `抖音评论回复已发送（回复 ${replyTarget.author}）`,
            lesson: `已回复作品 ${target.videoUrl} 下 ${replyTarget.author} 的评论，状态：${effectiveStatus}`,
            outcome: effectiveStatus === 'published' ? 'verified' : 'submitted',
            url: target.videoUrl,
          });
        } else if (!replyTarget && isDouyinTarget && (effectiveStatus === 'submitted' || effectiveStatus === 'published' || effectiveStatus === 'pending-review')) {
          w.ensureExperienceLog()?.record({
            category: 'douyin_browse_comment',
            provider: 'douyin',
            summary: `抖音自主浏览评论已发送（${target.videoTitle || target.videoUrl}）`,
            lesson: `在 ${target.videoUrl} 发布顶层评论，状态：${effectiveStatus}`,
            outcome: effectiveStatus === 'published' ? 'verified' : 'submitted',
            url: target.videoUrl,
          });
        }
        w.lastTyped = null;
        return w.toast(w.full(state, w.t.sent(approvalWhere, effectiveStatus)));
      }
      finish({ phase: 'unknown', dispatchState: 'delivered', outcome: 'unknown', note: 'the box still shows the text, or could not be read' });
      if (matchedTargetSite) w.recordSiteWriteFailure(matchedTargetSite, 'comment box did not clear');
      return w.toast(w.t.sendUnknown, true);
    } finally {
      w.publishing = false;
    }
  }


  /**
   * Read-only public web lookup for sandboxed delegated callers (never clicks login/post/comment controls).
   */
export async function executeDelegatedWebLookup(w: BrowserWorldRuntime, req: {
    query?: string;
    url?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; title?: string; url?: string; text?: string; error?: string }> {
    if (w.stopping) return { ok: false, error: 'browser_stopping' };
    if (w.isDelegatedTaskBusy()) return { ok: false, error: 'browser_busy' };
    const rawUrl = typeof req.url === 'string' ? req.url.trim() : '';
    const rawQuery = typeof req.query === 'string' ? req.query.trim() : '';
    if (!rawUrl && !rawQuery) return { ok: false, error: 'empty_query_or_url' };
    if (rawUrl && !httpUrl(rawUrl)) return { ok: false, error: 'non_public_url' };
    const targetUrl = rawUrl || `https://www.bing.com/search?q=${encodeURIComponent(rawQuery)}`;

    const wasClosed = w.started === null;
    w.delegatedTaskBusy = true;
    try {
      const state = asState(await w.call('open', { url: targetUrl, muted: true }, req.signal));
      if (!state) return { ok: false, error: 'no_page_state' };
      const rawText = asRecord(await w.call('text', {}, req.signal).catch(() => null));
      const bodyCandidate = typeof rawText?.text === 'string' && rawText.text.trim().length >= 40
        ? rawText.text.trim()
        : state.content.trim();
      const cleaned = bodyCandidate.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').slice(0, 3500);
      return {
        ok: true,
        title: String(rawText?.title ?? state.title ?? '').trim().slice(0, 200),
        url: String(rawText?.url ?? state.url ?? targetUrl).trim().slice(0, 500),
        text: cleaned,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (wasClosed) await w.call('close').catch(() => undefined);
      w.delegatedTaskBusy = false;
    }
  }
