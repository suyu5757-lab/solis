import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';
import { flowComposer, flowCreditsRemaining, flowCurrentSettings, flowErrorSignals } from '../app/browser-agent/flow.ts';
import { attachFlowBridge, countFlowPolicyFailureCards } from '../app/browser-agent/flow-bridge.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { DEFAULT_FLOW_IMAGE_MODEL, DEFAULT_FLOW_IMAGE_THINKING_LEVEL } from '../core/browser/handlers/flow.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { resolveRuntimeForcedDomains } from '../core/tools/registry.ts';
import { buildNarratedVideoArgs, DEFAULT_NARRATED_VIDEO_MIX } from '../core/worlds/creator/tracks/douyin/narrated-video.ts';
import type { VoiceoverTimeline } from '../core/worlds/creator/tracks/douyin/voiceover-engine.ts';
import { savePromptRecipe } from '../core/worlds/creator/shared/prompt-recipes.ts';
import { planCreatorReferences } from '../core/worlds/creator/prompt-builder.ts';
import { auditCreatorCopy } from '../core/worlds/creator/shared/copy-guard.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html?: string, options?: { url?: string }) => { window: Window & typeof globalThis };
};
const { createFlowOpsHandlers, normalizeFlowAssetKey } = require('../app/browser-flow-ops.cjs') as {
  createFlowOpsHandlers: (deps: Record<string, unknown>) => {
    generateFlowMedia: (msg: Record<string, unknown>) => Promise<Record<string, unknown>>;
    flowTaskStatus: (msg: Record<string, unknown>) => Promise<Record<string, unknown>>;
    saveFlowMedia: (msg: Record<string, unknown>) => Promise<Record<string, unknown>>;
    switchFlowAccount: (msg: Record<string, unknown>) => Promise<Record<string, unknown>>;
  };
  normalizeFlowAssetKey: (rawUrl: string) => string;
};
const { setFileInputFiles } = require('../app/browser-cdp-upload.cjs') as {
  setFileInputFiles: (
    debuggerClient: Record<string, unknown>,
    token: string,
    files: string[],
    opts?: Record<string, unknown>,
  ) => Promise<void>;
};

