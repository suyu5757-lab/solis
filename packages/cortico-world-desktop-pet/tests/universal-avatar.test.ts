import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error Browser-native module has no declaration file.
import { AVATAR_PERF_CONSTRAINTS, DEFAULT_EXPRESSION_MAP, DEFAULT_MOTION_MAP, detectAvatarFormat, parseVRMBuffer, parseLive2DModel3, resolveAvatarAction, UniversalAvatarRenderer } from '../web/universal-avatar.js';
// @ts-expect-error Browser-native module has no declaration file.
import { preloadedLive2DLoader, Live2DCubismAdapter, SAFE_PARAM_CLAMPS } from '../web/live2d-cubism.js';
// @ts-expect-error Browser-native module has no declaration file.
import { MotionTransitionController, createFallToDizzyChain, createFallToLandChain, createJumpCycleChain, createLocomotionStopChain, createPostureBridgeChain } from '../web/motion-transitions.js';
// @ts-expect-error Browser-native module has no declaration file.
import { easeOutBack, sampleKeyframeTrack, fourBeatEnvelope, sampleMotionBoneOverrides, sampleSceneBoneOverrides, sampleTouchBoneOverrides, sampleTransitionBoneOverrides } from '../web/motion-curves.js';
// @ts-expect-error Browser-native module has no declaration file.
import { sanitizeTouchReaction } from '../web/body-host.js';

function glb(json: object) {
  const bytes = Buffer.from(JSON.stringify(json));
  const len = Math.ceil(bytes.length / 4) * 4;
  const b = Buffer.alloc(20 + len, 32);
  b.writeUInt32LE(0x46546c67, 0); b.writeUInt32LE(2, 4); b.writeUInt32LE(b.length, 8);
  b.writeUInt32LE(len, 12); b.writeUInt32LE(0x4e4f534a, 16); bytes.copy(b, 20);
  return b;
}

