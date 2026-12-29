/**
 * Progressive Tool Registry & Routing Leak Guard tests (Step 2.2 / Audit A5).
 */
import { describe, expect, it } from 'vitest';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { CAPABILITIES_DEFAULTS } from '../core/capabilities.ts';
import {
  classifyToolDomain,
  inferActiveDomains,
  isCreatorTriggerTurn,
  selectToolsForContext,
  type RoutableToolSchema,
} from '../core/tools/registry.ts';

function rec(text: string): ContextRecord {
  return {
    item: { type: 'message', role: 'user', content: text },
    context: {},
  } as unknown as ContextRecord;
}

function schema(name: string): RoutableToolSchema {
  return { name, description: name, parameters: { type: 'object', properties: {} }, tags: ['act'] };
}

const SAMPLE_SCHEMAS: RoutableToolSchema[] = [
  'pet_say', 'pet_ask', 'memory_search',
  'wechat_send', 'wechat_history',
  'browser_open', 'browser_gemini_generate_image', 'browser_chatgpt_generate_image',
  'browser_douyin_task', 'browser_douyin_ops', 'browser_douyin_study',
  'creator_task', 'creator_storyboard', 'creator_postprocess', 'creator_qa', 'creator_prepare_review', 'creator_publish',
  'anime_studio_assets', 'anime_studio_submit',
  'pet_cua_screenshot', 'opencode_task', 'codex_task',
].map(schema);

