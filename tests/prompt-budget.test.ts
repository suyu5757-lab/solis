/**
 * Audit A5 — Prompt & Tool Budget + Tool-Name & On-Demand SOP Guardrails:
 *   1. Combined active World ENV_PROMPT templates (zh & en) <= 5,500 bytes (down from 40.82 KB baseline).
 *   2. Default casual chat turn exposes <= 22 tools via progressive routing + dormancy filtering.
 *   3. Tier-1 routing guide and on-demand domain SOP files exist and stay concise.
 *   4. Every backticked tool name across ENV_PROMPTs, SOPs, and routing-guide.md exists in the real registered tool set.
 *   5. Runtime actually delivers track SOPs (creator), browser SOP (douyin), and Tier-1 routing guide (persona).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import { CAPABILITIES_DEFAULTS } from '../core/capabilities.ts';
import { coopanionPersona } from '../core/persona.ts';
import { selectToolsForContext, type RoutableToolSchema } from '../core/tools/registry.ts';
import { BROWSER_TOOL_DECLS } from '../core/browser/tools.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { ANIME_STUDIO_TOOL_DECLS } from '../core/anime-studio/tools.ts';
import { PROACTIVE_TOOL_DECLS } from '../core/proactive/tools.ts';
import { AFFECT_TOOL_DECLS } from '../core/affect/tools.ts';
import { MAC_CONTROL_TOOL_DECLS } from '../core/mac-control/tools.ts';
import { WECHAT_TOOL_DECLS } from '../core/worlds/wechat/tools.ts';
import { CREATOR_TOOL_DECLS } from '../core/worlds/creator/tools.ts';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';
import { OPENCODE_TOOL_DECLS } from 'cortico-world-opencode';
import CODEX from 'cortico-world-codex';
import { petToolDecls } from '../packages/cortico-world-desktop-pet/src/tools.ts';
import { CUA_TOOL_DECLS } from '../packages/cortico-world-desktop-pet/src/cua/tools.ts';

const ROOT = join(import.meta.dirname, '..');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function byteSize(relPath: string): number {
  return Buffer.byteLength(readFileSync(join(ROOT, relPath), 'utf8'), 'utf8');
}

function userRecord(text: string): ContextRecord {
  return {
    item: { type: 'message', role: 'user', content: text },
    context: {},
  } as unknown as ContextRecord;
}

const dummyCtx: ToolCallContext = {
  role: 'main',
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
} as unknown as ToolCallContext;

describe('prompt & tool budget (Audit A5)', () => {
  it('keeps combined active World ENV_PROMPT templates <= 5,500 bytes (zh and en)', () => {
    const zhFiles = [
      'core/worlds/creator/ENV_PROMPT.md',
      'core/browser/ENV_PROMPT.md',
      'core/worlds/wechat/ENV_PROMPT.md',
      'packages/cortico-world-desktop-pet/src/ENV_PROMPT.md',
      'core/proactive/ENV_PROMPT.md',
      'core/affect/ENV_PROMPT.md',
    ];
    const enFiles = [
      'core/worlds/creator/ENV_PROMPT.en.md',
      'core/browser/ENV_PROMPT.en.md',
      'core/worlds/wechat/ENV_PROMPT.en.md',
      'packages/cortico-world-desktop-pet/src/ENV_PROMPT.en.md',
      'core/proactive/ENV_PROMPT.en.md',
      'core/affect/ENV_PROMPT.en.md',
    ];

    expect(byteSize('core/worlds/creator/ENV_PROMPT.md')).toBeLessThanOrEqual(1500);
    expect(byteSize('core/browser/ENV_PROMPT.md')).toBeLessThanOrEqual(1200);
    expect(byteSize('core/worlds/wechat/ENV_PROMPT.md')).toBeLessThanOrEqual(1000);
    expect(byteSize('packages/cortico-world-desktop-pet/src/ENV_PROMPT.md')).toBeLessThanOrEqual(1000);
    expect(byteSize('core/affect/ENV_PROMPT.md')).toBeLessThanOrEqual(700);
    expect(byteSize('core/affect/ENV_PROMPT.en.md')).toBeLessThanOrEqual(700);
    expect(byteSize('core/mac-control/ENV_PROMPT.md')).toBeLessThanOrEqual(1000);
    expect(byteSize('core/mac-control/ENV_PROMPT.en.md')).toBeLessThanOrEqual(1000);

    const zhTotal = zhFiles.reduce((sum, rel) => sum + byteSize(rel), 0);
    const enTotal = enFiles.reduce((sum, rel) => sum + byteSize(rel), 0);
    expect(zhTotal).toBeLessThanOrEqual(5500);
    expect(enTotal).toBeLessThanOrEqual(5500);
  });

  it('ships Tier-1 routing guide and on-demand domain SOP files', () => {
    for (const rel of [
      'core/tools/routing-guide.md',
      'core/worlds/creator/tracks/douyin/SOP.md',
      'core/worlds/creator/tracks/xhs/SOP.md',
      'core/browser/SOP.md',
    ]) {
      const full = join(ROOT, rel);
      expect(existsSync(full), rel).toBe(true);
      expect(byteSize(rel), rel).toBeGreaterThan(200);
      expect(byteSize(rel), rel).toBeLessThanOrEqual(2500);
    }
  });

  it('guarantees every backticked tool name in ENV_PROMPTs, SOPs, and routing-guide.md is genuinely registered', () => {
    const codexDir = mkdtempSync(join(tmpdir(), 'solis-codex-tools-'));
    tempDirs.push(codexDir);
    const codexWorld = (CODEX as unknown as { create: (ctx: unknown) => import('cortico/core/types.ts').World }).create({
      cfg: { ...CODEX.defaults() },
      enabled: () => true,
      dataDir: codexDir,
    });

    const registeredTools = new Set<string>([
      'end_turn',
      'read_file',
      'write_file',
      'edit_file',
      'append_file',
      'delete_file',
      'list_files',
      'glob_files',
      'grep_files',
      'save_blob',
      'memory_search',
      'memory_remember',
      'memory_correct',
      'memory_forget',
      'memory_reflect',
      ...petToolDecls('zh').map((t) => t.name),
      ...CUA_TOOL_DECLS.map((t) => t.name),
      ...PROACTIVE_TOOL_DECLS.map((t) => t.name),
      ...AFFECT_TOOL_DECLS.map((t) => t.name),
      ...MAC_CONTROL_TOOL_DECLS.map((t) => t.name),
      ...BROWSER_TOOL_DECLS.map((t) => t.name),
      ...WECHAT_TOOL_DECLS.map((t) => t.name),
      ...CREATOR_TOOL_DECLS.map((t) => t.name),
      ...ANIME_STUDIO_TOOL_DECLS.map((t) => t.name),
      ...OPENCODE_TOOL_DECLS.map((t) => t.name),
      ...codexWorld.tools().map((t) => t.name),
    ]);

    const KNOWN_NON_TOOL_SNAKE_TOKENS = new Set(['image_available']);
    const docsToAudit = [
      'core/worlds/creator/ENV_PROMPT.md',
      'core/worlds/creator/ENV_PROMPT.en.md',
      'core/worlds/creator/tracks/douyin/SOP.md',
      'core/worlds/creator/tracks/xhs/SOP.md',
      'core/browser/ENV_PROMPT.md',
      'core/browser/ENV_PROMPT.en.md',
      'core/browser/SOP.md',
      'core/mac-control/ENV_PROMPT.md',
      'core/mac-control/ENV_PROMPT.en.md',
      'core/tools/routing-guide.md',
    ];

    const missing: string[] = [];
    for (const rel of docsToAudit) {
      const content = readFileSync(join(ROOT, rel), 'utf8');
      for (const match of content.matchAll(/`([^`]+)`/g)) {
        const raw = match[1]!.trim();
        const candidate = raw.includes('(') ? raw.slice(0, raw.indexOf('(')).trim() : raw;
        if (!/^[a-z][a-z0-9]*(?:_[a-z0-9*]+)+$/.test(candidate)) continue;
        if (KNOWN_NON_TOOL_SNAKE_TOKENS.has(candidate)) continue;
        if (candidate.endsWith('*')) {
          const prefix = candidate.slice(0, -1);
          const hasPrefixMatch = [...registeredTools].some((name) => name.startsWith(prefix));
          if (!hasPrefixMatch) missing.push(`${rel}: ${candidate}`);
        } else if (!registeredTools.has(candidate)) {
          missing.push(`${rel}: ${candidate}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it('delivers track SOPs on demand in CreatorWorld, browser SOP in BrowserWorld, and routing-guide in Persona', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solis-sop-delivery-'));
    tempDirs.push(dir);
    const workspaceDir = join(dir, 'workspace');
    const runtimeDir = join(dir, 'runtime');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });

    // 1. CreatorWorld: creator_task(action="init") & creator_status deliver track SOPs
    const creator = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir,
      runtimeDir,
      disableBackgroundTimers: true,
    });
    const creatorTools = new Map(creator.tools().map((t) => [t.name, t]));
    const initDouyin = await creatorTools.get('creator_task')!.handler(
      { action: 'init', track: 'douyin-companion', taskId: 'dy_sop_1', topic: '测试' },
      dummyCtx,
    );
    const initDouyinJson = JSON.parse(typeof initDouyin === 'string' ? initDouyin : initDouyin.text) as { trackSop?: string };
    expect(initDouyinJson.trackSop).toContain('抖音轨道操作规程');
    expect(initDouyinJson.trackSop).toContain('creator_postprocess');

    const statusOut = await creatorTools.get('creator_status')!.handler({}, dummyCtx);
    const statusJson = JSON.parse(typeof statusOut === 'string' ? statusOut : statusOut.text) as {
      activeTrackSops?: Record<string, string>;
    };
    expect(statusJson.activeTrackSops?.['douyin-companion']).toContain('抖音轨道操作规程');

    const initXhs = await creatorTools.get('creator_task')!.handler(
      { action: 'init', track: 'xhs-coffee', taskId: 'xhs_sop_1', topic: '手冲' },
      dummyCtx,
    );
    const initXhsJson = JSON.parse(typeof initXhs === 'string' ? initXhs : initXhs.text) as { trackSop?: string };
    expect(initXhsJson.trackSop).toContain('小红书轨道操作规程');
    expect(initXhsJson.trackSop).toContain('creator_qa');

    // 2. BrowserWorld: browser_douyin_task(action="init") & douyin_prepare_post failure deliver browser SOP
    const browser = new BrowserWorld({
      bridge: { call: async () => null, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, actions: true, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir,
    });
    const browserTools = new Map(browser.tools().map((t) => [t.name, t]));
    const dyTaskInit = await browserTools.get('browser_douyin_task')!.handler(
      { action: 'init', taskId: 'dy_browser_1', topic: '测试' },
      dummyCtx,
    );
    const dyTaskText = typeof dyTaskInit === 'string' ? dyTaskInit : dyTaskInit.text;
    expect(dyTaskText).toContain('浏览器与网页生图操作规程');

    const prepFail = await browserTools.get('douyin_prepare_post')!.handler({ images: [] }, dummyCtx);
    const prepFailText = typeof prepFail === 'string' ? prepFail : prepFail.text;
    expect(prepFailText).toContain('[Browser SOP]');
    expect(prepFailText).toContain('douyin_prepare_post');

    // 2b. BrowserWorld: browser_flow_generate delivers Browser SOP on demand on first call
    const flowBrowser = new BrowserWorld({
      bridge: {
        call: async (op, payload) => op === 'flow-generate'
          ? { submitted: true, task: { taskId: (payload as { taskId?: string })?.taskId, mode: 't2i' } }
          : null,
        onEvent: () => () => {},
      },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, actions: true, imageGeneration: true }),
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir,
      googleFlowEnabled: () => true,
    });
    const flowGen = flowBrowser.tools().find((t) => t.name === 'browser_flow_generate')!;
    const flowFirst = await flowGen.handler({ prompt: 'a cold brew coffee on sunlit desk', mediaType: 'image', taskSlug: 'xhs_sop_flow' }, dummyCtx);
    const flowFirstText = typeof flowFirst === 'string' ? flowFirst : flowFirst.text;
    expect(flowFirstText).toContain('[Browser SOP]');
    expect(flowFirstText).toContain('单任务单项目复用');
    expect(flowFirstText).toContain('browser_flow_generate');

    // 3. Persona: systemSegments() exposes static trusted ROUTING_GUIDE segment
    const PersonaClass = coopanionPersona(Cormini);
    const persona = new PersonaClass({ memoryDir: workspaceDir });
    const segments = await persona.systemSegments({
      now: new Date('2026-12-03T10:00:00Z'),
      timezone: 'Asia/Shanghai',
      worlds: [],
    } as unknown as import('cortico/core/types.ts').SystemPrefixContext);
    const routingSeg = segments.find((s) => s.title === 'ROUTING_GUIDE');
    expect(routingSeg).toBeDefined();
    expect(routingSeg?.text).toContain('Solis 工具路由指南');
    expect(routingSeg?.sourceMapSpans?.[0]?.origin).toBe('core-generated');
  });

  it('exposes <= 22 tools during default casual chat', () => {
    const coreTools: RoutableToolSchema[] = [
      'end_turn', 'memory_search', 'memory_remember', 'read_file', 'write_file',
    ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} }, tags: ['read'] }));

    const allSchemas: RoutableToolSchema[] = [
      ...coreTools,
      ...petToolDecls('zh').map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
      ...PROACTIVE_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
      ...AFFECT_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
      ...MAC_CONTROL_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
      ...BROWSER_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
      ...WECHAT_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
      ...CREATOR_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
      ...ANIME_STUDIO_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
      ...CUA_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
      ...OPENCODE_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
    ];

    const selected = selectToolsForContext(
      [userRecord('[typed] 主人: 今天天气真不错，聊会儿天吧')],
      allSchemas,
      { capabilities: CAPABILITIES_DEFAULTS },
    );

    expect(selected.length).toBeLessThanOrEqual(22);
    const names = selected.map((t) => t.name);
    expect(names).toContain('pet_say');
    expect(names).not.toContain('mac_open');
    expect(names).not.toContain('mac_run_command');
    expect(names).not.toContain('browser_open');
    expect(names).not.toContain('creator_task');
    expect(names).not.toContain('anime_studio_submit');
    expect(names).not.toContain('pet_cua_click');
    expect(names).not.toContain('opencode_task');
  });
});
