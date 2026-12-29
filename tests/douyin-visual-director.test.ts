import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CreatorWorld, DEFAULT_CREATOR_CONFIG } from '../core/worlds/creator/world.ts';
import { CreatorPostStore } from '../core/worlds/creator/shared/post-store.ts';
import { buildStoryScenePrompt, planCreatorReferences } from '../core/worlds/creator/prompt-builder.ts';
import { savePromptRecipe } from '../core/worlds/creator/shared/prompt-recipes.ts';
import {
  buildStorySceneQaPrompt,
  evaluateCreatorAlbumCoherence,
  inferReferenceLabelFromFilename,
  parseAlbumCoherenceJson,
  parseStorySceneQaJson,
} from '../core/worlds/creator/shared/vision-qa.ts';
import { compileStoryVisualPrompt, isEmptyStillLifeShot, resolveMiddleAnchorBindingMode, validateCompiledStoryPrompt } from '../core/worlds/creator/tracks/douyin/visual-director.ts';
import { parseStoryboardContract, persistStoryboardContract, validateStoryboardContract } from '../core/worlds/creator/tracks/douyin/storyboard-planner.ts';
import { DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT } from '../core/worlds/creator/tracks/douyin/skills/storyboard-director-skill.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import { SELF_TIME_DEFAULTS } from '../core/browser/config.ts';
import { BrowserWorld } from '../core/browser/world.ts';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'douyin-visual-director-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 4: Visual Prompt Director 4-Paragraph Prose Compiler & Guardrails', () => {
  it('compiles a 4-paragraph Nano Banana 3 natural-prose English prompt (500-1800 chars) for Xi anchor opening with gouache desk & zero colon labels', () => {
    const res = compileStoryVisualPrompt({
      aspectRatio: '9:16',
      storyFrameKind: 'xi_anchor_opening',
      shotType: '中近景',
      sceneIntentEn: 'Xi leans forward beside a glowing brass desk lamp, holding a dog-eared vintage train ticket with curious eyes',
      foregroundPropEn: 'an open cream notebook, a warm ceramic teacup, and a brass desk lamp edge',
      lightingAndAtmosphereEn: 'warm golden desk-lamp light contrasting with cool indigo twilight through rain-streaked glass',
      xiExpressionEn: 'curious bright-eyed smile',
      xiActionEn: 'holding a vintage train ticket toward camera',
      hasHeadDetailsRef: true,
      visualBible: {
        anchorRoomEn: 'cozy late-night wooden study desk beside rain-streaked window with warm lamp',
        anchorOutfitEn: 'light mist-grey knit cardigan over cream top and dark charcoal pleated skirt',
        paletteEn: 'warm amber lamp light and cool twilight indigo',
        worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork',
      },
    });

    expect(res.qaGate.passed).toBe(true);
    expect(res.prompt.length).toBeGreaterThanOrEqual(500);
    expect(res.prompt.length).toBeLessThanOrEqual(1800);
    expect(res.prompt.split('\n\n').length).toBe(4);
    expect(res.prompt).toContain('modern Japanese graphic anime');
    expect(res.prompt).toContain('flat matte');
    expect(res.prompt).toContain('Reference 1 (xi_douyin_daily_ref.png)');
    expect(res.prompt).toContain('Reference 2 (xi_head_details_expressions.png)');
    expect(res.prompt).toContain('uncropped floating double star halo');
    expect(res.prompt).toContain('no text, no subtitles, no watermarks');
    expect(res.prompt).not.toMatch(/(?:Camera|Depth|Lighting|Materials|Blocking|Expr|Action|Ref binding):/i);
    expect(res.prompt.endsWith('.')).toBe(true);
  });

  it('compiles middle story_world_illustration frames in painterly concept art prose with concrete props, lighting, Asset Ledger subjects, and ZERO Xi/cosplay tokens', () => {
    const res = compileStoryVisualPrompt({
      aspectRatio: '9:16',
      storyFrameKind: 'story_world_illustration',
      shotType: '远景建场',
      sceneIntentEn: 'A small black dog with a faded red-cord collar waits under a flickering station awning as rain falls on wet cobblestones',
      foregroundPropEn: 'wet wooden railing edges, a discarded rain-soaked timetable, and glistening puddles along the platform rim',
      lightingAndAtmosphereEn: 'warm sodium station lamp light slashing across cool cobalt rain mist and shimmering wet cobblestones',
      anchorImagePath: '/tmp/slot_02.png',
      visualBible: {
        paletteEn: 'rainy twilight blue with warm sodium streetlamp amber',
        worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork, sculpted light planes, and cinematic depth',
      },
      assetLedger: {
        storyCharacters: [
          { id: 'dog', name: '小黑狗', appearanceEn: 'scruffy small black dog wearing a faded red-cord collar' },
        ],
        storyLocations: [
          {
            id: 'station',
            name: '旧车站',
            descriptionEn: 'quiet wooden rural Japanese train station platform under rain',
            lightingEn: 'warm flickering station bulb contrasting with cool rain mist',
          },
        ],
      },
    });

    expect(res.qaGate.passed).toBe(true);
    expect(res.prompt.length).toBeGreaterThanOrEqual(500);
    expect(res.prompt.length).toBeLessThanOrEqual(1800);
    expect(res.prompt.split('\n\n').length).toBe(4);
    expect(res.prompt).toContain('modern Japanese graphic anime');
    expect(res.prompt).toContain('wet wooden railing edges');
    expect(res.prompt).toContain('Warm sodium station lamp light');
    expect(res.prompt).toContain('scruffy small black dog');
    expect(res.prompt).toContain('Attached references lock the exact character turnaround designs, flat matte color blocking, hard-edged shadows, and same-location continuity');
    expect(res.prompt).not.toMatch(/\bXi\b/i);
    expect(res.prompt).not.toMatch(/\bcosplay\b/i);
    expect(res.prompt).not.toMatch(/(?:Camera|Depth|Lighting|Materials|Blocking|Expr|Action|Ref binding):/i);
  });

  it('routes middle story_world_illustration frames with zero Xi portrait ref and only slot_02 world anchor', () => {
    const assets = {
      xiDouyinDailyRef: '/assets/xi/xi_douyin_daily_ref.png',
      xiPortraitClean: '/assets/xi/xi_portrait_ref.png',
      xiHeadExpressions: '/assets/xi/xi_head_details_expressions.png',
    };

    const openingPlan = planCreatorReferences(
      {
        sceneAction: 'opening',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: 'speaking at desk',
        castMode: 'story_scene',
        storyFrameKind: 'xi_anchor_opening',
      },
      assets,
    );
    expect(openingPlan.singlePassReferences.map((r) => r.path)).toEqual([
      '/assets/xi/xi_douyin_daily_ref.png',
      '/assets/xi/xi_head_details_expressions.png',
    ]);

    const middleFirstPlan = planCreatorReferences(
      {
        sceneAction: 'dog waits at station',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: '',
        castMode: 'story_scene',
        storyFrameKind: 'story_world_illustration',
      },
      assets,
    );
    expect(middleFirstPlan.singlePassReferences).toEqual([]);

    const middleFollowupPlan = planCreatorReferences(
      {
        sceneAction: 'dog runs toward lantern',
        roleplay: 'daily_table_mate',
        styleId: 'late_night_desk_companion',
        framing: 'upper_body_candid',
        xiScale: 'fullbody',
        xiAction: '',
        castMode: 'story_scene',
        storyFrameKind: 'story_world_illustration',
        anchorImagePath: '/tasks/t1/raw/slot_02.png',
      },
      assets,
    );
    expect(middleFollowupPlan.singlePassReferences.map((r) => r.path)).toEqual(['/tasks/t1/raw/slot_02.png']);
  });

  it('rejects incomplete prompts via validateCompiledStoryPrompt Prompt QA Gate', () => {
    const gate = validateCompiledStoryPrompt('A short anime drawing of a room.', 'xi_anchor_opening');
    expect(gate.passed).toBe(false);
    expect(gate.missingDimensions.length).toBeGreaterThan(0);
    expect(gate.issues.some((i) => i.includes('below'))).toBe(true);
  });

  it('buildStoryScenePrompt delegates to the 4-paragraph Visual Director prose compiler', () => {
    const prompt = buildStoryScenePrompt({
      sceneAction: 'desk opening',
      roleplay: 'daily_table_mate',
      styleId: 'late_night_desk_companion',
      framing: 'upper_body_candid',
      xiScale: 'fullbody',
      xiAction: 'gesturing warmly at desk',
      castMode: 'story_scene',
      storyFrameKind: 'xi_anchor_opening',
    });
    expect(prompt.length).toBeGreaterThanOrEqual(500);
    expect(prompt).toContain('modern Japanese graphic anime');
    expect(prompt.split('\n\n').length).toBe(4);
  });

  it('blocks raw prompt bypass and 0-ref Xi anchor generation in browser_flow_generate & browser_gemini_generate_image for douyin-companion tasks', async () => {
    const root = makeTmpDir();
    const workspaceDir = join(root, 'workspace');
    const taskSlug = 'dy_phase3_guard_01';
    const postDir = join(workspaceDir, 'creator-ops', 'douyin-companion', 'posts', taskSlug);
    mkdirSync(postDir, { recursive: true });
    writeFileSync(join(postDir, 'post_task.json'), JSON.stringify({ taskId: taskSlug, track: 'douyin-companion' }));

    // Save a 0-ref Xi anchor recipe to test the 0-ref hard guard
    const zeroRefRecipe = savePromptRecipe(workspaceDir, {
      track: 'douyin-companion',
      taskId: taskSlug,
      slotKey: 'slot_01',
      castMode: 'story_scene',
      storyFrameKind: 'xi_anchor_opening',
      effectiveMode: 'story_single_step',
      aspectRatio: '9:16',
      promptDigest: 'deadbeef',
      steps: {
        single: {
          step: 'single',
          prompt: 'Pure 2D Japanese theatrical anime illustration of Xi at her desk.',
          referenceImages: [],
          aspectRatio: '9:16',
          mode: 't2i',
        },
      },
    });

    const bw = new BrowserWorld({
      workspaceDir,
      mediaDir: join(root, 'media'),
      taskJournalFile: join(root, 'logs', 'tasks.jsonl'),
      selfTime: () => ({
        browsing: 'act',
        googleExcludedAccounts: [],
        geminiExcludedAccounts: [],
        flowPartitionMode: 'shared',
        features: { googleFlow: true },
      } as never),
      googleFlowEnabled: () => true,
      modelLanguage: () => 'zh',
      callElectron: async () => ({ ok: true }),
    } as never);

    const tools = Object.fromEntries(bw.tools().map((t) => [t.name, t]));
    const ctx = { signal: new AbortController().signal } as never;

    const asOutcome = (r: string | { text: string; failed?: boolean }) => (typeof r === 'string' ? { text: r, failed: false } : r);

    // 1. Flow raw prompt bypass blocked
    const flowBypass = asOutcome(await tools.browser_flow_generate.handler(
      { taskSlug, prompt: '手写中文提示词绕过 creator_prompt', mediaType: 'image' },
      ctx,
    ));
    expect(flowBypass.failed).toBe(true);
    expect(flowBypass.text).toContain('promptRefId');

    // 2. Flow 0-ref Xi anchor blocked
    const flowZeroRef = asOutcome(await tools.browser_flow_generate.handler(
      { taskSlug, promptRefId: zeroRefRecipe.promptRefId, recipeStep: 'single' },
      ctx,
    ));
    expect(flowZeroRef.failed).toBe(true);
    expect(flowZeroRef.text).toContain('0-ref generation is blocked');

    // 3. Gemini raw prompt bypass blocked
    const geminiBypass = asOutcome(await tools.browser_gemini_generate_image.handler(
      { taskSlug, prompt: '手写中文提示词绕过 creator_prompt' },
      ctx,
    ));
    expect(geminiBypass.failed).toBe(true);
    expect(geminiBypass.text).toContain('promptRefId');

    // 4. Gemini 0-ref Xi anchor blocked
    const geminiZeroRef = asOutcome(await tools.browser_gemini_generate_image.handler(
      { taskSlug, promptRefId: zeroRefRecipe.promptRefId, recipeStep: 'single' },
      ctx,
    ));
    expect(geminiZeroRef.failed).toBe(true);
    expect(geminiZeroRef.text).toContain('0-ref generation is blocked');
  });

  it('P2-2: strips CJK from compiled English story prompts and rejects CJK in validateCompiledStoryPrompt', () => {
    const res = compileStoryVisualPrompt({
      storyFrameKind: 'story_world_illustration',
      sceneIntentEn: '雨夜便利店门口的老爷爷',
      sceneVisualBrief: '旧街区暖黄灯光',
      continuityLighting: '暖光灯笼',
      assetLedger: {
        storyCharacters: [{ id: 'c1', name: '老爷爷', appearanceEn: '一位穿深蓝夹克的老人' }],
      },
    });
    expect(res.qaGate.passed).toBe(true);
    expect(/[\u4e00-\u9fff]/.test(res.prompt)).toBe(false);

    const rejected = validateCompiledStoryPrompt(`${res.prompt} 中文混入`, 'story_world_illustration');
    expect(rejected.passed).toBe(false);
    expect(rejected.issues.some((i) => i.includes('CJK'))).toBe(true);
  });

  it('P0-1: story_world_illustration uses 6-item zero-Xi checklist while xi_anchor_opening uses 7-item Xi anchor checklist', () => {
    expect(inferReferenceLabelFromFilename('/assets/xi_douyin_daily_ref.png', 0)).toContain('曦日常常服锚点基准');

    const middlePrompt = buildStorySceneQaPrompt({
      frameKind: 'story_world_illustration',
      expectedScene: 'Quiet train platform at dusk',
      voiceoverLine: '他在站台等最后一班车。',
    });
    expect(middlePrompt).toContain('noUnwantedXiCameo');
    expect(middlePrompt).toContain('storyWorldStyleConsistent');
    expect(middlePrompt).toContain('方向 A 扁平几何潮流日漫画风纯净');
    expect(middlePrompt).toContain('抓大放小');
    expect(middlePrompt).toContain('强豁免');
    expect(middlePrompt).not.toContain('hasDroopingSnowWhiteEars');

    const middlePass = parseStorySceneQaJson(
      JSON.stringify({
        checklist: {
          noUnwantedXiCameo: true,
          pure2dAnimeStyle: true,
          fullBleedNoBottomBar: true,
          scenePlausibilityAndAnatomy: true,
          noGarbledTextOrWatermark: true,
          storyWorldStyleConsistent: true,
          castAndActionMatch: true,
        },
        defects: [],
        observed: '纯2D绘本故事帧，无曦串场，画面完整',
        editInstruction: '',
      }),
      { requireChecklist: true, frameKind: 'story_world_illustration' },
    );
    expect(middlePass?.passed).toBe(true);
    expect(middlePass?.qaTierVerdict).toBe('PASS');

    const middleCameoFail = parseStorySceneQaJson(
      JSON.stringify({
        checklist: {
          noUnwantedXiCameo: false,
          pure2dAnimeStyle: true,
          fullBleedNoBottomBar: true,
          scenePlausibilityAndAnatomy: true,
          noGarbledTextOrWatermark: true,
          storyWorldStyleConsistent: true,
          castAndActionMatch: true,
        },
        defects: [],
        observed: '中段帧误画了曦的垂耳和星环',
        editInstruction: '移除曦串场，只画故事主角',
      }),
      { requireChecklist: true, frameKind: 'story_world_illustration' },
    );
    expect(middleCameoFail?.passed).toBe(false);
    expect(middleCameoFail?.qaTierVerdict).toBe('HARD_FAIL');
    expect(middleCameoFail?.dimensions.assetFidelity.defects).toContain('XI_IDENTITY_DRIFT');

    const anchorPrompt = buildStorySceneQaPrompt({
      frameKind: 'xi_anchor_opening',
      expectedScene: 'Cozy study desk',
    });
    expect(anchorPrompt).toContain('hasDroopingSnowWhiteEars');
    expect(anchorPrompt).toContain('hasDoubleBlueStarHalo');
    expect(anchorPrompt).not.toContain('noUnwantedXiCameo');
  });

  it('P0-2: album coherence review partitions Mode A (opening/closing Xi anchor + middle zero-Xi storybook)', async () => {
    const root = makeTmpDir();
    const pngBytes = Buffer.alloc(128, 0);
    pngBytes[0] = 0x89; pngBytes[1] = 0x50; pngBytes[2] = 0x4e; pngBytes[3] = 0x47;
    const sheetPath = join(root, 'contact_sheet.png');
    const dailyRefPath = join(root, 'xi_douyin_daily_ref.png');
    writeFileSync(sheetPath, pngBytes);
    writeFileSync(dailyRefPath, pngBytes);

    let capturedPrompt = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ content?: Array<{ type: string; text?: string }> }>;
      };
      capturedPrompt = (body.messages?.[0]?.content ?? [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .join('\n');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  hairLengthConsistent: true,
                  earsConsistent: true,
                  haloConsistent: true,
                  xiPresenceMatchesPlan: true,
                  npcCostumeAndPropConsistent: true,
                  middleFramesZeroXiCameo: true,
                  artStyleConsistent: true,
                  blockers: [],
                  notes: [],
                  summary: '全片方向 A 扁平画风一致，曦出镜与分镜计划吻合',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await evaluateCreatorAlbumCoherence({
      contactSheetPath: sheetPath,
      xiIdentityReferencePath: dailyRefPath,
      title: '深夜便利店的最后一碗关东煮',
      body: '今晚想讲一个发生在雨夜便利店的小故事。',
      isStoryVideo: true,
      isModeAStoryWorld: true,
      frameKinds: ['xi_anchor_opening', 'story_world_illustration', 'xi_anchor_closing'],
      endpoint: { baseUrl: 'mock-vision-endpoint', model: 'mock-vlm' },
      fetchImpl: mockFetch,
    });
    expect(res?.passed).toBe(true);
    expect(capturedPrompt).toContain('xiPresenceMatchesPlan');
    expect(capturedPrompt).toContain('方向 A');
    expect(capturedPrompt).toContain('v5.1 故事优先弹性分镜');

    const cameoFail = parseAlbumCoherenceJson(
      JSON.stringify({
        hairLengthConsistent: true,
        earsConsistent: true,
        haloConsistent: true,
        middleFramesZeroXiCameo: false,
        artStyleConsistent: true,
        blockers: [],
        notes: [],
        summary: 'slot_03 误出现曦',
      }),
      undefined,
      { requireStoryBooleans: true, isModeAStoryWorld: true },
    );
    expect(cameoFail?.passed).toBe(false);
    expect(cameoFail?.blockers).toContain('SEVERE_CONTINUITY_BREAK');
  });

  it('P0-3: loadedRecipe with empty referenceImages locks [] on both Flow and Gemini even if caller passes rogue referenceImages', async () => {
    const root = makeTmpDir();
    const workspaceDir = join(root, 'workspace');
    const assetsDir = join(workspaceDir, 'creator-ops', 'assets');
    const taskDir = join(workspaceDir, 'creator-ops', 'douyin-companion', 'posts', 'dy_p03_01');
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'post_task.json'), JSON.stringify({ taskId: 'dy_p03_01', track: 'douyin-companion' }));

    const pngBytes = Buffer.alloc(128, 0);
    pngBytes[0] = 0x89; pngBytes[1] = 0x50; pngBytes[2] = 0x4e; pngBytes[3] = 0x47;
    const rogueXiRef = join(assetsDir, 'xi_douyin_daily_ref.png');
    writeFileSync(rogueXiRef, pngBytes);

    const recipe = savePromptRecipe(workspaceDir, {
      track: 'douyin-companion',
      taskId: 'dy_p03_01',
      slotKey: 'slot_02',
      castMode: 'story_scene',
      storyFrameKind: 'story_world_illustration',
      effectiveMode: 'single_pass',
      aspectRatio: '9:16',
      promptDigest: 'digest-slot02',
      taskAssetPool: [],
      qaReferences: [],
      steps: {
        single: {
          step: 'single',
          prompt: 'Pure 2D theatrical anime storybook scene of a quiet rainy street, zero narrator Xi cameo.',
          referenceImages: [],
          aspectRatio: '9:16',
          mode: 't2i',
        },
      },
    });

    const bridgeCalls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const bridge: BrowserTransport = {
      async call(op, payload) {
        bridgeCalls.push({ op, payload: payload as Record<string, unknown> });
        if (op === 'flow-generate') {
          return {
            submitted: true,
            task: { taskId: (payload as { taskId: string }).taskId, mode: 't2i', status: 'prompt_submitted' },
            attachedReferencesCount: 0,
          };
        }
        if (op === 'gemini-generate-image') {
          return {
            submitted: true,
            task: { taskId: (payload as { taskId: string }).taskId, status: 'prompt_submitted' },
            state: { url: 'gemini-mock', title: 'Gemini', content: '' },
            isPro: true,
          };
        }
        return {};
      },
      onEvent() { return () => {}; },
    };

    const bw = new BrowserWorld({
      bridge,
      workspaceDir,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, imageGeneration: true }),
      googleFlowEnabled: () => true,
      modelLanguage: () => 'zh',
      timezone: 'Asia/Shanghai',
      hasActiveCreatorTask: () => true,
    });

    const flowTool = bw.tools().find((t) => t.name === 'browser_flow_generate')!;
    const geminiTool = bw.tools().find((t) => t.name === 'browser_gemini_generate_image')!;
    const noopLog = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, emit() {}, child() { return noopLog; } };
    const ctx = { signal: new AbortController().signal, callId: 'p03', role: 'main', sessionId: 'main', log: noopLog } as never;
    const asOutcome = (r: string | { text: string; failed?: boolean }) => (typeof r === 'string' ? { text: r, failed: false } : r);

    const flowOut = asOutcome(await flowTool.handler({
      promptRefId: recipe.promptRefId,
      taskSlug: 'dy_p03_01',
      referenceImages: [rogueXiRef],
    }, ctx));
    expect(flowOut.failed).not.toBe(true);
    const flowPayload = bridgeCalls.find((c) => c.op === 'flow-generate')?.payload;
    expect(flowPayload?.referenceImages).toBeUndefined();

    const geminiOut = asOutcome(await geminiTool.handler({
      promptRefId: recipe.promptRefId,
      taskSlug: 'dy_p03_01',
      referenceImages: [rogueXiRef],
    }, ctx));
    expect(geminiOut.failed).not.toBe(true);
    const geminiPayload = bridgeCalls.find((c) => c.op === 'gemini-generate-image')?.payload;
    expect(geminiPayload?.referenceImages).toBeUndefined();
  });

  it('Phase 4: validateCompiledStoryPrompt rejects colon-label prefixes and middle-frame Xi/cosplay tokens', () => {
    const validMiddle = compileStoryVisualPrompt({
      storyFrameKind: 'story_world_illustration',
      shotType: '中近景',
      sceneIntentEn: 'An older factory manager leans over an iron press gripping a brass ruler in anger',
      foregroundPropEn: 'tarnished brass letterpress stamps, a deep-indigo inkwell, and curling proof sheets',
      lightingAndAtmosphereEn: 'warm golden industrial pendant light contrasting with cool cobalt twilight and drifting dust motes',
      visualBible: {
        paletteEn: 'warm brass amber and cool cobalt slate',
        worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork',
      },
    });
    expect(validMiddle.qaGate.passed).toBe(true);

    const withColonLabel = validateCompiledStoryPrompt(
      `Camera: medium close-up. ${validMiddle.prompt}`,
      'story_world_illustration',
    );
    expect(withColonLabel.passed).toBe(false);
    expect(withColonLabel.issues.some((i) => i.includes('colon-label'))).toBe(true);

    const withMiddleXi = validateCompiledStoryPrompt(
      `${validMiddle.prompt} Do not show Xi or cosplay.`,
      'story_world_illustration',
    );
    expect(withMiddleXi.passed).toBe(false);
    expect(withMiddleXi.issues.some((i) => i.includes('Xi') || i.includes('cosplay'))).toBe(true);
  });

  it('Phase 4: storyboard-planner v3_strict accepts painterly_cinema_concept and rejects CJK in foregroundPropEn / lightingAndAtmosphereEn', () => {
    const parsedOk = parseStoryboardContract({
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      storyStyle: 'painterly_cinema_concept',
      seriesTag: '人类观察日记',
      bgmMood: '悬疑复古',
      continuityLock: {
        xiOutfit: '浅雾灰针织开衫配米白内搭',
        environment: '深夜书桌窗边',
        lighting: '暖黄台灯与冷蓝暮色',
      },
      captionCopy: {
        title: '1917美国抗议公制',
        body: '火星车竟然因为尺子烧了。\n一百年前机床厂老板连夜印抗议小报。\n原来他们早就暗中用公制定义英寸。\n你觉得坚持旧习惯值不值？',
        tags: ['涨知识', '历史冷知识', '人间观察'],
      },
      visualBible: {
        anchorRoomEn: 'cozy wooden study desk with warm brass lamp beside rain-streaked window',
        anchorOutfitEn: 'light mist-grey knit cardigan over cream top',
        paletteEn: 'warm tungsten amber and cool cobalt twilight',
        worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork',
      },
      assetLedger: {
        storyCharacters: [{ id: 'c1', name: '厂长', appearanceEn: 'stern 1917 American machinist wearing rolled-sleeve linen shirt and waistcoat' }],
        storyLocations: [{ id: 'l1', name: '印刷厂', descriptionEn: 'brick 1917 Cleveland machine-tool print shop', lightingEn: 'warm hanging industrial lamps' }],
      },
      slides: [
        {
          slotIndex: 1,
          frameKind: 'xi_anchor_opening',
          storyBeat: 'hook',
          shotType: '中近景',
          voiceoverLine: '1.25亿美元的火星探测器居然因为单位没统一烧毁了。',
          sceneIntentEn: 'Xi leans forward beside her desk lamp looking amazed while gesturing toward a tiny brass ruler',
          foregroundPropEn: 'an open cream notebook, a warm ceramic mug, and a brass desk lamp base',
          lightingAndAtmosphereEn: 'warm amber desk lamp light contrasting with cool indigo twilight through the window',
          xiExpression: '好奇惊讶',
          xiPoseAndAction: '手拿小铜尺前倾',
          xiExpressionEn: 'curious amazed expression',
          xiPoseAndActionEn: 'holding a small brass ruler toward camera',
          visibleEvent: '曦在书桌前抛出火星车烧毁悬念',
          emotionalShift: '好奇引入',
          continuityFromPrev: '开场定场',
        },
        {
          slotIndex: 2,
          frameKind: 'story_world_illustration',
          storyBeat: 'setup',
          shotType: '全景',
          voiceoverLine: '1917年克利夫兰的机床厂老板气得连夜印起抗议小报。',
          sceneIntentEn: 'The stern 1917 machinist slams his fist onto fresh broadsheets beside a rattling iron letterpress',
          foregroundPropEn: 'tarnished brass letterpress stamps, a deep-indigo inkwell, and curling proof sheets',
          lightingAndAtmosphereEn: 'warm golden industrial pendant light slashing across cool cobalt twilight and faint drifting dust motes',
          presentCharacterIds: ['c1'],
          locationId: 'l1',
          visibleEvent: '老板在印刷厂拍桌抗议',
          emotionalShift: '冲突升级',
          continuityFromPrev: '切入1917年克利夫兰印刷厂',
        },
        {
          slotIndex: 3,
          frameKind: 'xi_anchor_closing',
          storyBeat: 'aftertaste',
          shotType: '近景特写',
          voiceoverLine: '你觉得坚持旧习惯值不值？评论区聊聊。',
          sceneIntentEn: 'Xi rests her chin lightly at her warm study desk smiling warmly at the camera',
          foregroundPropEn: 'a closed leather notebook, a brass ruler, and a steaming teacup',
          lightingAndAtmosphereEn: 'soft golden desk lamp glow fading into quiet indigo night outside',
          xiExpression: '温柔反问',
          xiPoseAndAction: '单手托腮微笑',
          xiExpressionEn: 'warm reflective smile',
          xiPoseAndActionEn: 'resting chin on hand while looking warmly at camera',
          visibleEvent: '曦回到书桌前收束提问',
          emotionalShift: '余韵留白',
          continuityFromPrev: '回到曦的书桌',
        },
      ],
    });
    expect(parsedOk).not.toBeNull();
    expect(parsedOk?.storyStyle).toBe('painterly_cinema_concept');
    expect(parsedOk?.slides[1]?.foregroundPropEn).toContain('tarnished brass letterpress stamps');
    expect(parsedOk?.slides[1]?.lightingAndAtmosphereEn).toContain('warm golden industrial pendant light');
    const valOk = validateStoryboardContract(parsedOk!, { mode: 'v3_strict' });
    expect(valOk.errors.filter((e) => e.includes('foregroundPropEn') || e.includes('lightingAndAtmosphereEn'))).toEqual([]);

    const badSlide = { ...parsedOk!.slides[1]!, foregroundPropEn: '桌面上的复古铜印章', lightingAndAtmosphereEn: '暖黄色工业吊灯与冷蓝暮色' };
    const valBad = validateStoryboardContract({ ...parsedOk!, slides: [parsedOk!.slides[0]!, badSlide, parsedOk!.slides[2]!] }, { mode: 'v3_strict' });
    expect(valBad.ok).toBe(false);
    expect(valBad.errors.some((e) => e.includes('foregroundPropEn') && e.includes('中文'))).toBe(true);
    expect(valBad.errors.some((e) => e.includes('lightingAndAtmosphereEn') && e.includes('中文'))).toBe(true);
  });

  it('Phase 4.2: expands assetLedger to 1-5 locations & 1-6 characters and enforces era-isolation & anti-repetitive-framing rules in storyboard prompt', () => {
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).toContain('1–6 个');
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).toContain('1–5 个');
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).toContain('时代隔离铁律');
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).toContain('严禁跨时代串场');
    expect(DOUYIN_STORYBOARD_SKILL_SYSTEM_PROMPT).toContain('禁止连续 2 帧相同正面中景对称构图');

    const fiveLocations = Array.from({ length: 5 }, (_, i) => ({
      id: `loc_${i + 1}`,
      name: `时代场景${i + 1}`,
      descriptionEn: `distinct era location ${i + 1} with authentic historical architecture and props`,
      lightingEn: 'warm key light contrasting with cool ambient shadow',
    }));
    const sixCharacters = Array.from({ length: 6 }, (_, i) => ({
      id: `char_${i + 1}`,
      name: `角色${i + 1}`,
      appearanceEn: `distinct era-accurate character ${i + 1} in period attire`,
    }));

    const parsed5Loc6Char = parseStoryboardContract({
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      storyStyle: 'painterly_cinema_concept',
      seriesTag: '人间观察',
      bgmMood: '轻悬疑',
      continuityLock: { xiOutfit: '浅雾灰针织开衫', environment: '书桌与多时代场景', lighting: '电影级冷暖光' },
      captionCopy: {
        title: '一把尺子吵了一百年',
        body: '从1790帆船到1999火星探测器。\n五个时代的执念居然全因同一把尺子。\n你觉得最离谱的习惯是什么？\n评论区聊聊。',
        tags: ['人间观察', '历史奇闻', '冷知识'],
      },
      visualBible: {
        anchorRoomEn: 'cozy late-night wooden study desk beside rain-flecked window',
        anchorOutfitEn: 'light mist-grey open knit cardigan over cream top',
        paletteEn: 'warm golden-amber highlights and cool cobalt shadows',
        worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork',
      },
      assetLedger: {
        storyCharacters: sixCharacters,
        storyLocations: fiveLocations,
      },
      slides: Array.from({ length: 24 }, (_, idx) => {
        const isXi = idx === 0 || idx === 23 || idx % 3 === 1;
        const frameKind = idx === 0
          ? 'xi_anchor_opening'
          : idx === 23
            ? 'xi_anchor_closing'
            : isXi
              ? (idx % 2 === 0 ? 'xi_reaction_cut' : 'xi_story_observer')
              : 'story_world_illustration';
        const shotPool = ['中近景书桌', '广角远景建场', '特写道具细节', '俯拍车间全局', '过肩侧视角', '仰拍高耸建筑'];
        return {
          slotIndex: idx + 1,
          frameKind,
          storyBeat: idx === 0 ? 'hook' : idx === 23 ? 'aftertaste' : idx < 11 ? 'setup' : idx < 18 ? 'turn' : 'climax',
          shotType: `${shotPool[idx % shotPool.length]!}机位${idx + 1}`,
          voiceoverLine: idx === 0
            ? '一把尺子居然横跨两百年撞毁火星车？'
            : idx === 23
              ? '从帆船吵到太空，执念真难改啊。'
              : `第${idx + 1}幕不同年代人物在各自地点展开公英制交锋。`,
          sceneIntentEn: `Graphic pop anime still for beat ${idx + 1} with distinct camera angle and era-accurate staging.`,
          foregroundPropEn: 'weathered brass calipers, folded parchment maps, and dark geometric desk edge',
          lightingAndAtmosphereEn: 'warm tungsten pendant light contrasting with cool twilight shadows',
          xiExpression: isXi ? '好奇微笑' : '',
          xiPoseAndAction: isXi ? '轻托下巴看向镜头' : '',
          ...(isXi
            ? {
                xiExpressionEn: 'warm curious smile',
                xiPoseAndActionEn: 'leaning forward over desk',
                ...(frameKind === 'xi_story_observer' ? { presentCharacterIds: [`char_${(idx % 6) + 1}`], locationId: `loc_${(idx % 5) + 1}` } : {}),
              }
            : { presentCharacterIds: [`char_${(idx % 6) + 1}`], locationId: `loc_${(idx % 5) + 1}` }),
          visibleEvent: `第${idx + 1}帧事件`,
          emotionalShift: '层层递进',
          continuityFromPrev: '承接上一帧',
          overlayText: '',
        };
      }),
    });
    expect(parsed5Loc6Char).not.toBeNull();
    expect(parsed5Loc6Char?.assetLedger?.storyCharacters).toHaveLength(6);
    expect(parsed5Loc6Char?.assetLedger?.storyLocations).toHaveLength(5);
    const val5Loc = validateStoryboardContract(parsed5Loc6Char!, { mode: 'v3_strict' });
    expect(val5Loc.errors).toEqual([]);
    expect(val5Loc.ok).toBe(true);

    // 6 locations (>5) rejected
    const val6Loc = validateStoryboardContract({
      ...parsed5Loc6Char!,
      assetLedger: {
        storyCharacters: sixCharacters,
        storyLocations: [...fiveLocations, { id: 'loc_6', name: '第6场景', descriptionEn: 'extra sixth location', lightingEn: 'warm light' }],
      },
    }, { mode: 'v3_strict' });
    expect(val6Loc.ok).toBe(false);
    expect(val6Loc.errors.some((e) => e.includes('1–5 个'))).toBe(true);

    // 7 characters (>6) rejected
    const val7Char = validateStoryboardContract({
      ...parsed5Loc6Char!,
      assetLedger: {
        storyCharacters: [...sixCharacters, { id: 'char_7', name: '第7角色', appearanceEn: 'extra seventh character' }],
        storyLocations: fiveLocations,
      },
    }, { mode: 'v3_strict' });
    expect(val7Char.ok).toBe(false);
    expect(val7Char.errors.some((e) => e.includes('1–6 个'))).toBe(true);
  });

  it('Phase 4.2: distinguishes same-scene/same-character anchoring vs cross-scene style-only anchoring and suppresses garbled poster/screen text', async () => {
    // 1. Binding mode resolver
    expect(resolveMiddleAnchorBindingMode({
      presentCharacterIds: ['char_1'],
      locationId: 'loc_2',
      anchorCharacterIds: ['char_1'],
      anchorLocationId: 'loc_1',
    })).toBe('same_scene_or_char');

    expect(resolveMiddleAnchorBindingMode({
      presentCharacterIds: ['char_2'],
      locationId: 'loc_1',
      anchorCharacterIds: ['char_1'],
      anchorLocationId: 'loc_1',
    })).toBe('same_scene_or_char');

    expect(resolveMiddleAnchorBindingMode({
      presentCharacterIds: ['char_5'],
      locationId: 'loc_4',
      anchorCharacterIds: ['char_1'],
      anchorLocationId: 'loc_1',
    })).toBe('style_only');

    // 2. Compiled prose for cross-era/cross-scene frame uses style-only lock + anti-garbled text clause
    const crossSceneRes = compileStoryVisualPrompt({
      aspectRatio: '9:16',
      storyFrameKind: 'story_world_illustration',
      shotType: '仰拍高耸航天控制室',
      sceneIntentEn: 'Modern 1999 aerospace flight controllers monitor telemetry consoles in stunned silence as orbital trajectory lines dip into the red Martian atmosphere',
      foregroundPropEn: 'glowing console bezels, coiled headset cables, and a paper coffee cup along the foreground desk rim',
      lightingAndAtmosphereEn: 'cool cyan monitor glow contrasting against pulsing amber warning indicators in a darkened control hall',
      anchorImagePath: '/tmp/slot_02.png',
      presentCharacterIds: ['char_nasa'],
      locationId: 'loc_nasa_1999',
      anchorCharacterIds: ['char_pirate_1790'],
      anchorLocationId: 'loc_ship_1790',
      assetLedger: {
        storyCharacters: [
          { id: 'char_pirate_1790', name: '1790海盗', appearanceEn: 'weathered 1790 Caribbean privateer in tricorne hat and linen shirt' },
          { id: 'char_nasa', name: '1999航天工程师', appearanceEn: 'modern 1999 aerospace engineer in short-sleeve white collared shirt and headset' },
        ],
        storyLocations: [
          { id: 'loc_ship_1790', name: '1790帆船', descriptionEn: 'wooden 1790 sailing ship deck on stormy Atlantic waves' },
          { id: 'loc_nasa_1999', name: '1999航天控制室', descriptionEn: 'tiered 1999 aerospace mission control room filled with CRT monitors and glowing orbital displays' },
        ],
      },
    });
    expect(crossSceneRes.qaGate.passed).toBe(true);
    expect(crossSceneRes.prompt).toContain(
      'Attached references lock the flat matte graphic anime ink-outline aesthetic, character turnaround designs, and color palette; stage a fresh camera angle and environment matching this beat.',
    );
    expect(crossSceneRes.prompt).toContain('clean graphic shapes');
    expect(crossSceneRes.prompt).toContain('no text, no subtitles, no watermarks');
    expect(crossSceneRes.prompt).toContain('modern 1999 aerospace engineer');
    expect(crossSceneRes.prompt).not.toContain('Caribbean privateer');

    // 3. End-to-end creator_prompt in CreatorWorld automatically wires slot_02 anchorCharacterIds / anchorLocationId
    const root = makeTmpDir();
    const ws = join(root, 'workspace');
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(root, 'runtime'),
      disableBackgroundTimers: true,
    });
    const store = new CreatorPostStore(ws);
    const taskId = 'dy_p42_cross_era';
    store.initTask({ track: 'douyin-companion', taskId, title: '跨时代防穿越测试' }, null);
    const tDir = store.taskDir('douyin-companion', taskId);
    const rawDir = join(tDir, 'raw');
    mkdirSync(rawDir, { recursive: true });
    const slot02Img = join(rawDir, 'slot_02.png');
    writeFileSync(slot02Img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    store.updateTask('douyin-companion', taskId, {
      cleanBaseImagePaths: { slot_02: slot02Img },
      qaReports: {
        slot_02: {
          passed: true,
          schemaVersion: 'v4_8dim',
          failedDimensions: [],
          dimensions: {} as never,
          rawSummary: 'ok',
          editInstruction: '',
          recommendTwoStepFallback: false,
        },
      },
    });
    persistStoryboardContract(tDir, {
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      storyStyle: 'painterly_cinema_concept',
      seriesTag: '人间观察',
      bgmMood: '轻悬疑',
      continuityLock: { xiOutfit: '浅雾灰开衫', environment: '多时代', lighting: '电影冷暖光' },
      captionCopy: { title: '测试标题', body: '第一行测试。\n第二行测试。\n第三行测试。\n第四行测试凑够四十个字以上。', tags: ['人间观察', '历史', '冷知识'] },
      visualBible: {
        anchorRoomEn: 'cozy wooden study desk',
        anchorOutfitEn: 'light mist-grey cardigan',
        paletteEn: 'warm amber and cool cobalt',
        worldToneEn: 'high-budget theatrical painterly concept art with expressive visible oil and gouache brushwork',
      },
      assetLedger: {
        storyCharacters: [
          { id: 'char_1790', name: '1790科学家', appearanceEn: '1790 French botanist in dark wool frock coat' },
          { id: 'char_1999', name: '1999工程师', appearanceEn: '1999 mission control engineer wearing white shirt and headset' },
        ],
        storyLocations: [
          { id: 'loc_1790', name: '1790帆船', descriptionEn: 'wooden 1790 Atlantic brigantine deck under storm clouds' },
          { id: 'loc_1999', name: '1999控制室', descriptionEn: '1999 NASA mission control hall lined with glowing monitor banks' },
        ],
      },
      slides: [
        {
          slotIndex: 1, role: 'anchor_cover', castMode: 'story_scene', frameKind: 'xi_anchor_opening', storyBeat: 'hook',
          shotType: '中近景书桌', ownerAction: '', xiExpression: '好奇', xiPoseAndAction: '前倾', xiExpressionEn: 'curious smile', xiPoseAndActionEn: 'leaning forward',
          compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '一把尺子居然横跨两百年？',
          sceneIntentEn: 'Xi leans forward at her warm wooden study desk.', foregroundPropEn: 'open notebook and brass lamp', lightingAndAtmosphereEn: 'warm desk lamp light',
        },
        {
          slotIndex: 2, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'setup',
          presentCharacterIds: ['char_1790'], locationId: 'loc_1790',
          shotType: '广角远景帆船', ownerAction: '', xiExpression: '', xiPoseAndAction: '',
          compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '一七九零年法国科学家带着铜砝码乘帆船跨越大西洋。',
          sceneIntentEn: 'Wide shot of the 1790 botanist gripping a brass cylinder on a stormy wooden sailing ship deck.', foregroundPropEn: 'wet hemp ropes and brass lantern', lightingAndAtmosphereEn: 'warm lantern glow against stormy indigo sea spray',
        },
        {
          slotIndex: 3, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'turn',
          presentCharacterIds: ['char_1790'], locationId: 'loc_1790',
          shotType: '特写甲板铜砝码', ownerAction: '', xiExpression: '', xiPoseAndAction: '',
          compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '大风卷着海浪拍上船舷，他死死护住怀里的公制标准器。',
          sceneIntentEn: 'Close-up over-the-shoulder angle of the 1790 botanist shielding the wooden box against crashing waves.', foregroundPropEn: 'splintered oak rail and sea mist droplets', lightingAndAtmosphereEn: 'amber deck lantern cutting through cool storm fog',
        },
        {
          slotIndex: 4, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'climax',
          presentCharacterIds: ['char_1999'], locationId: 'loc_1999',
          shotType: '俯拍航天控制大厅', ownerAction: '', xiExpression: '', xiPoseAndAction: '',
          compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '两百年后一九九九年航天控制室里，探测器因为单位换算错误坠毁。',
          sceneIntentEn: 'High-angle wide shot of modern 1999 flight controllers staring in shock at glowing telemetry displays.', foregroundPropEn: 'console switches and coiled headset wires', lightingAndAtmosphereEn: 'cool cyan monitor light and amber warning glow',
        },
      ],
    });

    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;
    const out3 = await promptTool.handler({ track: 'douyin-companion', taskId, slotKey: 'slot_03', castMode: 'story_scene' }, {} as never);
    const json3 = JSON.parse(typeof out3 === 'string' ? out3 : out3.text) as { prompt: string };
    expect(json3.prompt).toContain('Attached references lock the exact character turnaround designs, flat matte color blocking, hard-edged shadows, and same-location continuity');

    const out4 = await promptTool.handler({ track: 'douyin-companion', taskId, slotKey: 'slot_04', castMode: 'story_scene' }, {} as never);
    const json4 = JSON.parse(typeof out4 === 'string' ? out4 : out4.text) as { prompt: string };
    expect(json4.prompt).toContain('Attached references lock the flat matte graphic anime ink-outline aesthetic, character turnaround designs, and color palette');
    expect(json4.prompt).toContain('stage a fresh camera angle and environment matching this beat.');
  });

  it('prevents character injection on empty still-life shots, forces style_only anchor, and replaces opening open notebook default', async () => {
    expect(isEmptyStillLifeShot({ presentCharacterIds: [] })).toBe(true);
    expect(isEmptyStillLifeShot({ presentCharacterIds: ['char_a'], shotType: '静物空镜' })).toBe(false);
    expect(isEmptyStillLifeShot({ shotType: '静物空镜' })).toBe(true);
    expect(isEmptyStillLifeShot({ sceneIntentEn: 'An unoccupied wooden desk after the student leaves' })).toBe(true);

    const ledger = {
      storyCharacters: [
        { id: 'char_lead', name: 'Lead', appearanceEn: 'a weary researcher in a charcoal wool sweater and wire glasses' },
      ],
      storyLocations: [
        { id: 'loc_lab', name: 'Lab', descriptionEn: 'a quiet evening robotics workshop with warm timber workbenches', lightingEn: 'warm amber desk lamp light' },
      ],
    };

    // Even when locationId matches anchorLocationId, empty still-life must force style_only
    expect(resolveMiddleAnchorBindingMode({
      presentCharacterIds: [],
      locationId: 'loc_lab',
      anchorCharacterIds: ['char_lead'],
      anchorLocationId: 'loc_lab',
    })).toBe('style_only');

    const emptyCompiled = compileStoryVisualPrompt({
      storyFrameKind: 'story_world_illustration',
      shotType: '静物空镜',
      presentCharacterIds: [],
      locationId: 'loc_lab',
      anchorCharacterIds: ['char_lead'],
      anchorLocationId: 'loc_lab',
      anchorImagePath: '/tmp/slot_02.png',
      assetLedger: ledger,
      sceneIntentEn: 'An empty wooden lab desk holding a warm glowing prototype board and a ceramic mug',
      foregroundPropEn: 'coiled copper wire and a closed brass compass',
      lightingAndAtmosphereEn: 'soft golden tungsten key light fading into twilight blue shadows',
    });
    expect(emptyCompiled.prompt).toContain('a quiet still-life establishing shot with cinematic shallow depth of field');
    expect(emptyCompiled.prompt).toContain('The frame is a completely unoccupied still-life environment with zero human figures, silhouettes, or hands.');
    expect(emptyCompiled.prompt).not.toContain('weary researcher');
    expect(emptyCompiled.prompt).not.toContain('sole figures');
    expect(emptyCompiled.prompt).not.toContain('across faces, clothing folds');
    expect(emptyCompiled.prompt).not.toContain('focal figures');
    expect(emptyCompiled.prompt).not.toContain('era-accurate characters');
    expect(emptyCompiled.prompt).toContain('stage a completely unoccupied still-life environment from a fresh camera angle without copying characters or room layout');

    // Opening anchor default foreground prop uses clean graphic framing instead of open cream notebook
    const openingCompiled = compileStoryVisualPrompt({
      storyFrameKind: 'xi_anchor_opening',
      sceneIntentEn: 'Xi pauses thoughtfully beside her desk lamp before starting the story',
    });
    expect(openingCompiled.prompt).toContain('crisp graphic foreground framing elements');
    expect(openingCompiled.prompt).not.toContain('an open cream notebook');

    // End-to-end creator_prompt pass-through of explicit presentCharacterIds: []
    const root = makeTmpDir();
    const ws = join(root, 'workspace');
    const xiDir = join(ws, 'creator-ops', 'assets', 'characters', 'xi');
    mkdirSync(xiDir, { recursive: true });
    writeFileSync(join(xiDir, 'xi_douyin_daily_ref.png'), Buffer.from('png'));
    const store = new CreatorPostStore(ws);
    const taskId = 'dy_empty_still_01';
    store.initTask({ track: 'douyin-companion', taskId, title: '空镜测试', topic: '空镜测试', body: '正文' }, null);
    const taskDir = store.taskDir('douyin-companion', taskId);
    const slot01Path = join(taskDir, 'final', 'slot_01.png');
    const slot02Path = join(taskDir, 'final', 'slot_02.png');
    mkdirSync(join(taskDir, 'final'), { recursive: true });
    writeFileSync(slot01Path, Buffer.from('png1'));
    writeFileSync(slot02Path, Buffer.from('png2'));
    store.updateTask('douyin-companion', taskId, {
      finalImagePaths: [slot01Path, slot02Path],
      qaReports: {
        slot_01: {
          passed: true,
          failedDimensions: [],
          dimensions: {} as never,
          rawSummary: 'ok',
          editInstruction: '',
          recommendTwoStepFallback: false,
        },
        slot_02: {
          passed: true,
          failedDimensions: [],
          dimensions: {} as never,
          rawSummary: 'ok',
          editInstruction: '',
          recommendTwoStepFallback: false,
        },
      },
    });
    persistStoryboardContract(taskDir, {
      schemaVersion: 'douyin_storyboard_v3_0',
      contentFormat: 'story_video',
      storyStyle: 'painterly_cinema_concept',
      seriesTag: '人间观察',
      bgmMood: '轻悬疑',
      continuityLock: { environment: 'warm lab', lighting: 'amber tungsten', xiOutfit: 'wool sweater' },
      captionCopy: { title: '空镜测试', body: '第一行测试。\n第二行测试。\n第三行测试。\n第四行测试凑够四十个字以上。', tags: ['故事', '空镜', '测试'] },
      assetLedger: ledger,
      slides: [
        { slotIndex: 1, role: 'anchor_cover', castMode: 'story_scene', frameKind: 'xi_anchor_opening', storyBeat: 'hook', shotType: '中近景', ownerAction: '', xiExpression: '好奇', xiPoseAndAction: '前倾', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '开场。', sceneIntentEn: 'Xi leans forward at desk.' },
        { slotIndex: 2, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'setup', presentCharacterIds: ['char_lead'], locationId: 'loc_lab', shotType: '中景', ownerAction: '', xiExpression: '', xiPoseAndAction: '', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '研究员在桌前。', sceneIntentEn: 'The researcher examines a glowing board.' },
        { slotIndex: 3, role: 'emotion_detail', castMode: 'story_scene', frameKind: 'story_world_illustration', storyBeat: 'turn', presentCharacterIds: [], locationId: 'loc_lab', shotType: '静物空镜', ownerAction: '', xiExpression: '', xiPoseAndAction: '', compositionSafeArea: 'full bleed', overlayText: '', voiceoverLine: '人走后只剩桌上的旧笔记本。', sceneIntentEn: 'An empty wooden lab workbench with a closed notebook and cooling teacup.' },
      ],
    });
    const world = new CreatorWorld({
      modelLanguage: () => 'zh',
      readConfig: () => ({ ...DEFAULT_CREATOR_CONFIG, enabled: true }),
      workspaceDir: ws,
      runtimeDir: join(root, 'runtime'),
      disableBackgroundTimers: true,
    });
    const promptTool = world.tools().find((t) => t.name === 'creator_prompt')!;
    const res3 = await promptTool.handler({ track: 'douyin-companion', taskId, slotKey: 'slot_03', castMode: 'story_scene' }, {} as never);
    const json3 = JSON.parse(typeof res3 === 'string' ? res3 : res3.text) as { prompt: string };
    expect(json3.prompt).toContain('completely unoccupied still-life environment with zero human figures');
    expect(json3.prompt).not.toContain('weary researcher');
  });

  it('paginated Mode A album coherence explicitly informs VLM that page 1/2 lacks the closing anchor and lists exact anchor/middle slot numbers per page', async () => {
    const root = makeTmpDir();
    const pngBytes = Buffer.alloc(128, 0);
    pngBytes[0] = 0x89; pngBytes[1] = 0x50; pngBytes[2] = 0x4e; pngBytes[3] = 0x47;
    const sheetPath = join(root, 'contact_sheet.png');
    const dailyRefPath = join(root, 'xi_douyin_daily_ref.png');
    writeFileSync(sheetPath, pngBytes);
    writeFileSync(dailyRefPath, pngBytes);

    const capturedPrompts: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ content?: Array<{ type: string; text?: string }> }>;
      };
      capturedPrompts.push(
        (body.messages?.[0]?.content ?? [])
          .filter((p) => p.type === 'text')
          .map((p) => p.text ?? '')
          .join('\n'),
      );
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                hairLengthConsistent: true,
                earsConsistent: true,
                haloConsistent: true,
                xiPresenceMatchesPlan: true,
                npcCostumeAndPropConsistent: true,
                middleFramesZeroXiCameo: true,
                artStyleConsistent: true,
                blockers: [],
                notes: [],
                summary: 'ok',
              }),
            },
          }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    // Page 1/2 of a 17-slide Mode B video: slots 1..16 (Xi #1 + pure story #2..#16, NO closing anchor)
    const page1Res = await evaluateCreatorAlbumCoherence({
      contactSheetPath: sheetPath,
      xiIdentityReferencePath: dailyRefPath,
      title: '被高中生问成原始人',
      body: '测试17帧分页终审。',
      isStoryVideo: true,
      isModeAStoryWorld: true,
      slotNumbers: Array.from({ length: 16 }, (_, i) => i + 1),
      frameKinds: [
        'xi_anchor_opening',
        ...Array.from({ length: 15 }, () => 'story_world_illustration' as const),
      ],
      pageIndex: 1,
      totalPages: 2,
      totalSlides: 17,
      endpoint: { baseUrl: 'mock-vision-endpoint', model: 'mock-vlm' },
      fetchImpl: mockFetch,
    });
    expect(page1Res?.passed).toBe(true);
    expect(capturedPrompts[0]).toContain('第 1/2 页，全片共 17 帧');
    expect(capturedPrompts[0]).toContain('严禁把分页最后一格 #16 误当作全片尾帧');
    expect(capturedPrompts[0]).toContain('其中计划含曦帧为 #1');
    expect(capturedPrompts[0]).toContain('本页计划含曦帧（#1）');

    // Page 2/2 of a 17-slide Mode B video: slots [1, 2, 17] (Xi #1 & #17 + pure story #2)
    const page2Res = await evaluateCreatorAlbumCoherence({
      contactSheetPath: sheetPath,
      xiIdentityReferencePath: dailyRefPath,
      title: '被高中生问成原始人',
      body: '测试17帧分页终审。',
      isStoryVideo: true,
      isModeAStoryWorld: true,
      slotNumbers: [1, 2, 17],
      frameKinds: ['xi_anchor_opening', 'story_world_illustration', 'xi_anchor_closing'],
      pageIndex: 2,
      totalPages: 2,
      totalSlides: 17,
      endpoint: { baseUrl: 'mock-vision-endpoint', model: 'mock-vlm' },
      fetchImpl: mockFetch,
    });
    expect(page2Res?.passed).toBe(true);
    expect(capturedPrompts[1]).toContain('第 2/2 页，全片共 17 帧');
    expect(capturedPrompts[1]).toContain('其中计划含曦帧为 #1、#17');
    expect(capturedPrompts[1]).toContain('计划无曦故事帧为 #2');
  });
});