describe('universal avatars', () => {
  it('detects VRM and model3 URLs while preserving legacy packs', () => {
    expect(detectAvatarFormat('https://example.test/Avatar.VRM?x=1')).toBe('vrm');
    expect(detectAvatarFormat('/model.model3.json#v')).toBe('live2d-v3');
    expect(detectAvatarFormat('/model.json')).toBeNull();
  });

  it('parses GLB2, VRM0 and VRM1 catalogs from a buffer slice', () => {
    for (const [extensions, vrmSpec] of [[{}, 'gltf'], [{ VRM: { blendShapeMaster: { blendShapeGroups: [{ presetName: 'Joy' }] } } }, '0.x'], [{ VRMC_vrm: { expressions: { preset: { happy: {} } } } }, '1.0']] as const) {
      const b = glb({ asset: { version: '2.0' }, extensions });
      const padded = Buffer.concat([Buffer.alloc(13), b]);
      expect(parseVRMBuffer(padded.subarray(13))).toMatchObject({ format: 'vrm', vrmSpec });
    }
  });

  it('rejects short, invalid-version, truncated and invalid-JSON payloads', () => {
    expect(() => parseVRMBuffer(Buffer.alloc(3))).toThrow();
    const b = glb({ asset: { version: '2.0' } }); b.writeUInt32LE(1, 4);
    expect(() => parseVRMBuffer(b)).toThrow(/version/);
    b.writeUInt32LE(2, 4);
    expect(() => parseVRMBuffer(b.subarray(0, b.length - 4))).toThrow(/truncated/);
    b[20] = 33; expect(() => parseVRMBuffer(b)).toThrow();
  });

  it('parses Live2D references and rejects a bad moc3 header', () => {
    const m = { Version: 3, FileReferences: { Moc: 'model.moc3', Textures: ['texture.png'], Expressions: [{ Name: 'Smile', File: 'smile.exp3.json' }], Motions: { Wave: [{ File: 'wave.motion3.json' }] } }, Groups: [{ Name: 'EyeBlink' }, { Name: 'LipSync' }] };
    expect(parseLive2DModel3(m, { mocBuffer: Buffer.from('MOC3'), motions: { 'wave.motion3.json': { Meta: { Duration: 2 } } } })).toMatchObject({ mocValid: true, disabledGroups: ['EyeBlink', 'LipSync'] });
    expect(() => parseLive2DModel3(m, { mocBuffer: Buffer.from('BAD!') })).toThrow(/header/);
  });

  it('resolves all 28 expressions and 18 finite motions, including persistent poses and facing changes', () => {
    expect(Object.keys(DEFAULT_EXPRESSION_MAP)).toHaveLength(28);
    expect(Object.keys(DEFAULT_MOTION_MAP)).toHaveLength(18);
    for (const word of Object.keys(DEFAULT_EXPRESSION_MAP)) for (const parsed of [{ format: 'vrm', vrmSpec: '0.x' }, { format: 'vrm', vrmSpec: '1.0' }, { format: 'live2d-v3', expressions: {} }]) {
      expect(resolveAvatarAction(word, { parsed }).target).toEqual(expect.any(String));
    }
    for (const word of Object.keys(DEFAULT_MOTION_MAP)) {
      const action = resolveAvatarAction(word);
      for (const t of [0, 0.25, 0.5, 0.75, 1]) expect(Object.values(action.pose(t)).every(Number.isFinite)).toBe(true);
    }
    expect(resolveAvatarAction('sit').lasting).toBe(true);
    expect(resolveAvatarAction('sleep').lasting).toBe(true);
    expect(resolveAvatarAction('turn').flipFacing).toBe(true);
  });

  it('keeps disabled automatic features and performs no redraws after the initial idle frame', () => {
    expect(AVATAR_PERF_CONSTRAINTS).toEqual({ autoBlink: false, gazeTracking: false, pcmLipSync: false, idleMicroMotion: false });
    const renderer = new UniversalAvatarRenderer();
    renderer.dirty = false;
    const render = vi.spyOn(renderer, '_render');
    for (let i = 0; i < 3600; i++) renderer.step(1 / 60);
    expect(render).not.toHaveBeenCalled();
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
  });

  it('freezes completed lasting poses until the next explicit action', () => {
    const renderer = new UniversalAvatarRenderer();
    const render = vi.spyOn(renderer, '_render');
    renderer.do('sit');
    for (let i = 0; i < 120; i++) renderer.step(1 / 60);
    const frames = render.mock.calls.length;
    const box = renderer.layout().box;
    for (let i = 0; i < 3600; i++) renderer.step(1 / 60);
    expect(render.mock.calls.length).toBe(frames);
    expect(renderer.layout()).toMatchObject({ moving: false, mode: 'sit', box });
    renderer.do('stand'); renderer.step(1 / 60);
    expect(render.mock.calls.length).toBeGreaterThan(frames);
    renderer.dispose();
  });

  it('resolves preloaded binary, expression, motion and pose data without permitting missing assets', async () => {
    const mocBuffer = new ArrayBuffer(4);
    const expression = { Parameters: [{ Id: 'ParamMouthForm', Value: 1 }] };
    const motion = { Meta: { Duration: 2 }, Curves: [] };
    const pose = { Groups: [] };
    const load = preloadedLive2DLoader('http://127.0.0.1/packs/fixture/model.model3.json', { moc: 'model.moc3' }, {
      mocBuffer, expressions: { 'smile.exp3.json': expression }, motions: { 'wave.motion3.json': motion }, poseFile: 'model.pose3.json', pose,
    });
    for (const [url, value] of [['model.moc3', mocBuffer], ['smile.exp3.json', expression], ['wave.motion3.json', motion], ['model.pose3.json', pose]]) {
      expect(await load({ url })).toBe(value);
    }
    expect(await load({ url: 'model.moc3', settings: { resolveURL: (p: string) => `http://127.0.0.1/packs/fixture/${p}` } })).toBe(mocBuffer);
    await expect(load({ url: 'http://other.example.test/private.moc3' })).rejects.toThrow(/not preloaded/);
    await expect(load({ url: 'missing.motion3.json' })).rejects.toThrow(/not preloaded/);
  });

  it('rejects atlas-only Live2D loading instead of reporting a rendered model', async () => {
    const renderer = new UniversalAvatarRenderer();
    await expect(renderer.loadModel('model.model3.json', { format: 'live2d-v3', manifest: { FileReferences: { Textures: ['atlas.png'] } } })).rejects.toThrow(/Cubism renderer/);
    const adapter = new Live2DCubismAdapter();
    await expect(adapter.load({ mocValid: false }, {}, [], {})).rejects.toThrow(/valid preloaded moc3/);
    adapter.dispose(); adapter.dispose();
    expect(adapter.needsUpdate).toBe(false);
  });

  it('installs dense drawables.renderOrders shim for Cubism Core 6.x models with offscreens', async () => {
    const rawModel = {
      drawables: { count: 3 } as { count: number; renderOrders?: Int32Array },
      offscreens: { count: 1 },
      getRenderOrders: () => new Int32Array([3, 0, 2, 1]),
    };
    const fakeCoreModel = { _model: rawModel, setParameterValueById: vi.fn() };
    const fakeInternal = {
      coreModel: fakeCoreModel,
      width: 500,
      height: 500,
      motionManager: { groups: { idle: 'Idle' }, stopAllMotions: vi.fn(), on: vi.fn(), expressionManager: { resetExpression: vi.fn() } },
      on: vi.fn(),
    };
    class FakeModel {
      internalModel = fakeInternal;
      anchor = { set: vi.fn() };
      position = { set: vi.fn() };
      scale = { set: vi.fn() };
      update = vi.fn();
      destroy = vi.fn();
    }
    const runtime = {
      config: { sound: true },
      Live2DLoader: { load: null as unknown },
      Live2DModel: FakeModel,
      Live2DFactory: { setupLive2DModel: vi.fn(async () => {}) },
      Renderer: class { screen = { width: 1, height: 1 }; resize = vi.fn(); render = vi.fn(); destroy = vi.fn(); },
      Container: class { addChild = vi.fn(); destroy = vi.fn(); },
      MotionPriority: { FORCE: 3 },
    };
    (globalThis as Record<string, unknown>).Live2DCubismCore = {};
    try {
      const adapter = new Live2DCubismAdapter({ runtimeLoader: async () => runtime });
      const manifest = { Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } };
      const parsed = parseLive2DModel3(manifest, { mocBuffer: Buffer.from('MOC3') });
      await adapter.load(parsed, { mocBuffer: Buffer.from('MOC3'), expressions: {}, motions: {} }, [], {
        canvas: { ownerDocument: {} },
        bounds: () => ({ W: 400, H: 400 }),
        manifest,
        modelUrl: 'http://127.0.0.1/packs/test/m.model3.json',
        textureUrls: ['http://127.0.0.1/packs/test/t.png'],
      });
      expect(Array.from(rawModel.drawables.renderOrders!)).toEqual([2, 0, 1]);
      adapter.dispose();
    } finally {
      delete (globalThis as Record<string, unknown>).Live2DCubismCore;
    }
  });

  it('resolves and applies baseParameters and hyphenated schemeParameters cleanly', async () => {
    const calls: Array<[string, Record<string, number>]> = [];
    const fakeAdapter = {
      load: vi.fn(async () => {}),
      setBaseParameters: vi.fn((p: Record<string, number>) => calls.push(['base', p])),
      setSchemeParameters: vi.fn((p: Record<string, number>) => calls.push(['scheme', p])),
      render: vi.fn(),
      update: vi.fn(() => false),
      dispose: vi.fn(),
    };
    const renderer = new UniversalAvatarRenderer({
      live2dAdapter: fakeAdapter,
      scheme: 'chibi-shark-game',
      baseParameters: { fase80: 1 },
      schemeParameters: {
        chibi: { fase88: 1, fase89: 1 },
        shark: { fase79: 1 },
        game: { fase99: 1 },
      },
    });
    const manifest = { Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'] } };
    await renderer.loadModel('http://127.0.0.1/packs/x/m.model3.json', {
      format: 'live2d-v3', manifest, extras: { mocBuffer: Buffer.from('MOC3') }, textureUrls: ['http://127.0.0.1/packs/x/t.png'],
    });
    expect(calls[0]).toEqual(['base', { fase80: 1 }]);
    expect(calls[1]).toEqual(['scheme', { fase88: 1, fase89: 1, fase79: 1, fase99: 1 }]);
    await renderer.setScheme('full-star-none');
    expect(calls[2]).toEqual(['scheme', {}]);
    renderer.dispose();
  });

  it('supports vivid/balanced/eco adaptive profiles, spatial moves (dock/window_top/folder/point_at), and activity director', async () => {
    const propsHistory: Array<string | null> = [];
    const profileHistory: string[] = [];
    const throttledHistory: boolean[] = [];
    const fakeAdapter = {
      load: vi.fn(async () => {}),
      setMotionProfile: vi.fn((p: string) => profileHistory.push(p)),
      setThrottled: vi.fn((t: boolean) => throttledHistory.push(t)),
      setBaseParameters: vi.fn(),
      setSchemeParameters: vi.fn(),
      setActiveProp: vi.fn((p: string | null) => propsHistory.push(p)),
      setOverrideParameters: vi.fn(),
      setGaze: vi.fn(),
      triggerTalkPulse: vi.fn(),
      playMotion: vi.fn(),
      setExpression: vi.fn(),
      spawnSparkles: vi.fn(),
      render: vi.fn(),
      update: vi.fn(() => false),
      dispose: vi.fn(),
    };
    const events: Array<{ kind: string; detail: unknown }> = [];
    const renderer = new UniversalAvatarRenderer({
      motionProfile: 'vivid',
      live2dAdapter: fakeAdapter,
      bounds: () => ({
        W: 1200, H: 800, floorY: 740, S: 0.42,
        ledges: [{ x0: 100, x1: 700, y: 200 }],
        windows: [{ id: 'w1', x0: 100, y0: 200, x1: 700, y1: 680, active: true }],
      }),
      emit: (kind: string, detail: unknown) => events.push({ kind, detail }),
    });

    renderer.setSystemState({ onBattery: true, batteryAutoBalance: true });
    expect(renderer.effectiveProfile).toBe('balanced');
    renderer.setSystemState({ onBattery: false, fullscreen: true });
    expect(renderer.effectiveProfile).toBe('vivid');
    expect(throttledHistory.at(-1)).toBe(true);
    renderer.setSystemState({ fullscreen: false });

    renderer.setDesktopMap({
      dock: { x: 200, y: 730, w: 800, h: 66 },
      dockIcons: [{ title: 'Finder', x: 220, y: 734, w: 54, h: 54 }],
      desktopIcons: [{ name: 'Projects', kind: 'AXImage', x: 900, y: 180, w: 72, h: 72 }],
    });
    expect(renderer.move({ to: 'dock', run: false, params: { posture: 2, slot: 0 } }, 'm1')).toBe(true);
    for (let i = 0; i < 400; i++) renderer.step(1 / 30);
    expect(renderer.posture).toBe('lie');
    expect(events.some((e) => e.kind === 'arrived' && (e.detail as { walkId: string }).walkId === 'm1')).toBe(true);

    expect(renderer.move({ to: 'point_at', run: true, params: { x: 50, y: 40 } }, 'm2')).toBe(true);
    for (let i = 0; i < 110; i++) renderer.step(1 / 30);
    expect(renderer.perch?.kind).toBe('point_at');
    expect(propsHistory).toContain('pointer_star');
    renderer.setCursor({ x: renderer.x, y: renderer.y - 40 });
    expect(renderer.perch).toBeNull();

    renderer.setActivityScene('phone_browse');
    expect(propsHistory.at(-1)).toBe('phone');
    renderer.setActivityScene('desk_work');
    expect(propsHistory.at(-1)).toBe('desk_laptop');
    renderer.set({ dialogOpen: true });
    expect(propsHistory.at(-1)).toBeNull();

    // M5 playful mode: off by default, enabled via switch, aborted immediately by Esc or fast cursor flick
    renderer.set({ dialogOpen: false });
    expect(renderer.triggerPlayfulToy()).toBe(false);
    renderer.set({ playfulMode: true });
    expect(renderer.triggerPlayfulToy()).toBe(true);
    expect(propsHistory.at(-1)).toBe('toy_star');
    renderer.set({ cancelPlayful: true });
    expect(renderer.playfulActive).toBe(false);
    renderer.dispose();
  });

  it('v3.1: auto-resets temporary expressions after 3.2s, locks 2.5x scale inside screen bounds, and yields pose overlays on dialog/expression', async () => {
    const exprHistory: string[] = [];
    const poseHistory: Array<string | null> = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setExpression: (name: string) => { exprHistory.push(name); },
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseHistory.push(id); },
      setActiveProp: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({ W: 1200, H: 800, floorY: 750, maxY: 796, S: 0.42 * 2.5 }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      schemeVisibleBounds: {
        xifull: { topRatio: 0.25, bottomRatio: 0.96, halfWidthRatio: 0.29 },
      },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // 2.5x scale screen-bounds lock: walking to extreme edges stays strictly inside viewport
    renderer.walk(0, true, 'edge-l');
    for (let i = 0; i < 200; i++) renderer.step(1 / 30);
    const layL = renderer.layout();
    expect(layL.box.x).toBeGreaterThanOrEqual(0);
    renderer.walk(1200, true, 'edge-r');
    for (let i = 0; i < 250; i++) renderer.step(1 / 30);
    const layR = renderer.layout();
    expect(layR.box.x + layR.box.w).toBeLessThanOrEqual(1200);

    // 3.2s expression auto-reset back to neutral (open eyes)
    renderer.onPetAct('happy');
    expect(renderer.expression).toBe('happy');
    for (let i = 0; i < 110; i++) renderer.step(1 / 30); // ~3.67s
    expect(renderer.expression).toBe('neutral');
    expect(exprHistory.at(-1)).toBe('neutral');

    // Pose overlay activates for sit, stays active on dialogOpen (v3.3.1), and yields on listening
    renderer.onPetAct('sit');
    expect(poseHistory.at(-1)).toBe('sit');
    renderer.set({ dialogOpen: true });
    expect(poseHistory.at(-1)).toBe('sit');
    renderer.set({ listening: true });
    expect(poseHistory.at(-1)).toBeNull();
    renderer.dispose();
  });

  it('strictly prevents screen clipping on all 4 edges at 3.0x scale during drag, upward throw, and top-folder climb, and bounces/recovers on drop', async () => {
    const overridesHistory: Array<Record<string, number>> = [];
    const motionsHistory: string[] = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: (p: Record<string, number>) => { overridesHistory.push({ ...p }); },
      setExpression: () => {},
      playMotion: (m: string | { group: string }) => { motionsHistory.push(typeof m === 'string' ? m : m.group); },
      setPoseOverlay: () => {},
      setActiveProp: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({ W: 1000, H: 600, floorY: 560, maxY: 596, S: 0.42 * 3.0 }),
      motionProfile: 'vivid',
      scale: 1.95,
      offsetY: 16,
      scheme: 'xifull',
      schemeVisibleBounds: {
        xifull: { topRatio: 0.16, bottomRatio: 0.96, halfWidthRatio: 0.35 },
      },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // Tight 4-circle hitbox (including feet): rejects empty space beside the slender silhouette
    const hits = renderer.layout().hit;
    expect(hits.length).toBe(4);
    expect(renderer._hitPoint({ x: renderer.x + 220, y: renderer.y - 120 })).toBe(false);

    // Drag off top-left and bottom-right corners at 3.0x scale (grab grabbable head circle): must stay strictly inside [0,W] x [0,H]
    const hit = hits[0];
    renderer.pointer('down', { x: hit.x, y: hit.y, t: 0 });
    renderer.pointer('move', { x: -500, y: -500, t: 30 });
    const topLeft = renderer.layout().box;
    expect(topLeft.x).toBeGreaterThanOrEqual(0);
    expect(topLeft.y).toBeGreaterThanOrEqual(0);

    renderer.pointer('move', { x: 1800, y: 1200, t: 60 });
    const botRight = renderer.layout().box;
    expect(botRight.x + botRight.w).toBeLessThanOrEqual(1000);
    expect(botRight.y + botRight.h).toBeLessThanOrEqual(600);

    // Upward throw (fresh velocity window >110ms) must bounce off ceiling and then bounce + recover on floor
    renderer.pointer('move', { x: 500, y: 380, t: 220 });
    renderer.pointer('move', { x: 500, y: 180, t: 245 });
    renderer.pointer('up', { x: 500, y: 180, t: 245 });
    let bounced = false;
    const seenTransitions = new Set<string>();
    for (let i = 0; i < 180; i++) {
      renderer.step(1 / 30);
      const box = renderer.layout().box;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.h).toBeLessThanOrEqual(600);
      if (renderer.fallState && (renderer.fallState.bounces ?? 0) > 0) bounced = true;
      if (renderer.transition?.activeChainName()) seenTransitions.add(renderer.transition.activeChainName());
    }
    expect(bounced).toBe(true);
    expect(motionsHistory).not.toContain('Jump');
    expect(seenTransitions.has('fall_to_dizzy') || seenTransitions.has('fall_to_land')).toBe(true);

    // Walk drives torso turn + head look + leg stride parameters
    renderer.walk(850, false, 'stride-check');
    for (let i = 0; i < 20; i++) renderer.step(1 / 30);
    expect(overridesHistory.some((o) => Math.abs(o.ParamBodyAngleX ?? 0) > 1 && Math.abs(o.ParamBodyAngleX2 ?? 0) > 0.05)).toBe(true);
    renderer.dispose();
  });

  it('cycles walk_1..walk_4 pose overlays during walking and returns to Live2D on arrival or dialog', async () => {
    const poseHistory: Array<string | null> = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setExpression: () => {},
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseHistory.push(id); },
      setActiveProp: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({ W: 1200, H: 800, floorY: 750, maxY: 796, S: 0.42 * 2.0 }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      poses: {
        walk_1: { file: 'poses/walk_1.png' },
        walk_2: { file: 'poses/walk_2.png' },
        walk_3: { file: 'poses/walk_3.png' },
        walk_4: { file: 'poses/walk_4.png' },
      },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    renderer.place(250, 1);
    renderer.walk(750, false, 'wc1');
    for (let i = 0; i < 60; i++) renderer.step(1 / 30);
    const walkedFrames = new Set(poseHistory.filter((p) => typeof p === 'string' && p.startsWith('walk_')));
    expect(walkedFrames.size).toBeGreaterThanOrEqual(3);

    // Stay on 2D walk overlay when dialog opens (v3.3.1), and yield to Live2D when listening starts
    renderer.set({ dialogOpen: true });
    expect(poseHistory.at(-1)?.startsWith('walk_')).toBe(true);
    renderer.set({ listening: true });
    expect(poseHistory.at(-1)).toBeNull();
    renderer.dispose();
  });

  it('adapts bubble and hover-button anchors across stand, sit, lie, climb, point, and expr: showcase triggers', async () => {
    const exprHistory: string[] = [];
    const poseHistory: Array<string | null> = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setExpression: (name: string) => { exprHistory.push(name); },
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseHistory.push(id); },
      setActiveProp: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({ W: 1400, H: 900, floorY: 840, maxY: 896, S: 0.42 * 1.8 }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      expressionMap: { dizzy: 'dizzy', tongue: 'tongue', happy: 'happy' },
      poses: {
        sit: { file: 'poses/full_sit.png', scale: 0.88 },
        sit_1: { file: 'poses/sit_1.png', scale: 0.90 },
        lie: { file: 'poses/full_lie.png', scale: 0.44 },
        climb: { file: 'poses/full_climb.png', scale: 0.96 },
        point: { file: 'poses/full_point.png', scale: 1.0 },
      },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    renderer.place(700, 1);
    for (let i = 0; i < 30; i++) renderer.step(1 / 30);
    const standLay = renderer.layout();
    expect(standLay.side.layout).toBe('column');

    // Sit lowers both bubble.y and side.y significantly to hug seated silhouette
    renderer.do('sit');
    for (let i = 0; i < 45; i++) renderer.step(1 / 30);
    const sitLay = renderer.layout();
    expect(sitLay.bubble.y).toBeGreaterThan(standLay.bubble.y + 40);
    expect(sitLay.side.y).toBeGreaterThan(standLay.side.y + 30);

    // Lie switches hover buttons to compact horizontal row and drops bubble.y even further
    renderer.do('lie');
    for (let i = 0; i < 45; i++) renderer.step(1 / 30);
    const lieLay = renderer.layout();
    expect(lieLay.side.layout).toBe('row');
    expect(lieLay.bubble.y).toBeGreaterThan(sitLay.bubble.y + 10);

    // Climb on left edge opens both bubble and side buttons toward the right (away from left wall)
    renderer.place(120, 1);
    renderer.do('climb');
    for (let i = 0; i < 15; i++) renderer.step(1 / 30);
    const climbLay = renderer.layout();
    expect(climbLay.bubble.prefer).toBe('right');
    expect(climbLay.side.prefer).toBe('right');
    expect(poseHistory.at(-1)).toBe('climb');

    // Point keeps hover buttons opposite of facing hand
    renderer.place(700, 1);
    renderer.do('point');
    for (let i = 0; i < 15; i++) renderer.step(1 / 30);
    const pointLay = renderer.layout();
    expect(pointLay.side.prefer).toBe('left');
    expect(poseHistory.at(-1)).toBe('point');

    // Showcase expression prefix triggers dizzy expression without starting dizzy fall motion
    renderer.do('stand');
    renderer.do('expr:dizzy');
    expect(exprHistory.at(-1)).toBe('dizzy');
    expect(renderer.activeMotion?.id).not.toBe('dizzy');
    renderer.dispose();
  });

  it('supports both Shimeji window-edge climb (Mode A) and crouch-parabola jump (Mode B) onto window ledges', async () => {
    const stagesClimb = new Set<string>();
    const stagesJump = new Set<string>();
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setExpression: () => {},
      playMotion: () => {},
      setPoseOverlay: () => {},
      setActiveProp: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({
        W: 1400, H: 900, floorY: 840, maxY: 896, S: 0.42 * 1.6,
        ledges: [{ x0: 420, x1: 1020, y: 420 }],
        windows: [{ id: 'w1', x0: 420, y0: 420, x1: 1020, y1: 800, active: true }],
      }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // Mode A: climb along window side edge -> mantle hop -> walk along ledge -> sit
    renderer.place(320, 1);
    renderer.move({ to: 'window-top', run: false, params: { style: 'climb' } }, 'm-climb');
    for (let i = 0; i < 360; i++) {
      if (renderer.navPlan?.stage) stagesClimb.add(renderer.navPlan.stage);
      renderer.step(1 / 30);
    }
    expect(stagesClimb.has('approach_edge')).toBe(true);
    expect(stagesClimb.has('climb_edge')).toBe(true);
    expect(stagesClimb.has('mantle_hop')).toBe(true);
    expect(stagesClimb.has('walk_ledge')).toBe(true);
    expect(renderer.posture).toBe('sit');
    expect(Math.abs(renderer.y - 420)).toBeLessThanOrEqual(4);

    // Mode B: crouch anticipation -> gravity parabolic arc_jump clearing above ledge apex -> sit
    renderer.y = 840;
    renderer.perch = null;
    renderer.place(580, 1);
    let minArcY = Infinity;
    renderer.move({ to: 'window-top', run: false, params: { style: 'jump' } }, 'm-jump');
    for (let i = 0; i < 180; i++) {
      if (renderer.navPlan?.stage) stagesJump.add(renderer.navPlan.stage);
      if (renderer.navPlan?.stage === 'arc_jump') minArcY = Math.min(minArcY, renderer.y);
      renderer.step(1 / 30);
    }
    expect(stagesJump.has('crouch')).toBe(true);
    expect(stagesJump.has('arc_jump')).toBe(true);
    // Apex must arc visibly above the target ledge before landing down onto it
    expect(minArcY).toBeLessThan(420 - 20);
    expect(renderer.posture).toBe('sit');
    expect(Math.abs(renderer.y - 420)).toBeLessThanOrEqual(4);
    renderer.dispose();
  });

  it('audits all Action Showcase buttons: postures, motions from sit/lie, scenes/props, and 21 expressions', async () => {
    const propsHistory: Array<string | null> = [];
    const exprHistory: string[] = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setExpression: (name: string) => { exprHistory.push(name); },
      playMotion: () => {},
      setPoseOverlay: () => {},
      setActiveProp: (id: string | null) => { propsHistory.push(id); },
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({ W: 1400, H: 900, floorY: 840, maxY: 896, S: 0.42 * 1.8 }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      expressionMap: {
        neutral: 'neutral', happy: 'happy', wink: 'wink', love: 'love', shy: 'shy',
        surprised: 'surprised', angry: 'angry', sad: 'sad', sleepy: 'sleepy', thinking: 'thinking',
        smug: 'smug', pout: 'pout', worried: 'worried', determined: 'determined', flustered: 'flustered',
        scared: 'scared', excited: 'excited', cry: 'cry', confused: 'confused', dizzy: 'dizzy', tongue: 'tongue',
      },
      poses: { lie: { file: 'poses/full_lie.png', scale: 0.44 }, sit: { file: 'poses/full_sit.png', scale: 0.88 } },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // Lie down -> verify headX is on the head side (left when facing=+1) and sideX on the opposite side (clear of bubble!)
    renderer.place(700, 1);
    renderer.do('lie');
    for (let i = 0; i < 40; i++) renderer.step(1 / 30);
    const lieLay = renderer.layout();
    expect(lieLay.bubble.x).toBeLessThan(700);
    expect(lieLay.side.x).toBeGreaterThan(700);

    // Triggering a standing motion (wave / dance / jump) while lying exits lie posture immediately
    renderer.do('wave');
    expect(renderer.posture).toBe('stand');
    expect(renderer.activeMotion?.id).toBe('wave');

    // Triggering sit cancels an ongoing walk immediately
    renderer.walk(1100, false, 'w-cancel');
    expect(renderer.walkState).not.toBeNull();
    renderer.do('sit');
    expect(renderer.walkState).toBeNull();
    expect(renderer.posture).toBe('sit');

    // All real scene triggers activate their matching props
    renderer.setActivityScene('desk_work');
    expect(propsHistory.at(-1)).toBe('desk_laptop');
    renderer.setActivityScene('phone_browse');
    expect(propsHistory.at(-1)).toBe('phone');
    expect(renderer.posture).toBe('stand');
    renderer.setActivityScene(null);
    expect(propsHistory.at(-1)).toBeNull();

    // All 21 showcase expressions trigger cleanly via expr:<name>
    for (const ex of ['happy', 'wink', 'love', 'shy', 'surprised', 'angry', 'sad', 'sleepy', 'thinking', 'smug', 'pout', 'worried', 'determined', 'flustered', 'scared', 'excited', 'cry', 'confused', 'dizzy', 'tongue', 'neutral']) {
      expect(renderer.do(`expr:${ex}`)).toBe(true);
      expect(exprHistory.at(-1)).toBe(ex);
    }
    renderer.dispose();
  });

  it('v3.3 M1: evaluates Live2D physics once inside beforeModelUpdate after master inputs and before post-physics bones & bodyLock', async () => {
    const timeline: string[] = [];
    const paramValues: Record<string, number> = {};
    const fakeCoreModel = {
      _model: {
        parameters: {
          count: 4,
          ids: ['ParamAngleX2', 'ParamBodyAngleX', 'Param175', 'fase80'],
          minimumValues: [-30, -10, -1, 0],
          maximumValues: [30, 10, 1, 1],
          defaultValues: [0, 0, 0, 0],
        },
      },
      getParameterValueById: vi.fn((id: string) => paramValues[id] ?? 0),
      setParameterValueById: vi.fn((id: string, val: number) => {
        paramValues[id] = val;
        if (id === 'ParamAngleX2' || id === 'Param175' || id === 'fase80') timeline.push(`set:${id}`);
      }),
      addParameterValueById: vi.fn((id: string, delta: number) => {
        paramValues[id] = (paramValues[id] ?? 0) + delta;
        if (id === 'ParamAngleX2' || id === 'Param175') timeline.push(`add:${id}`);
      }),
    };
    const fakePhysics = {
      evaluate: vi.fn((_core: unknown, dt: number) => {
        timeline.push(`physics:${dt.toFixed(3)}`);
        // Simulate physics chain writing torso sway from ParamAngleX2
        paramValues.ParamBodyAngleX = 6.0;
      }),
    };
    const listeners: Record<string, Array<() => void>> = {};
    const fakeInternal = {
      coreModel: fakeCoreModel,
      physics: fakePhysics as unknown,
      width: 500,
      height: 500,
      motionManager: { groups: { idle: 'Idle' }, stopAllMotions: vi.fn(), on: vi.fn(), expressionManager: { resetExpression: vi.fn() } },
      on: vi.fn((ev: string, fn: () => void) => { (listeners[ev] ??= []).push(fn); }),
    };
    class FakeModel {
      internalModel = fakeInternal;
      anchor = { set: vi.fn() };
      position = { set: vi.fn() };
      scale = { set: vi.fn() };
      update = vi.fn(() => { for (const fn of listeners.beforeModelUpdate ?? []) fn(); });
      destroy = vi.fn();
    }
    const runtime = {
      config: { sound: true },
      Live2DLoader: { load: null as unknown },
      Live2DModel: FakeModel,
      Live2DFactory: { setupLive2DModel: vi.fn(async () => {}) },
      Renderer: class { screen = { width: 1, height: 1 }; resize = vi.fn(); render = vi.fn(); destroy = vi.fn(); },
      Container: class { addChild = vi.fn(); destroy = vi.fn(); },
      MotionPriority: { FORCE: 3 },
    };
    (globalThis as Record<string, unknown>).Live2DCubismCore = {};
    try {
      const adapter = new Live2DCubismAdapter({ runtimeLoader: async () => runtime, motionProfile: 'vivid' });
      const manifest = { Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'], Physics: 'p.physics3.json' } };
      const parsed = parseLive2DModel3(manifest, { mocBuffer: Buffer.from('MOC3') });
      await adapter.load(parsed, { mocBuffer: Buffer.from('MOC3'), expressions: {}, motions: {}, physics: { PhysicsSettings: [] }, physicsFile: 'p.physics3.json' }, [], {
        canvas: { ownerDocument: {} },
        bounds: () => ({ W: 400, H: 400 }),
        manifest,
        modelUrl: 'http://127.0.0.1/packs/test/m.model3.json',
        textureUrls: ['http://127.0.0.1/packs/test/t.png'],
      });

      // Must keep internal.physics undefined to prevent pixi-live2d-display L5432 premature evaluate
      expect(fakeInternal.physics).toBeUndefined();
      // Initial model.update(1) & setBaseParameters must not fire physics with synthetic dt
      adapter.setBaseParameters({ fase80: 1 });
      expect(fakePhysics.evaluate).not.toHaveBeenCalled();

      timeline.length = 0;
      adapter.setOverrideParameters({ ParamAngleX2: 18, Param175: -0.9, _bodyLock: 1 });
      adapter.update(1 / 30);
      expect(fakePhysics.evaluate).toHaveBeenCalledTimes(1);
      const physIdx = timeline.findIndex((t) => t.startsWith('physics:'));
      const preIdx = timeline.findIndex((t) => t === 'set:ParamAngleX2' || t === 'add:ParamAngleX2');
      const postArmIdx = timeline.findIndex((t) => t === 'set:Param175' || t === 'add:Param175');
      const baseIdx = timeline.lastIndexOf('set:fase80');
      expect(preIdx).toBeGreaterThanOrEqual(0);
      expect(physIdx).toBeGreaterThan(preIdx);
      expect(postArmIdx).toBeGreaterThan(physIdx);
      expect(baseIdx).toBeGreaterThan(physIdx);
      // bodyLock dampens physics-coupled torso sway back toward 0
      expect(Math.abs(paramValues.ParamBodyAngleX)).toBeLessThan(6.0);
      adapter.dispose();
    } finally {
      delete (globalThis as Record<string, unknown>).Live2DCubismCore;
    }
  });

  it('v3.3 M1 & M4: drives real moc3 bones for wave/bow/nod/shake/scenes and enables 2.0x high-scale window-top & folder climbing', async () => {
    const overridesHistory: Array<Record<string, number>> = [];
    const talkPulses: number[] = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: (p: Record<string, number>) => { overridesHistory.push({ ...p }); },
      setPhysicsImpulse: () => {},
      setExpression: () => {},
      playMotion: () => {},
      setPoseOverlay: () => {},
      setActiveProp: () => {},
      triggerTalkPulse: (d: number) => { talkPulses.push(d); },
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({
        W: 1512, H: 982, floorY: 910, maxY: 978, S: 0.42 * 2.0,
        ledges: [{ x0: 260, x1: 1180, y: 140 }],
        windows: [{ id: 'mac-win', x0: 260, y0: 140, x1: 1180, y1: 820, active: true }],
      }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      schemeVisibleBounds: { xifull: { topRatio: 0.123, bottomRatio: 0.944, halfWidthRatio: 0.19 } },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // Wave lifts right arm (Param175/176) without whole-body rotation rocking
    overridesHistory.length = 0;
    renderer.do('wave');
    for (let i = 0; i < 18; i++) renderer.step(1 / 30);
    expect(overridesHistory.some((o) => (o.Param175 ?? 0) < -0.4 && (o.Param176 ?? 0) < -0.4)).toBe(true);
    expect(Math.abs(renderer._rawPose().rot)).toBe(0);

    // Bow pitches forward via bones (ParamAngleY + ParamBodyAngleY3 + ParamAngleZ3) with zero sideways rot
    overridesHistory.length = 0;
    renderer.do('bow');
    for (let i = 0; i < 20; i++) renderer.step(1 / 30);
    expect(overridesHistory.some((o) => (o.ParamAngleY ?? 0) < -18 && (o.ParamBodyAngleY3 ?? 0) < -6 && (o.ParamAngleZ3 ?? 0) < -0.5)).toBe(true);
    expect(Math.abs(renderer._rawPose().rot)).toBe(0);

    // Nod & Shake lock body steady while feeding physics inputs
    overridesHistory.length = 0;
    renderer.do('nod');
    for (let i = 0; i < 12; i++) renderer.step(1 / 30);
    expect(overridesHistory.some((o) => (o._bodyLock ?? 0) >= 0.9 && (o.ParamAngleY ?? 0) < -10 && Math.abs(o.ParamAngleX3 ?? 0) > 5)).toBe(true);

    overridesHistory.length = 0;
    renderer.do('shake');
    for (let i = 0; i < 12; i++) renderer.step(1 / 30);
    expect(overridesHistory.some((o) => (o._bodyLock ?? 0) >= 0.9 && Math.abs(o.ParamAngleX ?? 0) > 12 && Math.abs(o.ParamAngleX2 ?? 0) > 8)).toBe(true);

    // Continuous scene animations: think / inspect / speaking
    renderer.activeMotion = null;
    overridesHistory.length = 0;
    renderer.setActivityScene('think');
    renderer.step(1 / 30);
    expect(overridesHistory.some((o) => (o.Param175 ?? 0) > 0.7 && (o.ParamAngleZ ?? 0) > 8)).toBe(true);

    overridesHistory.length = 0;
    renderer.setActivityScene('inspect');
    renderer.step(1 / 30);
    expect(overridesHistory.some((o) => (o.ParamAngleZ4 ?? 0) < -0.5 && (o.ParamAngleZ3 ?? 0) < -0.4)).toBe(true);
    expect(renderer._rawPose().sx).toBeGreaterThan(1.03);

    overridesHistory.length = 0;
    talkPulses.length = 0;
    renderer.setActivityScene('speaking');
    renderer.step(1 / 30);
    expect(talkPulses.length).toBeGreaterThan(0);
    expect(overridesHistory.some((o) => Math.abs(o.Param175 ?? 0) > 0.05 || Math.abs(o.ParamAngleY ?? 0) > 0.5)).toBe(true);

    // M4: At 2.0x scale, macOS high window ledge (y=140) and high desktop icon (y=110) must work cleanly
    renderer.set({ roam: 'off' });
    renderer.setActivityScene('idle');
    const ledge = renderer._bestActiveWindowLedge();
    expect(ledge).not.toBeNull();
    expect(ledge?.y).toBe(140);

    renderer.place(500, 1);
    renderer.move({ to: 'window-top', run: false, params: { style: 'climb' } }, 'hi-climb');
    for (let i = 0; i < 480 && renderer.navPlan; i++) renderer.step(1 / 30);
    expect(renderer.posture).toBe('sit');
    expect(renderer.perch?.kind).toBe('window_top');
    expect(renderer.layout().box.y).toBeGreaterThanOrEqual(0);

    renderer.setDesktopMap({
      dock: { x: 200, y: 920, w: 1100, h: 62, edge: 'bottom' },
      desktopIcons: [{ name: 'Projects', kind: 'AXImage', x: 1320, y: 110, w: 68, h: 68 }],
    });
    renderer.move({ to: 'folder', run: false, params: { index: 0 } }, 'hi-folder');
    for (let i = 0; i < 480 && renderer.navPlan; i++) renderer.step(1 / 30);
    expect(renderer.posture).toBe('sit');
    expect(renderer.perch?.kind).toBe('folder');
    expect(renderer.y).toBeLessThan(260);
    expect(renderer.layout().box.y).toBeGreaterThanOrEqual(0);

    // Verify walk_ledge does NOT freeze walk phase on lower windows, tight-top windows vault straight to seat,
    // tight left-border windows prefer the open right edge, and coding context does not hijack calm lie posture.
    renderer.set({ roam: 'calm' });
    renderer.do('lie');
    renderer.setContextSignal({ category: 'coding' });
    expect(renderer.posture).toBe('lie');
    expect(renderer.navPlan).toBeNull();

    renderer.dispose();
  });

  it('v3.3 M4 edge handling: advances walk phase during approach_edge/walk_ledge and chooses open side on tight screen borders', async () => {
    const poseHistory: Array<string | null> = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setPhysicsImpulse: () => {},
      setExpression: () => {},
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseHistory.push(id); },
      setActiveProp: () => {},
      triggerTalkPulse: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({
        W: 1400, H: 900, floorY: 840, maxY: 896, S: 0.42 * 1.5,
        // Left edge hugs screen border (x0=20), right edge has generous room (1400-820=580), plenty of top headroom (y=420)
        ledges: [{ x0: 20, x1: 820, y: 420 }],
        windows: [{ id: 'w-left', x0: 20, y0: 420, x1: 820, y1: 800, active: true }],
      }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      poses: { walk_1: { file: 'w1' }, walk_2: { file: 'w2' }, walk_3: { file: 'w3' }, walk_4: { file: 'w4' }, climb_1: { file: 'c1' }, climb_2: { file: 'c2' }, sit: { file: 's' } },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    renderer.set({ roam: 'off' });
    renderer.place(300, 1);
    renderer.move({ to: 'window-top', run: false, params: { style: 'climb' } }, 'edge-check');
    // Must pick the open right edge (around x=830) instead of squeezing into the left border (x=20)
    expect(renderer.navPlan?.edgeX).toBeGreaterThan(750);

    const walkLedgeFrames = new Set<string>();
    for (let i = 0; i < 480 && renderer.navPlan; i++) {
      const st = renderer.navPlan.stage;
      renderer.step(1 / 30);
      if (st === 'walk_ledge' && poseHistory.at(-1)?.startsWith('walk_')) {
        walkLedgeFrames.add(poseHistory.at(-1)!);
      }
    }
    expect(walkLedgeFrames.size).toBeGreaterThanOrEqual(3);
    expect(renderer.posture).toBe('sit');
    renderer.dispose();
  });

  it('v3.3 Batch 2 (M2 & M5): drives real gravity/wind physics, 4-stage dizzy fall, drag struggle/wall-bounce, action-expression synergy, corner climb, and 10 new actions', async () => {
    const exprHistory: string[] = [];
    const emoteHistory: Array<string | null> = [];
    const motionPhysicsHistory: Array<{ vx: number; vy: number; rot: number }> = [];
    const poseHistory: Array<string | null> = [];
    const sparklesHistory: number[] = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setPhysicsImpulse: () => {},
      addPhysicsImpulse: () => {},
      setMotionPhysics: (p: { vx: number; vy: number; rot: number }) => { motionPhysicsHistory.push({ vx: p.vx, vy: p.vy, rot: p.rot }); },
      setExpression: (name: string) => { exprHistory.push(name); },
      setEmoteOverlay: (name: string | null) => { emoteHistory.push(name); },
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseHistory.push(id); },
      setActiveProp: () => {},
      triggerTalkPulse: () => {},
      spawnParticles: () => {},
      spawnSparkles: (_x: number, _y: number, count: number) => { sparklesHistory.push(count); },
      dispose: () => {},
    };
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({
        W: 1512, H: 982, floorY: 910, maxY: 978, S: 0.42 * 2.0,
        ledges: [{ x0: 120, x1: 1280, y: 140 }],
        windows: [{ id: 'hi-w', x0: 120, y0: 140, x1: 1280, y1: 840, active: true }],
      }),
      motionProfile: 'vivid',
      scale: 1.95,
      scheme: 'xifull',
      schemeVisibleBounds: { xifull: { topRatio: 0.123, bottomRatio: 0.944, halfWidthRatio: 0.19 } },
      poses: { wave_1: { file: 'w1' }, wave_2: { file: 'w2' }, sit: { file: 's' } },
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // 1. Action <-> Expression Auto-Synergy + wave_1..16 raised-hand overlay
    renderer.do('wave');
    expect(exprHistory.at(-1)).toBe('happy');
    expect(emoteHistory.at(-1)).toBe('happy');
    renderer.step(1 / 30);
    expect(poseHistory.at(-1)?.startsWith('wave_')).toBe(true);

    // 2. Fallen-sitting 4-stage dizzy drop (dy >= 20, tilted slump, emits dizzy emote & feeds rot to motionPhysics)
    motionPhysicsHistory.length = 0;
    renderer.do('dizzy');
    let minRot = 0;
    let maxDy = 0;
    for (let i = 0; i < 30; i++) {
      renderer.step(1 / 30);
      minRot = Math.min(minRot, renderer._rawPose().rot);
      maxDy = Math.max(maxDy, renderer._rawPose().dy);
    }
    expect(minRot).toBeLessThan(-10);
    expect(maxDy).toBeGreaterThanOrEqual(20);
    expect(emoteHistory).toContain('dizzy');
    expect(motionPhysicsHistory.some((p) => p.rot < -8)).toBe(true);

    // 3. Tight-top climb lands naturally at the corner (no 500px teleport!)
    renderer.activeMotion = null;
    renderer.place(400, 1);
    renderer.move({ to: 'window-top', run: false, params: { style: 'climb' } }, 'no-tp');
    expect(renderer.navPlan?.topTight).toBe(true);
    expect(Math.abs((renderer.navPlan?.mantleX ?? 0) - (renderer.navPlan?.edgeX ?? 0))).toBeLessThanOrEqual(120);
    expect(renderer.navPlan?.targetX).toBe(renderer.navPlan?.mantleX);

    // 4. M2 Drag struggle sets flustered expression + wall-bounce spawns sparkles (grab grabbable head zone)
    renderer.navPlan = null;
    renderer.place(200, 1);
    const hit = renderer.layout().hit[0];
    renderer.pointer('down', { x: hit.x, y: hit.y, t: 0 });
    renderer.pointer('move', { x: hit.x + 24, y: hit.y - 40, t: 20 });
    expect(exprHistory.at(-1)).toBe('flustered');
    expect(emoteHistory.at(-1)).toBe('flustered');
    // Fast throw left into screen border
    sparklesHistory.length = 0;
    renderer.pointer('move', { x: 40, y: hit.y - 40, t: 45 });
    renderer.pointer('up', { x: 40, y: hit.y - 40, t: 45 });
    for (let i = 0; i < 30; i++) renderer.step(1 / 30);
    expect(sparklesHistory.length).toBeGreaterThan(0);

    // 5. All 10 new M5 bone/accessory actions resolve & trigger cleanly
    for (const act of ['stretch', 'yawn', 'tidy_hair', 'cheer', 'shy_hide', 'music_sway', 'heart_pose', 'hold_star', 'play_game', 'sing_mic']) {
      expect(renderer.do(act)).toBe(true);
    }
    renderer.dispose();
  });

  it('v3.3 Batch 2.1: supports graceful float-leap, jump landing cushion, auto-front reset, permission hint, and expression body sway', async () => {
    const events: Array<{ kind: string; d: any }> = [];
    const overrideHistory: Array<Record<string, number>> = [];
    const canvas = { width: 1680, height: 1050, getContext: () => ({ clearRect() {} }) } as any;
    const bounds = () => ({
      W: 1680, H: 1050, floorY: 960, S: 0.72,
      windows: [{ id: 'w1', active: true, x0: 260, y0: 420, x1: 1120, y1: 900 }],
      ledges: [{ x0: 260, x1: 1120, y: 420 }],
    });
    const mockAdapter = {
      load: async () => {},
      update: () => false,
      render: () => {},
      dispose: () => {},
      setExpression: () => {},
      setEmoteOverlay: () => {},
      setMotionPhysics: () => {},
      playMotion: () => {},
      setOverrideParameters: (ov: Record<string, number>) => { overrideHistory.push({ ...ov }); },
      setBodyLock: () => {},
      setPoseOverlay: (_id: string | null) => {},
      setActiveProp: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      addPhysicsImpulse: () => {},
      setGaze: () => {},
      setProfile: () => {},
      setThrottled: () => {},
      setScheme: () => {},
      poseSprites: new Map(),
    };
    const renderer = new UniversalAvatarRenderer({
      canvas,
      bounds,
      roam: 'off',
      motionProfile: 'vivid',
      live2dAdapter: mockAdapter as any,
      emit: (kind: string, d: any) => { events.push({ kind, d }); },
    });
    await renderer.loadModel('xi.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // 1. Graceful Star-Moon Jellyfish float-leap onto window top with landing cushion
    renderer.place(420, 1);
    renderer.move({ to: 'window-top', run: false, params: { style: 'float' } }, 'float-win');
    const seenStages = new Set<string>();
    for (let i = 0; i < 160; i++) {
      if (renderer.navPlan?.stage) seenStages.add(renderer.navPlan.stage);
      renderer.step(1 / 30);
      if (!renderer.navPlan) break;
    }
    expect(seenStages.has('float_prep')).toBe(true);
    expect(seenStages.has('float_arc')).toBe(true);
    expect(seenStages.has('land_cushion')).toBe(true);
    expect(renderer.posture).toBe('sit');

    // 2. Parabolic jump uses deep crouch + arc_jump + land_cushion
    renderer.perch = null;
    renderer.do('stand');
    renderer.place(420, 1);
    renderer.move({ to: 'window-top', run: false, params: { style: 'jump' } }, 'jump-win');
    const jumpStages = new Set<string>();
    for (let i = 0; i < 160; i++) {
      if (renderer.navPlan?.stage) jumpStages.add(renderer.navPlan.stage);
      renderer.step(1 / 30);
      if (!renderer.navPlan) break;
    }
    expect(jumpStages.has('crouch')).toBe(true);
    expect(jumpStages.has('arc_jump')).toBe(true);
    expect(jumpStages.has('land_cushion')).toBe(true);

    // 3. Auto-return to front facing (+1) after 3.5s idle when turned away
    renderer.do('stand');
    renderer.facing = -1;
    renderer.renderFacing = -1;
    renderer.lastActionAt = renderer.clock;
    for (let i = 0; i < 130; i++) renderer.step(1 / 30); // ~4.3s idle
    expect(renderer.facing).toBe(1);

    // 4. Folder move distinguishes missing Accessibility permission (trusted: false)
    renderer.setDesktopMap({ dock: null, dockIcons: [], desktopIcons: [], trusted: false });
    events.length = 0;
    renderer.move({ to: 'folder', run: false, params: { index: 0 } }, 'folder-perm');
    expect(events.some((e) => e.kind === 'interrupted' && e.d?.by === 'no-folder-permission')).toBe(true);

    // 5. Expression body language: confused tilts head, dizzy sways off-balance
    overrideHistory.length = 0;
    renderer.do('expr:confused');
    renderer.step(1 / 30);
    expect(overrideHistory.some((o) => (o.ParamAngleZ ?? 0) > 10)).toBe(true);

    renderer.do('expr:dizzy');
    let maxDizzyRot = 0;
    for (let i = 0; i < 30; i++) {
      renderer.step(1 / 30);
      maxDizzyRot = Math.max(maxDizzyRot, Math.abs(renderer._currentPose().rot));
    }
    expect(maxDizzyRot).toBeGreaterThan(3);

    // 6. Dedicated D-group 2D animated overlays for sleep, wave, stretch, and yawn + clean Live2D return on finish
    const overlayLog: Array<string | null> = [];
    mockAdapter.setPoseOverlay = (id: string | null) => { overlayLog.push(id); };
    renderer.posesConfig = {};
    for (let i = 1; i <= 20; i++) {
      renderer.posesConfig[`sleep_${i}`] = { file: `poses/sleep_${i}.png` };
      renderer.posesConfig[`wave_${i}`] = { file: `poses/wave_${i}.png` };
      renderer.posesConfig[`stretch_${i}`] = { file: `poses/stretch_${i}.png` };
      renderer.posesConfig[`yawn_${i}`] = { file: `poses/yawn_${i}.png` };
    }
    renderer.do('stand');
    renderer.do('sleep');
    renderer.step(1 / 30);
    expect(overlayLog.at(-1)?.startsWith('sleep_')).toBe(true);

    for (const act of ['wave', 'stretch', 'yawn'] as const) {
      overlayLog.length = 0;
      renderer.do(act);
      renderer.step(1 / 30);
      expect(overlayLog.at(-1)?.startsWith(`${act}_`)).toBe(true);
      // Advance past finite duration and verify automatic return to Live2D (null overlay)
      for (let i = 0; i < 120; i++) renderer.step(1 / 30);
      expect(overlayLog.at(-1)).toBe(null);
    }

    renderer.dispose();
  });

  it('v3.3 Batch 3 (M7): lazy-loads pose groups on demand and evicts cold groups via LRU', () => {
    const destroyed: string[] = [];
    const createdTextures: string[] = [];
    const adapter = new Live2DCubismAdapter({ invalidate: () => {} }) as any;
    adapter.runtime = {
      Texture: {
        from: (url: string) => {
          createdTextures.push(url);
          return { baseTexture: { valid: true } };
        },
      },
      Sprite: class MockSprite {
        texture: any;
        alpha = 0;
        visible = false;
        anchor = { set() {} };
        constructor(tex: any) { this.texture = tex; }
        destroy() { destroyed.push('destroyed'); }
      },
    };
    adapter.poseContainer = { addChild() {}, removeChild() {} };
    const configs: Record<string, any> = {};
    const urls: Record<string, string> = {};
    for (const g of ['walk', 'sit', 'lie', 'sleep', 'wave', 'stretch', 'yawn', 'cheer', 'think']) {
      for (let i = 1; i <= 3; i++) {
        configs[`${g}_${i}`] = { file: `poses/${g}_${i}.png` };
        urls[`${g}_${i}`] = `url://${g}_${i}`;
      }
    }
    adapter.loadPoses(configs, urls);
    // Only 'walk' group (3 frames) preloaded at startup — NOT all 27!
    expect(adapter.poseSprites.size).toBe(3);
    expect(createdTextures.every((u) => u.startsWith('url://walk_'))).toBe(true);

    // Trigger 7 more groups sequentially -> 'walk' + 6 latest stay resident (cap = 7), oldest ('sit') evicted!
    adapter.clock = 1; adapter.setPoseOverlay('sit_1');
    expect(adapter.poseSprites.has('sit_1')).toBe(true);
    adapter.clock = 2; adapter.setPoseOverlay('lie_1');
    adapter.clock = 3; adapter.setPoseOverlay('sleep_1');
    adapter.clock = 4; adapter.setPoseOverlay('wave_1');
    adapter.clock = 5; adapter.setPoseOverlay('stretch_1');
    adapter.clock = 6; adapter.setPoseOverlay('yawn_1');
    adapter.clock = 7; adapter.setPoseOverlay('cheer_1');
    expect(adapter.poseSprites.has('cheer_1')).toBe(true);
    expect(adapter.poseSprites.has('walk_1')).toBe(true);
    expect(adapter.poseSprites.has('sit_1')).toBe(false);
    expect(destroyed.length).toBeGreaterThanOrEqual(3);
  });

  it('v3.4: Star-Moon Jellyfish morph-swim locomotion + instant walk-left facing settle', async () => {
    const poseLog: Array<string | null> = [];
    const morphLog: Array<any> = [];
    const particleTypes = new Set<string>();
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setPhysicsImpulse: () => {},
      addPhysicsImpulse: () => {},
      setMotionPhysics: () => {},
      setExpression: () => {},
      setEmoteOverlay: () => {},
      setMorphEffect: (fx: any) => { morphLog.push(fx); },
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseLog.push(id); },
      setActiveProp: () => {},
      triggerTalkPulse: () => {},
      spawnParticles: (type: string) => { particleTypes.add(type); },
      spawnSparkles: () => { particleTypes.add('sparkle'); },
      dispose: () => {},
    };
    const poses: Record<string, any> = { sit_1: { file: 's1' }, sit_2: { file: 's2' } };
    for (let i = 1; i <= 24; i++) {
      poses[`jelly_${i}`] = { file: `poses/jelly_${i}.png` };
      poses[`walk_${i}`] = { file: `poses/walk_${i}.png` };
    }
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({
        W: 1440, H: 900, floorY: 840, maxY: 896, S: 0.42 * 1.5,
        ledges: [{ x0: 320, x1: 1120, y: 240 }],
        windows: [{ id: 'w-main', x0: 320, y0: 240, x1: 1120, y1: 780, active: true }],
      }),
      motionProfile: 'vivid',
      scale: 1.5,
      scheme: 'xifull',
      poses,
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    // 1. Walk-left from stationary facing right must immediately align renderFacing = -1 (zero 140ms squish stutter!)
    renderer.place(800, 1);
    expect(renderer.renderFacing).toBe(1);
    renderer.walk(520, false, 'wl-check');
    expect(renderer.facing).toBe(-1);
    expect(renderer.renderFacing).toBe(-1);

    // 2. Unified jelly-swim morphs out -> swims with pulsed jelly_* frames & bubble trail -> morphs in & sits on window top
    renderer.place(400, 1);
    renderer.move({ to: 'jelly-swim', run: false, params: {} }, 'js-1');
    expect(renderer.navPlan?.stage).toBe('jelly_morph_out');
    const seenStages = new Set<string>();
    for (let i = 0; i < 360 && renderer.navPlan; i++) {
      seenStages.add(renderer.navPlan.stage);
      renderer.step(1 / 30);
    }
    expect(seenStages.has('jelly_morph_out')).toBe(true);
    expect(seenStages.has('jelly_swim')).toBe(true);
    expect(seenStages.has('jelly_morph_in')).toBe(true);
    expect(poseLog.filter((p) => p?.startsWith('jelly_')).length).toBeGreaterThanOrEqual(8);
    expect(particleTypes.has('morph_ring')).toBe(true);
    expect(particleTypes.has('bubble')).toBe(true);
    expect(morphLog.at(-1)).toBe(null);
    expect(renderer.posture).toBe('sit');
    expect(renderer.perch?.kind).toBe('window_top');

    // 3. Background pageState.thinking must NEVER hijack explicit sleep/dizzy/tidy_hair/cheer poses!
    for (let i = 1; i <= 4; i++) {
      renderer.posesConfig[`sleep_${i}`] = { file: `poses/sleep_${i}.png`, scale: 0.48 };
      renderer.posesConfig[`dizzy_fall_${i}`] = { file: `poses/dizzy_fall_${i}.png`, scale: 0.74 };
      renderer.posesConfig[`tidy_hair_${i}`] = { file: `poses/tidy_hair_${i}.png`, scale: 1.0 };
      renderer.posesConfig[`cheer_${i}`] = { file: `poses/cheer_${i}.png`, scale: 1.06 };
      renderer.posesConfig[`think_${i}`] = { file: `poses/think_${i}.png`, scale: 1.0 };
    }
    renderer.set({ thinking: true });
    poseLog.length = 0;
    renderer.do('sleep');
    renderer.step(1 / 30);
    expect(poseLog.at(-1)?.startsWith('sleep_')).toBe(true);

    for (const [act, pref] of [['dizzy', 'dizzy_fall_'], ['tidy_hair', 'tidy_hair_'], ['cheer', 'cheer_']] as const) {
      poseLog.length = 0;
      renderer.do(act);
      for (let i = 0; i < 36; i++) renderer.step(1 / 30);
      const matched = new Set(poseLog.filter((p) => p?.startsWith(pref)));
      expect(matched.size).toBeGreaterThanOrEqual(2);
    }

    poseLog.length = 0;
    renderer.activeMotion = null;
    renderer.do('stand');
    renderer.setActivityScene('think');
    for (let i = 0; i < 20; i++) renderer.step(1 / 30);
    expect(poseLog.some((p) => p?.startsWith('think_'))).toBe(true);

    // 4. Even when expressionMap contains 'dizzy', do('dizzy') MUST resolve to the full sitting-fall motion (while expr:dizzy triggers expression!),
    //    follows smooth 3-phase choreography (Phase 1 Live2D stumble -> Phase 2 dizzy_fall_* -> Phase 3 Live2D push-up recovery),
    //    and once dizzy finishes it MUST immediately clear paired dizzy expression so it never splits into a 2nd standing-dizzy action.
    const resDizzy = resolveAvatarAction('dizzy', { expressionMap: { dizzy: 'dizzy', happy: 'happy' } });
    expect(resDizzy?.kind).toBe('motion');
    expect(resolveAvatarAction('happy', { expressionMap: { dizzy: 'dizzy', happy: 'happy' } })?.kind).toBe('expression');

    renderer.set({ thinking: false });
    renderer.setActivityScene('idle');
    poseLog.length = 0;
    renderer.do('dizzy');
    expect(renderer.activeMotion?.id).toBe('dizzy');
    // Direct entry into dizzy_fall_* from any prior pose (no forced standing Live2D detour!)
    renderer.step(1 / 30);
    expect(poseLog.at(-1)?.startsWith('dizzy_fall_')).toBe(true);
    // Once dizzy finishes (~9.0s), immediately clears paired dizzy expression and returns cleanly to idle stand
    for (let i = 0; i < 280; i++) renderer.step(1 / 30);
    expect(renderer.activeMotion).toBeNull();
    expect(renderer.expression).toBe('neutral');
    expect(poseLog.at(-1)).toBeNull();

    // 5. Dual-state phone_browse: standing -> phone_stand_*, clicking again toggles -> phone_sit_*, starting from sit -> phone_sit_*
    for (let i = 1; i <= 4; i++) {
      renderer.posesConfig[`phone_stand_${i}`] = { file: `poses/phone_stand_${i}.png`, scale: 0.98 };
      renderer.posesConfig[`phone_sit_${i}`] = { file: `poses/phone_sit_${i}.png`, scale: 0.66 };
    }
    poseLog.length = 0;
    renderer.do('stand');
    renderer.setActivityScene('phone_browse');
    renderer.step(1 / 30);
    expect(renderer.phoneVariant).toBe('stand');
    expect(poseLog.at(-1)?.startsWith('phone_stand_')).toBe(true);
    // Triggering phone_browse again toggles cleanly to sitting phone state
    renderer.setActivityScene('phone_browse');
    renderer.step(1 / 30);
    expect(renderer.phoneVariant).toBe('sit');
    expect(poseLog.at(-1)?.startsWith('phone_sit_')).toBe(true);
    // Starting phone_browse from seated posture automatically enters phone_sit_*
    renderer.setActivityScene('idle');
    renderer.do('sit');
    renderer.setActivityScene('phone_browse');
    renderer.step(1 / 30);
    expect(renderer.phoneVariant).toBe('sit');
    expect(poseLog.at(-1)?.startsWith('phone_sit_')).toBe(true);

    renderer.dispose();
  });

  it('v3.3.1 Phase 1: keeps 2D pose overlays active when dialogOpen is true across wave/sit/sleep/cheer', async () => {
    const poseLog: Array<string | null> = [];
    const adapter = {
      needsUpdate: true,
      load: async () => {},
      update: () => true,
      render: () => {},
      setMotionProfile: () => {},
      setThrottled: () => {},
      setBaseParameters: () => {},
      setScheme: () => {},
      setSchemeParameters: () => {},
      setOverrideParameters: () => {},
      setPhysicsImpulse: () => {},
      addPhysicsImpulse: () => {},
      setMotionPhysics: () => {},
      setExpression: () => {},
      setEmoteOverlay: () => {},
      setMorphEffect: () => {},
      playMotion: () => {},
      setPoseOverlay: (id: string | null) => { poseLog.push(id); },
      isPoseGroupReady: () => true,
      setActiveProp: () => {},
      triggerTalkPulse: () => {},
      spawnParticles: () => {},
      spawnSparkles: () => {},
      dispose: () => {},
    };
    const poses: Record<string, any> = {};
    for (let i = 1; i <= 4; i++) {
      poses[`wave_${i}`] = { file: `poses/wave_${i}.png` };
      poses[`sit_${i}`] = { file: `poses/sit_${i}.png` };
      poses[`sleep_${i}`] = { file: `poses/sleep_${i}.png` };
      poses[`cheer_${i}`] = { file: `poses/cheer_${i}.png` };
    }
    const renderer = new UniversalAvatarRenderer({
      bounds: () => ({ W: 1440, H: 900, floorY: 840, maxY: 896, S: 0.42 * 1.5 }),
      motionProfile: 'vivid',
      scale: 1.5,
      scheme: 'xifull',
      poses,
      live2dAdapter: adapter,
    });
    await renderer.loadModel('xi-jellyfish.model3.json', {
      format: 'live2d-v3',
      manifest: { Version: 3, FileReferences: { Moc: 'xi.moc3', Textures: ['t.png'] } },
      extras: { mocBuffer: new Uint8Array([0x4D, 0x4F, 0x43, 0x33]).buffer },
    });

    renderer.set({ dialogOpen: true });
    for (const [act, pref] of [['wave', 'wave_'], ['sit', 'sit_'], ['sleep', 'sleep_'], ['cheer', 'cheer_']] as const) {
      poseLog.length = 0;
      renderer.do(act);
      renderer.step(1 / 30);
      expect(poseLog.at(-1)?.startsWith(pref)).toBe(true);
    }
    // Listening or speaking still yields cleanly to Live2D
    renderer.setActivityScene('speaking');
    expect(poseLog.at(-1)).toBeNull();
    renderer.dispose();
  });

  it('v3.3.1 Phase 1: resolves _pendingPose race via same-group ready fallback and pauses elapsed until first frame decodes', () => {
    const loadedHandlers = new Map<string, () => void>();
    const textures = new Map<string, any>();
    const adapter = new Live2DCubismAdapter({ invalidate: () => {} }) as any;
    adapter.runtime = {
      Texture: {
        from: (url: string) => {
          const bt = {
            valid: false,
            destroyed: false,
            once: (_ev: string, fn: () => void) => { loadedHandlers.set(url, fn); },
          };
          const tex = { baseTexture: bt };
          textures.set(url, tex);
          return tex;
        },
      },
      Sprite: class MockSprite {
        texture: any;
        alpha = 0;
        visible = false;
        anchor = { set() {} };
        constructor(tex: any) { this.texture = tex; }
        destroy() { if (this.texture?.baseTexture) this.texture.baseTexture.destroyed = true; }
      },
    };
    adapter.poseContainer = { addChild() {}, removeChild() {} };
    const configs: Record<string, any> = {};
    const urls: Record<string, string> = {};
    for (let i = 1; i <= 3; i++) {
      configs[`wave_${i}`] = { file: `poses/wave_${i}.png` };
      urls[`wave_${i}`] = `url://wave_${i}`;
    }
    adapter.poseConfigs = configs;
    adapter.poseUrls = urls;

    // Rapidly advance target frames while textures are still decoding
    adapter.setPoseOverlay('wave_1');
    adapter.setPoseOverlay('wave_2');
    adapter.setPoseOverlay('wave_3');
    expect(adapter._pendingPose).toBe('wave_3');
    expect(adapter.isPoseGroupReady('wave')).toBe(false);

    // As soon as wave_1 finishes decoding, _prewarmTexture triggers same-group fallback onto screen immediately!
    textures.get('url://wave_1').baseTexture.valid = true;
    loadedHandlers.get('url://wave_1')?.();
    expect(adapter.isPoseGroupReady('wave')).toBe(true);
    expect(adapter.activePose).toBe('wave_1');
    expect(adapter.poseSprites.get('wave_1').visible).toBe(true);
    expect(adapter._pendingPose).toBe('wave_3');

    // When wave_3 finishes decoding, it swaps cleanly to wave_3 and clears _pendingPose
    textures.get('url://wave_3').baseTexture.valid = true;
    loadedHandlers.get('url://wave_3')?.();
    expect(adapter.activePose).toBe('wave_3');
    expect(adapter._pendingPose).toBeNull();
  });

  it('v3.3.1 Phase 1: switches across 8 pose groups triggering LRU eviction and cleanly reloads evicted group without destroyed baseTexture', () => {
    const cache: Record<string, any> = {};
    const adapter = new Live2DCubismAdapter({ invalidate: () => {} }) as any;
    adapter.runtime = {
      utils: { TextureCache: cache, BaseTextureCache: cache },
      Texture: {
        from: (url: string) => {
          if (!cache[url]) cache[url] = { baseTexture: { valid: true, destroyed: false } };
          return cache[url];
        },
        removeFromCache: (url: string) => { delete cache[url]; },
      },
      BaseTexture: {
        removeFromCache: (url: string) => { delete cache[url]; },
      },
      Sprite: class MockSprite {
        texture: any;
        alpha = 0;
        visible = false;
        anchor = { set() {} };
        constructor(tex: any) { this.texture = tex; }
        destroy() { if (this.texture?.baseTexture) this.texture.baseTexture.destroyed = true; }
      },
    };
    adapter.poseContainer = { addChild() {}, removeChild() {} };
    const groups = ['walk', 'sit', 'lie', 'sleep', 'wave', 'stretch', 'yawn', 'cheer', 'think'];
    const configs: Record<string, any> = {};
    const urls: Record<string, string> = {};
    for (const g of groups) {
      for (let i = 1; i <= 2; i++) {
        configs[`${g}_${i}`] = { file: `poses/${g}_${i}.png` };
        urls[`${g}_${i}`] = `url://${g}_${i}`;
      }
    }
    adapter.loadPoses(configs, urls);
    for (let i = 1; i < groups.length; i++) {
      adapter.clock = i;
      adapter.setPoseOverlay(`${groups[i]}_1`);
      expect(adapter.activePose).toBe(`${groups[i]}_1`);
    }
    // sit was evicted after 8 groups exceeded cap=7
    expect(adapter.poseSprites.has('sit_1')).toBe(false);
    // Switching back to sit_1 cleanly reloads a fresh non-destroyed texture
    adapter.clock = 20;
    adapter.setPoseOverlay('sit_1');
    expect(adapter.activePose).toBe('sit_1');
    expect(adapter.poseSprites.get('sit_1').texture.baseTexture.destroyed).toBe(false);
    expect(adapter.poseSprites.get('sit_1').visible).toBe(true);
  });

  it('v3.3.1 Phase 2: defers GPU texture prewarm during ttsActive, skips redundant static pose WebGL draws, and decouples moving from vivid needsUpdate', () => {
    const bound: any[] = [];
    const renderSpy = vi.fn();
    const adapter = new Live2DCubismAdapter({ invalidate: () => {}, motionProfile: 'vivid' }) as any;
    adapter.parsed = { motions: {}, expressions: {} };
    adapter.bounds = () => ({ W: 1440, H: 900 });
    adapter.naturalWidth = 500;
    adapter.naturalHeight = 500;
    adapter.model = { position: { set() {} }, scale: { set() {} }, rotation: 0, alpha: 0, visible: false };
    adapter.stage = { destroy() {} };
    adapter.renderer = {
      screen: { width: 1440, height: 900 },
      resize: vi.fn(),
      render: renderSpy,
      destroy: vi.fn(),
      texture: { bind: (bt: any) => bound.push(bt) },
    };
    adapter.particleGraphics = { clear() {} };
    adapter.poseContainer = { addChild() {}, removeChild() {} };
    const bt = { valid: true, destroyed: false };
    const sprite = {
      texture: { baseTexture: bt, height: 1024 },
      alpha: 1,
      visible: true,
      position: { set() {} },
      scale: { set() {} },
      skew: { set() {} },
      rotation: 0,
    };
    adapter.poseSprites.set('sit_1', sprite);
    adapter.poseConfigs.sit_1 = { scale: 0.9 };
    adapter.poseAlphas.set('sit_1', 1);
    adapter.activePose = 'sit_1';
    adapter.modelAlpha = 0;

    // 1. During ttsActive, texture prewarm is deferred and ambient sparkle/dust particles are skipped
    adapter.setTtsActive(true);
    adapter._prewarmTexture({ baseTexture: bt }, 'sit_1');
    expect(bound.length).toBe(0);
    expect(adapter._deferredPrewarms.length).toBe(1);
    adapter.spawnParticles('sparkle', 100, 100, 5);
    expect(adapter.particles.length).toBe(0);
    adapter.setTtsActive(false);
    expect(bound.length).toBe(1);

    // 2. Dirty-flag render skip: identical static 2D pose frame skips redundant WebGL draw
    const box = { cx: 400, bottomY: 800, visBottomY: 800, w: 300, h: 300, visibleH: 260, pose: { sx: 1, sy: 1, rot: 0 } };
    adapter.render(box, 1);
    adapter.render(box, 1);
    adapter.render(box, 1);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(adapter.skippedRenderCount).toBe(2);

    // 3. UniversalAvatarRenderer layout().moving is false when idle in vivid mode (no longer locked to 60fps!)
    const renderer = new UniversalAvatarRenderer({
      motionProfile: 'vivid',
      live2dAdapter: adapter,
    });
    expect(adapter.needsUpdate).toBe(true);
    expect(renderer.layout().moving).toBe(false);
    renderer.do('sit');
    expect(renderer.layout().staticPose).toBe(true);
    renderer.dispose();
  });

  it('v3.3.1 Route A: exposes scene words, forwards phone_browse/think in onPetAct, purges evicted _deferredPrewarms, and half-rates physics during ttsActive', async () => {
    const fakePhysics = { evaluate: vi.fn() };
    const listeners: Record<string, Array<() => void>> = {};
    const fakeInternal = {
      coreModel: { setParameterValueById: vi.fn(), getParameterValueById: vi.fn(() => 0) },
      physics: fakePhysics as unknown,
      width: 500,
      height: 500,
      motionManager: { groups: { idle: 'Idle' }, stopAllMotions: vi.fn(), on: vi.fn(), expressionManager: { resetExpression: vi.fn() } },
      on: vi.fn((ev: string, fn: () => void) => { (listeners[ev] ??= []).push(fn); }),
    };
    class FakeModel {
      internalModel = fakeInternal;
      anchor = { set: vi.fn() };
      position = { set: vi.fn() };
      scale = { set: vi.fn() };
      update = vi.fn(() => { for (const fn of listeners.beforeModelUpdate ?? []) fn(); });
      destroy = vi.fn();
    }
    const runtime = {
      config: { sound: true },
      Live2DLoader: { load: null as unknown },
      Live2DModel: FakeModel,
      Live2DFactory: { setupLive2DModel: vi.fn(async () => {}) },
      Renderer: class { screen = { width: 1, height: 1 }; resize = vi.fn(); render = vi.fn(); destroy = vi.fn(); texture = { bind: vi.fn() }; },
      Container: class { addChild = vi.fn(); removeChild = vi.fn(); destroy = vi.fn(); },
      MotionPriority: { FORCE: 3 },
    };
    (globalThis as Record<string, unknown>).Live2DCubismCore = {};
    try {
      const adapter = new Live2DCubismAdapter({ runtimeLoader: async () => runtime, motionProfile: 'vivid' }) as any;
      const manifest = { Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['t.png'], Physics: 'p.physics3.json' } };
      const parsed = parseLive2DModel3(manifest, { mocBuffer: Buffer.from('MOC3') });
      await adapter.load(parsed, { mocBuffer: Buffer.from('MOC3'), expressions: {}, motions: {}, physics: { PhysicsSettings: [] }, physicsFile: 'p.physics3.json' }, [], {
        canvas: { ownerDocument: {} },
        bounds: () => ({ W: 400, H: 400 }),
        manifest,
        modelUrl: 'http://127.0.0.1/packs/test/m.model3.json',
        textureUrls: ['http://127.0.0.1/packs/test/t.png'],
      });

      // 1. Half-rate physics evaluation during ttsActive
      fakePhysics.evaluate.mockClear();
      adapter.setTtsActive(true);
      adapter.update(1 / 30);
      adapter.update(1 / 30);
      adapter.update(1 / 30);
      adapter.update(1 / 30);
      expect(fakePhysics.evaluate).toHaveBeenCalledTimes(2);
      adapter.setTtsActive(false);

      // 2. Evicting a pose group purges its baseTexture from _deferredPrewarms
      const doomedBt = { valid: true, destroyed: false };
      adapter._deferredPrewarms = [doomedBt];
      adapter.poseSprites.set('sit_1', {
        texture: { baseTexture: doomedBt },
        destroy: () => { doomedBt.destroyed = true; },
      });
      for (const [idx, g] of ['walk', 'sit', 'lie', 'sleep', 'wave', 'stretch', 'yawn', 'cheer'].entries()) {
        adapter._loadedPoseGroups.set(g, idx);
      }
      adapter._evictColdPoseGroups('cheer');
      expect(adapter._deferredPrewarms).toEqual([]);
      adapter.dispose();
    } finally {
      delete (globalThis as Record<string, unknown>).Live2DCubismCore;
    }

    // 3. UniversalAvatarRenderer exposes phone_browse/think/inspect in words and forwards them in onPetAct
    const renderer = new UniversalAvatarRenderer({
      motionProfile: 'vivid',
      expressionMap: { tongue: 'tongue' },
    });
    expect(renderer.words).toContain('phone_browse');
    expect(renderer.words).toContain('think');
    expect(renderer.words).toContain('inspect');
    expect(renderer.words).toContain('point');
    expect(renderer.words).toContain('tongue');
    expect(renderer.onPetAct('phone_browse')).toBe(true);
    expect(renderer.activityScene).toBe('phone_browse');
    expect(renderer.onPetAct('think')).toBe(true);
    expect(renderer.activityScene).toBe('think');
    renderer.dispose();
  });

  it('v3.3.2: talk() preserves active 2D pose overlay, suppresses _swapPop and sqv jelly bounce during ttsActive', () => {
    const poseCalls: Array<string | null> = [];
    const adapter = new Live2DCubismAdapter({ invalidate: () => {}, motionProfile: 'vivid' }) as any;
    adapter.poseSprites.set('sit_1', { texture: { baseTexture: { valid: true, destroyed: false } }, alpha: 0, visible: false });
    adapter.poseAlphas.set('sit_1', 0);
    adapter.model = { alpha: 1, visible: true, update: vi.fn() };

    // 1. ttsActive suppresses _swapPop during pose transitions
    adapter.setTtsActive(true);
    adapter.setPoseOverlay('sit_1');
    expect(adapter.activePose).toBe('sit_1');
    expect(adapter._swapPop).toBe(0);

    // 2. talk() disables lip-sync and preserves active 2D pose overlays, and sqv is damped cleanly during ttsActive
    const mockAdapter = {
      ttsActive: true,
      triggerTalkPulse: vi.fn(),
      setPoseOverlay: (id: string | null) => poseCalls.push(id),
      setOverrideParameters: vi.fn(),
      setExpression: vi.fn(),
      setEmoteOverlay: vi.fn(),
      playMotion: vi.fn(),
      spawnParticles: vi.fn(),
      spawnSparkles: vi.fn(),
      update: () => false,
      render: vi.fn(),
      dispose: vi.fn(),
    };
    const renderer = new UniversalAvatarRenderer({
      motionProfile: 'vivid',
      live2dAdapter: mockAdapter,
    });
    renderer.talk();
    expect(mockAdapter.triggerTalkPulse).not.toHaveBeenCalled();
    expect(poseCalls).toEqual([]);

    renderer.sqv = 2.0;
    renderer.sq = 0.2;
    renderer.step(1 / 30);
    expect(renderer.sqv).toBe(0);
    expect(renderer.sq).toBeLessThan(0.2);
    renderer.dispose();
    adapter.dispose();
  });

  it('v3.3.3 S1: disables Live2D breathing & lip-sync, drip-drains deferred prewarms, and crops WebGL viewport with hysteresis', () => {
    const setLog: Array<{ id: string; v: number }> = [];
    const bound: any[] = [];
    const resizeCalls: Array<[number, number]> = [];
    const stagePos = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y; } };
    const canvas = { style: {} as Record<string, string> };

    const adapter = new Live2DCubismAdapter({ invalidate: () => {}, motionProfile: 'vivid' }) as any;
    adapter.canvas = canvas;
    adapter.bounds = () => ({ W: 2560, H: 1600 });
    adapter.naturalWidth = 1000;
    adapter.naturalHeight = 1400;
    adapter.stage = { position: stagePos, destroy() {} };
    adapter.particleGraphics = { clear() {} };
    adapter.model = {
      position: { set() {} },
      scale: { set() {} },
      rotation: 0,
      alpha: 1,
      visible: true,
      update() {
        adapter._applyLiveParameters({
          getParameterValueById: () => 0,
          setParameterValueById: (id: string, v: number) => setLog.push({ id, v }),
          addParameterValueById: (id: string, v: number) => setLog.push({ id, v }),
        });
      },
      destroy() {},
    };
    adapter.renderer = {
      screen: { width: 1, height: 1 },
      resize(w: number, h: number) {
        this.screen.width = w;
        this.screen.height = h;
        resizeCalls.push([w, h]);
      },
      render: vi.fn(),
      destroy: vi.fn(),
      texture: { bind: (bt: any) => bound.push(bt) },
    };

    // 1. Breathing (ParamBreath) and speaking lip-sync (ParamMouthOpenY/ParamMouthForm2/speakLevel) stay disabled
    adapter.triggerTalkPulse(0.5);
    adapter.setSpeaking(true);
    adapter.update(1 / 30);
    expect(adapter.speakLevel).toBe(0);
    expect(setLog.some((e) => e.id === 'ParamBreath')).toBe(false);
    expect(setLog.some((e) => e.id === 'ParamMouthOpenY' || e.id === 'ParamMouthForm2')).toBe(false);

    // 2. Deferred prewarms drip-drain at most 2 per frame instead of binding all queued textures synchronously on setTtsActive(false)
    adapter.setTtsActive(true);
    adapter._loadedPoseGroups.set('wave', 1);
    for (let i = 1; i <= 10; i++) {
      adapter._prewarmTexture({ baseTexture: { valid: true, destroyed: false, id: i } }, `wave_${i}`);
    }
    expect(adapter._deferredPrewarms.length).toBe(10);
    adapter.setTtsActive(false);
    expect(bound.length).toBe(2);
    expect(adapter._deferredPrewarms.length).toBe(8);
    adapter.update(1 / 30);
    expect(bound.length).toBe(4);
    expect(adapter._deferredPrewarms.length).toBe(6);

    // 3. WebGL viewport crops to padded character bounds (< full 2560x1600) and avoids resizing on small movements
    const box = { cx: 1280, bottomY: 1500, visBottomY: 1500, w: 300, h: 360, visibleH: 300, pose: { sx: 1, sy: 1, rot: 0 } };
    adapter.render(box, 1);
    expect(adapter._viewport.w).toBeLessThan(2560);
    expect(adapter._viewport.h).toBeLessThan(1600);
    expect(canvas.style.transform).toContain('translate3d(');
    expect(stagePos.x).toBe(-adapter._viewport.x);
    expect(stagePos.y).toBe(-adapter._viewport.y);
    const resizesAfterFirst = resizeCalls.length;
    adapter.render({ ...box, cx: box.cx + 12 }, 1);
    expect(resizeCalls.length).toBe(resizesAfterFirst);

    adapter.dispose();
  });

  it('Phase 4: shares a single WebP atlas BaseTexture per pose group, deduplicates prewarms, and safely evicts shared BaseTextures via LRU', () => {
    const createdBaseTextures = new Map<string, any>();
    const destroyedBaseTextures: string[] = [];
    const destroyedSprites: Array<{ id: string; opts: any }> = [];
    const bound: any[] = [];
    const adapter = new Live2DCubismAdapter({ invalidate: () => {}, motionProfile: 'vivid' }) as any;
    adapter.renderer = { texture: { bind: (bt: any) => bound.push(bt) }, destroy: vi.fn() };
    adapter.runtime = {
      BaseTexture: {
        from: (url: string) => {
          if (!createdBaseTextures.has(url)) {
            createdBaseTextures.set(url, {
              url,
              valid: true,
              destroyed: false,
              destroy() {
                this.destroyed = true;
                destroyedBaseTextures.push(url);
              },
            });
          }
          return createdBaseTextures.get(url);
        },
        removeFromCache: (url: string) => { createdBaseTextures.delete(url); },
      },
      Rectangle: class MockRect {
        constructor(public x: number, public y: number, public width: number, public height: number) {}
      },
      Texture: class MockTexture {
        baseTexture: any;
        frame: any;
        width: number;
        height: number;
        constructor(bt: any, frame: any) {
          this.baseTexture = bt;
          this.frame = frame;
          this.width = frame?.width ?? 640;
          this.height = frame?.height ?? 854;
        }
        static from(url: string) {
          return { baseTexture: { url, valid: true, destroyed: false }, width: 640, height: 854 };
        }
        static removeFromCache() {}
      },
      Sprite: class MockSprite {
        texture: any;
        alpha = 0;
        visible = false;
        anchor = { set() {} };
        constructor(tex: any) { this.texture = tex; }
        destroy(opts: any) {
          destroyedSprites.push({ id: this.texture?.baseTexture?.url ?? '', opts });
          if (opts?.baseTexture && this.texture?.baseTexture) this.texture.baseTexture.destroyed = true;
        }
      },
    };
    adapter.poseContainer = { addChild() {}, removeChild() {} };

    const groups = ['walk', 'sit', 'lie', 'sleep', 'wave', 'stretch', 'yawn', 'cheer'];
    const configs: Record<string, any> = {};
    const urls: Record<string, string> = {};
    for (const g of groups) {
      for (let i = 1; i <= 4; i++) {
        configs[`${g}_${i}`] = {
          file: `poses/atlases/${g}_0.webp`,
          frame: { x: (i - 1) * 640, y: 0, w: 640, h: 854 },
        };
        urls[`${g}_${i}`] = `url://atlases/${g}_0.webp`;
      }
    }
    adapter.loadPoses(configs, urls);

    // 4 frames in 'walk' share ONE BaseTexture and trigger only ONE GPU texture bind!
    expect(adapter.poseSprites.size).toBe(4);
    const walkBts = new Set([...adapter.poseSprites.values()].map((sp: any) => sp.texture.baseTexture));
    expect(walkBts.size).toBe(1);
    expect(bound.length).toBe(1);
    expect(adapter.poseSprites.get('walk_3').texture.frame).toMatchObject({ x: 1280, y: 0, width: 640, height: 854 });

    // Load 7 additional groups -> triggers LRU eviction of 'sit' without double-destroying its shared BaseTexture
    for (let i = 1; i < groups.length; i++) {
      adapter.clock = i;
      adapter.setPoseOverlay(`${groups[i]}_1`);
    }
    expect(adapter.poseSprites.has('sit_1')).toBe(false);
    expect(destroyedBaseTextures.filter((u) => u === 'url://atlases/sit_0.webp')).toHaveLength(1);
    expect(destroyedSprites.filter((d) => d.id === 'url://atlases/sit_0.webp').every((d) => d.opts?.baseTexture === false)).toBe(true);

    // Switching back to 'sit_1' reloads cleanly
    adapter.clock = 20;
    adapter.setPoseOverlay('sit_1');
    expect(adapter.poseSprites.has('sit_1')).toBe(true);
    expect(adapter.poseSprites.get('sit_1').texture.baseTexture.destroyed).toBe(false);
    adapter.dispose();
  });

  it('v4.0 Phase 1: enforces SAFE_PARAM_CLAMPS, 2-frame clearedOverrideFaseIds zeroing, and mutually exclusive fase* arbitration', () => {
    const paramStore: Record<string, number> = {};
    const coreModel = {
      getParameterValueById: (id: string) => paramStore[id] ?? 0,
      setParameterValueById: (id: string, v: number) => { paramStore[id] = v; },
      addParameterValueById: (id: string, v: number) => { paramStore[id] = (paramStore[id] ?? 0) + v; },
    };
    const adapter = new Live2DCubismAdapter({} as any, { PIXI: {}, Live2DModel: {} } as any);
    adapter.motionProfile = 'vivid';
    adapter.model = {
      update: () => { adapter._applyLiveParameters(coreModel); },
      destroy: () => {},
      internalModel: { coreModel },
    };

    // Out-of-range bone params must be clamped inside SAFE_PARAM_CLAMPS
    adapter.setOverrideParameters({
      ParamAngleX: 99,
      ParamAngleZ: -80,
      ParamBodyAngleX: 45,
      Param171: 5,
      Param175: -5,
      fase72: 1,
      fase73: 1, // Competing mutually exclusive arm prop in same group
    });
    adapter.smoothOverrides = { ...adapter.overrideParameters };
    adapter._applyLiveParameters(coreModel);
    expect(paramStore.ParamAngleX).toBeLessThanOrEqual(30);
    expect(paramStore.ParamAngleZ).toBeGreaterThanOrEqual(-30);
    expect(paramStore.ParamBodyAngleX).toBeLessThanOrEqual(10);
    expect(paramStore.Param171).toBeLessThanOrEqual(1);
    expect(paramStore.Param175).toBeGreaterThanOrEqual(-1);
    // Only ONE of competing fase72/fase73 may be non-zero
    expect((paramStore.fase72 === 1 ? 1 : 0) + (paramStore.fase73 === 1 ? 1 : 0)).toBeLessThanOrEqual(1);

    // Dropping fase72 must queue 2-frame explicit zeroing in clearedOverrideFaseIds and clear after 2 updates
    adapter.setOverrideParameters({});
    expect(adapter.clearedOverrideFaseIds.get('fase72')).toBe(2);
    adapter.update(1 / 60);
    expect(paramStore.fase72).toBe(0);
    expect(adapter.clearedOverrideFaseIds.get('fase72')).toBe(1);
    adapter.update(1 / 60);
    expect(paramStore.fase72).toBe(0);
    expect(adapter.clearedOverrideFaseIds.has('fase72')).toBe(false);
    adapter.dispose();
  });

  it('v4.0 Phase 2: MotionTransitionController runs all 5 chains, respects holdWhile/maxHoldSec, and cancels cleanly', () => {
    const ctrl = new MotionTransitionController();
    const events: string[] = [];
    const ctx: any = {
      isGrounded: () => false,
      setExpression: (name: string) => events.push(`expr:${name}`),
      onEmote: (e: string | null) => events.push(`emote:${e}`),
      applySquash: () => {},
      spawnDust: () => {},
      spawnSparkles: () => {},
      emitCrash: () => events.push('crash'),
      playMotion: (m: string) => events.push(`motion:${m}`),
      onStepEnter: () => {},
    };

    // 1. fall_to_dizzy completes through impact_cushion -> tumble_to_dizzy -> dizzy_grounded -> dizzy_recover
    ctrl.start(createFallToDizzyChain(), ctx);
    expect(ctrl.isActive()).toBe(true);
    const seenSteps = new Set<string>();
    for (let i = 0; i < 400 && ctrl.isActive(); i++) {
      const snap = ctrl.snapshot(ctx);
      if (snap) seenSteps.add(snap.stepId);
      ctrl.step(0.05, ctx);
    }
    expect(ctrl.isActive()).toBe(false);
    expect(seenSteps.has('impact_cushion')).toBe(true);
    expect(seenSteps.has('dizzy_grounded')).toBe(true);
    expect(seenSteps.has('dizzy_recover')).toBe(true);

    // 2. jump_cycle holds air_jump until grounded (or maxHoldSec fallback) then lands
    ctx.inAir = false;
    ctx.launchJump = () => { events.push('launch'); ctx.inAir = true; };
    ctrl.start(createJumpCycleChain({ jumpV: 680 }), ctx);
    for (let i = 0; i < 8; i++) ctrl.step(0.05, ctx);
    expect(events).toContain('launch');
    expect(ctrl.snapshot(ctx)?.stepId).toBe('air_jump');
    ctx.inAir = false;
    for (let i = 0; i < 40 && ctrl.isActive(); i++) ctrl.step(0.05, ctx);
    expect(ctrl.isActive()).toBe(false);

    // 3. fall_to_land, locomotion_stop, and posture_bridge all finish cleanly & cancel works immediately
    for (const chain of [createFallToLandChain(), createLocomotionStopChain(), createPostureBridgeChain('sleep', 'stand')]) {
      ctrl.start(chain, ctx);
      expect(ctrl.isActive()).toBe(true);
      for (let i = 0; i < 120 && ctrl.isActive(); i++) ctrl.step(0.05, ctx);
      expect(ctrl.isActive()).toBe(false);
    }
    ctrl.start(createFallToDizzyChain(), ctx);
    ctrl.cancel(ctx);
    expect(ctrl.isActive()).toBe(false);
  });

  it('v4.0 Phase 3 & 4: motion-curves.js provides smooth finite curves (< 0.05 boundary) and registers all 6 new actions without breaking map counts', async () => {
    expect(Object.keys(DEFAULT_MOTION_MAP)).toHaveLength(18);
    expect(Object.keys(DEFAULT_EXPRESSION_MAP)).toHaveLength(28);
    expect(easeOutBack(0)).toBeCloseTo(0, 3);
    expect(easeOutBack(1)).toBeCloseTo(1, 3);
    expect(fourBeatEnvelope(0)).toBeLessThan(0.05);
    expect(fourBeatEnvelope(1)).toBeLessThan(0.05);
    expect(sampleKeyframeTrack([{ t: 0, v: 0 }, { t: 0.5, v: 10 }, { t: 1, v: 0 }], 0.5)).toBeCloseTo(10, 3);

    const sixNew = ['peek', 'applaud', 'salute', 'sigh', 'celebrate', 'curtsy'] as const;
    const allMotions = ['wave', 'bow', 'nod', 'shake', 'dance', 'flap', 'shiver', 'look', 'spin', 'stretch', 'yawn', 'tidy_hair', 'cheer', 'shy_hide', 'music_sway', 'heart_pose', 'hold_star', 'play_game', 'sing_mic', ...sixNew];
    for (const id of allMotions) {
      const start = sampleMotionBoneOverrides(id, 0);
      const mid = sampleMotionBoneOverrides(id, 0.5);
      const end = sampleMotionBoneOverrides(id, 1);
      expect(mid && Object.keys(mid).length).toBeGreaterThan(0);
      for (const sample of [start, mid, end]) {
        if (!sample) continue;
        for (const [k, v] of Object.entries(sample)) {
          expect(Number.isFinite(v), `${id}.${k} must be finite`).toBe(true);
        }
      }
      // Boundary continuity: start & end bone deltas (excluding binary fase* toggles & _bodyLock) stay near neutral
      for (const boundary of [start, end]) {
        if (!boundary) continue;
        for (const [k, v] of Object.entries(boundary)) {
          if (k.startsWith('fase') || k.startsWith('_')) continue;
          const neutral = (k === 'ParamEyeLOpen' || k === 'ParamEyeROpen') ? 1 : 0;
          expect(Math.abs(Number(v) - neutral), `${id}.${k} boundary should be < 0.05 from neutral`).toBeLessThan(0.05);
        }
      }
    }
    for (const scene of ['speaking', 'think', 'inspect', 'phone_browse', 'desk_work']) {
      const ov = sampleSceneBoneOverrides(scene, 1.25);
      expect(ov && Object.keys(ov).length).toBeGreaterThan(0);
    }
    expect(sampleTransitionBoneOverrides('impact_cushion', 0.5)).toBeTruthy();

    // All 6 new actions resolve via resolveAvatarAction and trigger paired expressions/emotes (including sigh delayed trigger)
    const emotes: Array<string | null> = [];
    const renderer = new UniversalAvatarRenderer({
      canvas: { width: 1200, height: 800, getContext: () => null },
      model: { format: 'live2d-v3', name: 'Xi', expressions: {}, motions: {} },
      bounds: () => ({ width: 1200, height: 800, floorY: 740 }),
      motionProfile: 'vivid',
      live2dAdapter: {
        setExpression: () => {},
        setEmoteOverlay: (e: string | null) => { emotes.push(e); },
        setOverrideParameters: () => {},
        setPoseOverlay: () => {},
        playMotion: () => {},
        setActiveProp: () => {},
        spawnSparkles: () => {},
        spawnParticles: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    renderer.model = { format: 'live2d-v3', name: 'Xi', expressions: {}, motions: {} };
    for (const act of sixNew) {
      expect(resolveAvatarAction(act, { parsed: { format: 'live2d-v3' } })?.id).toBe(act);
      expect(renderer.onPetAct(act)).toBe(true);
      for (let i = 0; i < 30; i++) renderer.step(1 / 30);
    }
    // 'sigh' fires its delayed 'sigh' emote & sleepy expression once k >= 0.24
    emotes.length = 0;
    renderer.onPetAct('sigh');
    for (let i = 0; i < 24; i++) renderer.step(1 / 30);
    expect(emotes).toContain('sigh');
    expect(renderer.expression).toBe('sleepy');
    renderer.dispose();
  });

  it('v4.0 Phase 5: dual-channel expression fade, blink suppression > 0.35, 4-level priority, dialogExpressionHold, and eco zero-redraw', () => {
    // 1. Live2DCubismAdapter dual-channel weight fade, fase* 0.35 switch, and blink suppression
    const paramStore: Record<string, number> = { ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamMouthForm: 0 };
    const coreModel = {
      getParameterValueById: (id: string) => paramStore[id] ?? 0,
      setParameterValueById: (id: string, v: number) => { paramStore[id] = v; },
      addParameterValueById: (id: string, v: number) => { paramStore[id] = (paramStore[id] ?? 0) + v; },
    };
    const adapter = new Live2DCubismAdapter({} as any, { PIXI: {}, Live2DModel: {} } as any);
    adapter.motionProfile = 'vivid';
    adapter.model = { update: () => {}, destroy: () => {}, expression: () => Promise.resolve(), internalModel: { coreModel, motionManager: { expressionManager: { resetExpression: () => {} } } } };
    adapter.parsed = {
      expressions: {
        happy: { name: 'happy', data: { Parameters: [{ Id: 'ParamMouthForm', Value: 1, Blend: 'Add' }, { Id: 'fase10', Value: 1, Blend: 'Add' }] } },
        wink: { name: 'wink', data: { Parameters: [{ Id: 'ParamEyeLOpen', Value: 0, Blend: 'Overwrite' }, { Id: 'fase20', Value: 1, Blend: 'Add' }] } },
      },
      motions: {},
    };

    adapter.setExpression('happy', { fadeIn: 0.22, fadeOut: 0.28 });
    expect(adapter.expressionWeight).toBe(0);
    // Advance ~0.12s -> weight ~0.55 (> 0.35), fase10 switches on & blink is suppressed for eye-controlled 'happy'
    for (let i = 0; i < 4; i++) adapter.update(0.03);
    expect(adapter.expressionWeight).toBeGreaterThan(0.35);
    adapter.blinkPhase = 0.5; // Mid-blink
    paramStore.ParamEyeLOpen = 0.9;
    paramStore.ParamEyeROpen = 0.9;
    paramStore.ParamMouthForm = 0;
    adapter._applyLiveParameters(coreModel);
    // Blink must NOT overwrite ParamEyeLOpen to 0 while happy weight > 0.35
    expect(paramStore.ParamEyeLOpen).toBeCloseTo(0.9, 2);
    expect(paramStore.fase10).toBe(1);
    expect(paramStore.ParamMouthForm).toBeGreaterThan(0.35);

    // Crossfade to 'wink': before curW reaches 0.35, prev fase10 stays active; once >= 0.35, fase10 clears & fase20 activates
    adapter.setExpression('wink', { fadeIn: 0.22, fadeOut: 0.28 });
    expect(adapter.prevExpressionOps.length).toBeGreaterThan(0);
    adapter.update(0.04); // curW ~0.18 < 0.35
    adapter._applyLiveParameters(coreModel);
    expect(paramStore.fase10).toBe(1);
    expect(paramStore.fase20 ?? 0).toBe(0);
    for (let i = 0; i < 4; i++) adapter.update(0.04); // curW > 0.35
    adapter._applyLiveParameters(coreModel);
    expect(paramStore.fase10).toBe(0);
    expect(paramStore.fase20).toBe(1);
    adapter.dispose();

    // 2. UniversalAvatarRenderer 4-level priority, dialogExpressionHold, walk preservation, and Pose overlay retention
    const exprCalls: string[] = [];
    const poseLog: Array<string | null> = [];
    const renderer = new UniversalAvatarRenderer({
      canvas: { width: 1200, height: 800, getContext: () => null },
      model: { format: 'live2d-v3', name: 'Xi', expressions: {}, motions: {} },
      bounds: () => ({ width: 1200, height: 800, floorY: 740 }),
      motionProfile: 'vivid',
      live2dAdapter: {
        setExpression: (t: string) => { exprCalls.push(t); },
        setEmoteOverlay: () => {},
        setOverrideParameters: () => {},
        setPoseOverlay: (p: string | null) => { poseLog.push(p); },
        playMotion: () => {},
        setActiveProp: () => {},
        spawnSparkles: () => {},
        spawnParticles: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    renderer.model = { format: 'live2d-v3', name: 'Xi', expressions: {}, motions: {} };

    // Head-pat happy (P1) followed by nod (P2 happy) must NOT restart/flicker happy
    renderer.onPetAct('happy');
    const callsAfterHappy = exprCalls.length;
    renderer.onPetAct('nod');
    expect(renderer.expression).toBe('happy');
    expect(exprCalls.length).toBe(callsAfterHappy);

    // Dialog expression hold keeps expression alive past 5s, preserves across walk(), and fades out 1.2s after release
    renderer.set({ dialogExpressionHold: true });
    renderer.onPetAct('love');
    expect(renderer.expression).toBe('love');
    for (let i = 0; i < 160; i++) renderer.step(1 / 30); // > 5.3s
    expect(renderer.expression).toBe('love');
    renderer.walk(900, false);
    expect(renderer.expression).toBe('love');
    renderer.set({ dialogExpressionHold: false });
    for (let i = 0; i < 20; i++) renderer.step(1 / 30); // ~0.67s < 1.2s tail
    expect(renderer.expression).toBe('love');
    for (let i = 0; i < 25; i++) renderer.step(1 / 30); // > 1.2s tail
    expect(renderer.expression).toBe('neutral');

    // Non-preview expression keeps 2D Pose overlay active; 'expr:<name>' preview forces Live2D (null)
    renderer.onPetAct('sit');
    expect(poseLog.at(-1)).toBe('sit');
    renderer.onPetAct('happy');
    expect(poseLog.at(-1)).toBe('sit');
    renderer.onPetAct('expr:happy');
    expect(poseLog.at(-1)).toBeNull();
    renderer.dispose();

    // 3. Eco mode idle zero-redraw contract remains intact
    expect(AVATAR_PERF_CONSTRAINTS).toEqual({
      autoBlink: false,
      gazeTracking: false,
      pcmLipSync: false,
      idleMicroMotion: false,
    });
    const ecoRenderer = new UniversalAvatarRenderer({
      canvas: { width: 1200, height: 800, getContext: () => null },
      model: { format: 'live2d-v3', name: 'Xi', expressions: {}, motions: {} },
      bounds: () => ({ width: 1200, height: 800, floorY: 740 }),
      motionProfile: 'eco',
      live2dAdapter: {
        setExpression: () => {},
        setEmoteOverlay: () => {},
        setOverrideParameters: () => {},
        setPoseOverlay: () => {},
        playMotion: () => {},
        setActiveProp: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    ecoRenderer.step(1 / 30);
    const rendersBeforeIdle = ecoRenderer.renderCount;
    for (let i = 0; i < 60; i++) ecoRenderer.step(1 / 30);
    expect(ecoRenderer.renderCount).toBe(rendersBeforeIdle);
    ecoRenderer.dispose();
  });

  it('Phase 3: touch bone curves, Live2D touch overlay decay & hitTestAreas, vivid multi-zone linkage, and eco degradation', () => {
    // 1. All 5 touch bone curves stay strictly within SAFE_PARAM_CLAMPS and never emit fase* switches
    const oneShotCurves = ['touch_poke_recoil', 'touch_flinch', 'touch_guard_flinch'] as const;
    for (const id of oneShotCurves) {
      for (const dir of [1, -1]) {
        for (const k of [0, 0.15, 0.35, 0.65, 1]) {
          const ov = sampleTouchBoneOverrides(id, { k, dir });
          expect(ov).not.toBeNull();
          for (const [param, val] of Object.entries(ov!)) {
            expect(param.startsWith('fase')).toBe(false);
            expect(Number.isFinite(val)).toBe(true);
            const clampBounds = (SAFE_PARAM_CLAMPS as Record<string, readonly [number, number]>)[param];
            if (clampBounds) {
              expect(val).toBeGreaterThanOrEqual(clampBounds[0]);
              expect(val).toBeLessThanOrEqual(clampBounds[1]);
            }
          }
        }
      }
    }
    const rightRecoil = sampleTouchBoneOverrides('touch_poke_recoil', { k: 0.2, dir: 1 })!;
    const leftRecoil = sampleTouchBoneOverrides('touch_poke_recoil', { k: 0.2, dir: -1 })!;
    expect(leftRecoil.ParamAngleX).toBeCloseTo(-(rightRecoil.ParamAngleX ?? 0), 5);

    for (const ov of [
      sampleTouchBoneOverrides('touch_nuzzle', { t: 1.2, vx: 0.8, intensity: 1 }),
      sampleTouchBoneOverrides('touch_pinch', { pullX: 1, pullY: -0.8 }),
    ]) {
      expect(ov).not.toBeNull();
      for (const [param, val] of Object.entries(ov!)) {
        expect(param.startsWith('fase')).toBe(false);
        const clampBounds = (SAFE_PARAM_CLAMPS as Record<string, readonly [number, number]>)[param];
        if (clampBounds) {
          expect(val).toBeGreaterThanOrEqual(clampBounds[0]);
          expect(val).toBeLessThanOrEqual(clampBounds[1]);
        }
      }
    }

    // 2. Live2DCubismAdapter touch overlay clamps values, strips fase*/_* keys, and decays to zero <= 0.25s
    const adapter = new Live2DCubismAdapter({ motionProfile: 'vivid' });
    adapter.model = {
      visible: true,
      hitTest: (x: number, y: number) => (x > 100 && y > 100 ? ['HitAreaHead', 'HitAreaEar'] : []),
      internalModel: {
        coreModel: {
          getParameterCount: () => 0,
          setParameterValueById: () => {},
        },
      },
      update: () => {},
      destroy: () => {},
    };
    expect(adapter.hitTestAreas(150, 150)).toEqual(['HitAreaHead', 'HitAreaEar']);
    expect(adapter.hitTestAreas(10, 10)).toEqual([]);
    adapter.model.visible = false;
    expect(adapter.hitTestAreas(150, 150)).toEqual([]);
    adapter.model.visible = true;
    adapter.model.hitTest = () => { throw new Error('hitTest boom'); };
    expect(adapter.hitTestAreas(150, 150)).toEqual([]);

    adapter.setTouchOverlayParameters({
      ParamAngleX: 999,
      ParamBodyAngleX: -999,
      fase86: 1,
      _internal: 1,
    });
    expect(adapter.touchOverrides.ParamAngleX).toBe(SAFE_PARAM_CLAMPS.ParamAngleX[1]);
    expect(adapter.touchOverrides.ParamBodyAngleX).toBe(SAFE_PARAM_CLAMPS.ParamBodyAngleX[0]);
    expect('fase86' in adapter.touchOverrides).toBe(false);
    expect('_internal' in adapter.touchOverrides).toBe(false);
    // Step a few frames to ramp up smoothTouchOverrides, then clear and verify <= 0.25s full zero decay
    for (let i = 0; i < 6; i++) adapter.update(1 / 60);
    expect(adapter.smoothTouchOverrides.ParamAngleX).toBeGreaterThan(5);
    adapter.setTouchOverlayParameters({});
    // 15 frames at 60fps = 0.25s
    for (let i = 0; i < 15; i++) adapter.update(1 / 60);
    expect(Object.keys(adapter.smoothTouchOverrides)).toEqual([]);
    adapter.dispose();

    // 3. UniversalAvatarRenderer vivid integration: hover-pet, cheek pinch (no body move), chest guard + evadeHop, sound & custom touchReactions
    const emitted: Array<{ kind: string; data: any }> = [];
    const sounds: Array<{ slots: any; category: string; args: any[] }> = [];
    const touchOverlays: Array<Record<string, number>> = [];
    const renderer = new UniversalAvatarRenderer({
      canvas: { width: 1000, height: 600, getContext: () => null },
      model: { format: 'live2d-v3', name: 'Solis', expressions: {}, motions: {} },
      bounds: () => ({
        W: 1000,
        H: 600,
        floorY: 560,
        S: 1,
        ledges: [{ x0: 200, x1: 600, y: 360 }],
      }),
      start: { x: 500, facing: 1 },
      motionProfile: 'vivid',
      touchReactions: {
        zh: { chest_t1: ['自定义护胸台词！'] },
        en: { chest_t1: ['Custom guard line!'] },
      },
      emit: (kind: string, data: any) => emitted.push({ kind, data }),
      sound: (slots: any, category: string, ...args: any[]) => sounds.push({ slots, category, args }),
      live2dAdapter: {
        setExpression: () => {},
        setEmoteOverlay: () => {},
        setOverrideParameters: () => {},
        setTouchOverlayParameters: (ov: Record<string, number>) => touchOverlays.push({ ...ov }),
        hitTestAreas: () => [],
        addPhysicsImpulse: () => {},
        setPhysicsImpulse: () => {},
        spawnParticles: () => {},
        spawnSparkles: () => {},
        setPoseOverlay: () => {},
        playMotion: () => {},
        setActiveProp: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    renderer.step(1 / 30);
    const box = renderer.layout().box;
    const cx = box.x + box.w * 0.5;
    const headY = box.y + box.h * 0.16;
    const cheekX = box.x + box.w * 0.37;
    const cheekY = box.y + box.h * 0.225;
    const chestY = box.y + box.h * 0.35;

    // 3a. Hover-pet across head drives normalized touch_nuzzle & purr fallback; reports touch once on tick() timeout end with durationMs
    const petXs = [cx - 12, cx + 12, cx - 12, cx + 12, cx - 12, cx + 12, cx - 12, cx + 12];
    for (let i = 0; i < petXs.length; i++) {
      renderer.pointer('move', { x: petXs[i], y: headY, t: 100 + i * 60 });
    }
    renderer.step(1 / 30);
    // Start fires 0ms reaction (carrying fallbackSoundSlots for single-point audio dispatch in pet-app.js) + nuzzle overlay, without prematurely emitting duplicate World touch or dual direct SFX
    expect(emitted.filter((e) => e.kind === 'touch' && e.data.kind === 'pet')).toHaveLength(0);
    const petReaction = emitted.find((e) => e.kind === 'touch-reaction' && e.data.key === 'head_pet');
    expect(petReaction).toBeDefined();
    expect(petReaction?.data.fallbackSoundSlots).toContain('purr');
    expect(sounds.some((s) => Array.isArray(s.slots) && s.slots.includes('purr'))).toBe(false);
    expect(touchOverlays.some((ov) => typeof ov.ParamEyeLOpen === 'number' && ov.ParamEyeLOpen < 0.8)).toBe(true);
    // Continue petting past petPeriodicMs (900ms) then pause > 650ms to settle:
    // continuous ticks and end settlement must not re-roll or cut off the head_pet reaction line.
    for (let i = 0; i < 6; i++) {
      renderer.pointer('move', { x: cx + (i % 2 === 0 ? -12 : 12), y: headY, t: 1050 + i * 120 });
    }
    for (let i = 0; i < 24; i++) renderer.step(1 / 30);
    const petTouchEvents = emitted.filter((e) => e.kind === 'touch' && e.data.kind === 'pet');
    expect(petTouchEvents).toHaveLength(1);
    expect(petTouchEvents[0].data.durationMs).toBeGreaterThanOrEqual(650);
    expect(emitted.filter((e) => e.kind === 'touch-reaction' && e.data.key === 'head_pet')).toHaveLength(1);
    expect(touchOverlays.at(-1)).toEqual({});

    // 3b. Cheek pinch deforms face without translating body position; emits exactly 1 touch on end
    const xBeforePinch = renderer.x;
    const yBeforePinch = renderer.y;
    renderer.pointer('down', { x: cheekX, y: cheekY, t: 2000 });
    renderer.pointer('move', { x: cheekX + 26, y: cheekY - 10, t: 2050 });
    renderer.step(1 / 30);
    expect(renderer.x).toBe(xBeforePinch);
    expect(renderer.y).toBe(yBeforePinch);
    expect(emitted.filter((e) => e.kind === 'touch' && e.data.kind === 'pinch')).toHaveLength(0);
    expect(emitted.some((e) => e.kind === 'touch-reaction' && e.data.key === 'cheek_pinch')).toBe(true);
    expect(touchOverlays.some((ov) => Math.abs(ov.ParamAngleX ?? 0) > 5)).toBe(true);
    renderer.pointer('up', { x: cheekX + 26, y: cheekY - 10, t: 2220 });
    const pinchTouchEvents = emitted.filter((e) => e.kind === 'touch' && e.data.kind === 'pinch');
    expect(pinchTouchEvents).toHaveLength(1);
    expect(pinchTouchEvents[0].data.durationMs).toBeGreaterThanOrEqual(200);
    expect(emitted.filter((e) => e.kind === 'touch-reaction' && e.data.key === 'cheek_pinch')).toHaveLength(1);

    // 3c. High-sensitivity chest poke reads language-keyed pack touchReactions ({ zh: { chest_t1 } }) & escalates to evadeHop
    const xBeforeChest = renderer.x;
    renderer.pointer('down', { x: cx + 10, y: chestY, t: 3000 });
    renderer.pointer('up', { x: cx + 10, y: chestY, t: 3040 });
    const chestReaction = emitted.find((e) => e.kind === 'touch-reaction' && e.data.key === 'chest_t1' && e.data.text === '自定义护胸台词！');
    expect(chestReaction).toBeDefined();
    expect(chestReaction?.data.fallbackSoundSlots).toContain('touch_chest_poke');
    expect(sounds.some((s) => Array.isArray(s.slots) && s.slots.includes('touch_chest_poke'))).toBe(false);
    // Second chest poke within combo window -> tier 2 evadeHop away from cursor (cx+10 -> hops left)
    renderer.pointer('down', { x: cx + 10, y: chestY, t: 3500 });
    renderer.pointer('up', { x: cx + 10, y: chestY, t: 3540 });
    for (let i = 0; i < 15; i++) renderer.step(1 / 30);
    expect(renderer.x).toBeLessThan(xBeforeChest - 10);

    // 3d. Drag shake preserves shaken: true on drop AND window-ledge snap forwards perch: 'window_top'
    renderer.place(400, 1);
    const bodyHit = renderer.layout().hit[0];
    renderer.pointer('down', { x: bodyHit.x, y: bodyHit.y, t: 5000 });
    const shakePts = [
      { x: bodyHit.x - 45, y: 360, t: 5040 },
      { x: bodyHit.x + 45, y: 360, t: 5080 },
      { x: bodyHit.x - 45, y: 360, t: 5120 },
      { x: bodyHit.x + 45, y: 360, t: 5160 },
      { x: bodyHit.x - 45, y: 360, t: 5200 },
      { x: 400, y: 360 + (bodyHit.y - renderer.y), t: 5400 },
      { x: 400, y: 360 + (bodyHit.y - renderer.y), t: 5560 },
    ];
    for (const pt of shakePts) renderer.pointer('move', pt);
    renderer.pointer('up', { x: 400, y: 360 + (bodyHit.y - renderer.y), t: 5600 });
    expect(emitted.some((e) => e.kind === 'touch' && e.data.kind === 'shake')).toBe(true);
    const dropEv = emitted.filter((e) => e.kind === 'touch' && e.data.kind === 'drop').at(-1);
    expect(dropEv?.data).toMatchObject({ kind: 'drop', shaken: true, perch: 'window_top' });
    renderer.dispose();

    // 4. Eco mode retains basic touch emission with zero errors & preserves idle zero-redraw
    const ecoEvents: Array<{ kind: string; data: any }> = [];
    let ecoOverlayCalls = 0;
    const ecoRenderer = new UniversalAvatarRenderer({
      canvas: { width: 1000, height: 600, getContext: () => null },
      model: { format: 'live2d-v3', name: 'Solis', expressions: {}, motions: {} },
      bounds: () => ({ W: 1000, H: 600, floorY: 560, S: 1 }),
      start: { x: 500, facing: 1 },
      motionProfile: 'eco',
      emit: (kind: string, data: any) => ecoEvents.push({ kind, data }),
      live2dAdapter: {
        setExpression: () => {},
        setEmoteOverlay: () => {},
        setOverrideParameters: () => {},
        setTouchOverlayParameters: () => { ecoOverlayCalls += 1; },
        hitTestAreas: () => [],
        setPoseOverlay: () => {},
        playMotion: () => {},
        setActiveProp: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    ecoRenderer.step(1 / 30);
    const ecoBox = ecoRenderer.layout().box;
    ecoRenderer.pointer('down', { x: ecoBox.x + ecoBox.w * 0.5, y: ecoBox.y + ecoBox.h * 0.78, t: 100 });
    ecoRenderer.pointer('up', { x: ecoBox.x + ecoBox.w * 0.5, y: ecoBox.y + ecoBox.h * 0.78, t: 140 });
    expect(ecoEvents.some((e) => e.kind === 'touch' && e.data.kind === 'poke')).toBe(true);
    expect(ecoOverlayCalls).toBe(0);
    ecoRenderer.step(1 / 30);
    const idleRenders = ecoRenderer.renderCount;
    for (let i = 0; i < 60; i++) ecoRenderer.step(1 / 30);
    expect(ecoRenderer.renderCount).toBe(idleRenders);
    ecoRenderer.dispose();
  });

  it('Phase 6: 9 extended expressions, procedural parameter clamping, vector comic VFX, 4 new particles, and clean dispose', () => {
    const PHASE6_EXPRESSIONS = [
      'deadpan', 'disgust', 'furious', 'speechless', 'bored',
      'tease', 'sparkle_eyes', 'panic', 'blush_intense',
    ] as const;

    // 1. DEFAULT_EXPRESSION_MAP exposes all 9 new expressions with VRM1/VRM0/Live2D aliases & accent hex
    for (const id of PHASE6_EXPRESSIONS) {
      const entry = (DEFAULT_EXPRESSION_MAP as Record<string, any>)[id];
      expect(entry, `missing DEFAULT_EXPRESSION_MAP.${id}`).toBeDefined();
      expect(typeof entry.vrm1).toBe('string');
      expect(typeof entry.vrm0).toBe('string');
      expect(Array.isArray(entry.live2d) && entry.live2d[0]).toBe(id);
      expect(entry.accent).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }

    // 2. Live2DCubismAdapter procedural fallback obeys SAFE_PARAM_CLAMPS and never emits fase* switches
    const adapter = new Live2DCubismAdapter({ motionProfile: 'vivid' }) as any;
    adapter.parsed = { expressions: {}, motions: {} };
    adapter.model = {
      internalModel: {
        motionManager: { expressionManager: { resetExpression: () => {} } },
        coreModel: {
          getParameterIndex: () => -1,
          setParameterValueById: () => {},
          getParameterValueById: () => 0,
          update: () => {},
        },
      },
      expression: () => {},
      update: () => {},
      destroy: () => {},
    };
    const drawCalls: string[] = [];
    let graphicsDestroyed = false;
    let particleDestroyed = false;
    let badgeTexDestroyed = 0;
    const makeMockGraphics = (onDestroy: () => void) => ({
      alpha: 1,
      clear: () => { drawCalls.push('clear'); },
      lineStyle: () => {},
      beginFill: () => {},
      endFill: () => {},
      drawCircle: () => { drawCalls.push('circle'); },
      drawEllipse: () => { drawCalls.push('ellipse'); },
      drawPolygon: () => { drawCalls.push('poly'); },
      moveTo: () => {},
      lineTo: () => { drawCalls.push('line'); },
      destroy: onDestroy,
    });
    adapter.emoteGraphics = makeMockGraphics(() => { graphicsDestroyed = true; });
    adapter.particleGraphics = makeMockGraphics(() => { particleDestroyed = true; });
    adapter.emoteTextSprite = { visible: false, alpha: 1, position: { set: () => {} }, scale: { set: () => {} }, destroy: () => {} };
    adapter._showEmoteBadge = (key: string) => {
      adapter._emoteBadgeCache.set(key, { tex: { destroy: () => { badgeTexDestroyed += 1; } } });
      drawCalls.push(`badge:${key}`);
    };

    for (const id of PHASE6_EXPRESSIONS) {
      adapter.setExpression(id, { instant: true });
      const params = adapter.expressionParameters as Record<string, number>;
      expect(Object.keys(params).length, `${id} should have procedural params`).toBeGreaterThan(0);
      for (const [k, v] of Object.entries(params)) {
        expect(k.startsWith('fase'), `${id} must not emit fase* param ${k}`).toBe(false);
        const bounds = (SAFE_PARAM_CLAMPS as Record<string, readonly [number, number]>)[k];
        if (bounds) {
          expect(v).toBeGreaterThanOrEqual(bounds[0]);
          expect(v).toBeLessThanOrEqual(bounds[1]);
        }
      }
      const before = drawCalls.length;
      adapter.clock = 0.5;
      adapter.emoteClock = 0.3;
      adapter._renderEmoteOverlay({ cx: 200, bottomY: 420, headTopY: 160 }, 1, 260);
      expect(drawCalls.length, `${id} should render vector VFX`).toBeGreaterThan(before + 1);
    }

    // Eco/throttled mode skips emote VFX rendering cleanly
    adapter.motionProfile = 'eco';
    const beforeEco = drawCalls.length;
    adapter._renderEmoteOverlay({ cx: 200, bottomY: 420, headTopY: 160 }, 1, 260);
    expect(drawCalls.length).toBe(beforeEco + 1); // only g.clear()
    adapter.motionProfile = 'vivid';

    // 3. All 4 new micro-particles spawn, trigger needsUpdate, update physics, draw, and expire
    const NEW_PARTICLES = ['anger_puff', 'sweat_burst', 'gloom_line', 'note'] as const;
    for (const pType of NEW_PARTICLES) {
      adapter.spawnParticles(pType, 200, 180, 3);
    }
    expect(adapter.particles.length).toBe(12);
    expect(adapter.needsUpdate).toBe(true);
    const initialYs = adapter.particles.map((pt: any) => pt.y);
    adapter.update(0.1);
    expect(adapter.particles.some((pt: any, idx: number) => pt.y !== initialYs[idx])).toBe(true);
    // Advance past maxLife (in realistic 50ms ticks since update() clamps single-frame dt) and verify expiry
    for (let i = 0; i < 40; i++) adapter.update(0.05);
    expect(adapter.particles.length).toBe(0);

    // Re-spawn and verify zero leaks on dispose()
    adapter.spawnParticles('anger_puff', 200, 180, 2);
    adapter.dispose();
    expect(adapter.particles.length).toBe(0);
    expect(adapter._emoteBadgeCache.size).toBe(0);
    expect(graphicsDestroyed).toBe(true);
    expect(particleDestroyed).toBe(true);
    expect(badgeTexDestroyed).toBeGreaterThan(0);
  });

  it('v2.1: expression fallback resolves real .exp3.json while keeping canonical emote, foot hit-testing works across postures, evadeHop exits sit, and touch facial overrides arbitrate cleanly', async () => {
    const exprCalls: string[] = [];
    const emoteCalls: Array<string | null> = [];
    const poseCalls: Array<string | null> = [];
    const emitted: Array<{ kind: string; data: any }> = [];
    const renderer = new UniversalAvatarRenderer({
      canvas: { width: 1200, height: 800, getContext: () => null },
      bounds: () => ({ W: 1200, H: 800, floorY: 740, S: 1 }),
      start: { x: 600, facing: 1 },
      motionProfile: 'vivid',
      poses: { sit: { file: 'poses/sit.png', scale: 0.88 }, lie: { file: 'poses/lie.png', scale: 0.44 } },
      emit: (kind: string, data: any) => emitted.push({ kind, data }),
      live2dAdapter: {
        load: async () => {},
        setExpression: (name: string) => exprCalls.push(name),
        setEmoteOverlay: (e: string | null) => emoteCalls.push(e),
        setOverrideParameters: () => {},
        setTouchOverlayParameters: () => {},
        hitTestAreas: () => [],
        addPhysicsImpulse: () => {},
        setPhysicsImpulse: () => {},
        spawnParticles: () => {},
        spawnSparkles: () => {},
        setPoseOverlay: (p: string | null) => poseCalls.push(p),
        playMotion: () => {},
        setActiveProp: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    await renderer.loadModel('xi.model3.json', {
      format: 'live2d-v3',
      manifest: {
        Version: 3,
        FileReferences: {
          Moc: 'xi.moc3',
          Textures: ['t.png'],
          Expressions: [
            { Name: 'angry', File: 'angry.exp3.json' },
            { Name: 'flustered', File: 'flustered.exp3.json' },
            { Name: 'pout', File: 'pout.exp3.json' },
          ],
        },
      },
      extras: { mocBuffer: Buffer.from('MOC3') },
    });

    // 1. Extended expressions resolve to real .exp3.json via candidate chain while keeping canonical emote overlay
    renderer._applyExpression('furious', { priority: 0, duration: 2 });
    expect(exprCalls.at(-1)).toBe('angry');
    expect(emoteCalls.at(-1)).toBe('furious');
    renderer._applyExpression('blush_intense', { priority: 0, duration: 2 });
    expect(exprCalls.at(-1)).toBe('flustered');
    expect(emoteCalls.at(-1)).toBe('blush_intense');
    renderer._applyExpression('disgust', { priority: 0, duration: 2 });
    expect(exprCalls.at(-1)).toBe('pout');
    expect(emoteCalls.at(-1)).toBe('disgust');

    // 2. Foot hit-testing succeeds in stand, sit, and lie postures
    renderer.step(1 / 30);
    const standBox = renderer.layout().box;
    expect(renderer._hitPoint({ x: standBox.x + standBox.w * 0.5, y: standBox.y + standBox.h * 0.91 })).toBe(true);
    renderer.do('sit');
    renderer.step(1 / 30);
    const sitBox = renderer.layout().box;
    expect(renderer._hitPoint({ x: sitBox.x + sitBox.w * 0.5, y: sitBox.y + sitBox.h * 0.91 })).toBe(true);
    renderer.do('lie');
    renderer.step(1 / 30);
    const lieHits = renderer.layout().hit;
    expect(lieHits.length).toBe(3);
    expect(renderer._hitPoint({ x: lieHits[2].x, y: lieHits[2].y })).toBe(true);

    // 3. evadeHop from sit exits sit posture to stand and clears 2D pose overlay, and from phone_browse resets activityScene to 'idle'
    renderer.do('sit');
    for (let i = 0; i < 20; i++) renderer.step(1 / 30);
    expect(renderer.posture).toBe('sit');
    expect(poseCalls.at(-1)).toBe('sit');
    const curSitBox = renderer.layout().box;
    const sitChestX = curSitBox.x + curSitBox.w * 0.5;
    const sitChestY = curSitBox.y + curSitBox.h * 0.36;
    renderer.pointer('down', { x: sitChestX, y: sitChestY, t: 1000 });
    renderer.pointer('up', { x: sitChestX, y: sitChestY, t: 1030 });
    renderer.pointer('down', { x: sitChestX, y: sitChestY, t: 1400 });
    renderer.pointer('up', { x: sitChestX, y: sitChestY, t: 1430 });
    renderer.step(1 / 30);
    expect(renderer.posture).toBe('stand');
    expect(poseCalls.at(-1)).toBeNull();

    renderer.setActivityScene('phone_browse');
    renderer.step(1 / 30);
    expect(renderer.activityScene).toBe('phone_browse');
    const phoneBox = renderer.layout().box;
    const phoneChestX = phoneBox.x + phoneBox.w * 0.5;
    const phoneChestY = phoneBox.y + phoneBox.h * 0.36;
    renderer.pointer('down', { x: phoneChestX, y: phoneChestY, t: 5000 });
    renderer.pointer('up', { x: phoneChestX, y: phoneChestY, t: 5030 });
    renderer.pointer('down', { x: phoneChestX, y: phoneChestY, t: 5400 });
    renderer.pointer('up', { x: phoneChestX, y: phoneChestY, t: 5430 });
    expect(renderer.activityScene).toBe('idle');
    renderer.dispose();

    // 4. Live2DCubismAdapter touchFacialOwned arbitration prevents double-stacking eye/mouth ops
    const store: Record<string, number> = { ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamMouthForm: 0 };
    const core = {
      getParameterValueById: (id: string) => store[id] ?? 0,
      setParameterValueById: (id: string, v: number) => { store[id] = v; },
      addParameterValueById: (id: string, v: number) => { store[id] = (store[id] ?? 0) + v; },
    };
    const adapter = new Live2DCubismAdapter({ motionProfile: 'vivid' }) as any;
    adapter.parsed = {
      expressions: {
        happy: { name: 'happy', data: { Parameters: [{ Id: 'ParamMouthForm', Value: 1, Blend: 'Add' }, { Id: 'ParamEyeLOpen', Value: 0.2, Blend: 'Overwrite' }] } },
      },
      motions: {},
    };
    adapter.model = { update: () => {}, destroy: () => {}, expression: () => Promise.resolve(), internalModel: { coreModel: core, motionManager: { expressionManager: { resetExpression: () => {} } } } };
    adapter.setExpression('happy', { instant: true });
    adapter.setTouchOverlayParameters({ ParamEyeLOpen: 0.4, ParamMouthForm: -0.3 });
    adapter.smoothTouchOverrides = { ParamEyeLOpen: 0.4, ParamMouthForm: -0.3 };
    store.ParamEyeLOpen = 1;
    store.ParamMouthForm = 0;
    adapter._applyLiveParameters(core);
    expect(store.ParamEyeLOpen).toBeCloseTo(0.4, 2);
    expect(store.ParamMouthForm).toBeCloseTo(-0.3, 2);
    adapter.dispose();
  });

  it('v2.2: emits paired { text, sound } touch-reaction payload without duplicate sound dispatch and sanitizes payload in body-host', () => {
    const emitted: Array<{ kind: string; data: any }> = [];
    const sounds: Array<{ slots: any; category: string }> = [];
    const renderer = new UniversalAvatarRenderer({
      canvas: { width: 1000, height: 600, getContext: () => null },
      model: { format: 'live2d-v3', name: 'Solis', expressions: {}, motions: {} },
      bounds: () => ({ W: 1000, H: 600, floorY: 560, S: 1 }),
      start: { x: 500, facing: 1 },
      motionProfile: 'vivid',
      touchReactions: {
        zh: {
          chest_t1: [{ text: '别乱碰啦！', sound: 'voice_chest_01' }],
        },
      },
      emit: (kind: string, data: any) => emitted.push({ kind, data }),
      sound: (slots: any, category: string) => sounds.push({ slots, category }),
      live2dAdapter: {
        setExpression: () => {},
        setEmoteOverlay: () => {},
        setOverrideParameters: () => {},
        setTouchOverlayParameters: () => {},
        hitTestAreas: () => [],
        addPhysicsImpulse: () => {},
        setPhysicsImpulse: () => {},
        spawnParticles: () => {},
        spawnSparkles: () => {},
        setPoseOverlay: () => {},
        playMotion: () => {},
        setActiveProp: () => {},
        update: () => false,
        render: () => {},
        dispose: () => {},
      },
    });
    renderer.step(1 / 30);
    const box = renderer.layout().box;
    renderer.pointer('down', { x: box.x + box.w * 0.5, y: box.y + box.h * 0.35, t: 1000 });
    renderer.pointer('up', { x: box.x + box.w * 0.5, y: box.y + box.h * 0.35, t: 1040 });
    const ev = emitted.find((e) => e.kind === 'touch-reaction' && e.data.key === 'chest_t1');
    expect(ev?.data).toMatchObject({
      key: 'chest_t1',
      text: '别乱碰啦！',
      sound: 'voice_chest_01',
      soundIndex: 0,
      combo: 1,
    });
    expect(ev?.data.fallbackSoundSlots).toContain('touch_chest_poke');
    expect(sounds).toHaveLength(0);
    renderer.dispose();

    // body-host sanitizeTouchReaction forwards valid v2.2 fields and strips/clamps invalid ones
    expect(sanitizeTouchReaction({
      key: 'chest_t1',
      zone: 'chest',
      sensitivity: 'high',
      comboTier: 2,
      text: '别乱碰啦！',
      sound: 'voice_chest_01',
      soundIndex: 2,
      combo: 9,
      fallbackSoundSlots: ['touch_chest_poke', 'sensitive', 'bad slot!', 123],
    })).toEqual({
      key: 'chest_t1',
      zone: 'chest',
      sensitivity: 'high',
      comboTier: 2,
      text: '别乱碰啦！',
      sound: 'voice_chest_01',
      soundIndex: 2,
      combo: 6,
      fallbackSoundSlots: ['touch_chest_poke', 'sensitive'],
    });
    expect(sanitizeTouchReaction({
      key: 'head_pet',
      sound: '../escape',
      soundIndex: 120,
      combo: 0,
    })).toEqual({
      key: 'head_pet',
      sensitivity: 'normal',
      comboTier: 1,
      combo: 1,
    });
  });
});