const DUMMY_CTX = {} as ToolCallContext;
function asOutcome(res: string | ToolOutcome): ToolOutcome {
  return typeof res === 'string' ? { text: res } : res;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function mockEl(text: string, attrs: Record<string, string> = {}) {
  return {
    children: [],
    textContent: text,
    getAttribute: (k: string) => attrs[k] ?? null,
    hidden: false,
    style: {},
  };
}

function mockDoc(bodyText: string, nodes: Array<ReturnType<typeof mockEl>> = []): Document {
  return {
    URL: 'https://flow.google.com/',
    body: { innerText: bodyText, textContent: bodyText },
    querySelectorAll: () => nodes,
    querySelector: () => null,
  } as unknown as Document;
}

describe('Google Flow helpers, routing, recovery, and dormancy', () => {
  it('parses credits and classifies error signals including human verification', () => {
    expect(flowCreditsRemaining(mockDoc('', [mockEl('1,000 credits remaining')]))).toBe(1000);
    expect(flowCreditsRemaining(mockDoc('', [mockEl('剩余积分 850')]))).toBe(850);
    expect(flowCreditsRemaining(mockDoc('', [mockEl('No numeric credit text')]))).toBeNull();

    expect(flowErrorSignals(mockDoc('Out of credits (0 credits remaining)')).signals).toContain('credits_exhausted');
    expect(flowErrorSignals(mockDoc('Daily limit reached (429)')).signals).toContain('quota_exhausted');
    expect(flowErrorSignals(mockDoc('Ready', [mockEl('', { 'data-email': 'a@example.com' })]), '', 'b@example.com').signals).toContain('account_mismatch');

    const hv = flowErrorSignals(mockDoc('Please verify you are human to continue'));
    expect(hv.needsHumanVerification).toBe(true);
    expect(hv.signals).toContain('needs_human_verification');
  });

  it('exposes 0 Flow tools and 0 extra prompt bytes when features.googleFlow is false, and Flow-primary routing when true', () => {
    const makeWorld = (enabled: boolean, lang: 'zh' | 'en' = 'zh') =>
      new BrowserWorld({
        bridge: { call: vi.fn(async () => ({})), onEvent: () => () => {} },
        selfTime: () => ({ ...SELF_TIME_DEFAULTS }),
        modelLanguage: () => lang,
        timezone: 'UTC',
        googleFlowEnabled: () => enabled,
      });

    const offZh = makeWorld(false, 'zh');
    const offTools = offZh.tools();
    expect(offTools.map((t) => t.name).filter((n) => n.startsWith('browser_flow_'))).toEqual([]);
    expect(offTools.find((t) => t.name === 'browser_gemini_generate_image')?.description).toContain('Primary web image generator');
    const offZhActions = offZh.envPromptVars()['browser.actions'];
    const offZhText = typeof offZhActions === 'string' ? offZhActions : offZhActions?.text ?? '';
    expect(offZhText).not.toContain('Flow');

    const onZh = makeWorld(true, 'zh');
    const onTools = onZh.tools();
    const onNames = onTools.map((t) => t.name);
    expect(onNames).toContain('browser_flow_generate');
    expect(onNames).toContain('browser_flow_status');
    expect(onNames).toContain('browser_flow_save_media');
    expect(onNames).toContain('browser_flow_switch_account');
    expect(onNames.indexOf('browser_flow_generate')).toBeLessThan(onNames.indexOf('browser_gemini_generate_image'));
    expect(onTools.find((t) => t.name === 'browser_flow_generate')?.description).toContain('Nano Banana 3');
    expect(onTools.find((t) => t.name === 'browser_gemini_generate_image')?.description).toContain('Fallback web image generator');
    const onZhActions = onZh.envPromptVars()['browser.actions'];
    const onZhText = typeof onZhActions === 'string' ? onZhActions : onZhActions?.text ?? '';
    expect(onZhText).toContain('Google Flow');
    expect(onZhText).toContain('browser_gemini_*');

    const onEnActions = makeWorld(true, 'en').envPromptVars()['browser.actions'];
    const onEnText = typeof onEnActions === 'string' ? onEnActions : onEnActions?.text ?? '';
    expect(onEnText).toContain('primary channel for image generation');
    expect(onEnText).toContain('browser_gemini_*');
  });

  it('rejects out-of-root referenceImages and pauses on NEEDS_HUMAN_VERIFICATION without retrying', async () => {
    const bridgeCall = vi.fn(async (op: string) => {
      if (op === 'flow-generate') {
        return { status: 'NEEDS_HUMAN_VERIFICATION', reason: 'Human verification challenge detected' };
      }
      return {};
    });
    const dir = mkdtempSync(join(tmpdir(), 'flow-test-'));
    tempDirs.push(dir);
    const world = new BrowserWorld({
      bridge: { call: bridgeCall, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      workspaceDir: dir,
      googleFlowEnabled: () => true,
    });
    const genTool = world.tools().find((t) => t.name === 'browser_flow_generate')!;

    const badRef = asOutcome(await genTool.handler({ prompt: 'a cat', mediaType: 'image', referenceImages: ['/etc/passwd'] }, DUMMY_CTX));
    expect(badRef.failed).toBe(true);
    expect(bridgeCall).not.toHaveBeenCalled();

    const hvRes = asOutcome(await genTool.handler({ prompt: 'a sunny cafe scene', mediaType: 'image' }, DUMMY_CTX));
    expect(hvRes.failed).toBe(true);
    expect(hvRes.text).toContain('NEEDS_HUMAN_VERIFICATION');
    expect(bridgeCall).toHaveBeenCalledTimes(1);
  });

  it('checks Flow Library before declaring a timeout in main-process handlers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-ops-'));
    tempDirs.push(dir);
    const nowSpy = vi.spyOn(Date, 'now');
    let clock = 1_700_000_000_000;
    nowSpy.mockImplementation(() => clock);
    try {
      const fakeWin = {
        isDestroyed: () => false,
        webContents: { getURL: () => 'https://labs.google/fx/tools/flow' },
      };
      const agentCall = vi.fn(async (method: string) => {
        if (method === 'flowInspect') {
          return {
            account: { email: 'pro1@example.com', slotIndex: 0, signedIn: true },
            creditsRemaining: 900,
            errors: { hasError: false, needsHumanVerification: false, signals: [] },
          };
        }
        if (method === 'flowPreparePrompt') {
          return { ok: true };
        }
        if (method === 'flowSubmitTask') {
          return { submitted: true, creditsRemaining: 880 };
        }
        if (method === 'flowPollTask') {
          return { status: 'generating', items: [] };
        }
        if (method === 'flowListLibrary') {
          return [{ url: 'https://example.com/flow-clip.png', mediaType: 'image', completed: true, width: 1080, height: 1440 }];
        }
        return null;
      });
      const ops = createFlowOpsHandlers({
        getWin: () => fakeWin,
        openUrl: vi.fn(async () => {}),
        ensureAgent: vi.fn(async () => {}),
        agentCall,
        setFileInputFiles: vi.fn(async () => {}),
        mediaDir: () => dir,
        sleep: vi.fn(async () => {}),
        state: vi.fn(async () => ({})),
      });

      const sub = await ops.generateFlowMedia({
        taskId: 'flow-timeout-1',
        prompt: 'test prompt',
        mediaType: 'image',
        mode: 't2i',
      });
      expect(sub.submitted).toBe(true);

      // Advance past FLOW_IMAGE_TIMEOUT_MS (180s)
      clock += 190_000;
      const st = await ops.flowTaskStatus({ taskId: 'flow-timeout-1' });
      expect(st.status).toBe('media_available');
      expect(st.recoveredFromLibrary).toBe(true);
      expect(Array.isArray(st.items) && st.items.length).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('supports mixed static image and Flow mp4 videoClipPath slides in Route C buildNarratedVideoArgs', () => {
    const timeline: VoiceoverTimeline = {
      slides: [
        {
          index: 1,
          slotKey: 'slot_01',
          imagePath: '/tmp/slide_01.png',
          voiceText: '第一句',
          subtitleText: '第一句',
          audioPath: null,
          speechDurationSec: 0,
          slideStartSec: 0,
          slideDurationSec: 3.0,
          speechStartSec: 0,
          speechEndSec: 0,
        },
        {
          index: 2,
          slotKey: 'slot_02',
          imagePath: '/tmp/slide_02.png',
          videoClipPath: '/tmp/flow_clip_02.mp4',
          voiceText: '第二句',
          subtitleText: '第二句',
          audioPath: null,
          speechDurationSec: 0,
          slideStartSec: 3.0,
          slideDurationSec: 4.0,
          speechStartSec: 3.0,
          speechEndSec: 3.0,
        },
      ],
      totalDurationSec: 7.0,
      hasVoiceover: false,
      srtPath: '/tmp/voiceover.srt',
      timelinePath: '/tmp/timeline.json',
      ttsModel: 'test',
      ttsVoice: 'test',
    };

    const args = buildNarratedVideoArgs({
      timeline,
      mergedVoiceoverWavPath: null,
      bgmPath: null,
      outputVideoPath: '/tmp/out.mp4',
      width: 1080,
      height: 1920,
      fps: 30,
      motionMode: 'story_dynamic',
      crossfadeSec: 0.3,
      mix: DEFAULT_NARRATED_VIDEO_MIX,
    });

    // Slide 0 uses static -loop 1, slide 1 uses -stream_loop -1 with flow_clip_02.mp4
    const firstInputIdx = args.indexOf('/tmp/slide_01.png');
    expect(args.slice(firstInputIdx - 7, firstInputIdx)).toContain('-loop');
    const clipInputIdx = args.indexOf('/tmp/flow_clip_02.mp4');
    expect(clipInputIdx).toBeGreaterThan(0);
    expect(args.slice(clipInputIdx - 5, clipInputIdx)).toContain('-stream_loop');
    const filterArg = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(filterArg).toContain('[vs0]');
    expect(filterArg).toContain('[vs1]');
    expect(filterArg).not.toContain('[fit1]scale=');
  });

  it('defaults Flow image generation model to Nano Banana 3 + High thinking level, auto-maps legacy Nano Banana Pro, and leaves video unset', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const bridgeCall = vi.fn(async (op: string, payload?: Record<string, unknown>) => {
      if (op === 'flow-generate' && payload) {
        calls.push(payload);
        return { submitted: true, task: { taskId: payload.taskId, mode: payload.mode ?? payload.mediaType } };
      }
      return {};
    });
    const world = new BrowserWorld({
      bridge: { call: bridgeCall, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      googleFlowEnabled: () => true,
    });
    const genTool = world.tools().find((t) => t.name === 'browser_flow_generate')!;

    await genTool.handler({ prompt: 'a moonlit library', mediaType: 'image' }, DUMMY_CTX);
    await genTool.handler({ prompt: 'a moonlit library', mediaType: 'image', model: 'Nano Banana Pro' }, DUMMY_CTX);
    await genTool.handler({ prompt: 'a moonlit library', mediaType: 'image', model: 'Nano Banana 2.1', thinkingLevel: 'Medium' }, DUMMY_CTX);
    await genTool.handler({ prompt: 'a moonlit library panning shot', mediaType: 'video' }, DUMMY_CTX);

    expect(DEFAULT_FLOW_IMAGE_MODEL).toBe('Nano Banana 3');
    expect(DEFAULT_FLOW_IMAGE_THINKING_LEVEL).toBe('High');
    expect(calls[0]?.model).toBe('Nano Banana 3');
    expect(calls[0]?.thinkingLevel).toBe('High');
    expect(calls[1]?.model).toBe('Nano Banana 3');
    expect(calls[1]?.thinkingLevel).toBe('High');
    expect(calls[2]?.model).toBe('Nano Banana 2.1');
    expect(calls[2]?.thinkingLevel).toBe('Medium');
    expect(calls[3]?.model).toBeUndefined();
    expect(calls[3]?.thinkingLevel).toBeUndefined();

    expect(flowCurrentSettings(mockDoc('Nano Banana 3 16:9 x1')).model).toBe('Nano Banana 3');
  });

  it('flowComposer ignores top search inputs and targets bottom Slate textbox', () => {
    const dom = new JSDOM('');
    const doc = dom.window.document;
    const searchWrap = doc.createElement('div');
    searchWrap.setAttribute('role', 'search');
    const topSearch = doc.createElement('input');
    topSearch.setAttribute('type', 'search');
    topSearch.setAttribute('placeholder', '搜索素材');
    const searchBox = doc.createElement('div');
    searchBox.setAttribute('role', 'searchbox');
    searchBox.setAttribute('contenteditable', 'true');
    searchWrap.append(topSearch, searchBox);

    const editor = doc.createElement('div');
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('contenteditable', 'true');
    doc.body.append(searchWrap, editor);

    topSearch.getBoundingClientRect = () => ({ left: 20, top: 20, right: 320, bottom: 56, width: 300, height: 36, x: 20, y: 20, toJSON() {} });
    searchBox.getBoundingClientRect = () => ({ left: 340, top: 20, right: 540, bottom: 56, width: 200, height: 36, x: 340, y: 20, toJSON() {} });
    editor.getBoundingClientRect = () => ({ left: 100, top: 760, right: 900, bottom: 820, width: 800, height: 60, x: 100, y: 760, toJSON() {} });

    expect(flowComposer(doc)).toBe(editor);
  });

  it('flowPreparePrompt clicks agent settings and High thinking level strictly and never clicks top view settings', async () => {
    const flowUrl = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project', 'p1'].join('/');
    const dom = new JSDOM('', { url: flowUrl });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const topBtn = doc.createElement('button');
    topBtn.setAttribute('aria-label', '设置');
    topBtn.textContent = '设置';
    const agentBtn = doc.createElement('button');
    agentBtn.setAttribute('aria-label', '智能体设置');
    agentBtn.textContent = '智能体设置';
    const highThinkingBtn = doc.createElement('button');
    highThinkingBtn.textContent = 'High';
    const editor = doc.createElement('div');
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('contenteditable', 'true');
    const submitBtn = doc.createElement('button');
    submitBtn.setAttribute('aria-label', '开始生成');
    submitBtn.textContent = '开始生成';
    doc.body.append(topBtn, agentBtn, highThinkingBtn, editor, submitBtn);

    let topClicked = 0;
    let agentClicked = 0;
    let highClicked = 0;
    topBtn.addEventListener('click', () => { topClicked += 1; });
    agentBtn.addEventListener('click', () => { agentClicked += 1; });
    highThinkingBtn.addEventListener('click', () => { highClicked += 1; });

    topBtn.getBoundingClientRect = () => ({ left: 900, top: 20, right: 960, bottom: 56, width: 60, height: 36, x: 900, y: 20, toJSON() {} });
    agentBtn.getBoundingClientRect = () => ({ left: 820, top: 760, right: 860, bottom: 800, width: 40, height: 40, x: 820, y: 760, toJSON() {} });
    highThinkingBtn.getBoundingClientRect = () => ({ left: 840, top: 520, right: 940, bottom: 560, width: 100, height: 40, x: 840, y: 520, toJSON() {} });
    editor.getBoundingClientRect = () => ({ left: 100, top: 760, right: 800, bottom: 820, width: 700, height: 60, x: 100, y: 760, toJSON() {} });
    submitBtn.getBoundingClientRect = () => ({ left: 870, top: 760, right: 920, bottom: 800, width: 50, height: 40, x: 870, y: 760, toJSON() {} });

    const bridge: Record<string, unknown> = {};
    attachFlowBridge(bridge, win, doc);
    const prepare = bridge.flowPreparePrompt as (prompt: string, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;

    const res = await prepare('cold brew glass on desk', { mediaType: 'image', model: 'Nano Banana 3', aspectRatio: '3:4', thinkingLevel: 'High' });
    expect(res.ok).toBe(true);
    expect(topClicked).toBe(0);
    expect(agentClicked).toBe(1);
    expect(highClicked).toBe(1);
    expect(res.composerX).toBe(260);
    expect(res.composerY).toBe(790);
    expect(res.submitX).toBe(895);
    expect(res.submitY).toBe(780);
  });

  it('flowPollTask blocks before 3.5s and filters excluded reference URLs', async () => {
    const flowUrl = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project', 'p2'].join('/');
    const dom = new JSDOM('', { url: flowUrl });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const base = ['https:', '', 'example.com'].join('/');
    const refUrl = `${base}/ref-upload.png`;
    const outUrl = `${base}/generated-output.png`;
    const gallery = doc.createElement('div');
    const refImg = doc.createElement('img');
    refImg.src = refUrl;
    Object.defineProperty(refImg, 'complete', { value: true });
    Object.defineProperty(refImg, 'naturalWidth', { value: 1024 });
    Object.defineProperty(refImg, 'naturalHeight', { value: 1365 });
    gallery.appendChild(refImg);
    doc.body.appendChild(gallery);

    const nowSpy = vi.spyOn(Date, 'now');
    let clock = 1_700_000_000_000;
    nowSpy.mockImplementation(() => clock);
    try {
      const bridge: Record<string, unknown> = {};
      attachFlowBridge(bridge, win, doc);
      const submit = bridge.flowSubmitTask as (taskId: string, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
      const poll = bridge.flowPollTask as (taskId: string) => Record<string, unknown>;

      await submit('poll-guard-1', {
        mediaType: 'image',
        mode: 'i2i',
        prompt: 'cold brew glass',
        alreadyClicked: true,
        excludedUrls: [refUrl],
      });

      const newImg = doc.createElement('img');
      newImg.src = outUrl;
      Object.defineProperty(newImg, 'complete', { value: true });
      Object.defineProperty(newImg, 'naturalWidth', { value: 1024 });
      Object.defineProperty(newImg, 'naturalHeight', { value: 1365 });
      gallery.appendChild(newImg);

      clock += 1_500;
      expect(poll('poll-guard-1').status).toBe('generating');

      clock += 3_000;
      const ready = poll('poll-guard-1');
      expect(ready.status).toBe('media_available');
      const items = ready.items as Array<{ url: string }>;
      expect(items.map((i) => i.url)).toEqual([outUrl]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('saveFlowMedia rejects downloaded bytes matching uploaded reference SHA-256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-sha-'));
    tempDirs.push(dir);
    const refPath = join(dir, 'ref.png');
    const refBytes = Buffer.from('IDENTICAL_REF_BYTES_PNG_PAYLOAD');
    writeFileSync(refPath, refBytes);

    let currentUrl = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project', 'sha-proj-1'].join('/');
    const fakeOutUrl = ['https:', '', 'example.com', 'fake-output.png'].join('/');
    let submittedDone = false;
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        getURL: () => currentUrl,
        debugger: {},
        executeJavaScript: vi.fn(async () => true),
      },
    };
    const agentCall = vi.fn(async (method: string) => {
      if (method === 'flowReadyState') return { onFlow: true, inProject: true, hasComposer: true, hasNewProjectBtn: false };
      if (method === 'flowInspect') {
        return {
          account: { email: 'pro1@example.com', slotIndex: 0, signedIn: true },
          creditsRemaining: 900,
          errors: { hasError: false, needsHumanVerification: false, signals: [] },
        };
      }
      if (method === 'flowListLibrary') {
        return submittedDone ? [{ url: fakeOutUrl, mediaType: 'image', completed: true, width: 1024, height: 1365 }] : [];
      }
      if (method === 'flowPreparePrompt') return { ok: true, composerX: 400, composerY: 700, submitX: 800, submitY: 700 };
      if (method === 'flowSubmitTask') {
        submittedDone = true;
        return { submitted: true, creditsRemaining: 880 };
      }
      if (method === 'flowComposerTextLength') return 0;
      if (method === 'flowFetchMediaBytes') {
        return { ok: true, mime: 'image/png', bytes: refBytes.length, base64: refBytes.toString('base64') };
      }
      return null;
    });
    const ops = createFlowOpsHandlers({
      getWin: () => fakeWin,
      openUrl: vi.fn(async (u: string) => { currentUrl = u; }),
      ensureAgent: vi.fn(async () => {}),
      agentCall,
      setFileInputFiles: vi.fn(async () => {}),
      mediaDir: () => dir,
      sleep: vi.fn(async () => {}),
      state: vi.fn(async () => ({})),
    });

    await ops.generateFlowMedia({
      taskId: 'flow-sha-1',
      taskSlug: 'xhs-coldbrew',
      prompt: 'cold brew glass on desk',
      mediaType: 'image',
      referenceImages: [refPath],
    });

    await expect(
      ops.saveFlowMedia({
        taskId: 'flow-sha-1',
        mediaType: 'image',
      }),
    ).rejects.toThrow('refused to save uploaded reference image as generated output');
  });

  it('reuses project and reference uploads within same taskSlug, isolates different taskSlug, and forces web_image on flow.google.com', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-slug-'));
    tempDirs.push(dir);
    const refPath = join(dir, 'avatar.png');
    writeFileSync(refPath, Buffer.from('AVATAR_BYTES_V1'));

    const projectBase = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project'].join('/');
    let currentUrl = `${projectBase}/proj-alpha`;
    let projectCounter = 0;
    const openUrl = vi.fn(async (u: string) => {
      if (u.endsWith('flow.google.com/') || u.endsWith('/flow')) {
        projectCounter += 1;
        currentUrl = `${projectBase}/proj-${projectCounter}`;
      } else {
        currentUrl = u;
      }
    });
    const setFileInputFiles = vi.fn(async () => {});
    const prepareCalls: Array<Record<string, unknown>> = [];

    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        getURL: () => currentUrl,
        debugger: {},
        executeJavaScript: vi.fn(async () => true),
      },
    };
    const agentCall = vi.fn(async (method: string, arg?: unknown) => {
      if (method === 'flowReadyState') return { onFlow: true, inProject: true, hasComposer: true, hasNewProjectBtn: false };
      if (method === 'flowInspect') {
        return {
          account: { email: 'pro1@example.com', slotIndex: 0, signedIn: true },
          creditsRemaining: 900,
          errors: { hasError: false, needsHumanVerification: false, signals: [] },
        };
      }
      if (method === 'flowListLibrary') return [];
      if (method === 'flowPreparePrompt') {
        const opts = Array.isArray(arg) ? (arg[1] as Record<string, unknown>) : {};
        prepareCalls.push(opts ?? {});
        return { ok: true, composerX: 400, composerY: 700, submitX: 800, submitY: 700 };
      }
      if (method === 'flowSubmitTask') return { submitted: true, creditsRemaining: 880 };
      if (method === 'flowComposerTextLength') return 0;
      return null;
    });
    const ops = createFlowOpsHandlers({
      getWin: () => fakeWin,
      openUrl,
      ensureAgent: vi.fn(async () => {}),
      agentCall,
      setFileInputFiles,
      mediaDir: () => dir,
      sleep: vi.fn(async () => {}),
      state: vi.fn(async () => ({})),
    });

    await ops.generateFlowMedia({
      taskId: 'slug-1',
      taskSlug: 'xhs-coldbrew',
      prompt: 'frame 1',
      mediaType: 'image',
      aspectRatio: '3:4',
      referenceImages: [refPath],
    });
    await ops.generateFlowMedia({
      taskId: 'slug-2',
      taskSlug: 'xhs-coldbrew',
      prompt: 'frame 2',
      mediaType: 'image',
      aspectRatio: '3:4',
      referenceImages: [refPath],
    });
    expect(setFileInputFiles).toHaveBeenCalledTimes(2);
    expect(prepareCalls[0]?.skipSettingsInit).toBe(false);
    expect(prepareCalls[1]?.skipSettingsInit).toBe(true);

    await ops.generateFlowMedia({
      taskId: 'slug-3',
      taskSlug: 'douyin-morning',
      prompt: 'douyin frame 1',
      mediaType: 'image',
      aspectRatio: '9:16',
      referenceImages: [refPath],
    });
    expect(setFileInputFiles).toHaveBeenCalledTimes(3);
    expect(prepareCalls[2]?.skipSettingsInit).toBe(false);

    const forced = resolveRuntimeForcedDomains({
      records: [],
      liveBrowserUrl: ['https:', '', 'flow.google.com', 'project', 'abc'].join('/'),
    });
    expect(forced).toContain('web_image');
  });

  it('stops Gemini unknown taskId polling loop on the 2nd consecutive unknown and returns ui_control_error guidance for Flow', async () => {
    const bridgeCall = vi.fn(async (op: string) => {
      if (op === 'gemini-image-status') {
        return { status: 'unknown' };
      }
      if (op === 'flow-generate') {
        return { submitted: false, failureKind: 'ui_control_error', reason: 'Composer still contains prompt text after submit' };
      }
      return {};
    });
    const world = new BrowserWorld({
      bridge: { call: bridgeCall, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      googleFlowEnabled: () => true,
    });

    const flowGen = world.tools().find((t) => t.name === 'browser_flow_generate')!;
    const uiErr = asOutcome(await flowGen.handler({ prompt: 'test', mediaType: 'image' }, DUMMY_CTX));
    expect(uiErr.failed).toBe(true);
    expect(uiErr.text).toContain('ui_control_error');
    expect(uiErr.text).toContain('禁止调用 browser_open 回首页重开新项目');
    expect(uiErr.text).toContain('[Browser SOP]');

    const fakeUuid = '11111111-2222-4333-8444-555555555555';
    const geminiStatus = world.tools().find((t) => t.name === 'browser_gemini_image_status')!;
    const first = asOutcome(await geminiStatus.handler({ taskId: fakeUuid }, DUMMY_CTX));
    expect(first.text).not.toContain('请立即停止轮询');
    const second = asOutcome(await geminiStatus.handler({ taskId: fakeUuid }, DUMMY_CTX));
    expect(second.failed).toBe(true);
    expect(second.text).toContain('请立即停止轮询 browser_gemini_image_status');
    expect(second.text).toContain('browser_gemini_generate_image');
  });

  it('resolves promptRefId recipes (single, stepA, stepB), strips Flow size suffixes, includes owner hands in hands_closeup, and guards XHS owner presence', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flow-v7-')));
    tempDirs.push(dir);
    const ownerRef = join(dir, 'owner_basebody_turnaround.png');
    const handsRef = join(dir, 'owner_action_hands_sheet.png');
    const xiHeadRef = join(dir, 'xi_head_details_expressions.png');
    const xiChibiRef = join(dir, 'xi_chibi_ref.png');
    const stepABase = join(dir, 'slot_01_stepA.jpg');
    for (const p of [ownerRef, handsRef, xiHeadRef, xiChibiRef, stepABase]) {
      writeFileSync(p, Buffer.from(`IMG:${p}:${'x'.repeat(80)}`));
    }

    // 1. normalizeFlowAssetKey strips size suffixes identically
    expect(
      normalizeFlowAssetKey('https://lh3.googleusercontent.com/asb/ANqvLO12345=s3200-rw'),
    ).toBe(
      normalizeFlowAssetKey('https://lh3.googleusercontent.com/asb/ANqvLO12345=s512-rw?foo=1'),
    );

    // 2. hands_closeup + owner_and_xi keeps ownerActionHands
    const plannedHands = planCreatorReferences(
      {
        castMode: 'owner_and_xi',
        xiForm: 'chibi',
        xiScale: 'chibi_mini',
        framing: 'hands_closeup',
        sceneAction: 'Pouring cold brew coffee over clear ice cubes on a warm wooden coffee counter',
        roleplay: 'counter_observer',
        styleId: 'japanese_morning_film',
        xiAction: 'perched beside the glass curiously watching the cold brew swirl',
      },
      {
        ownerActionHands: handsRef,
        xiChibi: xiChibiRef,
      },
    );
    expect(plannedHands.recommendedMode).toBe('single');
    expect(plannedHands.singlePassReferences.map((r) => r.path)).toEqual([handsRef, xiChibiRef]);

    // 3. copy-guard requires third-person owner on xhs-coffee
    const badCopy = auditCreatorCopy({
      platform: 'xiaohongshu',
      track: 'xhs-coffee',
      title: '今天的冷萃冰咖啡好喝',
      body: '今天我自己在家喝了一杯冷萃咖啡，玻璃壶里慢慢滴出来的声音好治愈，加两块大冰块清爽极了。',
      tags: ['冷萃咖啡', '居家咖啡角', '冰咖啡'],
    });
    expect(badCopy.passed).toBe(false);
    expect(badCopy.errors.some((e) => e.includes('主理人'))).toBe(true);

    // 4. promptRefId resolution in browser_flow_generate (stepA & stepB)
    const recipe = savePromptRecipe(dir, {
      track: 'xhs-coffee',
      taskId: 'xhs_v7_test',
      slotKey: 'slot_01',
      castMode: 'owner_and_xi',
      effectiveMode: 'two_step',
      aspectRatio: '3:4',
      promptDigest: 'test-digest-v7',
      steps: {
        stepA: {
          step: 'stepA',
          prompt: 'Photorealistic 35mm owner making cold brew in home coffee corner',
          referenceImages: [ownerRef],
          aspectRatio: '3:4',
          mode: 'i2i',
        },
        stepB: {
          step: 'stepB',
          prompt: 'Composite 2D cel-shaded Xi into the exact base photo',
          referenceImages: [xiHeadRef],
          aspectRatio: '3:4',
          mode: 'i2i',
        },
      },
    });

    const sentMsgs: Array<Record<string, unknown>> = [];
    const bridgeCall = vi.fn(async (op: string, msg?: Record<string, unknown>) => {
      if (op === 'flow-generate') {
        sentMsgs.push(msg ?? {});
        return {
          submitted: true,
          task: { taskId: msg?.taskId, mode: msg?.mode ?? 'i2i', status: 'submitted' },
          mediaType: 'image',
          accountEmail: 'pro@example.com',
          creditsRemaining: 800,
          attachedReferencesCount: Array.isArray(msg?.referenceImages) ? msg.referenceImages.length : 0,
          uploadedReferencesCount: sentMsgs.length === 1 ? 1 : 1,
          reusedReferencesCount: sentMsgs.length === 1 ? 0 : 1,
        };
      }
      return {};
    });

    const world = new BrowserWorld({
      bridge: { call: bridgeCall, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      googleFlowEnabled: () => true,
      workspaceDir: dir,
      allowedReferenceRoots: [dir],
    });

    const flowGen = world.tools().find((t) => t.name === 'browser_flow_generate')!;
    const resA = asOutcome(await flowGen.handler({
      promptRefId: recipe.promptRefId,
      recipeStep: 'stepA',
      mediaType: 'image',
    }, DUMMY_CTX));
    expect(resA.failed, resA.text).toBeFalsy();
    expect(sentMsgs[0]?.prompt).toBe(recipe.steps.stepA?.prompt);
    expect(sentMsgs[0]?.referenceImages).toEqual([ownerRef]);
    expect(sentMsgs[0]?.taskSlug).toBe('xhs_v7_test');
    expect(resA.text).toContain(`配方：${recipe.promptRefId}/stepA`);
    expect(resA.text).toContain('已附 1 张参考图（新传 1 / 复用 0）');

    // stepB without baseImagePath must fail clearly
    const resBMissing = asOutcome(await flowGen.handler({
      promptRefId: recipe.promptRefId,
      recipeStep: 'stepB',
      mediaType: 'image',
    }, DUMMY_CTX));
    expect(resBMissing.failed).toBe(true);
    expect(resBMissing.text).toContain('baseImagePath');

    // stepB with baseImagePath prepends baseImagePath before stepBRefs
    const resB = asOutcome(await flowGen.handler({
      promptRefId: recipe.promptRefId,
      recipeStep: 'stepB',
      baseImagePath: stepABase,
      mediaType: 'image',
    }, DUMMY_CTX));
    expect(resB.failed, resB.text).toBeFalsy();
    expect(sentMsgs[1]?.prompt).toBe(recipe.steps.stepB?.prompt);
    expect(sentMsgs[1]?.referenceImages).toEqual([stepABase, xiHeadRef]);
    expect(resB.text).toContain('已附 2 张参考图（新传 1 / 复用 1）');

    // Hard check: when referenceImages are required but attachedReferencesCount < canonicalRefs.length, fail loudly
    const partialBridge = vi.fn(async (op: string, msg?: Record<string, unknown>) => {
      if (op === 'flow-generate') {
        return {
          submitted: true,
          task: { taskId: msg?.taskId, mode: 'i2i', status: 'submitted' },
          mediaType: 'image',
          attachedReferencesCount: 0,
        };
      }
      return {};
    });
    const partialWorld = new BrowserWorld({
      bridge: { call: partialBridge, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      googleFlowEnabled: () => true,
      workspaceDir: dir,
      allowedReferenceRoots: [dir],
    });
    const partialFlowGen = partialWorld.tools().find((t) => t.name === 'browser_flow_generate')!;
    const partialRes = asOutcome(await partialFlowGen.handler({
      prompt: 'story frame with Xi',
      mediaType: 'image',
      referenceImages: [xiHeadRef],
    }, DUMMY_CTX));
    expect(partialRes.failed).toBe(true);
    expect(partialRes.text).toContain('参考图挂载数量不完整');

    // Pure t2i (0 referenceImages) is NOT affected by the attachedReferencesCount check
    const t2iRes = asOutcome(await partialFlowGen.handler({
      prompt: 'pure t2i scenery',
      mediaType: 'image',
    }, DUMMY_CTX));
    expect(t2iRes.failed, t2iRes.text).toBeFalsy();
  });

  it('detects incremental policy-block failure cards immediately without false-positiving subsequent slots in the same Flow window', async () => {
    const flowUrl = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project', 'p-policy'].join('/');
    const dom = new JSDOM('', { url: flowUrl });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const base = ['https:', '', 'example.com'].join('/');
    const oldLibUrl = `${base}/old-library.png`;
    const newOutUrl = `${base}/slot2-success.png`;

    const gallery = doc.createElement('div');
    const oldImg = doc.createElement('img');
    oldImg.src = oldLibUrl;
    Object.defineProperty(oldImg, 'complete', { value: true });
    Object.defineProperty(oldImg, 'naturalWidth', { value: 1024 });
    Object.defineProperty(oldImg, 'naturalHeight', { value: 1365 });
    gallery.appendChild(oldImg);
    doc.body.appendChild(gallery);

    const nowSpy = vi.spyOn(Date, 'now');
    let clock = 1_700_000_000_000;
    nowSpy.mockImplementation(() => clock);
    try {
      const bridge: Record<string, unknown> = {};
      attachFlowBridge(bridge, win, doc);
      const submit = bridge.flowSubmitTask as (taskId: string, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
      const poll = bridge.flowPollTask as (taskId: string) => Record<string, unknown>;

      expect(countFlowPolicyFailureCards(doc)).toBe(0);

      // Slot 1: baseline = 0, then Flow renders a CN policy failure card with two inner lines
      await submit('policy-slot-1', {
        mediaType: 'image',
        mode: 'i2i',
        prompt: 'slot 1 prompt',
        alreadyClicked: true,
      });

      const failCard = doc.createElement('div');
      failCard.className = 'flow-card';
      failCard.innerHTML = '<div>失败</div><div>此生成内容可能违反了我们的政策</div><div>本次生成不计费</div>';
      gallery.appendChild(failCard);
      expect(countFlowPolicyFailureCards(doc)).toBe(1);

      // Immediately fails fast (even at +1s < 3.5s) with policy_blocked, without recovering old Library image
      clock += 1_000;
      const blocked = poll('policy-slot-1');
      expect(blocked.status).toBe('failed');
      expect(blocked.failureKind).toBe('policy_blocked');
      expect(String(blocked.reason ?? '')).toContain('POLICY_BLOCKED');
      expect(blocked.items).toEqual([]);

      // Slot 2 in the SAME window: baseline = 1 (historical card still in DOM) -> must NOT be false-positived
      await submit('policy-slot-2', {
        mediaType: 'image',
        mode: 'i2i',
        prompt: 'slot 2 prompt',
        alreadyClicked: true,
      });
      clock += 1_000;
      expect(poll('policy-slot-2').status).toBe('generating');

      const okImg = doc.createElement('img');
      okImg.src = newOutUrl;
      Object.defineProperty(okImg, 'complete', { value: true });
      Object.defineProperty(okImg, 'naturalWidth', { value: 1024 });
      Object.defineProperty(okImg, 'naturalHeight', { value: 1365 });
      gallery.appendChild(okImg);

      clock += 3_500;
      const ready = poll('policy-slot-2');
      expect(ready.status).toBe('media_available');
      expect((ready.items as Array<{ url: string }>).map((i) => i.url)).toEqual([newOutUrl]);

      // Adding a second distinct failure card increases count to 2
      const failCard2 = doc.createElement('div');
      failCard2.className = 'flow-card';
      failCard2.textContent = 'Unable to generate — this generation may have violated our policies';
      gallery.appendChild(failCard2);
      expect(countFlowPolicyFailureCards(doc)).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns batch-defer guidance on policy_blocked in browser_flow_status and records session metadata', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flow-policy-status-')));
    tempDirs.push(dir);
    const refPath = join(dir, 'owner_ref.png');
    writeFileSync(refPath, Buffer.from(`OWNER_REF_PAYLOAD:${'x'.repeat(100)}`));

    let generatedTaskId = '';
    const bridgeCall = vi.fn(async (op: string, payload?: Record<string, unknown>) => {
      if (op === 'flow-generate') {
        generatedTaskId = String(payload?.taskId ?? '');
        return { submitted: true, task: { taskId: generatedTaskId, mode: 'i2i' } };
      }
      if (op === 'flow-status') {
        return {
          taskId: generatedTaskId,
          status: 'failed',
          failureKind: 'policy_blocked',
          reason: 'POLICY_BLOCKED: 此生成内容可能违反了 Google Flow 政策（本次生成不计费）',
          items: [],
        };
      }
      return {};
    });

    const world = new BrowserWorld({
      bridge: { call: bridgeCall, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      googleFlowEnabled: () => true,
      workspaceDir: dir,
      allowedReferenceRoots: [dir],
    });

    const genTool = world.tools().find((t) => t.name === 'browser_flow_generate')!;
    const statusTool = world.tools().find((t) => t.name === 'browser_flow_status')!;

    const genRes = asOutcome(await genTool.handler({ prompt: 'a coffee bar portrait', mediaType: 'image', referenceImages: [refPath] }, DUMMY_CTX));
    expect(genRes.failed, genRes.text).toBeFalsy();
    expect(generatedTaskId).toBeTruthy();
    const st = asOutcome(await statusTool.handler({ taskId: generatedTaskId, waitSeconds: 0 }, DUMMY_CTX));
    expect(st.failed).toBe(true);
    expect(st.text).toContain('POLICY_BLOCKED');
    expect(st.text).toContain('请先暂缓跳过本帧');
    expect(st.text).toContain('继续在当前 Flow 窗口跑完其余全部槽位');
    expect(st.text).toContain('再统一 browser_close 批量用 browser_gemini_generate_image 补齐所有暂缓槽位');
    expect(world.lastFlowPolicyBlocked?.taskId).toBe(generatedTaskId);
    expect(world.lastFlowPolicyBlocked?.referenceImages).toEqual([refPath]);
    expect(world.lastFlowPolicyBlocked?.digests.length).toBe(1);
  });

  it('rejects blind saveFlowMedia without taskId when bytes match uploaded reference or saved stepA base image SHA-256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-blind-sha-'));
    tempDirs.push(dir);
    const refPath = join(dir, 'ref_owner.png');
    const refBytes = Buffer.from('REF_OWNER_BYTES_BLIND_GUARD_TEST');
    const stepABytes = Buffer.from('STEPA_BASE_BYTES_BLIND_GUARD_TEST');
    writeFileSync(refPath, refBytes);

    let currentUrl = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project', 'blind-proj-1'].join('/');
    const stepAUrl = ['https:', '', 'example.com', 'stepA-output.png'].join('/');
    const leakedRefUrl = ['https:', '', 'example.com', 'leaked-ref.png'].join('/');
    let fetchMode: 'stepA' | 'ref' = 'stepA';

    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        getURL: () => currentUrl,
        debugger: {},
        executeJavaScript: vi.fn(async () => true),
      },
    };
    const agentCall = vi.fn(async (method: string) => {
      if (method === 'flowReadyState') return { onFlow: true, inProject: true, hasComposer: true, hasNewProjectBtn: false };
      if (method === 'flowInspect') {
        return {
          account: { email: 'pro1@example.com', slotIndex: 0, signedIn: true },
          creditsRemaining: 900,
          errors: { hasError: false, needsHumanVerification: false, signals: [] },
        };
      }
      if (method === 'flowListLibrary') {
        return [
          {
            url: fetchMode === 'ref' ? leakedRefUrl : stepAUrl,
            mediaType: 'image',
            completed: true,
            width: 1024,
            height: 1365,
          },
        ];
      }
      if (method === 'flowPreparePrompt') return { ok: true, composerX: 400, composerY: 700, submitX: 800, submitY: 700 };
      if (method === 'flowSubmitTask') return { submitted: true, creditsRemaining: 880 };
      if (method === 'flowComposerTextLength') return 0;
      if (method === 'flowFetchMediaBytes') {
        const buf = fetchMode === 'ref' ? refBytes : stepABytes;
        return { ok: true, mime: 'image/png', bytes: buf.length, base64: buf.toString('base64') };
      }
      return null;
    });
    const ops = createFlowOpsHandlers({
      getWin: () => fakeWin,
      openUrl: vi.fn(async (u: string) => { currentUrl = u; }),
      ensureAgent: vi.fn(async () => {}),
      agentCall,
      setFileInputFiles: vi.fn(async () => {}),
      mediaDir: () => dir,
      sleep: vi.fn(async () => {}),
      state: vi.fn(async () => ({})),
    });

    await ops.generateFlowMedia({
      taskId: 'blind-stepA-task',
      taskSlug: 'xhs-blind',
      prompt: 'generate stepA base photo',
      mediaType: 'image',
      referenceImages: [refPath],
    });

    // Save genuine stepA output first
    fetchMode = 'stepA';
    const savedStepA = await ops.saveFlowMedia({
      taskId: 'blind-stepA-task',
      taskSlug: 'xhs-blind',
      versionName: 'slot_01_stepA',
      mediaType: 'image',
      isStepA: true,
    });
    expect(savedStepA.ok).toBe(true);

    // Blind save WITHOUT taskId returning uploaded ref bytes -> rejected
    fetchMode = 'ref';
    await expect(
      ops.saveFlowMedia({ mediaType: 'image' }),
    ).rejects.toThrow('refused to save uploaded reference image as generated output');

    // Blind save WITHOUT taskId returning saved stepA base bytes -> rejected
    fetchMode = 'stepA';
    await expect(
      ops.saveFlowMedia({ mediaType: 'image' }),
    ).rejects.toThrow('refused to save uploaded reference image as generated output');
  });

  it('auto-detaches stale in-process CDP debugger in setFileInputFiles while refusing when external DevTools is open', async () => {
    const token = 'coo-upload-11111111-2222-4333-8444-555555555555';

    // Case 1: Stale in-process debugger attached, external DevTools NOT opened -> auto-detach & succeed
    let attached = true;
    const commands: string[] = [];
    const dbgStale = {
      isAttached: () => attached,
      detach: vi.fn(() => { attached = false; }),
      attach: vi.fn(() => { attached = true; }),
      sendCommand: vi.fn(async (cmd: string) => {
        commands.push(cmd);
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 42 };
        return {};
      }),
    };
    await setFileInputFiles(dbgStale, token, ['/tmp/ref.png'], {
      webContents: { isDevToolsOpened: () => false },
    });
    expect(dbgStale.detach).toHaveBeenCalledTimes(2);
    expect(dbgStale.attach).toHaveBeenCalledWith('1.3');
    expect(commands).toEqual(['DOM.enable', 'DOM.getDocument', 'DOM.querySelector', 'DOM.setFileInputFiles']);
    expect(attached).toBe(false);

    // Case 2: External DevTools IS opened -> refuse without detaching
    const dbgExternal = {
      isAttached: () => true,
      detach: vi.fn(),
      attach: vi.fn(),
      sendCommand: vi.fn(),
    };
    await expect(
      setFileInputFiles(dbgExternal, token, ['/tmp/ref.png'], {
        webContents: { isDevToolsOpened: () => true },
      }),
    ).rejects.toThrow('the browser has another debugging session; file selection was refused');
    expect(dbgExternal.detach).not.toHaveBeenCalled();
    expect(dbgExternal.attach).not.toHaveBeenCalled();

    // Case 3: detach() throws -> refuse cleanly
    const dbgDetachFail = {
      isAttached: () => true,
      detach: vi.fn(() => { throw new Error('detach failed'); }),
      attach: vi.fn(),
      sendCommand: vi.fn(),
    };
    await expect(
      setFileInputFiles(dbgDetachFail, token, ['/tmp/ref.png'], {
        webContents: { isDevToolsOpened: () => false },
      }),
    ).rejects.toThrow('the browser has another debugging session; file selection was refused');
    expect(dbgDetachFail.attach).not.toHaveBeenCalled();
  });

  it('Phase 5: switchFlowAccount never reports switched:true on empty activeEmail and persists settingsInitializedKey across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-p5-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'gemini-accounts.json'), JSON.stringify({
      version: 1,
      accounts: {
        'pro1@example.com': { email: 'pro1@example.com', authUserIndex: 0, flowLastSeenAt: Date.now() },
        'pro2@example.com': { email: 'pro2@example.com', authUserIndex: 1, flowLastSeenAt: Date.now() },
      },
    }));

    const projectUrl = ['https:', '', 'labs.google', 'fx', 'tools', 'flow', 'project', 'p5-persist'].join('/');
    let inspectMode: 'empty' | 'same' | 'ok' = 'empty';
    const prepareCalls: Array<Record<string, unknown>> = [];

    const makeOps = () => {
      const fakeWin = {
        isDestroyed: () => false,
        webContents: {
          getURL: () => projectUrl,
          executeJavaScript: vi.fn(async () => false),
        },
      };
      const agentCall = vi.fn(async (method: string, arg?: unknown) => {
        if (method === 'flowReadyState') return { onFlow: true, inProject: true, hasComposer: true, hasNewProjectBtn: false };
        if (method === 'flowInspect') {
          const expected = Array.isArray(arg) ? String(arg[0] ?? '') : '';
          if (expected && inspectMode === 'empty') {
            return { account: { email: '', slotIndex: null, signedIn: false }, creditsRemaining: null, errors: { hasError: false, needsHumanVerification: false, signals: [] } };
          }
          if (expected && inspectMode === 'same') {
            return { account: { email: 'pro1@example.com', slotIndex: 0, signedIn: true }, creditsRemaining: 500, errors: { hasError: false, needsHumanVerification: false, signals: [] } };
          }
          return { account: { email: expected || 'pro1@example.com', slotIndex: 0, signedIn: true }, creditsRemaining: 800, errors: { hasError: false, needsHumanVerification: false, signals: [] } };
        }
        if (method === 'flowSwitchAccountMenu') return { ok: true, clicked: true };
        if (method === 'flowPreparePrompt') {
          const opts = Array.isArray(arg) ? (arg[1] as Record<string, unknown>) : {};
          prepareCalls.push(opts ?? {});
          return { ok: true };
        }
        if (method === 'flowSubmitTask') return { submitted: true, creditsRemaining: 780 };
        return null;
      });
      return createFlowOpsHandlers({
        getWin: () => fakeWin,
        openUrl: vi.fn(async () => {}),
        ensureAgent: vi.fn(async () => {}),
        agentCall,
        setFileInputFiles: vi.fn(async () => {}),
        mediaDir: () => dir,
        sleep: vi.fn(async () => {}),
        state: vi.fn(async () => ({})),
      });
    };

    const ops1 = makeOps();
    // 1. Empty email after switch -> switched: false + unable_to_verify_active_account (never falls back to picked.email)
    inspectMode = 'empty';
    const swEmpty = await ops1.switchFlowAccount({ targetEmail: 'pro2@example.com' });
    expect(swEmpty.switched).toBe(false);
    expect(swEmpty.reason).toBe('unable_to_verify_active_account');
    expect(swEmpty.email).toBe('');

    // 2. Email unchanged after switch -> switched: false + account_unchanged_after_switch
    inspectMode = 'same';
    const swSame = await ops1.switchFlowAccount({ targetEmail: 'pro2@example.com' });
    expect(swSame.switched).toBe(false);
    expect(swSame.reason).toBe('account_unchanged_after_switch');

    // 3. Persist settingsInitializedKey across new createFlowOpsHandlers instance
    inspectMode = 'ok';
    await ops1.generateFlowMedia({
      taskId: 'p5-gen-1',
      taskSlug: 'douyin-p5',
      prompt: 'frame 1',
      mediaType: 'image',
      aspectRatio: '9:16',
    });
    expect(prepareCalls[0]?.skipSettingsInit).toBe(false);

    const ops2 = makeOps();
    await ops2.generateFlowMedia({
      taskId: 'p5-gen-2',
      taskSlug: 'douyin-p5',
      prompt: 'frame 2',
      mediaType: 'image',
      aspectRatio: '9:16',
    });
    expect(prepareCalls[1]?.skipSettingsInit).toBe(true);
  });

  it('Phase 5: Gemini fast circuit-breaker trips on 2 consecutive text-refusal/timeout failures for the same task', async () => {
    const generatedIds: string[] = [];
    const bridgeCall = vi.fn(async (op: string, payload?: Record<string, unknown>) => {
      if (op === 'gemini-generate-image') {
        const id = String(payload?.taskId ?? '');
        generatedIds.push(id);
        return { submitted: true, task: { taskId: id, status: 'prompt_submitted' } };
      }
      if (op === 'gemini-image-status') {
        return {
          status: 'failed',
          reason: '我只是一个文本AI，无法生成图片',
        };
      }
      return {};
    });

    const world = new BrowserWorld({
      bridge: { call: bridgeCall, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'UTC',
      googleFlowEnabled: () => true,
    });
    const genTool = world.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const statusTool = world.tools().find((t) => t.name === 'browser_gemini_image_status')!;

    // Strike 1
    await genTool.handler({ prompt: 'scene 1', taskSlug: 'story-breaker-1' }, DUMMY_CTX);
    const st1 = asOutcome(await statusTool.handler({ taskId: generatedIds[0] }, DUMMY_CTX));
    expect(st1.failed).toBe(true);
    expect(st1.text).not.toContain('GEMINI_UNSTABLE_CIRCUIT_OPEN');

    // Strike 2 -> opens circuit immediately
    await genTool.handler({ prompt: 'scene 2', taskSlug: 'story-breaker-1' }, DUMMY_CTX);
    const st2 = asOutcome(await statusTool.handler({ taskId: generatedIds[1] }, DUMMY_CTX));
    expect(st2.failed).toBe(true);
    expect(st2.text).toContain('GEMINI_UNSTABLE_CIRCUIT_OPEN');

    // Strike 3 -> fails fast before calling bridge
    const callsBefore = bridgeCall.mock.calls.length;
    const gen3 = asOutcome(await genTool.handler({ prompt: 'scene 3', taskSlug: 'story-breaker-1' }, DUMMY_CTX));
    expect(gen3.failed).toBe(true);
    expect(gen3.text).toContain('GEMINI_UNSTABLE_CIRCUIT_OPEN');
    expect(bridgeCall.mock.calls.length).toBe(callsBefore);
  });
});
