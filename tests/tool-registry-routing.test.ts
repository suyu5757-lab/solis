import { describe, expect, it } from 'vitest';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { CAPABILITIES_DEFAULTS } from '../core/capabilities.ts';
import { BROWSER_TOOL_DECLS } from '../core/browser/tools.ts';
import { ANIME_STUDIO_TOOL_DECLS } from '../core/anime-studio/tools.ts';
import { PROACTIVE_TOOL_DECLS } from '../core/proactive/tools.ts';
import { WECHAT_TOOL_DECLS } from '../core/worlds/wechat/tools.ts';
import { CREATOR_TOOL_DECLS } from '../core/worlds/creator/tools.ts';
import { OPENCODE_TOOL_DECLS } from 'cortico-world-opencode';
import { petToolDecls } from '../packages/cortico-world-desktop-pet/src/tools.ts';
import { CUA_TOOL_DECLS } from '../packages/cortico-world-desktop-pet/src/cua/tools.ts';
import {
  resolveRuntimeForcedDomains,
  selectToolsForContext,
  type RoutableToolSchema,
} from '../core/tools/registry.ts';

function userRecord(text: string): ContextRecord {
  return {
    item: { type: 'message', role: 'user', content: text },
    context: {},
  } as unknown as ContextRecord;
}

function eventRecord(text: string): ContextRecord {
  return {
    item: { type: 'function_call_output', call_id: 'evt_1', output: text },
    context: { frame: { events: [{ type: 'test' }] } },
  } as unknown as ContextRecord;
}

function buildAllSchemas(): RoutableToolSchema[] {
  const coreTools: RoutableToolSchema[] = [
    'end_turn', 'memory_search', 'memory_remember', 'read_file', 'write_file',
  ].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} }, tags: ['read'] }));
  return [
    ...coreTools,
    ...petToolDecls('zh').map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
    ...PROACTIVE_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
    ...BROWSER_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
    ...WECHAT_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['read'] })),
    ...CREATOR_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
    ...ANIME_STUDIO_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
    ...CUA_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
    ...OPENCODE_TOOL_DECLS.map((t) => ({ ...t, tags: t.tags ?? ['act'] })),
  ];
}

