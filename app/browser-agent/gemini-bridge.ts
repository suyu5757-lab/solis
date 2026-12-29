/// <reference lib="dom" />
import {
  geminiActiveAccount,
  geminiComposer,
  geminiImageTaskEvidence,
  geminiModelTurns,
  geminiProDemotedEvidence,
  geminiQuotaBanner,
  geminiSubmittedUserTurn,
  geminiUserTurnBaseline,
  geminiUserTurns,
  isGeminiPage,
  type GeminiUserTurnBaseline,
} from './gemini.ts';

interface GeminiTaskRuntime {
  initialUrl: string;
  baseline: GeminiUserTurnBaseline;
  baselineImgSrcs: Set<string>;
  baselineResponses: Set<HTMLElement>;
  pageUrl: string | null;
  turn: HTMLElement | null;
  turnMarker: string;
  turnIndex: number;
}

const agent = (window as unknown as { __cooBrowserAgent?: Record<string, unknown> }).__cooBrowserAgent;
if (agent && !agent.__geminiAttached) {
  agent.__geminiAttached = true;
  const tasks = new Map<string, GeminiTaskRuntime>();

  agent.geminiComposer = async () => {
    if (!isGeminiPage(location.href)) return { ok: false, reason: 'the current page is not Gemini' };
    const el = geminiComposer(document, location.href);
    if (!el) return { ok: false, reason: 'no visible Gemini prompt box' };
    const snap = typeof agent.snapshot === 'function' ? await (agent.snapshot as () => Promise<string>)() : '';
    return { ok: true, id: -1, snapshotId: snap };
  };

  agent.prepareGeminiInput = async () => {
    if (!isGeminiPage(location.href)) return null;
    const el = geminiComposer(document, location.href);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.focus({ preventScroll: true });
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.select();
    } else if (el.isContentEditable) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    const rect = el.getBoundingClientRect();
    return {
      ok: true,
      x: Math.round(rect.left + Math.min(rect.width * 0.5, 160)),
      y: Math.round(rect.top + rect.height / 2),
    };
  };

  agent.notifyGeminiInput = (text: string) => {
    const el = geminiComposer(document, location.href);
    if (!el) return false;
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ' }));
    } catch { /* ignore */ }
    return true;
  };

  agent.geminiImageTaskStart = (taskId: string) => {
    const baseline = geminiUserTurnBaseline(document, location.href);
    if (!baseline) return { ok: false, reason: 'the current page is not Gemini' };
    const existingSrcs = new Set<string>(
      Array.from(document.querySelectorAll<HTMLImageElement>('model-response img, [data-test-id="model-response"] img, .response-container img, generated-image img'))
        .map((img) => img.currentSrc || img.src || '')
        .filter(Boolean),
    );
    const baselineResponses = new Set<HTMLElement>(geminiModelTurns(document));
    tasks.set(taskId, { initialUrl: location.href, baseline, baselineImgSrcs: existingSrcs, baselineResponses, pageUrl: null, turn: null, turnMarker: '', turnIndex: -1 });
    while (tasks.size > 16) tasks.delete(tasks.keys().next().value!);
    return { ok: true };
  };

  agent.geminiSendButtonPoint = () => {
    const buttons = Array.from(document.querySelectorAll<HTMLElement>(
      'button[aria-label="发送"], button[aria-label*="发送"], button[aria-label*="Send" i], button[aria-label*="Submit" i], button.send-button, [data-test-id="send-button"]',
    )).filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && !(b as HTMLButtonElement).disabled && b.getAttribute('aria-disabled') !== 'true';
    });
    const btn = buttons.at(-1);
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };

  agent.clickGeminiSendIfDraftRemains = () => {
    const el = geminiComposer(document, location.href);
    const draft = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el?.innerText ?? '');
    if (!draft.trim()) return { clicked: false, reason: 'already-cleared' };
    const buttons = Array.from(document.querySelectorAll<HTMLElement>(
      'button[aria-label="发送"], button[aria-label*="发送"], button[aria-label*="Send" i], button[aria-label*="Submit" i], button.send-button, [data-test-id="send-button"]',
    )).filter((b) => !!(b.offsetWidth || b.offsetHeight) && !(b as HTMLButtonElement).disabled && b.getAttribute('aria-disabled') !== 'true');
    const btn = buttons.at(-1);
    if (!btn) return { clicked: false, reason: 'no-send-button' };
    btn.click();
    return { clicked: true };
  };

  agent.geminiSubmission = async (taskId: string, prompt: string) => {
    const task = tasks.get(taskId);
    const hasStopOrBusy = () => Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'))
      .some((el) => !!(el.offsetWidth || el.offsetHeight) && /stop response|stop generating|停止回答|停止生成/i.test(
        [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText].filter(Boolean).join(' '),
      ));
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const el = geminiComposer(document, location.href);
      const draft = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el?.innerText ?? '');
      const submittedTurn = task ? geminiSubmittedUserTurn(document, location.href, prompt, task.baseline) : { submitted: false as const };
      const turns = geminiUserTurns(document);
      const hasNewTurn = task ? turns.length > task.baseline.count && turns.at(-1) !== task.baseline.last : false;
      if (task && isGeminiPage(location.href) && !draft.trim() && (submittedTurn.submitted || hasNewTurn)) {
        const turn = submittedTurn.submitted ? submittedTurn.turn : (turns.at(-1) ?? null);
        const idx = submittedTurn.submitted ? submittedTurn.index : Math.max(task.baseline.count, turns.length - 1);
        const marker = submittedTurn.submitted ? submittedTurn.marker : (turn?.id || `gemini-user-${idx}`);
        task.pageUrl = location.href;
        task.turn = turn;
        task.turnMarker = marker;
        task.turnIndex = idx;
        return { submitted: true, userTurnMarker: marker, userTurnIndex: idx };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const el = geminiComposer(document, location.href);
    const draft = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el?.innerText ?? '');
    const turns = geminiUserTurns(document);
    if (task && isGeminiPage(location.href) && !draft.trim() && (turns.length > task.baseline.count || location.href !== task.initialUrl || hasStopOrBusy())) {
      // Never bind to a pre-existing turn when the new user-query DOM has not mounted yet.
      const hasNewTurn = turns.length > task.baseline.count && turns.at(-1) !== task.baseline.last;
      const turn = hasNewTurn ? (turns.at(-1) ?? null) : null;
      const idx = hasNewTurn ? Math.max(task.baseline.count, turns.length - 1) : task.baseline.count;
      const marker = turn?.id || `gemini-user-${idx}`;
      task.pageUrl = location.href;
      task.turn = turn;
      task.turnMarker = marker;
      task.turnIndex = idx;
      return { submitted: true, userTurnMarker: marker, userTurnIndex: idx };
    }
    return { submitted: false };
  };

  agent.geminiQuotaBanner = () => geminiQuotaBanner(document, location.href);

  agent.geminiProDemoted = () => geminiProDemotedEvidence(document, location.href);

  agent.geminiActiveAccount = () => geminiActiveAccount(document, location.href);

  agent.ensureGeminiNeonHigh = async () => {
    if (!isGeminiPage(location.href)) return { ok: false, reason: 'not_gemini_page' };
    const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el: HTMLElement) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const labelOf = (el: HTMLElement) =>
      [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.textContent]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

    const modeBtn = Array.from(document.querySelectorAll<HTMLElement>(
      'button[aria-label*="模式选择器"], button[aria-label*="Mode selector" i], bard-mode-switcher button',
    )).filter((el) => isVis(el) && !(el as HTMLButtonElement).disabled).at(-1);
    if (!modeBtn) return { ok: false, reason: 'mode_selector_not_found' };

    // Fast path: skip opening the overlay menu when Neon + High is already displayed on the mode button.
    const initialBtnLabel = labelOf(modeBtn);
    if (/\bneon\b/i.test(initialBtnLabel) && /(?:^|[\s·•(（\-])(?:高|high|超级详尽)(?:$|[\s·•)）\-])/i.test(initialBtnLabel)) {
      return { ok: true, modeSelected: true, highSelected: true, alreadySelected: true };
    }

    const openMenu = async () => {
      if (modeBtn.getAttribute('aria-expanded') !== 'true') {
        modeBtn.click();
        await sleepMs(180);
      }
    };

    const overlayItems = () => Array.from(document.querySelectorAll<HTMLElement>(
      '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane button, [role="menu"] [role="menuitem"], [role="menu"] button',
    )).filter((el) => isVis(el) && !(el as HTMLButtonElement).disabled);

    await openMenu();

    // Step 1: ensure Neon mode is selected.
    let modeSelected = /neon/i.test(labelOf(modeBtn));
    if (!modeSelected) {
      const neonItem = overlayItems().find((el) => /\bneon\b/i.test(labelOf(el)));
      if (neonItem) {
        neonItem.click();
        await sleepMs(220);
        modeSelected = true;
      }
    }

    // Step 2: ensure Thinking Level is set to High (高 / 超级详尽 / High).
    await openMenu();
    let highSelected = false;
    const findHighItem = () => overlayItems().find((el) => {
      const txt = labelOf(el);
      return /^(?:高(?:\s|超级详尽|$)|high(?:\s|$))/i.test(txt) || /超级详尽/.test(txt);
    });
    let highItem = findHighItem();
    if (!highItem) {
      const thinkingTrigger = overlayItems().find((el) => /思考等级|thinking\s*level/i.test(labelOf(el)));
      if (thinkingTrigger) {
        thinkingTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        thinkingTrigger.click();
        await sleepMs(180);
        highItem = findHighItem();
      }
    }
    if (highItem) {
      const alreadyHigh = highItem.getAttribute('aria-checked') === 'true'
        || highItem.getAttribute('aria-selected') === 'true'
        || /已选中|selected/i.test(labelOf(highItem));
      if (!alreadyHigh) {
        highItem.click();
        await sleepMs(160);
      }
      highSelected = true;
    }

    // Dismiss any lingering menu overlay cleanly.
    if (modeBtn.getAttribute('aria-expanded') === 'true') {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleepMs(80);
    }
    const backdrop = document.querySelector<HTMLElement>('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
    if (backdrop) {
      backdrop.click();
      await sleepMs(80);
    }

    return { ok: modeSelected && highSelected, modeSelected, highSelected };
  };

  agent.ensureGeminiFileInput = async (uploadToken: string) => {
    if (!isGeminiPage(location.href)) return { ok: false, reason: 'not_gemini_page' };
    const findFileInput = (): HTMLInputElement | null => {
      const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))
        .filter((el) => el.isConnected && !el.disabled);
      return inputs.find((el) => /image/i.test(el.accept || '')) ?? inputs[0] ?? null;
    };
    const mark = (input: HTMLInputElement) => {
      input.setAttribute('data-coo-upload-token', uploadToken);
      return { ok: true };
    };
    const existing = findFileInput();
    if (existing) return mark(existing);

    const triggerSelectors = [
      'button[aria-label*="上传"]',
      'button[aria-label*="添加文件"]',
      'button[aria-label*="Upload" i]',
      'button[aria-label*="Add file" i]',
      'button[aria-label*="Open upload" i]',
      '[data-test-id*="upload"] button',
      'button[data-test-id*="upload"]',
    ].join(', ');
    const triggers = Array.from(document.querySelectorAll<HTMLElement>(triggerSelectors))
      .filter((el) => !!(el.offsetWidth || el.offsetHeight) && !(el as HTMLButtonElement).disabled);
    const trigger = triggers.at(-1);
    if (trigger) {
      trigger.click();
      await new Promise((r) => setTimeout(r, 150));
      let mounted = findFileInput();
      if (mounted) return mark(mounted);
      // Gemini's "+" button often opens a menu with an "Upload files / 上传文件" item before mounting <input type="file">.
      const menuItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"], button, mat-list-item, .mat-mdc-menu-item'))
        .filter((el) => !!(el.offsetWidth || el.offsetHeight) && !(el as HTMLButtonElement).disabled)
        .find((el) => /上传文件|从设备上传|upload files?|from (?:this )?(?:device|computer)/i.test(
          [el.getAttribute('aria-label'), el.innerText, el.textContent].filter(Boolean).join(' ').trim(),
        ));
      if (menuItem) {
        menuItem.click();
      }
      const deadline = Date.now() + 1800;
      while (Date.now() < deadline) {
        mounted = findFileInput();
        if (mounted) return mark(mounted);
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return { ok: false, reason: 'no_file_input_found' };
  };

  agent.waitForGeminiUploadsReady = async (expectedCount: number, timeoutMs = 30_000) => {
    if (!isGeminiPage(location.href)) return { ok: false, reason: 'not_gemini_page', readyCount: 0 };
    const targetCount = Math.max(1, Number(expectedCount) || 1);
    const deadline = Date.now() + Math.max(5_000, Math.min(60_000, Number(timeoutMs) || 30_000));

    const inspectUploadState = () => {
      const composerRoot =
        document.querySelector('input-area-v2, .input-area-container, form, [data-test-id="input-area"]')
        ?? document.body;

      const spinners = Array.from(composerRoot.querySelectorAll<HTMLElement>(
        '[role="progressbar"], mat-progress-spinner, mat-progress-bar, .uploading, [aria-busy="true"], [data-test-id*="upload-progress"]',
      )).filter((el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length));

      const previewImgs = Array.from(composerRoot.querySelectorAll<HTMLImageElement>(
        'uploader-file-preview img, [data-test-id*="file-preview"] img, .file-preview img, .attachment-preview img, button[aria-label*="移除" i] ~ img, img[src^="blob:"], img[src^="data:image/"]',
      )).filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width >= 20 && r.height >= 20 && img.complete && img.naturalWidth > 0;
      });

      const removeButtons = Array.from(composerRoot.querySelectorAll<HTMLElement>(
        'button[aria-label*="移除"], button[aria-label*="删除"], button[aria-label*="Remove" i], button[aria-label*="Delete file" i], [data-test-id*="remove-file"]',
      )).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 10 && r.height >= 10;
      });

      const readyCount = Math.max(previewImgs.length, removeButtons.length);

      const errorEl = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"], .mat-mdc-snack-bar-label, .upload-error'))
        .find((el) => !!(el.offsetWidth || el.offsetHeight) && /无法上传|上传失败|failed to upload|couldn't upload|file too large|unsupported/i.test(el.innerText || ''));

      return {
        readyCount,
        uploadingCount: spinners.length,
        errorText: errorEl?.innerText?.trim().slice(0, 160) || '',
      };
    };

    let stableTicks = 0;
    let last = inspectUploadState();
    while (Date.now() < deadline) {
      last = inspectUploadState();
      if (last.errorText) {
        return { ok: false, reason: `upload_error: ${last.errorText}`, readyCount: last.readyCount };
      }
      if (last.readyCount >= targetCount && last.uploadingCount === 0) {
        stableTicks += 1;
        if (stableTicks >= 2) {
          return { ok: true, readyCount: last.readyCount };
        }
      } else {
        stableTicks = 0;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return {
      ok: false,
      reason: `upload_timeout (ready=${last.readyCount}/${targetCount}, uploading=${last.uploadingCount})`,
      readyCount: last.readyCount,
    };
  };

  const scrollGeminiHistoryToBottom = () => {
    const scrollers = Array.from(document.querySelectorAll<HTMLElement>('infinite-scroller, .chat-history, [data-test-id="chat-history-container"], main'));
    for (const scroller of scrollers) {
      if (scroller.scrollHeight > scroller.clientHeight + 20) {
        try { scroller.scrollTop = scroller.scrollHeight; } catch { /* ignore */ }
      }
    }
  };

  const collectImagesDeep = (root: Document | ShadowRoot | Element): HTMLImageElement[] => {
    const out: HTMLImageElement[] = [];
    const walk = (node: Document | ShadowRoot | Element) => {
      for (const el of Array.from(node.querySelectorAll('*'))) {
        if (el.tagName === 'IMG') out.push(el as HTMLImageElement);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  };

  const collectButtonsDeep = (root: Document | ShadowRoot | Element): HTMLElement[] => {
    const out: HTMLElement[] = [];
    const walk = (node: Document | ShadowRoot | Element) => {
      for (const el of Array.from(node.querySelectorAll('*'))) {
        if (el.matches?.('button, a, [role="button"]')) out.push(el as HTMLElement);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  };

  const isGeminiDownloadBtn = (el: HTMLElement): boolean => {
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const text = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-tooltip'), el.innerText, el.textContent]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!text || /发起新对话|新对话|new chat|settings|设置|帮助|help|copy|复制|share|分享/.test(text)) return false;
    return /(?:download|save)(?: full(?:-|\s)size)?(?: image)?|(?:下载|下載|保存|儲存)(?:完整尺寸(?:的)?|原图|原圖)?(?:图片|圖片|图像|圖像)?/i.test(text);
  };

  agent.geminiImageTaskStatus = (taskId: string) => {
    const task = tasks.get(taskId);
    if (!task?.pageUrl) return { status: 'unknown', imageCount: 0, imageSizes: [] };
    scrollGeminiHistoryToBottom();
    const turns = geminiUserTurns(document);
    let turn = task.turn?.isConnected ? task.turn : null;
    if (!turn) {
      if (task.turnIndex >= 0 && task.turnIndex < turns.length) {
        turn = turns[task.turnIndex] ?? null;
        task.turn = turn;
      } else {
        // New user-query for this task has not mounted in the DOM yet; never fall back to an earlier turn.
        const demoted = geminiProDemotedEvidence(document, location.href);
        if (demoted.demoted) return { status: 'waiting_quota', imageCount: 0, imageSizes: [], reason: demoted.reason || 'pro_demoted_high_demand' };
        const pageQuota = geminiQuotaBanner(document, location.href);
        if (pageQuota.limited) return { status: 'waiting_quota', imageCount: 0, imageSizes: [], reason: pageQuota.reason };
        return { status: 'generating', imageCount: 0, imageSizes: [] };
      }
    }
    const evidence = geminiImageTaskEvidence(document, location.href, turn);
    if (evidence.status === 'image_available' && turn) {
      // Confirm at least one generated image or download button lives in a NEW model-response after this turn.
      const DOCUMENT_POSITION_FOLLOWING = 4;
      const responsesAfterTurn = geminiModelTurns(document)
        .filter((resp) => !task.baselineResponses.has(resp) && !!(turn!.compareDocumentPosition(resp) & DOCUMENT_POSITION_FOLLOWING));
      const newerImgs = responsesAfterTurn
        .flatMap((resp) => collectImagesDeep(resp))
        .filter((img) => img.naturalWidth >= 128 && img.naturalHeight >= 128 && !task.baselineImgSrcs.has(img.currentSrc || img.src || ''));
      const newerBtns = responsesAfterTurn
        .flatMap((resp) => collectButtonsDeep(resp))
        .filter((btn) => isGeminiDownloadBtn(btn) && !!(btn.offsetWidth || btn.offsetHeight || btn.getClientRects().length));
      if (newerImgs.length === 0 && newerBtns.length === 0) {
        return { status: 'generating', imageCount: 0, imageSizes: [] };
      }
    }
    return evidence;
  };

  agent.geminiImageSaveTarget = async (index: number) => {
    if (!isGeminiPage(location.href)) return false;
    if (typeof agent.element !== 'function') return false;
    const info = await (agent.element as (i: number) => Promise<{ label?: string; text?: string; aria?: string } | null>)(index);
    if (!info) return false;
    const text = [info.label, info.text, info.aria].filter(Boolean).join(' ').toLowerCase();
    if (/发起新对话|新对话|new chat|settings|设置|帮助|help/.test(text)) return false;
    return /download|save|下载|下載|保存|儲存/.test(text);
  };

  const isVisibleGeneratedImg = (img: HTMLImageElement) => {
    if (!(img.offsetWidth || img.offsetHeight || img.getClientRects().length)) return false;
    if (img.naturalWidth < 160 || img.naturalHeight < 160) return false;
    const src = img.currentSrc || img.src || '';
    if (!src || /avatar|profile|logo|icon|sparkle|googleusercontent\.com\/a\//i.test(`${img.alt} ${img.className} ${src}`)) return false;
    return true;
  };

  const latestGeneratedImg = (provider: string): HTMLImageElement | null => {
    if (provider === 'gemini') {
      scrollGeminiHistoryToBottom();
      const responses = geminiModelTurns(document);
      const lastResp = responses.at(-1);
      if (lastResp) {
        try { lastResp.scrollIntoView({ block: 'end', inline: 'nearest' }); } catch { /* ignore */ }
        // Only inspect the latest model response so a failed/refused turn never silently saves an earlier turn's image.
        const found = collectImagesDeep(lastResp).filter(isVisibleGeneratedImg);
        return found.at(-1) ?? null;
      }
      return null;
    }
    const containers = Array.from(document.querySelectorAll('[data-message-author-role="assistant"], article'));
    const lastContainer = containers.at(-1);
    if (lastContainer && 'scrollIntoView' in lastContainer) {
      try { (lastContainer as HTMLElement).scrollIntoView({ block: 'end', inline: 'nearest' }); } catch { /* ignore */ }
    }
    for (let i = containers.length - 1; i >= 0; i--) {
      const found = collectImagesDeep(containers[i]!).filter(isVisibleGeneratedImg);
      if (found.length) return found.at(-1) ?? null;
    }
    const fallback = collectImagesDeep(document).filter((img) => isVisibleGeneratedImg(img) && img.naturalWidth >= 256 && img.naturalHeight >= 256);
    return fallback.at(-1) ?? null;
  };

  const latestGeminiDownloadBtn = (): { img: HTMLImageElement | null; btn: HTMLElement | null } => {
    scrollGeminiHistoryToBottom();
    const responses = geminiModelTurns(document);
    const lastResp = responses.at(-1) ?? null;
    if (!lastResp) return { img: null, btn: null };
    try { lastResp.scrollIntoView({ block: 'end', inline: 'nearest' }); } catch { /* ignore */ }
    const img = collectImagesDeep(lastResp).filter(isVisibleGeneratedImg).at(-1) ?? null;
    const scoped = collectButtonsDeep(lastResp).filter(isGeminiDownloadBtn);
    const visibleButtons = scoped.filter((btn) => {
      const r = btn.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    });
    const pick = visibleButtons.at(-1) ?? scoped.at(-1) ?? null;
    return { img, btn: pick };
  };

  const bytesToBase64 = (buf: Uint8Array): string => {
    let bin = '';
    for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode(...buf.subarray(i, i + 32768));
    return btoa(bin);
  };

  agent.extractLatestGeneratedImage = async (provider: string) => {
    const img = latestGeneratedImg(provider);
    if (!img) return null;
    const url = img.currentSrc || img.src || '';
    if (!url) return null;
    if (url.startsWith('data:image/')) {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(url);
      if (m) return { base64: m[2], mime: m[1]!.toLowerCase(), url: 'data-uri', width: img.naturalWidth, height: img.naturalHeight };
    }
    if (url.startsWith('blob:') || /^https?:\/\//i.test(url)) {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (res.ok) {
          const blob = await res.blob();
          const ct = (blob.type || res.headers.get('content-type') || '').toLowerCase().split(';')[0]!.trim();
          if (blob.size > 0 && (ct.startsWith('image/') || url.startsWith('blob:'))) {
            const buf = new Uint8Array(await blob.arrayBuffer());
            return { base64: bytesToBase64(buf), mime: ct.startsWith('image/') ? ct : 'image/png', url, width: img.naturalWidth, height: img.naturalHeight };
          }
        }
      } catch { /* fall through to canvas or main-process session.fetch */ }
    }
    // Canvas pixel extraction fallback when same-origin/CORS-allowed img is rendered but fetch/download is cancelled.
    if (img.complete && img.naturalWidth >= 256 && img.naturalHeight >= 256) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0);
          const dataUrl = canvas.toDataURL('image/png');
          const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
          if (m) return { base64: m[2], mime: m[1]!.toLowerCase(), url, width: img.naturalWidth, height: img.naturalHeight };
        }
      } catch { /* tainted canvas: fall back to main-process session.fetch(url) */ }
    }
    return { url, mime: 'image/png', width: img.naturalWidth, height: img.naturalHeight };
  };

  agent.findLatestGeminiDownloadButton = async () => {
    if (!isGeminiPage(location.href)) return null;
    scrollGeminiHistoryToBottom();
    await new Promise((r) => setTimeout(r, 250));
    const { img, btn: pick } = latestGeminiDownloadBtn();
    let imgPt: { x: number; y: number } | null = null;
    if (img) {
      img.scrollIntoView({ block: 'center', inline: 'nearest' });
      const imgRect = img.getBoundingClientRect();
      if (imgRect.width > 8 && imgRect.height > 8) {
        imgPt = { x: Math.round(imgRect.left + imgRect.width / 2), y: Math.round(imgRect.top + imgRect.height / 2) };
      }
    }
    if (!pick) return imgPt ? { imgPt, buttonPt: null } : null;
    pick.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = pick.getBoundingClientRect();
    return {
      imgPt,
      buttonPt: r.width > 8 && r.height > 8 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null,
    };
  };

  agent.clickLatestGeminiDownloadButton = async () => {
    if (!isGeminiPage(location.href)) return false;
    scrollGeminiHistoryToBottom();
    await new Promise((r) => setTimeout(r, 250));
    const { btn } = latestGeminiDownloadBtn();
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center', inline: 'nearest' });
    btn.click();
    return true;
  };
}
