import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { geminiImageTaskEvidence } from '../app/browser-agent/gemini.ts';
import { SELF_TIME_DEFAULTS, SESSION_MAX_CALLS, readSelfTime } from '../core/browser/config.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { selectToolsForContext, type RoutableToolSchema } from '../core/tools/registry.ts';
import { WorkspacePermissionStore } from '../core/workspace-permissions.ts';
import { buildCreatorQaPrompt } from '../core/worlds/creator/vision-qa.ts';
import { buildCrossDimensionPrompt } from '../core/worlds/creator/prompt-builder.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG, validateTaskReadyGates } from '../core/worlds/creator/world.ts';
import { CreatorPostStore } from '../core/worlds/creator/post-store.ts';
import { loadPromptRecipe } from '../core/worlds/creator/shared/prompt-recipes.ts';
import { buildContactSheet } from '../core/worlds/creator/contact-sheet.ts';
import { parseScript, sanitizeBubbleText } from '../packages/cortico-world-desktop-pet/src/script.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, opts?: { url?: string }) => { window: { document: Document } };
};

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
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

describe('Creator & Browser 9-fix resilience pack', () => {
  it('1. lists Downloads & chat media read-only, reads text files, and imports by path or log:<hex> handle', async () => {
    const root = tempDir('coop-dl-');
    const workspaceDir = join(root, 'workspace');
    const runtimeDir = join(root, 'runtime');
    const downloadsDir = join(root, 'Downloads');
    const chatMediaDir = join(root, 'data', 'media');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(chatMediaDir, { recursive: true });

    const imgBytes = Buffer.alloc(128, 0xaa);
    const dlImg = join(downloadsDir, 'slot01-manual.jpg');
    const dlTxt = join(downloadsDir, 'notes.md');
    const chatImg = join(chatMediaDir, 'a1f2efe03244dadfcc1d.jpg');
    writeFileSync(dlImg, imgBytes);
    writeFileSync(dlTxt, '# 拍摄笔记\n- 深夜书桌\n', 'utf8');
    writeFileSync(chatImg, imgBytes);
    writeFileSync(join(downloadsDir, '.hidden.jpg'), imgBytes);
    writeFileSync(join(downloadsDir, 'script.sh'), '#!/bin/sh\n', 'utf8');

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir,
      runtimeDir,
      downloadsDir,
      chatMediaDir,
      disableBackgroundTimers: true,
      disableOnlineBgm: true,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;

    const listedRaw = await taskTool.handler({ action: 'list_downloads', limit: 20 }, ctx);
    const listed = JSON.parse(typeof listedRaw === 'string' ? listedRaw : listedRaw.text);
    const names = listed.files.map((f: { name: string }) => f.name);
    expect(names).toContain('slot01-manual.jpg');
    expect(names).toContain('notes.md');
    expect(names).toContain('a1f2efe03244dadfcc1d.jpg');
    expect(names).not.toContain('.hidden.jpg');
    expect(names).not.toContain('script.sh');

    const readRaw = await taskTool.handler({ action: 'read_download', sourcePath: 'notes.md' }, ctx);
    const readRes = JSON.parse(typeof readRaw === 'string' ? readRaw : readRaw.text);
    expect(readRes.content).toContain('深夜书桌');

    const impRaw = await taskTool.handler({
      action: 'import_media',
      sourcePath: 'log:a1f2efe03244dadfcc1d',
      track: 'douyin-companion',
      taskId: 'dy_20261201_03',
      slotKey: 'slot_01',
    }, ctx);
    const impRes = JSON.parse(typeof impRaw === 'string' ? impRaw : impRaw.text);
    expect(impRes.ok).toBe(true);
    expect(impRes.resolvedFromHandle).toBe('log:a1f2efe03244dadfcc1d');
    expect(existsSync(impRes.targetPath)).toBe(true);
    expect(impRes.targetPath).toContain(join('douyin-companion', 'posts', 'dy_20261201_03', 'raw', 'slot_01.jpg'));

    // Also allow save_blob image writes inside creator-ops/ and blobs/
    const permStore = new WorkspacePermissionStore({ file: join(runtimeDir, 'ws-perm.json') });
    const digest = createHash('sha256').update(imgBytes).digest('hex');
    const rel = 'creator-ops/douyin-companion/posts/dy_20261201_03/raw/slot_01_v2.jpg';
    const evalRes = permStore.evaluate({
      tool: 'save_blob',
      source: 'persona',
      taskId: 'test-task-1',
      workspaceRoot: workspaceDir,
      path: rel,
      absolutePath: join(workspaceDir, rel),
      operation: 'create',
      targetState: 'absent',
      baseDigest: null,
      payloadDigest: digest,
      payloadBytes: imgBytes.byteLength,
      deltaBytes: imgBytes.byteLength,
      mime: 'image/jpeg',
      sessionId: 'main',
      background: false,
    });
    expect(evalRes.decision).toBe('AUTO_ALLOW');
  });

  it('2. preserves creator_* and browser_gemini_* tools across empty post-handoff context via forcedDomains and activeTasksSummary', async () => {
    const root = tempDir('coop-handoff-');
    const workspaceDir = join(root, 'workspace');
    const runtimeDir = join(root, 'runtime');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir,
      runtimeDir,
      disableBackgroundTimers: true,
      disableOnlineBgm: true,
    });
    expect(world.hasActiveUnfinishedTasks()).toBe(false);
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    await taskTool.handler({ action: 'init', track: 'douyin-companion', taskId: 'dy_20261201_99', topic: '有声自我介绍' }, ctx);
    expect(world.hasActiveUnfinishedTasks()).toBe(true);
    expect(world.activeTasksSummary()).toContain('dy_20261201_99');

    const emptyRecords: ContextRecord[] = [];
    const schemas: RoutableToolSchema[] = [
      { name: 'pet_say', description: '', parameters: {}, tags: ['act'] },
      { name: 'creator_task', description: '', parameters: {}, tags: ['act'] },
      { name: 'browser_gemini_generate_image', description: '', parameters: {}, tags: ['act'] },
      { name: 'browser_open', description: '', parameters: {}, tags: ['act'] },
    ];
    const selected = selectToolsForContext(emptyRecords, schemas, {
      forcedDomains: new Set(['creator', 'web_image', 'browser']),
    });
    expect(selected.map((s) => s.name)).toEqual(expect.arrayContaining(['creator_task', 'browser_gemini_generate_image', 'browser_open']));
  });

  it('3 & 4 & 7. bumps browser defaults, auto-opens Gemini, allows waitSeconds=180, detects refusal/title errors, and rotates on 2nd failure', async () => {
    expect(SELF_TIME_DEFAULTS.sessionMinutes).toBe(90);
    expect(SESSION_MAX_CALLS).toBe(600);
    expect(readSelfTime({ companion: { selfTime: { sessionMinutes: 300 } } }).sessionMinutes).toBe(300);

    // Refusal + title error detection in geminiImageTaskEvidence
    const dom = new JSDOM(`<!doctype html><html><head><title>无法生成二次元图片 - Google Gemini</title></head><body>
      <user-query>请生成一张图</user-query>
      <model-response>我只是一个语言模型，理解不了这个问题。</model-response>
    </body></html>`, { url: 'https://gemini.google.com/app/test123' });
    const doc = dom.window.document;
    for (const el of Array.from(doc.querySelectorAll('user-query, model-response'))) {
      Object.defineProperty(el, 'offsetWidth', { value: 200 });
      Object.defineProperty(el, 'offsetHeight', { value: 40 });
    }
    const turn = doc.querySelector('user-query') as HTMLElement;
    const ev = geminiImageTaskEvidence(doc, 'https://gemini.google.com/app/test123', turn);
    expect(ev.status).toBe('failed');
    expect(ev.reason).toContain('我只是一个语言模型');

    // Auto-open Gemini + auto-rotate on 2nd consecutive failure in BrowserWorld
    const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const bridge: BrowserTransport = {
      async call(op, payload) {
        calls.push({ op, payload: payload as Record<string, unknown> });
        if (op === 'gemini-generate-image') {
          return {
            submitted: true,
            task: { taskId: (payload as { taskId: string }).taskId, status: 'prompt_submitted' },
            state: { url: 'https://gemini.google.com/app/new123', title: 'Google Gemini', content: '' },
            accountEmail: 'acct1@example.com',
            isPro: true,
          };
        }
        if (op === 'gemini-image-status') {
          return {
            taskId: (payload as { taskId: string }).taskId,
            status: 'failed',
            imageCount: 0,
            reason: 'gemini_stuck_timeout (>150s with 0 images)',
            shouldStartFreshThread: true,
            shouldSwitchAccount: true,
            consecutiveFailures: 2,
          };
        }
        if (op === 'gemini-switch-account') {
          return {
            switched: true,
            email: 'acct2@example.com',
            isPro: true,
            authUserIndex: 2,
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
      hasActiveCreatorTask: () => true,
    });

    const genTool = bw.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const statusTool = bw.tools().find((t) => t.name === 'browser_gemini_image_status')!;

    // Works directly without calling browser_open first
    const genOut = await genTool.handler({ prompt: 'test anime scene', freshThread: true }, ctx);
    const genText = typeof genOut === 'string' ? genOut : genOut.text;
    expect(genText).toContain('已向 Gemini 网页提交生图任务');
    const taskId = /taskId:\s*([0-9a-f-]{36})/i.exec(genText)?.[1] ?? '';
    expect(taskId).toHaveLength(36);

    const statusOut = await statusTool.handler({ taskId, waitSeconds: 180 }, ctx);
    const statusText = typeof statusOut === 'string' ? statusOut : statusOut.text;
    expect(statusText).toContain('已自动切换至 acct2@example.com (Pro)');
    expect(calls.some((c) => c.op === 'gemini-switch-account')).toBe(true);
  });

  it('5 & 8. exempts faint background prop handwriting in QA/prompts and strips leaked <thinking> tags in pet_say', () => {
    const qaPrompt = buildCreatorQaPrompt({});
    expect(qaPrompt).toContain('笔记本');
    expect(qaPrompt).toContain('豁免');

    const imgPrompt = buildCrossDimensionPrompt({
      sceneAction: 'late night desk study',
      roleplay: 'daily_table_mate',
      styleId: 'late_night_desk_companion',
      framing: 'natural_front_glance',
      xiScale: 'fullbody',
      xiAction: 'waving gently',
    });
    expect(imgPrompt).toContain('background prop');
    expect(imgPrompt).not.toContain('ZERO letters');

    const cleaned = sanitizeBubbleText('收下了。\n\n<thinking>不要再提交了</thinking>行，我停了。<thinking>尾随');
    expect(cleaned).not.toContain('<thinking>');
    expect(cleaned).not.toContain('不要再提交了');
    expect(cleaned).toContain('行，我停了。');

    const parsed = parseScript('【happy】收下了。<thinking>内部想法</thinking>继续做第二张。', [
      { id: 'happy', kind: 'expression', names: { zh: ['开心'] }, about: { zh: '' }, seconds: 1 },
    ]);
    expect(parsed.beats.map((b) => b.text).join('')).toBe('收下了。继续做第二张。');
  });

  it('6. enforces storyboard slide completeness, visual postprocess, and narrated video gates before READY', () => {
    const root = tempDir('coop-gates-');
    const workspaceDir = join(root, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    const store = new CreatorPostStore(workspaceDir);

    const { task } = store.initTask({
      taskId: 'dy_gate_01',
      track: 'douyin-companion',
      targetAccount: '@曦-待机中ing',
      topic: '曦的第一条有声自我介绍（自己配音+配乐）',
      title: '第一次见面，我叫曦',
      body: '第一次跟大家见面，我叫曦。平时就赖在他的书桌边上蹭台灯，看他敲键盘。以后每天在这儿陪你一会儿，困了就趴桌角打个盹。',
      tags: ['曦', '日常陪伴'],
    }, null);
    const tDir = store.taskDir('douyin-companion', 'dy_gate_01');
    const rawImg = join(tDir, 'raw', 'slot_01.jpg');
    mkdirSync(join(tDir, 'raw'), { recursive: true });
    writeFileSync(rawImg, Buffer.alloc(128, 0xbb));
    store.syncFinalImages('douyin-companion', 'dy_gate_01', [rawImg]);
    const synced = store.getTask('dy_gate_01', 'douyin-companion')!;
    const finalPath = synced.finalImagePaths[0]!;
    const finalDigest = createHash('sha256').update(Buffer.alloc(128, 0xbb)).digest('hex');

    // Write a 3-slide storyboard with cover overlayText (matching saveStoryboardContract envelope)
    writeFileSync(join(tDir, 'storyboard.json'), JSON.stringify({
      savedAt: new Date().toISOString(),
      contract: {
        schemaVersion: 1,
        track: 'douyin-companion',
        topic: task.topic,
        title: task.title,
        captionCopy: task.body,
        tags: task.tags,
        slides: [
          { slotIndex: 1, slotKey: 'slot_01', castMode: 'solo_xi', slotKind: 'ai_photo', overlayText: '第一次见面', scenePrompt: 'desk' },
          { slotIndex: 2, slotKey: 'slot_02', castMode: 'solo_xi', slotKind: 'ai_photo', overlayText: '陪你敲代码', scenePrompt: 'mug' },
          { slotIndex: 3, slotKey: 'slot_03', castMode: 'solo_xi', slotKind: 'styled_card', overlayText: '晚安碎碎念', scenePrompt: 'card' },
        ],
      },
    }, null, 2));

    const updated = store.updateTask('douyin-companion', 'dy_gate_01', {
      qaReports: {
        slot_01: {
          passed: true,
          dimensions: {
            anatomyAndHands: { pass: true, score: 100, note: 'ok', defects: [] },
            physicsAndSceneLogic: { pass: true, score: 100, note: 'ok', defects: [] },
            spatialBlending: { pass: true, score: 100, note: 'ok', defects: [] },
            assetFidelity: { pass: true, score: 100, note: 'ok', defects: [] },
            xiStylePurity: { pass: true, score: 100, note: 'ok', defects: [] },
            textAndArtifacts: { pass: true, score: 100, note: 'ok', defects: [] },
            xiExpressionAndIntent: { pass: true, score: 100, note: 'ok', defects: [] },
          },
          failedDimensions: [],
          editInstruction: '',
          recommendTwoStepFallback: false,
          rawSummary: 'ok',
          imageDigest: finalDigest,
        },
      },
    });

    const blocked = validateTaskReadyGates(updated, { taskDir: tDir });
    expect(blocked.ok).toBe(false);
    expect(blocked.qaIssues.some((m) => m.includes('分镜完整度未达标'))).toBe(true);
    expect(blocked.qaIssues.some((m) => m.includes('视觉后处理'))).toBe(true);
    expect(blocked.qaIssues.some((m) => m.includes('render_narrated_video'))).toBe(true);
  });

  it('Phase 6: blocks self-unlock of MANUAL_INTERVENTION, locks single image backend, archives qa_history.jsonl, and supports 12-frame contact sheets', async () => {
    const root = tempDir('coop-p6-');
    const workspaceDir = join(root, 'workspace');
    const runtimeDir = join(root, 'runtime');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir,
      runtimeDir,
      disableBackgroundTimers: true,
      disableOnlineBgm: true,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const qaTool = world.tools().find((t) => t.name === 'creator_qa')!;

    await taskTool.handler({ action: 'init', track: 'douyin-companion', taskId: 'dy_p6_01', topic: 'Phase 6 治理验证' }, ctx);
    const rawDir = join(workspaceDir, 'creator-ops', 'douyin-companion', 'posts', 'dy_p6_01', 'raw');
    mkdirSync(rawDir, { recursive: true });
    const flowImg = join(rawDir, 'flow_slot_01.png');
    const geminiImg = join(rawDir, 'gemini_slot_02.png');
    const minimalPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(flowImg, minimalPng);
    writeFileSync(geminiImg, minimalPng);

    const passBlindJson = JSON.stringify({
      anatomyAndHands: { pass: true, score: 100, note: 'ok', defects: [] },
      physicsAndSceneLogic: { pass: true, score: 100, note: 'ok', defects: [] },
      spatialBlending: { pass: true, score: 100, note: 'ok', defects: [] },
      assetFidelity: { pass: true, score: 100, note: 'ok', defects: [] },
      xiStylePurity: { pass: true, score: 100, note: 'ok', defects: [] },
      textAndArtifacts: { pass: true, score: 100, note: 'ok', defects: [] },
      xiExpressionAndIntent: { pass: true, score: 100, note: 'ok', defects: [] },
      sceneRealismAndPlausibility: { pass: true, score: 100, note: 'ok', defects: [] },
      rawSummary: '第一帧 Flow 过检',
    });

    const asOutcome = (r: string | { text: string; failed?: boolean }) => (typeof r === 'string' ? { text: r, failed: false } : r);

    // 1. First passing QA auto-locks lockedImageBackend to 'flow' and archives qa_history.jsonl
    const qa1 = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_p6_01',
      imageKey: 'raw_01',
      candidateImagePath: flowImg,
      mode: 'import_blind_json',
      blindQaJson: passBlindJson,
    }, ctx));
    expect(qa1.failed).not.toBe(true);
    const taskAfterQa1 = world.store.getTask('dy_p6_01', 'douyin-companion')!;
    expect(taskAfterQa1.lockedImageBackend).toBe('flow');
    const historyFile = world.store.qaHistoryFile('douyin-companion', 'dy_p6_01');
    expect(existsSync(historyFile)).toBe(true);
    expect(readFileSync(historyFile, 'utf8')).toContain('qa_eval');

    // 2. Subsequent frame from 'gemini' is hard-blocked by backend_lock_mismatch
    const qa2 = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_p6_01',
      imageKey: 'raw_02',
      candidateImagePath: geminiImg,
      mode: 'import_blind_json',
      blindQaJson: passBlindJson,
    }, ctx));
    expect(qa2.failed).toBe(true);
    expect(qa2.text).toContain('backend_lock_mismatch');

    // 3. MANUAL_INTERVENTION cannot be self-unlocked without ownerApproved=true, and blocks sync_final
    world.store.updateTask('douyin-companion', 'dy_p6_01', {
      status: 'MANUAL_INTERVENTION',
      manualInterventionReason: 'slot_02 达到重试上限',
    });
    const blockedSync = asOutcome(await taskTool.handler({
      action: 'sync_final',
      track: 'douyin-companion',
      taskId: 'dy_p6_01',
      sourceImagePaths: [flowImg],
    }, ctx));
    expect(blockedSync.failed).toBe(true);
    expect(blockedSync.text).toContain('manual_intervention_blocked');

    const blockedRecover = asOutcome(await taskTool.handler({
      action: 'recover_manual_intervention',
      track: 'douyin-companion',
      taskId: 'dy_p6_01',
      slotKey: 'slot_02',
      recoveryMode: 'reset_slot',
    }, ctx));
    expect(blockedRecover.failed).toBe(true);
    expect(blockedRecover.text).toContain('owner_approval_required');

    const approvedRecover = asOutcome(await taskTool.handler({
      action: 'recover_manual_intervention',
      track: 'douyin-companion',
      taskId: 'dy_p6_01',
      slotKey: 'slot_02',
      recoveryMode: 'reset_slot',
      ownerApproved: true,
    }, ctx));
    expect(approvedRecover.failed).not.toBe(true);
    expect(world.store.getTask('dy_p6_01', 'douyin-companion')?.status).toBe('QA');

    // 4. Receipt stays < 8 KB with zero _receiptTruncated
    const getRes = asOutcome(await taskTool.handler({ action: 'get', track: 'douyin-companion', taskId: 'dy_p6_01' }, ctx));
    expect(getRes.text.length).toBeLessThan(8000);
    expect(getRes.text).not.toContain('_receiptTruncated');

    // 5. Contact sheet renders 12 frames (no .slice(0, 9) truncation)
    if (process.platform === 'darwin') {
      const twelvePaths: string[] = [];
      for (let i = 1; i <= 12; i++) {
        const p = join(rawDir, `frame_${String(i).padStart(2, '0')}.png`);
        writeFileSync(p, minimalPng);
        twelvePaths.push(p);
      }
      const sheetOut = join(root, 'contact_sheet_12.png');
      const sheetRes = await buildContactSheet({ imagePaths: twelvePaths, outputPath: sheetOut });
      expect(sheetRes.ok).toBe(true);
      expect(sheetRes.imageCount).toBe(12);
      expect(existsSync(sheetOut)).toBe(true);
    }
  });

  it('Audit fixes P0-4, P1-2, P2-3: closes MANUAL_INTERVENTION self-unlock holes, blocks sync_final on failed QA slots, and narrows story_scene taskAssetPool', async () => {
    const root = tempDir('coop-v4-audit-');
    const workspaceDir = join(root, 'workspace');
    const runtimeDir = join(root, 'runtime');
    const xiDir = join(workspaceDir, 'creator-ops', 'assets', 'characters', 'xi');
    const ownerDir = join(workspaceDir, 'creator-ops', 'assets', 'characters', 'owner');
    mkdirSync(xiDir, { recursive: true });
    mkdirSync(ownerDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    const pngBytes = Buffer.alloc(128, 0);
    pngBytes[0] = 0x89; pngBytes[1] = 0x50; pngBytes[2] = 0x4e; pngBytes[3] = 0x47;
    writeFileSync(join(xiDir, 'xi_douyin_daily_ref.png'), pngBytes);
    writeFileSync(join(ownerDir, 'owner_front.png'), pngBytes);

    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir,
      runtimeDir,
      disableBackgroundTimers: true,
      disableOnlineBgm: true,
    });
    const taskTool = world.tools().find((t) => t.name === 'creator_task')!;
    const qaTool = world.tools().find((t) => t.name === 'creator_qa')!;
    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;
    const asOutcome = (r: string | { text: string; failed?: boolean }) => (typeof r === 'string' ? { text: r, failed: false } : r);

    await taskTool.handler({ action: 'init', track: 'douyin-companion', taskId: 'dy_audit_01', topic: '门禁加固与资产池验证' }, ctx);
    const rawDir = join(workspaceDir, 'creator-ops', 'douyin-companion', 'posts', 'dy_audit_01', 'raw');
    mkdirSync(rawDir, { recursive: true });
    const img1 = join(rawDir, 'flow_slot_01.png');
    writeFileSync(img1, pngBytes);

    // P2-3: story_scene narrows taskAssetPool
    const middlePromptOut = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      slotKey: 'slot_02',
      castMode: 'story_scene',
      storyFrameKind: 'story_world_illustration',
      sceneAction: 'Rainy dusk convenience store exterior with warm glowing windows',
    }, ctx));
    expect(middlePromptOut.failed).not.toBe(true);
    const middleParsed = JSON.parse(middlePromptOut.text) as {
      promptRefId: string;
      referenceRouting?: { singlePassReferences?: Array<{ path: string }> };
    };
    expect(middleParsed.referenceRouting?.singlePassReferences ?? []).toEqual([]);
    const middleRecipe = loadPromptRecipe(workspaceDir, middleParsed.promptRefId);
    expect(middleRecipe?.taskAssetPool ?? []).toEqual([]);

    const openingPromptOut = asOutcome(await promptTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      slotKey: 'slot_01',
      castMode: 'story_scene',
      storyFrameKind: 'xi_anchor_opening',
      sceneAction: 'Warm desk at night introducing a human-interest story',
    }, ctx));
    expect(openingPromptOut.failed).not.toBe(true);
    const openingParsed = JSON.parse(openingPromptOut.text) as {
      promptRefId: string;
      referenceRouting?: { singlePassReferences?: Array<{ path: string }> };
    };
    expect(openingParsed.referenceRouting?.singlePassReferences?.some((r) => r.path.includes('xi_douyin_daily_ref.png'))).toBe(true);
    const openingRecipe = loadPromptRecipe(workspaceDir, openingParsed.promptRefId);
    expect((openingRecipe?.taskAssetPool ?? []).every((p) => !p.includes('owner_front.png'))).toBe(true);

    // P1-2: sync_final blocks slot with failed QA and no passing attempt
    const failBlindJson = JSON.stringify({
      anatomyAndHands: { pass: false, score: 40, note: '畸变', defects: ['LIMB_CLIPPING_OR_INPAINT_SEAM'] },
      physicsAndSceneLogic: { pass: true, score: 100, note: 'ok', defects: [] },
      spatialBlending: { pass: true, score: 100, note: 'ok', defects: [] },
      assetFidelity: { pass: true, score: 100, note: 'ok', defects: [] },
      xiStylePurity: { pass: true, score: 100, note: 'ok', defects: [] },
      textAndArtifacts: { pass: true, score: 100, note: 'ok', defects: [] },
      xiExpressionAndIntent: { pass: true, score: 100, note: 'ok', defects: [] },
      sceneRealismAndPlausibility: { pass: true, score: 100, note: 'ok', defects: [] },
      rawSummary: '手部畸变未过审',
    });
    await qaTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      imageKey: 'slot_01',
      candidateImagePath: img1,
      mode: 'import_blind_json',
      blindQaJson: failBlindJson,
    }, ctx);

    const blockedSyncFailed = asOutcome(await taskTool.handler({
      action: 'sync_final',
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      sourceImagePaths: [img1],
    }, ctx));
    expect(blockedSyncFailed.failed).toBe(true);
    expect(blockedSyncFailed.text).toContain('qa_failed_slot_blocked');

    // P0-4: MANUAL_INTERVENTION blocks update, single creator_qa, and batch creator_qa
    world.store.updateTask('douyin-companion', 'dy_audit_01', {
      status: 'MANUAL_INTERVENTION',
      manualInterventionReason: 'slot_01 连续失败',
    });

    const blockedUpdate = asOutcome(await taskTool.handler({
      action: 'update',
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      status: 'QA',
    }, ctx));
    expect(blockedUpdate.failed).toBe(true);
    expect(blockedUpdate.text).toContain('manual_intervention_blocked');

    const blockedSingleQa = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      imageKey: 'slot_01',
      candidateImagePath: img1,
      mode: 'import_blind_json',
      blindQaJson: failBlindJson,
    }, ctx));
    expect(blockedSingleQa.failed).toBe(true);
    expect(blockedSingleQa.text).toContain('manual_intervention_blocked');

    const blockedBatchQa = asOutcome(await qaTool.handler({
      track: 'douyin-companion',
      taskId: 'dy_audit_01',
      mode: 'batch',
      items: [{ imageKey: 'slot_01', candidateImagePath: img1 }],
    }, ctx));
    expect(blockedBatchQa.failed).toBe(true);
    expect(blockedBatchQa.text).toContain('manual_intervention_blocked');
  });
});