describe('tool registry routing & leak protection', () => {
  it('stops anime_studio from hijacking generic image-generation keywords', () => {
    const domains = inferActiveDomains([rec('[typed] 主人: 帮我画一张海边日落配图')], {
      capabilities: { ...CAPABILITIES_DEFAULTS, animeStudio: true },
    });
    expect(domains.has('web_image')).toBe(true);
    expect(domains.has('anime_studio')).toBe(false);

    const explicit = inferActiveDomains([rec('[typed] 主人: 用 ComfyUI 跑一下 LoRA 出图')], {
      capabilities: { ...CAPABILITIES_DEFAULTS, animeStudio: true },
    });
    expect(explicit.has('anime_studio')).toBe(true);
  });

  it('routes creator_douyin and creator_xhs independently', () => {
    expect(classifyToolDomain('creator_storyboard')).toBe('creator_douyin');
    expect(classifyToolDomain('creator_postprocess')).toBe('creator');
    expect(classifyToolDomain('creator_qa')).toBe('creator');

    const xhsSelected = selectToolsForContext(
      [rec('[typed] 主人: 帮我发小红书笔记，准备审稿包')],
      SAMPLE_SCHEMAS,
      { capabilities: CAPABILITIES_DEFAULTS },
    ).map((t) => t.name);
    expect(xhsSelected).toContain('creator_task');
    expect(xhsSelected).toContain('creator_qa');
    expect(xhsSelected).toContain('creator_prepare_review');
    expect(xhsSelected).not.toContain('creator_storyboard');
    expect(xhsSelected).not.toContain('browser_douyin_ops');

    const dySelected = selectToolsForContext(
      [rec('[typed] 主人: 做一条抖音小剧场分镜配音视频')],
      SAMPLE_SCHEMAS,
      { capabilities: CAPABILITIES_DEFAULTS },
    ).map((t) => t.name);
    expect(dySelected).toContain('creator_task');
    expect(dySelected).toContain('creator_storyboard');
    expect(dySelected).toContain('creator_postprocess');
    expect(dySelected).toContain('browser_douyin_ops');
  });

  it('prevents unfinished creator drafts from leaking into ordinary chat or WeChat turns', () => {
    expect(isCreatorTriggerTurn([rec('[typed] 主人: 晚饭吃什么好呢')])).toBe(false);
    expect(isCreatorTriggerTurn([rec('[微信私聊 wxid_owner] 明天见')])).toBe(false);
    expect(isCreatorTriggerTurn([rec('[自主创作调度] 继续抖音小剧场任务 dy_001')])).toBe(true);
    expect(isCreatorTriggerTurn([rec('[typed] 主人: 发一条抖音图文')])).toBe(true);
  });

  it('filters out all dormant capability tools even when keywords match', () => {
    const selected = selectToolsForContext(
      [rec('[typed] 主人: 用 ComfyUI、ChatGPT 画图、CUA 截屏、opencode 和 codex 写代码')],
      SAMPLE_SCHEMAS,
      { capabilities: CAPABILITIES_DEFAULTS },
    ).map((t) => t.name);

    expect(selected).toContain('browser_gemini_generate_image');
    expect(selected).not.toContain('browser_chatgpt_generate_image');
    expect(selected).not.toContain('anime_studio_submit');
    expect(selected).not.toContain('pet_cua_screenshot');
    expect(selected).not.toContain('opencode_task');
    expect(selected).not.toContain('codex_task');
  });

  it('routes Douyin autonomous browsing and study keywords to browser + douyin including browser_douyin_study', () => {
    expect(classifyToolDomain('browser_douyin_study')).toBe('douyin');
    for (const phrase of ['刷抖音', '看抖音', '逛抖音', '抖音学习', '拆解视频']) {
      const domains = inferActiveDomains([rec(`[typed] 主人: 去${phrase}找找灵感`)], {
        capabilities: CAPABILITIES_DEFAULTS,
      });
      expect(domains.has('browser'), phrase).toBe(true);
      expect(domains.has('douyin'), phrase).toBe(true);

      const selected = selectToolsForContext(
        [rec(`[typed] 主人: 去${phrase}找找灵感`)],
        SAMPLE_SCHEMAS,
        { capabilities: CAPABILITIES_DEFAULTS },
      ).map((t) => t.name);
      expect(selected, phrase).toContain('browser_open');
      expect(selected, phrase).toContain('browser_douyin_study');
    }
  });

  it('classifies wechat_send_voice and wechat_* as wechat while keeping speech/alarm/proactive in general, and defaults progressive routing on', () => {
    expect(classifyToolDomain('wechat_send_voice')).toBe('wechat');
    expect(classifyToolDomain('wechat_future_helper')).toBe('wechat');
    for (const coreTool of [
      'speech_status', 'speech_silence', 'speech_tune',
      'alarm_set', 'alarm_list', 'alarm_cancel',
      'proactive_status', 'focus_pomodoro',
    ]) {
      expect(classifyToolDomain(coreTool), coreTool).toBe('general');
    }

    const extendedSchemas: RoutableToolSchema[] = [
      ...SAMPLE_SCHEMAS,
      schema('wechat_send_voice'),
      schema('speech_status'),
      schema('alarm_set'),
      schema('proactive_status'),
      schema('focus_pomodoro'),
    ];

    const prev = process.env.COOPANION_PROGRESSIVE_TOOLS;
    try {
      delete process.env.COOPANION_PROGRESSIVE_TOOLS;
      const defaultSelected = selectToolsForContext(
        [rec('[typed] 主人: 帮我定个十分钟后的闹钟')],
        extendedSchemas,
        { capabilities: CAPABILITIES_DEFAULTS },
      ).map((t) => t.name);
      expect(defaultSelected).toContain('speech_status');
      expect(defaultSelected).toContain('alarm_set');
      expect(defaultSelected).toContain('proactive_status');
      expect(defaultSelected).toContain('focus_pomodoro');
      expect(defaultSelected).not.toContain('wechat_send_voice');
      expect(defaultSelected).not.toContain('browser_open');

      process.env.COOPANION_PROGRESSIVE_TOOLS = '0';
      const rollbackSelected = selectToolsForContext(
        [rec('[typed] 主人: 帮我定个十分钟后的闹钟')],
        extendedSchemas,
        { capabilities: CAPABILITIES_DEFAULTS },
      ).map((t) => t.name);
      expect(rollbackSelected).toContain('wechat_send_voice');
      expect(rollbackSelected).toContain('browser_open');
    } finally {
      if (prev === undefined) delete process.env.COOPANION_PROGRESSIVE_TOOLS;
      else process.env.COOPANION_PROGRESSIVE_TOOLS = prev;
    }
  });
});
