import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { geminiImageTaskEvidence } from '../app/browser-agent/gemini.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import {
  DEFAULT_XI_IDENTITY_LOCK_HEAD_ANCHOR,
  DEFAULT_XI_SIGNATURE_OUTFIT,
  buildCrossDimensionPrompt,
  buildSoloXiAnchorPrompt,
} from '../core/worlds/creator/prompt-builder.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, opts?: { url?: string }) => { window: { document: Document } };
};
const {
  GEMINI_REF_MAX_DIM,
  identifySuspectedPoisonReferences,
  prepareGeminiReferenceImages,
} = require('../app/browser-gemini-ref-prep.cjs') as {
  GEMINI_REF_MAX_DIM: number;
  identifySuspectedPoisonReferences: (refs: string[]) => string[];
  prepareGeminiReferenceImages: (
    refs: string[],
    opts?: {
      cacheDir?: string;
      maxBytes?: number;
      maxDim?: number;
      jpegQuality?: number;
      nativeImage?: {
        createFromPath: (p: string) => {
          isEmpty: () => boolean;
          getSize: () => { width: number; height: number };
          resize: (opts: { width: number; height: number; quality: string }) => { toJPEG: (q: number) => Buffer };
          toJPEG: (q: number) => Buffer;
        };
      };
    },
  ) => {
    paths: string[];
    prepared: Array<{ source: string; target: string; originalBytes: number; preparedBytes: number; compressed: boolean; cached?: boolean }>;
  };
};

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

const noopLog = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {}, emit() {},
  child() { return noopLog; },
};

const ctx: ToolCallContext = {
  signal: new AbortController().signal,
  callId: 'test-call',
  role: 'main',
  sessionId: 'main',
  log: noopLog,
};

