import { describe, expect, it } from 'vitest';
import { OPENCODE_TOOL_DECLS } from 'cortico-world-opencode';
import CODEX from 'cortico-world-codex';
import type { ToolDef } from 'cortico/core/types.ts';
import { toolSchemaDigest } from '../vendor/cortico/src/core/evidence.ts';
import { BROWSER_TOOL_DECLS } from '../core/browser/tools.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { ANIME_STUDIO_TOOL_DECLS } from '../core/anime-studio/tools.ts';
import { PROACTIVE_TOOL_DECLS } from '../core/proactive/tools.ts';
import { WECHAT_TOOL_DECLS } from '../core/worlds/wechat/tools.ts';
import { CREATOR_TOOL_DECLS } from '../core/worlds/creator/tools.ts';
import { MAC_CONTROL_TOOL_DECLS } from '../core/mac-control/tools.ts';
import { AFFECT_TOOL_DECLS } from '../core/affect/tools.ts';
import { ALARM_TOOL_DECLS } from '../core/alarms.ts';
import { speechToolDefs } from '../packages/solis-voice/src/tools.ts';
import { CUA_OFF_TOOL_DECLS, CUA_TOOL_DECLS } from '../packages/cortico-world-desktop-pet/src/cua/tools.ts';
import { COOPANION_TOOL_SCHEMA_DIGESTS, isTrustedWorldToolOutcome, WORLD_TOOL_SCHEMA_ROOTS } from '../core/tool-schema-roots.ts';
import { memoryTools } from '../core/memory/tools.ts';

function worldTools(): ToolDef[] {
  const codex = (CODEX as unknown as { create: (ctx: unknown) => { tools(): ToolDef[] } })
    .create({ cfg: { enabled: true }, dataDir: '/tmp/coopanion-root-test', config: {}, read: () => undefined, log: { info() {}, warn() {}, error() {}, debug() {} } });
  const voiceTools = speechToolDefs({
    status: () => '',
    tune: () => '',
    silence: () => '',
    allowTuning: () => true,
  });
  return [
    ...OPENCODE_TOOL_DECLS.filter((tool) => tool.name !== 'opencode_answer').map((tool) => ({ ...tool, handler: async () => '' })),
    ...codex.tools(),
    ...BROWSER_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...ANIME_STUDIO_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...PROACTIVE_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...WECHAT_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...CREATOR_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...MAC_CONTROL_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...AFFECT_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...voiceTools,
    ...ALARM_TOOL_DECLS.map((tool) => ({ ...tool, handler: async () => '' })),
    ...[...CUA_TOOL_DECLS, ...CUA_OFF_TOOL_DECLS].map((tool) => ({ ...tool, handler: async () => '' })),
  ] as ToolDef[];
}

