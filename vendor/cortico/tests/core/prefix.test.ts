import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assembleSystem, envPromptOverridePath, envPromptTemplateSource, renderWorldEnvPrompt } from '../../src/core/prefix.ts';
import { digestText } from '../../src/core/evidence.ts';
import { makeFakeIO, makeFakePersona, makeTool } from './helpers.ts';

describe('assembleSystem', () => {
  it('分节顺序:定向→宪法→World(id序)→记忆', async () => {
    const webTool = makeTool('web_send', 'x');
    const qqTool = makeTool('send', 'x');
    const text = await assembleSystem({
      persona: makeFakePersona(),
      // 故意乱序传入,拼装时应按id排序
      worlds: [makeFakeIO('web', [webTool], 'web环境文本'), makeFakeIO('qq', [qqTool], 'QQ群环境文本')],
      now: new Date('2026-07-17T10:00:00+08:00'),
      timezone: 'Asia/Shanghai',
    });
    const order = [
      'ORIENTATION',
      'CONSTITUTION',
      'QQ群环境文本',
      'web环境文本',
      '完成行动后自然结束回合',
      'MEMORY测试段',
    ];
    let last = -1;
    for (const s of order) {
      const idx = text.indexOf(s);
      expect(idx, `缺少或乱序: ${s}`).toBeGreaterThan(last);
      last = idx;
    }
    // core 按 Persona 返回的顺序拼接段文本。
    expect(text).toContain('环境:qqWorld');
  });

  it('core 只做拼接:逐字连起来,连换行都不替Persona加', async () => {
    const persona = makeFakePersona();
    persona.systemSegments = async () => [
      { title: '第二段', text: 'B\n' },
      { title: '第一段', text: 'A\n' },
    ];
    const text = await assembleSystem({
      persona: persona,
      worlds: [],
      now: new Date(),
      timezone: 'Asia/Shanghai',
    });
    // 按 Persona 返回的顺序直接拼接，段间分隔符由段文本提供。
    expect(text).toBe('B\nA\n');
  });

  it('World 环境提示词按 Worldid序交给Persona', async () => {
    const tool = makeTool('send', 'x');
    const seen: string[] = [];
    const persona = makeFakePersona();
    persona.systemSegments = async (ctx) => {
      seen.push(...ctx.worlds.map((m) => `${m.id}:${m.envPrompt}`));
      return [];
    };
    await assembleSystem({
      persona: persona,
      worlds: [makeFakeIO('web', [], 'web环境'), makeFakeIO('qq', [tool], 'qq环境')],
      now: new Date(),
      timezone: 'Asia/Shanghai',
    });
    expect(seen).toEqual(['qq:qq环境', 'web:web环境']);
  });


  it("不为工具 description 单独生成前缀段，无 World 时也可组装", async () => {
    const text = await assembleSystem({
      persona: makeFakePersona(),
      worlds: [makeFakeIO('qq', [makeTool('send', 'x')])],
      now: new Date(),
      timezone: 'Asia/Shanghai',
    });
    // 工具的说明只在 schema 与 World 自己的环境提示词里,前缀不为它单开一段
    expect(text).not.toContain('send:');
    const text2 = await assembleSystem({
      persona: makeFakePersona(),
      worlds: [],
      now: new Date(),
      timezone: 'Asia/Shanghai',
    });
    expect(text2).toContain('ORIENTATION');
    expect(text2).toContain('MEMORY测试段');
  });
});

