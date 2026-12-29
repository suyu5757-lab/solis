/**
 * v1.4 Gemini Resilience & Zero-Refresh Thread Reuse Test Suite (G1, G2, G3):
 * - G1-T1: Pro high-demand / Hydrogen weak-model two-layer DOM fast-stop + zero false positives on user prompt text.
 * - G1-T2: BrowserWorld pre-upload & post-submit demotion receipts advise NOT to rewrite prompt & enter 20m cooldown.
 * - G2-T1: 2 consecutive non-demotion failures emit shouldRewritePrompt guidance in BrowserWorld.
 * - G3-T1: normalizeGeminiThreadUrl & isExistingGeminiThreadUrl prevent blank /app overwrite and surface pageUrl on image_available.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import {
  geminiImageTaskEvidence,
  geminiProDemotedEvidence,
} from '../app/browser-agent/gemini.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { BrowserWorld } from '../core/browser/world.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, opts?: { url?: string }) => { window: { document: Document } };
};
const {
  isExistingGeminiThreadUrl,
  normalizeGeminiThreadUrl,
} = require('../app/browser.cjs') as {
  isExistingGeminiThreadUrl: (u: string) => boolean;
  normalizeGeminiThreadUrl: (u: string) => string;
};

const GEMINI_ORIGIN = ['https://', 'gemini.google.com'].join('');
const geminiUrl = (path: string) => `${GEMINI_ORIGIN}${path}`;

const noopLog = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {}, emit() {},
  child() { return noopLog; },
};

const ctx: ToolCallContext = {
  signal: new AbortController().signal,
  callId: 'test-v14',
  role: 'main',
  sessionId: 'main',
  log: noopLog,
};

function markVisible(el: Element | null, w = 240, h = 40): void {
  if (!el) return;
  Object.defineProperty(el, 'offsetWidth', { value: w, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { value: h, configurable: true });
}

describe('Gemini Resilience v1.4 (G1 Pro Demotion Fast-Stop, G2 Prompt Rewrite, G3 Zero-Refresh Thread Reuse)', () => {
  it('G1-T1: detects high-demand banner & Hydrogen badge for immediate waiting_quota fast-stop, with zero false positives on user prompt text', () => {
    const threadUrl = geminiUrl('/u/0/app/v14thread01');

    // Case A: High-demand notice banner while spinner is still busy -> fast-stop to waiting_quota (not generating)
    const domBanner = new JSDOM(
      `<!doctype html><html><body>
        <div role="alert" id="demote-banner">当前需求较高，已为您暂时切换至其他模型。</div>
        <user-query id="u1">请生成一张 9:16 剧场插画</user-query>
        <model-response aria-busy="true"><div role="progressbar">加载中</div></model-response>
      </body></html>`,
      { url: threadUrl },
    );
    markVisible(domBanner.window.document.querySelector('#demote-banner'));
    const turnA = domBanner.window.document.querySelector('#u1') as HTMLElement;
    const respA = domBanner.window.document.querySelector('model-response') as HTMLElement;
    markVisible(turnA);
    markVisible(respA);

    const demotedA = geminiProDemotedEvidence(domBanner.window.document, threadUrl);
    expect(demotedA.demoted).toBe(true);
    expect(demotedA.reason).toContain('pro_demoted_high_demand');

    const evA = geminiImageTaskEvidence(domBanner.window.document, threadUrl, turnA);
    expect(evA.status).toBe('waiting_quota');
    expect(evA.reason).toContain('pro_demoted_high_demand');

    // Case B: Weak model "Hydrogen" shown in mode switcher -> fast-stop even before hardFail
    const domHydrogen = new JSDOM(
      `<!doctype html><html><body>
        <bard-mode-switcher><button aria-label="模式选择器 Hydrogen">Hydrogen</button></bard-mode-switcher>
        <user-query id="u2">请生成一张小羊提灯的画面</user-query>
        <model-response>我只是一个文本 AI，无法生成图片。</model-response>
      </body></html>`,
      { url: threadUrl },
    );
    markVisible(domHydrogen.window.document.querySelector('bard-mode-switcher'));
    markVisible(domHydrogen.window.document.querySelector('bard-mode-switcher button'));
    const turnB = domHydrogen.window.document.querySelector('#u2') as HTMLElement;
    const respB = domHydrogen.window.document.querySelector('model-response') as HTMLElement;
    markVisible(turnB);
    markVisible(respB);

    const demotedB = geminiProDemotedEvidence(domHydrogen.window.document, threadUrl);
    expect(demotedB.demoted).toBe(true);
    expect(demotedB.detectedModel?.toLowerCase()).toBe('hydrogen');

    const evB = geminiImageTaskEvidence(domHydrogen.window.document, threadUrl, turnB);
    expect(evB.status).toBe('waiting_quota');
    expect(evB.reason?.toLowerCase()).toContain('hydrogen');

    // Case C: Normal Neon High page where user-query AND model-response mention "hydrogen" (science story) -> zero false positives
    const domNormal = new JSDOM(
      `<!doctype html><html><body>
        <bard-mode-switcher><button aria-label="模式选择器 Neon 高">Neon 高</button></bard-mode-switcher>
        <user-query id="u3">请画一张关于 hydrogen 氢原子科普的插画</user-query>
        <model-response aria-busy="true"><div role="progressbar">正在生成关于 hydrogen 恒星核聚变的图片</div></model-response>
      </body></html>`,
      { url: threadUrl },
    );
    markVisible(domNormal.window.document.querySelector('bard-mode-switcher'));
    markVisible(domNormal.window.document.querySelector('bard-mode-switcher button'));
    const turnC = domNormal.window.document.querySelector('#u3') as HTMLElement;
    const respC = domNormal.window.document.querySelector('model-response') as HTMLElement;
    markVisible(turnC);
    markVisible(respC);

    expect(geminiProDemotedEvidence(domNormal.window.document, threadUrl).demoted).toBe(false);
    expect(geminiImageTaskEvidence(domNormal.window.document, threadUrl, turnC).status).toBe('generating');

    // Case D: Exact live Chinese notice ("Pro 现在需求很高，这次换了个别的模型来回答，不计入你的额度。") even without Hydrogen badge
    const domLiveCn = new JSDOM(
      `<!doctype html><html><body>
        <div role="status" id="live-cn-notice">Pro 现在需求很高，这次换了个别的模型来回答，不计入你的额度。</div>
        <user-query id="u4">请生成第五帧画面</user-query>
        <model-response aria-busy="true"><div role="progressbar">思考中</div></model-response>
      </body></html>`,
      { url: threadUrl },
    );
    markVisible(domLiveCn.window.document.querySelector('#live-cn-notice'));
    const turnD = domLiveCn.window.document.querySelector('#u4') as HTMLElement;
    const respD = domLiveCn.window.document.querySelector('model-response') as HTMLElement;
    markVisible(turnD);
    markVisible(respD);

    expect(geminiProDemotedEvidence(domLiveCn.window.document, threadUrl).demoted).toBe(true);
    expect(geminiImageTaskEvidence(domLiveCn.window.document, threadUrl, turnD).status).toBe('waiting_quota');
  });

  it('G1-T2: BrowserWorld pre-upload and post-submit demotion receipts advise NOT to rewrite prompt and skip refusal switching', async () => {
    let switchCalls = 0;
    let taskIdCaptured = '';
    let phase: 'pre' | 'post' = 'pre';

    const bridge: BrowserTransport = {
      async call(op, params) {
        const rec = params as Record<string, unknown>;
        if (op === 'gemini-switch-account') {
          switchCalls += 1;
          return { switched: false };
        }
        if (op === 'gemini-generate-image') {
          taskIdCaptured = String(rec.taskId);
          if (phase === 'pre') {
            return {
              submitted: false,
              waitingQuota: true,
              proDemoted: true,
              resetHint: '20 分钟',
              reason: 'pro_demoted_high_demand (weak model Hydrogen)',
              task: { taskId: taskIdCaptured, status: 'waiting_quota', expectedOutputCount: 1 },
              state: { url: geminiUrl('/u/0/app'), title: 'Google Gemini', content: '' },
            };
          }
          return {
            submitted: true,
            task: { taskId: taskIdCaptured, status: 'prompt_submitted', expectedOutputCount: 1 },
            state: { url: geminiUrl('/u/0/app/t2'), title: 'Google Gemini', content: '' },
          };
        }
        if (op === 'gemini-image-status') {
          return {
            taskId: taskIdCaptured,
            status: 'waiting_quota',
            imageCount: 0,
            proDemoted: true,
            resetHint: '20 分钟',
            reason: 'pro_demoted_high_demand: 当前需求较高，已为您暂时切换至其他模型',
          };
        }
        return {};
      },
      onEvent() { return () => {}; },
    };

    const bw = new BrowserWorld({
      bridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      geminiStatusPollIntervalMs: 20,
    });
    const genTool = bw.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const statusTool = bw.tools().find((t) => t.name === 'browser_gemini_image_status')!;

    // Pre-upload demotion receipt
    const preOut = await genTool.handler({ prompt: 'test prompt' }, ctx);
    const preText = typeof preOut === 'string' ? preOut : preOut.text;
    expect(preText).toContain('WAITING_QUOTA');
    expect(preText).toContain('20 分钟');
    expect(preText).toContain('请勿重写提示词');

    // Post-submit poll demotion receipt
    phase = 'post';
    await genTool.handler({ prompt: 'test prompt' }, ctx);
    const postOut = await statusTool.handler({ taskId: taskIdCaptured, waitSeconds: 5 }, ctx);
    const postText = typeof postOut === 'string' ? postOut : postOut.text;
    expect(postText).toContain('WAITING_QUOTA');
    expect(postText).toContain('20 分钟');
    expect(postText).toContain('请勿重写提示词');
    expect(postText).not.toContain('creator_prompt(mode="rewrite")');
    expect(switchCalls).toBe(0);
  });

  it('G2-T1: emits promptRewriteHint only on 2 consecutive non-demotion failures (shouldRewritePrompt=true)', async () => {
    let taskIdCaptured = '';
    let failureRound = 0;

    const bridge: BrowserTransport = {
      async call(op, params) {
        const rec = params as Record<string, unknown>;
        if (op === 'gemini-generate-image') {
          taskIdCaptured = String(rec.taskId);
          return {
            submitted: true,
            task: { taskId: taskIdCaptured, status: 'prompt_submitted', expectedOutputCount: 1 },
            state: { url: geminiUrl('/u/0/app/t3'), title: 'Google Gemini', content: '' },
          };
        }
        if (op === 'gemini-image-status') {
          failureRound += 1;
          return {
            taskId: taskIdCaptured,
            status: 'failed',
            imageCount: 0,
            reason: '图片生成请求失败',
            shouldStartFreshThread: true,
            shouldSwitchAccount: failureRound >= 2,
            shouldRewritePrompt: failureRound >= 2,
            consecutiveFailures: failureRound,
          };
        }
        if (op === 'gemini-switch-account') {
          return { switched: true, email: 'backup@example.test', isPro: true };
        }
        return {};
      },
      onEvent() { return () => {}; },
    };

    const bw = new BrowserWorld({
      bridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      geminiStatusPollIntervalMs: 20,
    });
    const genTool = bw.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const statusTool = bw.tools().find((t) => t.name === 'browser_gemini_image_status')!;

    // 1st failure: no promptRewriteHint yet
    await genTool.handler({ prompt: 'first try' }, ctx);
    const firstOut = await statusTool.handler({ taskId: taskIdCaptured, waitSeconds: 5 }, ctx);
    const firstText = typeof firstOut === 'string' ? firstOut : firstOut.text;
    expect(firstText).toContain('failed');
    expect(firstText).not.toContain('creator_prompt(mode="rewrite")');

    // 2nd consecutive failure: emits promptRewriteHint with rewrite + freshThread guidance
    await genTool.handler({ prompt: 'second try', freshThread: true }, ctx);
    const secondOut = await statusTool.handler({ taskId: taskIdCaptured, waitSeconds: 5 }, ctx);
    const secondText = typeof secondOut === 'string' ? secondOut : secondOut.text;
    expect(secondText).toContain('failed');
    expect(secondText).toContain('creator_prompt(mode="rewrite")');
    expect(secondText).toContain('freshThread=true');
  });

  it('G3-T1: normalizes Gemini thread URLs, rejects blank /app as threadUrl, and includes 原会话 URL on image_available', async () => {
    // Pure URL helper assertions
    expect(isExistingGeminiThreadUrl(geminiUrl('/app'))).toBe(false);
    expect(isExistingGeminiThreadUrl(geminiUrl('/u/0/app'))).toBe(false);
    expect(isExistingGeminiThreadUrl(geminiUrl('/u/1/app/'))).toBe(false);
    expect(isExistingGeminiThreadUrl(geminiUrl('/app/abc123_XYZ'))).toBe(true);
    expect(isExistingGeminiThreadUrl(geminiUrl('/u/2/app/abc123_XYZ?hl=zh-CN'))).toBe(true);

    expect(normalizeGeminiThreadUrl(geminiUrl('/u/0/app/abc123?hl=zh-CN#top'))).toBe(geminiUrl('/app/abc123'));
    expect(normalizeGeminiThreadUrl(geminiUrl('/app/abc123'))).toBe(geminiUrl('/app/abc123'));
    expect(normalizeGeminiThreadUrl(geminiUrl('/u/0/app'))).toBe('');

    // BrowserWorld receipt exposes 原会话 when image_available returns pageUrl
    let taskIdCaptured = '';
    const realThread = geminiUrl('/u/0/app/healthy999');
    const bridge: BrowserTransport = {
      async call(op, params) {
        const rec = params as Record<string, unknown>;
        if (op === 'gemini-generate-image') {
          taskIdCaptured = String(rec.taskId);
          return {
            submitted: true,
            task: { taskId: taskIdCaptured, status: 'prompt_submitted', expectedOutputCount: 1 },
            state: { url: geminiUrl('/u/0/app'), title: 'Google Gemini', content: '' },
          };
        }
        if (op === 'gemini-image-status') {
          return {
            taskId: taskIdCaptured,
            status: 'image_available',
            imageCount: 1,
            pageUrl: realThread,
          };
        }
        return {};
      },
      onEvent() { return () => {}; },
    };

    const bw = new BrowserWorld({
      bridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      geminiStatusPollIntervalMs: 20,
    });
    const genTool = bw.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const statusTool = bw.tools().find((t) => t.name === 'browser_gemini_image_status')!;

    await genTool.handler({ prompt: 'slot 1 frame' }, ctx);
    const okOut = await statusTool.handler({ taskId: taskIdCaptured, waitSeconds: 5 }, ctx);
    const okText = typeof okOut === 'string' ? okOut : okOut.text;
    expect(okText).toContain('image_available');
    expect(okText).toContain(`原会话：${realThread}`);
  });
});