describe('Gemini stabilization (ref prep, Chinese refusal detection, poison-anchor recovery, WP-2 prompt wording)', () => {
  it('compresses oversized reference images into cache and leaves compact references untouched', () => {
    const root = tempDir('coop-gem-ref-');
    const cacheDir = join(root, 'cache');
    const bigPng = join(root, 'xi_head_details_expressions.png');
    const smallPng = join(root, 'xi_portrait_ref.png');
    writeFileSync(bigPng, Buffer.alloc(600_000, 0x11));
    writeFileSync(smallPng, Buffer.alloc(80_000, 0x22));

    let resizeCalls = 0;
    const fakeNativeImage = {
      createFromPath(p: string) {
        const isBig = p === bigPng;
        return {
          isEmpty: () => false,
          getSize: () => (isBig ? { width: 3840, height: 2143 } : { width: 1024, height: 1020 }),
          resize(opts: { width: number; height: number; quality: string }) {
            resizeCalls += 1;
            expect(Math.max(opts.width, opts.height)).toBe(GEMINI_REF_MAX_DIM);
            return { toJPEG: () => Buffer.alloc(120_000, 0xff) };
          },
          toJPEG: () => Buffer.alloc(120_000, 0xff),
        };
      },
    };

    const first = prepareGeminiReferenceImages([bigPng, smallPng], {
      cacheDir,
      nativeImage: fakeNativeImage,
      maxBytes: 200_000,
    });
    expect(first.paths).toHaveLength(2);
    expect(first.prepared[0]?.compressed).toBe(true);
    expect(first.prepared[0]?.cached).toBe(false);
    expect(first.paths[0]).not.toBe(bigPng);
    expect(existsSync(first.paths[0]!)).toBe(true);
    expect(first.prepared[1]?.compressed).toBe(false);
    expect(first.paths[1]).toBe(smallPng);
    expect(resizeCalls).toBe(1);

    // Second invocation hits content-keyed cache without re-encoding
    const second = prepareGeminiReferenceImages([bigPng, smallPng], {
      cacheDir,
      nativeImage: fakeNativeImage,
      maxBytes: 200_000,
    });
    expect(second.prepared[0]?.compressed).toBe(true);
    expect(second.prepared[0]?.cached).toBe(true);
    expect(second.paths[0]).toBe(first.paths[0]);
    expect(resizeCalls).toBe(1);
  });

  it('flags self-generated anchor images as suspected poison references while exempting base character sheets', () => {
    const suspects = identifySuspectedPoisonReferences([
      '/data/workspace/creator-ops/assets/characters/xi/xi_head_details_expressions.png',
      '/data/workspace/creator-ops/assets/scenes/cafe/scene_master.jpg',
      '/data/workspace/creator-ops/douyin-companion/posts/dy_20261201_04/raw/slot_01.jpg',
      '/data/video/media/tasks/gemini_diag/versions/slot_01_v2.jpg',
    ]);
    expect(suspects).toEqual([
      '/data/workspace/creator-ops/douyin-companion/posts/dy_20261201_04/raw/slot_01.jpg',
      '/data/video/media/tasks/gemini_diag/versions/slot_01_v2.jpg',
    ]);
  });

  it('classifies Chinese text-AI refusal replies as failed instead of unknown', () => {
    const dom = new JSDOM(
      `<!doctype html><html><head><title>无法生成图片 - Google Gemini</title></head><body>
        <user-query id="u1">请生成一张 3:4 竖版照片</user-query>
        <model-response>我只是一个文本 AI，在这方面没法帮到你。</model-response>
      </body></html>`,
      { url: 'https://gemini.google.com/u/0/app/abc123' },
    );
    const turn = dom.window.document.querySelector('user-query') as HTMLElement;
    Object.defineProperty(turn, 'offsetWidth', { value: 400 });
    const resp = dom.window.document.querySelector('model-response') as HTMLElement;
    Object.defineProperty(resp, 'offsetWidth', { value: 400 });

    const evidence = geminiImageTaskEvidence(dom.window.document, 'https://gemini.google.com/u/0/app/abc123', turn);
    expect(evidence.status).toBe('failed');
    expect(evidence.reason).toContain('我只是一个文本 ai');
  });

  it('keeps prompt-builder defaults free of youth/revealing trigger terms and enforces mature proportions', () => {
    const cross = buildCrossDimensionPrompt({
      sceneAction: 'morning coffee pour-over at a wooden counter',
      roleplay: 'daily_table_mate',
      styleId: 'japanese_morning_film',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'smiling warmly beside the coffee cup',
      xiUseSignatureOutfit: true,
    });
    const solo = buildSoloXiAnchorPrompt({
      castMode: 'solo_xi',
      sceneAction: 'cozy study desk with warm lamp',
      roleplay: 'daily_table_mate',
      styleId: 'late_night_desk_companion',
      framing: 'natural_front_glance',
      xiScale: 'fullbody',
      xiAction: 'resting chin on hand',
    });

    for (const text of [DEFAULT_XI_IDENTITY_LOCK_HEAD_ANCHOR, DEFAULT_XI_SIGNATURE_OUTFIT, cross, solo]) {
      expect(text.toLowerCase()).not.toMatch(/\bteenage\b|\bmini dress\b|\bbarefoot\b|\bthigh\b/);
    }
    expect(cross).toContain('young adult anime woman');
    expect(solo).toContain('mature 6.5-head proportions');
  });

  it('surfaces poison-anchor drop guidance in browser_gemini_image_status when a generated anchor fails', async () => {
    let taskIdCaptured = '';
    const bridge: BrowserTransport = {
      async call(op, params) {
        const rec = params as Record<string, unknown>;
        if (op === 'gemini-generate-image') {
          taskIdCaptured = String(rec.taskId);
          return {
            submitted: true,
            task: { taskId: taskIdCaptured, status: 'prompt_submitted', expectedOutputCount: 1 },
            state: { url: 'https://gemini.google.com/u/0/app/thread1', title: 'Google Gemini', content: '' },
          };
        }
        if (op === 'gemini-image-status') {
          return {
            taskId: taskIdCaptured,
            status: 'failed',
            imageCount: 0,
            reason: '我只是一个文本 ai，在这方面没法帮到你。',
            shouldStartFreshThread: true,
            suspectedPoisonReferences: ['/workspace/creator-ops/douyin-companion/posts/dy_01/raw/slot_01.jpg'],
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

    await genTool.handler({ prompt: 'test prompt', freshThread: true }, ctx);
    const out = await statusTool.handler({ taskId: taskIdCaptured, waitSeconds: 5 }, ctx);
    const text = typeof out === 'string' ? out : out.text;
    expect(text).toContain('failed');
    expect(text).toContain('slot_01.jpg');
    expect(text).toContain('剥离该锚点图');
    expect(text).toContain('mode="edit"');
  });
});