describe('Progressive tool routing & live browser keep-alive (Step W2 / Audit W-A2)', () => {
  const allSchemas = buildAllSchemas();

  it('1. casual chat exposes <= 22 tools and hides browser/creator/douyin/dormant tools', () => {
    const records = [userRecord('[typed] 主人: 今天天气真不错，聊会儿天吧')];
    const forcedDomains = resolveRuntimeForcedDomains({ records, hasActiveUnfinishedTasks: false, liveBrowserUrl: '' });
    const selected = selectToolsForContext(records, allSchemas, { forcedDomains, capabilities: CAPABILITIES_DEFAULTS });
    const names = selected.map((t) => t.name);

    expect(selected.length).toBeLessThanOrEqual(22);
    expect(names).toContain('pet_say');
    expect(names).not.toContain('browser_open');
    expect(names).not.toContain('creator_task');
    expect(names).not.toContain('browser_douyin_ops');
    expect(names).not.toContain('browser_chatgpt_generate_image');
    expect(names).not.toContain('anime_studio_submit');
    expect(names).not.toContain('pet_cua_click');
  });

  it('2. mentioning "抖音" activates browser, douyin, creator, and Gemini web_image while keeping dormant tools hidden', () => {
    const records = [userRecord('[typed] 主人: 帮我看看抖音')];
    const forcedDomains = resolveRuntimeForcedDomains({ records, hasActiveUnfinishedTasks: false, liveBrowserUrl: '' });
    const selected = selectToolsForContext(records, allSchemas, { forcedDomains, capabilities: CAPABILITIES_DEFAULTS });
    const names = selected.map((t) => t.name);

    expect(names).toContain('browser_open');
    expect(names).toContain('browser_douyin_ops');
    expect(names).toContain('douyin_prepare_post');
    expect(names).toContain('creator_task');
    expect(names).toContain('creator_storyboard');
    expect(names).toContain('browser_gemini_generate_image');

    // Dormant tools must remain hidden
    expect(names).not.toContain('browser_chatgpt_generate_image');
    expect(names).not.toContain('anime_studio_submit');
    expect(names).not.toContain('pet_cua_click');
  });

  it('3. mentioning "打开浏览器搜一下" activates all 18 generic browser tools', () => {
    const records = [userRecord('[typed] 主人: 打开浏览器搜一下最新消息')];
    const selected = selectToolsForContext(records, allSchemas, { capabilities: CAPABILITIES_DEFAULTS });
    const names = new Set(selected.map((t) => t.name));

    const genericBrowser = [
      'browser_open', 'browser_search', 'browser_read', 'browser_text', 'browser_find',
      'browser_click', 'browser_hover', 'browser_share', 'browser_type', 'browser_press',
      'browser_scroll', 'browser_play', 'browser_watch', 'browser_screenshot',
      'browser_download_media', 'browser_upload_media', 'browser_back', 'browser_close',
    ];
    for (const toolName of genericBrowser) {
      expect(names.has(toolName), `expected ${toolName}`).toBe(true);
    }
  });

  it('4. keeps douyin/browser/web_image tools active when live browser is on creator.douyin.com or gemini.google.com without repeating keywords', () => {
    const followUp = [userRecord('[typed] 主人: 点一下发布页看看')];

    const dyForced = resolveRuntimeForcedDomains({
      records: followUp,
      hasActiveUnfinishedTasks: false,
      liveBrowserUrl: 'https://creator.douyin.com/creator-micro/content/publish',
    });
    const dySelected = selectToolsForContext(followUp, allSchemas, {
      forcedDomains: dyForced,
      capabilities: CAPABILITIES_DEFAULTS,
    }).map((t) => t.name);
    expect(dySelected).toContain('browser_open');
    expect(dySelected).toContain('browser_douyin_ops');
    expect(dySelected).toContain('creator_task');
    expect(dySelected).toContain('browser_gemini_generate_image');
    expect(dySelected).not.toContain('browser_chatgpt_generate_image');

    const geminiForced = resolveRuntimeForcedDomains({
      records: [userRecord('[typed] 主人: 好了吗')],
      hasActiveUnfinishedTasks: false,
      liveBrowserUrl: 'https://gemini.google.com/app',
    });
    const geminiSelected = selectToolsForContext([userRecord('[typed] 主人: 好了吗')], allSchemas, {
      forcedDomains: geminiForced,
      capabilities: CAPABILITIES_DEFAULTS,
    }).map((t) => t.name);
    expect(geminiSelected).toContain('browser_open');
    expect(geminiSelected).toContain('browser_gemini_generate_image');
    expect(geminiSelected).not.toContain('browser_chatgpt_generate_image');
  });

  it('5. does not leak creator tools during casual chat even when unfinished drafts exist on disk', () => {
    const records = [userRecord('[typed] 主人: 晚饭吃什么好')];
    const forcedDomains = resolveRuntimeForcedDomains({
      records,
      hasActiveUnfinishedTasks: true,
      liveBrowserUrl: '',
    });
    const selected = selectToolsForContext(records, allSchemas, {
      forcedDomains,
      capabilities: CAPABILITIES_DEFAULTS,
    }).map((t) => t.name);

    expect(selected.length).toBeLessThanOrEqual(22);
    expect(selected).not.toContain('creator_task');
    expect(selected).not.toContain('browser_open');
  });

  it('6. hides pet_say and pet_ask on WeChat inbound turns', () => {
    const records = [eventRecord('[微信私聊 小明] 今天有空吗')];
    const selected = selectToolsForContext(records, allSchemas, {
      capabilities: CAPABILITIES_DEFAULTS,
    }).map((t) => t.name);

    expect(selected).toContain('wechat_send');
    expect(selected).not.toContain('pet_say');
    expect(selected).not.toContain('pet_ask');
  });

  it('7. stable core mode (enabled: false) keeps browser/creator/douyin active across short follow-ups while enforcing dormancy and WeChat channel affinity', () => {
    const shortFollowUp = [userRecord('[typed] 主人: 现在试试')];
    const stableDesktop = selectToolsForContext(shortFollowUp, allSchemas, {
      enabled: false,
      capabilities: CAPABILITIES_DEFAULTS,
    }).map((t) => t.name);

    expect(stableDesktop).toContain('browser_open');
    expect(stableDesktop).toContain('browser_douyin_ops');
    expect(stableDesktop).toContain('douyin_prepare_post');
    expect(stableDesktop).toContain('creator_status');
    expect(stableDesktop).toContain('creator_task');
    expect(stableDesktop).toContain('browser_gemini_generate_image');
    expect(stableDesktop).toContain('pet_say');

    // Dormant capabilities remain strictly hidden
    expect(stableDesktop).not.toContain('browser_chatgpt_generate_image');
    expect(stableDesktop).not.toContain('anime_studio_submit');
    expect(stableDesktop).not.toContain('pet_cua_click');
    expect(stableDesktop).not.toContain('opencode_task');

    // WeChat Origin Channel Affinity still hides pet_say/pet_ask in stable mode
    const wechatStable = selectToolsForContext([eventRecord('[微信私聊 小明] 在吗')], allSchemas, {
      enabled: false,
      capabilities: CAPABILITIES_DEFAULTS,
    }).map((t) => t.name);
    expect(wechatStable).toContain('wechat_send');
    expect(wechatStable).toContain('browser_open');
    expect(wechatStable).not.toContain('pet_say');
    expect(wechatStable).not.toContain('pet_ask');
  });
});