describe('环境提示词的三层覆盖', () => {
  /** 写一份某层的覆盖文件。 */
  function putOverride(dir: string, worldId: string, text: string): void {
    const file = envPromptOverridePath(dir, worldId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
  }

  it('部署 > 包 > World:逐层查找,后一层整份替换前一层', async () => {
    const packageDir = mkdtempSync(join(tmpdir(), 'prefix-pkg-'));
    const deploymentDir = mkdtempSync(join(tmpdir(), 'prefix-deploy-'));
    const mod = makeFakeIO('qq', [], 'World 默认文本');
    const dirs = { packageDir, deploymentDir };

    // 两层都没有覆盖 → World 自带的那份
    expect((await renderWorldEnvPrompt(mod, dirs)).text).toBe('World 默认文本');

    putOverride(packageDir, 'qq', '包覆盖文本');
    expect((await renderWorldEnvPrompt(mod, dirs)).text).toBe('包覆盖文本');

    putOverride(deploymentDir, 'qq', '部署覆盖文本');
    expect((await renderWorldEnvPrompt(mod, dirs)).text).toBe('部署覆盖文本');

    // 一个目录都不给(预建实例、测试)= 只认 World 自带的那份
    expect((await renderWorldEnvPrompt(mod)).text).toBe('World 默认文本');

    const text = await assembleSystem({
      persona: makeFakePersona(),
      worlds: [mod],
      now: new Date(),
      timezone: 'Asia/Shanghai',
      dirs,
    });
    expect(text).toContain('部署覆盖文本');
    expect(text).not.toContain('包覆盖文本');
    expect(text).not.toContain('World 默认文本');
  });

  it('origin 说清这份模板此刻来自哪一层', () => {
    const packageDir = mkdtempSync(join(tmpdir(), 'prefix-pkg-'));
    const deploymentDir = mkdtempSync(join(tmpdir(), 'prefix-deploy-'));
    const doc = { key: 'worlds.qq.envPrompt', title: 'QQ', description: '', path: join(packageDir, 'World 默认.md'), role: 'envPrompt' as const };
    writeFileSync(doc.path, 'World 默认文本', 'utf8');

    expect(envPromptTemplateSource(doc, 'qq', { packageDir, deploymentDir }).origin).toBe('module');
    putOverride(packageDir, 'qq', '包覆盖文本');
    expect(envPromptTemplateSource(doc, 'qq', { packageDir, deploymentDir }).origin).toBe('package');
    putOverride(deploymentDir, 'qq', '部署覆盖文本');
    expect(envPromptTemplateSource(doc, 'qq', { packageDir, deploymentDir }).origin).toBe('deployment');
  });

  it('覆盖文件里的占位符照样用 World 报的值插值', async () => {
    const deploymentDir = mkdtempSync(join(tmpdir(), 'prefix-deploy-'));
    const mod = makeFakeIO('qq', [], 'World 默认文本');
    mod.envPromptVars = () => ({ 'qq.name': '测试群' });
    putOverride(deploymentDir, 'qq', '现在在{{qq.name}}里');
    expect(await renderWorldEnvPrompt(mod, { deploymentDir })).toMatchObject({ text: '现在在测试群里', sourceKey: 'worlds.qq.envPrompt' });
  });

  it('把 World 变量来源映射到重复占位符的最终 UTF-16 区间', async () => {
    const template = '甲{{qq.fact}}乙/{{qq.fact}}尾';
    const mod = makeFakeIO('qq', [], template);
    const decl = mod.webUi!();
    decl.promptDocs![0]!.sourceDigest = digestText(template);
    mod.webUi = () => decl;
    const value = '茶😊';
    const variable = {
      text: value,
      sourceMapSpans: [{ start: 0, end: value.length, digest: digestText(value), origin: 'user-input' as const }],
    };
    mod.envPromptVars = (() => ({ 'qq.fact': variable as unknown as string })) as typeof mod.envPromptVars;

    const rendered = await renderWorldEnvPrompt(mod, undefined, (candidate) => candidate === mod
      ? { templateDigests: [digestText(template)], independentVariables: true } : undefined) as typeof renderedWithMap;

    expect(rendered.text).toBe('甲茶😊乙/茶😊尾');
    expect(rendered.sourceMapSpans).toEqual([
      { start: 0, end: 1, digest: digestText('甲'), origin: 'core-generated' },
      { start: 1, end: 4, digest: digestText(value), origin: 'user-input' },
      { start: 4, end: 6, digest: digestText('乙/'), origin: 'core-generated' },
      { start: 6, end: 9, digest: digestText(value), origin: 'user-input' },
      { start: 9, end: 10, digest: digestText('尾'), origin: 'core-generated' },
    ]);
  });

  it('keeps legacy string values unknown and does not trust deployment template literals', async () => {
    const deploymentDir = mkdtempSync(join(tmpdir(), 'prefix-deploy-'));
    const legacy = makeFakeIO('qq', [], '甲{{qq.fact}}');
    const unknown = 'unknown user value';
    legacy.envPromptVars = () => ({ 'qq.fact': unknown });
    const legacyResult = await renderWorldEnvPrompt(legacy) as typeof renderedWithMap;
    expect(legacyResult.sourceMapSpans).toEqual([
      { start: 0, end: 1, digest: digestText('甲'), origin: 'unknown-derived' },
      { start: 1, end: 8, digest: digestText('unknown'), origin: 'unknown-derived' },
      { start: 9, end: 13, digest: digestText('user'), origin: 'unknown-derived' },
      { start: 14, end: 19, digest: digestText('value'), origin: 'unknown-derived' },
    ]);

    const mapped = makeFakeIO('qq', [], 'default');
    const value = 'Sam';
    mapped.envPromptVars = (() => ({
      'qq.name': {
        text: value,
        sourceMapSpans: [{ start: 0, end: value.length, digest: digestText(value), origin: 'user-input' as const }],
      } as unknown as string,
    })) as typeof mapped.envPromptVars;
    putOverride(deploymentDir, 'qq', '部署 {{qq.name}}');
    const deployed = await renderWorldEnvPrompt(mapped, { deploymentDir }, (candidate) => candidate === mapped
      ? { templateDigests: [], independentVariables: true } : undefined) as typeof renderedWithMap;
    expect(deployed.text).toBe('部署 Sam');
    expect(deployed.sourceMapSpans).toEqual([
      { start: 0, end: 3, digest: digestText('部署 '), origin: 'unknown-derived' },
      { start: 3, end: 6, digest: digestText(value), origin: 'user-input' },
    ]);
  });
});

type RenderedWorldPrompt = Awaited<ReturnType<typeof renderWorldEnvPrompt>>;
type RenderedWorldPromptWithMap = RenderedWorldPrompt & { sourceMapSpans?: Array<{ start: number; end: number; digest: string; origin: string }> };
const renderedWithMap = {} as RenderedWorldPromptWithMap;