describe('opencode/codex/browser/cua/streamvoice/coopanion tool schema roots', () => {
  it('recomputes every registered root from the actual World definitions', () => {
    const actual = new Map(worldTools().map((tool) => [tool.name, toolSchemaDigest(tool)]));
    expect(actual.size).toBe(WORLD_TOOL_SCHEMA_ROOTS.length);
    for (const root of WORLD_TOOL_SCHEMA_ROOTS) {
      expect(actual.get(root.tool), `${root.world}/${root.tool}`).toBe(root.digest);
      expect(root.source).toMatch(/^(packages\/(cortico-world-(opencode|codex|desktop-pet)|solis-voice)\/|core\/(alarms\.ts|(affect|browser|anime-studio|proactive|mac-control|worlds\/(wechat|creator))\/))/u);
      expect(root.environment).toBe('coopanion-core');
    }
  });

  it('has no duplicate tool, digest or wildcard entry', () => {
    expect(new Set(WORLD_TOOL_SCHEMA_ROOTS.map((root) => root.tool)).size).toBe(WORLD_TOOL_SCHEMA_ROOTS.length);
    expect(new Set(WORLD_TOOL_SCHEMA_ROOTS.map((root) => root.digest)).size).toBe(WORLD_TOOL_SCHEMA_ROOTS.length);
    expect(COOPANION_TOOL_SCHEMA_DIGESTS.length).toBe(new Set(COOPANION_TOOL_SCHEMA_DIGESTS).size);
    expect(COOPANION_TOOL_SCHEMA_DIGESTS).not.toContain('*');
    for (const root of WORLD_TOOL_SCHEMA_ROOTS) expect(COOPANION_TOOL_SCHEMA_DIGESTS).toContain(root.digest);
  });

  it('does not trust the core-only opencode_answer tool or a modified schema', () => {
    expect(WORLD_TOOL_SCHEMA_ROOTS.some((root) => root.tool === 'opencode_answer')).toBe(false);
    expect(WORLD_TOOL_SCHEMA_ROOTS.some((root) => root.tool === 'wechat_send_voice')).toBe(false);
    const original = worldTools().find((tool) => tool.name === 'opencode_task')!;
    const modified = { ...original, description: `${original.description} (modified)` };
    const digest = toolSchemaDigest(modified as ToolDef);
    expect(digest).not.toBe(original && toolSchemaDigest(original));
    expect(COOPANION_TOOL_SCHEMA_DIGESTS).not.toContain(digest);
  });

  it('admits exact worldToolOutcomeTrust allowlists for streamvoice, coopanion, opencode and codex while rejecting unknown tools', () => {
    const allowed: Array<[string, string]> = [
      ['streamvoice', 'speech_status'],
      ['streamvoice', 'speech_silence'],
      ['streamvoice', 'speech_tune'],
      ['coopanion', 'alarm_set'],
      ['coopanion', 'alarm_list'],
      ['coopanion', 'alarm_cancel'],
      ['opencode', 'opencode_task'],
      ['opencode', 'opencode_stop'],
      ['opencode', 'opencode_status'],
      ['opencode', 'opencode_review'],
      ['codex', 'codex_task'],
      ['codex', 'codex_status'],
      ['codex', 'codex_review'],
      ['codex', 'codex_stop'],
    ];
    for (const [worldId, tool] of allowed) {
      expect(isTrustedWorldToolOutcome(worldId, tool, { text: 'ok' }), `${worldId}/${tool}`).toBe(true);
      expect(isTrustedWorldToolOutcome(worldId, tool, { text: undefined }), `${worldId}/${tool} non-string`).toBe(false);
    }
    expect(isTrustedWorldToolOutcome('opencode', 'opencode_answer', { text: 'ok' })).toBe(false);
    expect(isTrustedWorldToolOutcome('wechat', 'wechat_send_voice', { text: 'ok' })).toBe(false);
    expect(isTrustedWorldToolOutcome('streamvoice', 'unknown_tool', { text: 'ok' })).toBe(false);
    expect(isTrustedWorldToolOutcome('coopanion', 'alarm_unknown', { text: 'ok' })).toBe(false);
    expect(isTrustedWorldToolOutcome('codex', 'opencode_task', { text: 'ok' })).toBe(false);
    expect(isTrustedWorldToolOutcome('unknown-world', 'speech_status', { text: 'ok' })).toBe(false);
  });

  it('keeps the memory_search digest in step with its no-source-id instruction', () => {
    const search = memoryTools({ memory: () => null, sourceSafeToolResults: true })
      .find((tool) => tool.name === 'memory_search')!;
    expect(COOPANION_TOOL_SCHEMA_DIGESTS).toContain(toolSchemaDigest(search));
  });

  it('trusts every runtime BrowserWorld tool schema when Google Flow is enabled', () => {
    const world = new BrowserWorld({
      bridge: { call: async () => null, onEvent: () => () => {} },
      selfTime: () => ({ ...SELF_TIME_DEFAULTS }),
      googleFlowEnabled: () => true,
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      workspaceDir: '/tmp/coopanion-root-test-media',
    });
    for (const tool of world.tools()) {
      expect(COOPANION_TOOL_SCHEMA_DIGESTS, `browser(flowOn)/${tool.name}`).toContain(toolSchemaDigest(tool));
    }
  });
});
