import { describe, expect, it } from 'vitest';
// @ts-expect-error Browser-native module has no declaration file.
import { EXPR_PRIORITY, createTouchController, resolveTouchZone, selectTouchReaction } from '../web/touch-engine.js';

/** Standard standing visual frame: x in [100, 300] (center 200, halfW 100), y in [0, 400]. */
const STAND_FRAME = {
  headX: 200,
  sideX: 200,
  topY: 0,
  bottomY: 400,
  halfW: 100,
  horizontal: false,
};

/** Lying visual frame: head on left (headX=120), body toward right (sideX=260), visW=240, y in [200, 320]. */
const LIE_FRAME = {
  headX: 120,
  sideX: 260,
  topY: 200,
  bottomY: 320,
  halfW: 120,
  horizontal: true,
};

describe('resolveTouchZone', () => {
  it('resolves all built-in standing zones accurately', () => {
    // relX = (x - 100) / 200, relY = y / 400 (calibrated to full-body anatomy)
    expect(resolveTouchZone({ x: 200, y: 32 }, STAND_FRAME).id).toBe('crown');
    expect(resolveTouchZone({ x: 200, y: 66 }, STAND_FRAME).id).toBe('head');
    expect(resolveTouchZone({ x: 146, y: 70 }, STAND_FRAME)).toMatchObject({ id: 'ear', sensitivity: 'sensitive', sensitive: true, pettable: true });
    expect(resolveTouchZone({ x: 174, y: 90 }, STAND_FRAME)).toMatchObject({ id: 'cheek_left', pinchable: true, grabbable: false });
    expect(resolveTouchZone({ x: 226, y: 90 }, STAND_FRAME)).toMatchObject({ id: 'cheek_right', pinchable: true, grabbable: false });
    expect(resolveTouchZone({ x: 200, y: 140 }, STAND_FRAME)).toMatchObject({ id: 'chest', sensitivity: 'high', sensitive: true, grabbable: false, pettable: false });
    expect(resolveTouchZone({ x: 200, y: 186 }, STAND_FRAME)).toMatchObject({ id: 'abdomen', sensitivity: 'high', sensitive: true, grabbable: false, pettable: false });
    expect(resolveTouchZone({ x: 132, y: 200 }, STAND_FRAME)).toMatchObject({ id: 'hand', grabbable: true });
    expect(resolveTouchZone({ x: 200, y: 254 }, STAND_FRAME)).toMatchObject({ id: 'thigh', sensitivity: 'high', sensitive: true, grabbable: false, pettable: false });
    expect(resolveTouchZone({ x: 200, y: 364 }, STAND_FRAME)).toMatchObject({ id: 'foot', sensitivity: 'high', sensitive: true, grabbable: false, pettable: false });
    expect(resolveTouchZone({ x: 130, y: 310 }, STAND_FRAME)).toMatchObject({ id: 'body', grabbable: true, sensitivity: 'normal' });
  });

  it('resolves all 11 poseVariant tables (including lie_prone vs sleep_curled, facing mirror, and jelly safe fallback)', () => {
    // Live2D HitArea rules for thigh & foot
    expect(resolveTouchZone({ x: 130, y: 290 }, STAND_FRAME, { hitAreaNames: ['HitAreaSkirt'] })).toMatchObject({ id: 'thigh', sensitivity: 'high' });
    expect(resolveTouchZone({ x: 130, y: 290 }, STAND_FRAME, { hitAreaNames: ['HitAreaShoe'] })).toMatchObject({ id: 'foot', sensitivity: 'high' });

    // 1. walk: slight forward lean & wider stride feet
    expect(resolveTouchZone({ x: 200, y: 364 }, STAND_FRAME, { poseVariant: 'walk' }).id).toBe('foot');
    // 2. stretch: hands raised overhead (relX=0.20, relY=0.10 -> x=140, y=40)
    expect(resolveTouchZone({ x: 140, y: 40 }, STAND_FRAME, { poseVariant: 'stretch' }).id).toBe('hand');
    // 3. point: extended forward hand mirrors cleanly with facing=-1 (relX=0.88, relY=0.24 -> x=276 when facing=1, x=124 when facing=-1)
    expect(resolveTouchZone({ x: 276, y: 96 }, STAND_FRAME, { poseVariant: 'point', facing: 1 }).id).toBe('hand');
    expect(resolveTouchZone({ x: 124, y: 96 }, STAND_FRAME, { poseVariant: 'point', facing: -1 }).id).toBe('hand');
    // 4. phone_stand: hands held near front chest holding phone (relX=0.78, relY=0.34 -> x=256, y=136)
    expect(resolveTouchZone({ x: 256, y: 136 }, STAND_FRAME, { poseVariant: 'phone_stand' }).id).toBe('hand');
    // 5. sit_floor: chest at 0.36, feet at 0.91
    expect(resolveTouchZone({ x: 200, y: 144 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_floor', facing: 1 }).id).toBe('chest');
    expect(resolveTouchZone({ x: 204, y: 364 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_floor', facing: 1 }).id).toBe('foot');
    // 6. sit_ledge: legs dangling downward
    expect(resolveTouchZone({ x: 200, y: 254 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_ledge' }).id).toBe('thigh');
    expect(resolveTouchZone({ x: 200, y: 364 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_ledge' }).id).toBe('foot');
    // 7. sit_low: torso on left (chest x=0.40,y=0.48), legs & feet outstretched right (thigh x=0.61,y=0.66; foot x=0.83,y=0.87)
    expect(resolveTouchZone({ x: 180, y: 192 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_low' }).id).toBe('chest');
    expect(resolveTouchZone({ x: 222, y: 264 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_low' }).id).toBe('thigh');
    expect(resolveTouchZone({ x: 266, y: 348 }, STAND_FRAME, { posture: 'sit', poseVariant: 'sit_low' }).id).toBe('foot');
    // 8-9. lie_prone vs sleep_curled: lie_prone kicking feet raised upper-right (across=0.36 -> y=243, along=0.84 -> x=269); sleep_curled lower-left feet (across=0.66 -> y=279, along=0.88 -> x=278)
    expect(resolveTouchZone({ x: 269, y: 243 }, LIE_FRAME, { posture: 'lie', poseVariant: 'lie_prone' }).id).toBe('foot');
    expect(resolveTouchZone({ x: 278, y: 279 }, LIE_FRAME, { posture: 'sleep', poseVariant: 'sleep_curled' }).id).toBe('foot');
    expect(resolveTouchZone({ x: 269, y: 243 }, LIE_FRAME, { posture: 'sleep', poseVariant: 'sleep_curled' }).id).toBe('body');
    // 10. jelly: never misfires sensitive zones anywhere on lower/middle body
    for (const y of [140, 186, 254, 364]) {
      const z = resolveTouchZone({ x: 200, y }, STAND_FRAME, { poseVariant: 'jelly' });
      expect(z.sensitive).toBe(false);
      expect(z.sensitivity).toBe('normal');
    }
  });

  it('mirrors left/right zones when facing === -1', () => {
    // At x=174 (rawRelX=0.37, relY=0.225 -> y=90), facing=1 hits cheek_left; facing=-1 mirrors to relX=0.63 -> cheek_right
    expect(resolveTouchZone({ x: 174, y: 90 }, STAND_FRAME, { facing: 1 }).id).toBe('cheek_left');
    expect(resolveTouchZone({ x: 174, y: 90 }, STAND_FRAME, { facing: -1 }).id).toBe('cheek_right');
  });

  it('adapts hit zones for sit, lie, and sleep postures', () => {
    // Sit: y=144 (relY=0.36) is chest, y=190 (relY=0.475) is abdomen
    expect(resolveTouchZone({ x: 200, y: 144 }, STAND_FRAME, { posture: 'sit' }).id).toBe('chest');
    expect(resolveTouchZone({ x: 200, y: 190 }, STAND_FRAME, { posture: 'sit' }).id).toBe('abdomen');

    // Horizontal lie/sleep: crownEdgeX = 120 - 0.22*240 = 67.2, visW = 240, y in [200, 320] (visH = 120)
    // lie_prone head: across=0.38 (y=246), along=0.24 (x=125)
    expect(resolveTouchZone({ x: 125, y: 246 }, LIE_FRAME, { posture: 'lie' }).id).toBe('head');
    // lie_prone chest: across=0.73 (y=288), along=0.28 (x=134)
    expect(resolveTouchZone({ x: 134, y: 288 }, LIE_FRAME, { posture: 'lie' }).id).toBe('chest');
    // sleep_curled chest: across=0.44 (y=253), along=0.44 (x=173)
    expect(resolveTouchZone({ x: 173, y: 253 }, LIE_FRAME, { posture: 'sleep' }).id).toBe('chest');
    // sleep_curled abdomen: across=0.58 (y=270), along=0.54 (x=197)
    expect(resolveTouchZone({ x: 197, y: 270 }, LIE_FRAME, { posture: 'sleep' }).id).toBe('abdomen');
  });

  it('enforces priority: Live2D HitAreas > custom touchZones > built-in defaults, and applies property-only overrides', () => {
    const customZones = {
      tail: { shape: 'circle', x: 0.85, y: 0.85, r: 0.12, sensitivity: 'sensitive', pettable: true },
      custom_ear: { hitArea: 'HitAreaFoxEar', sensitivity: 'high', label: { zh: '狐狸耳' } },
      chest: { sensitivity: 'normal', grabbable: true },
    };

    // 1. Live2D HitArea wins even when coordinates are over body
    const hitCustomArea = resolveTouchZone({ x: 200, y: 340 }, STAND_FRAME, {
      hitAreaNames: ['HitAreaFoxEar'],
      touchZones: customZones,
    });
    expect(hitCustomArea).toMatchObject({ id: 'custom_ear', sensitivity: 'high', sensitive: true, label: { zh: '狐狸耳' } });

    // Built-in HitArea heuristic wins over 2D body coords
    const hitBuiltinArea = resolveTouchZone({ x: 200, y: 340 }, STAND_FRAME, {
      hitAreaNames: ['HitAreaEar'],
    });
    expect(hitBuiltinArea).toMatchObject({ id: 'ear', sensitivity: 'sensitive' });

    // 2. Custom 2D zone wins over built-in body fallback (x=270 -> relX=0.85, y=340 -> relY=0.85)
    const hitCustom2d = resolveTouchZone({ x: 270, y: 340 }, STAND_FRAME, { touchZones: customZones });
    expect(hitCustom2d).toMatchObject({ id: 'tail', sensitivity: 'sensitive', sensitive: true, pettable: true });

    // 3. Property-only override on built-in zone (`chest` downgraded to normal & grabbable)
    const hitOverriddenChest = resolveTouchZone({ x: 200, y: 140 }, STAND_FRAME, { touchZones: customZones });
    expect(hitOverriddenChest).toMatchObject({ id: 'chest', sensitivity: 'normal', sensitive: false, grabbable: true });

    // 4. sensitiveZones shorthand upgrades a built-in normal zone (`hand`)
    const hitSensHand = resolveTouchZone({ x: 132, y: 200 }, STAND_FRAME, { sensitiveZones: ['hand'] });
    expect(hitSensHand).toMatchObject({ id: 'hand', sensitivity: 'sensitive', sensitive: true });
  });
});

describe('createTouchController', () => {
  it('ignores straight pass-through hover over head, but activates and settles head-pat on back-and-forth rubbing', () => {
    const ctrl = createTouchController();

    // Pass-through across head (single direction, 0 reversals) -> 0 events
    let t = 1000;
    for (const x of [160, 185, 210, 235, 260]) {
      const res = ctrl.onPointer({ type: 'move', x, y: 66, now: t, frame: STAND_FRAME });
      expect(res.events).toEqual([]);
      expect(res.state.activePet).toBeNull();
      t += 60;
    }

    // Leave resets hover
    ctrl.onPointer({ type: 'leave', x: 280, y: 66, now: t + 20, frame: STAND_FRAME });

    // Back-and-forth rubbing on head: >=2 reversals, >=93.5px distance (halfW=100 -> headW=110 -> minDist=93.5), >=220ms dwell
    t = 2000;
    const pts = [170, 215, 175, 220, 180];
    let started = null;
    for (const x of pts) {
      const res = ctrl.onPointer({ type: 'move', x, y: 66, now: t, frame: STAND_FRAME });
      if (res.events.length) started = res.events[0];
      t += 80;
    }
    expect(started).not.toBeNull();
    expect(started).toMatchObject({ kind: 'pet', phase: 'start', zone: 'head', asleep: false, woke: false });
    expect(ctrl.getState().activePet).toMatchObject({ zone: 'head' });

    // Periodic tick after >=900ms of continued rubbing
    let tickEvent = null;
    for (let i = 0; i < 6; i++) {
      const x = i % 2 === 0 ? 215 : 175;
      t += 200;
      const res = ctrl.onPointer({ type: 'move', x, y: 66, now: t, frame: STAND_FRAME });
      if (res.events.length) tickEvent = res.events[0];
    }
    expect(tickEvent).toMatchObject({ kind: 'pet', phase: 'tick', zone: 'head' });

    // Pause > 650ms settles pet session with final durationMs
    const settled = ctrl.tick(t + 700);
    expect(settled.events).toHaveLength(1);
    expect(settled.events[0]).toMatchObject({ kind: 'pet', phase: 'end', zone: 'head' });
    expect(settled.events[0].durationMs).toBeGreaterThan(1000);
    expect(settled.state.activePet).toBeNull();
  });

  it('intercepts hover-rub on chest/abdomen with high-sensitivity resistance instead of gentle petting', () => {
    const ctrl = createTouchController();
    let t = 1000;
    // Rub back-and-forth across chest (x around 200, y=140 -> relY=0.35)
    const xs = [180, 220, 180, 220, 180];
    const emitted = [];
    for (const x of xs) {
      const res = ctrl.onPointer({ type: 'move', x, y: 140, now: t, frame: STAND_FRAME });
      emitted.push(...res.events);
      expect(res.state.activePet).toBeNull();
      t += 80;
    }
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      kind: 'poke',
      zone: 'chest',
      sensitivity: 'high',
      rubbed: true,
    });
    expect(emitted[0].reaction.motion).toBe('touch_guard_flinch');
    expect(emitted[0].reaction.soundSlots).toContain('touch_chest');
    expect(emitted[0].reaction.soundSlots).toContain('sensitiveHigh');
  });

  it('separates cheek pinch, high-sensitivity guard, body/hand grab + throttled shake, and airborne catch', () => {
    const ctrl = createTouchController();

    // 1. Cheek drag (>4px) enters pinch (never grab), clamps pull vector, and releases with pinch end
    ctrl.onPointer({ type: 'down', x: 174, y: 90, now: 100, frame: STAND_FRAME });
    const pinchStart = ctrl.onPointer({ type: 'move', x: 164, y: 92, now: 120, frame: STAND_FRAME });
    expect(pinchStart.state.mode).toBe('pinch');
    expect(pinchStart.events[0]).toMatchObject({ kind: 'pinch', phase: 'start', zone: 'cheek_left' });

    const pinchClamp = ctrl.onPointer({ type: 'move', x: 50, y: 200, now: 160, frame: STAND_FRAME });
    expect(pinchClamp.state.activePinch).toMatchObject({ zone: 'cheek_left', pullX: -1, pullY: 1 });

    const pinchEnd = ctrl.onPointer({ type: 'up', x: 50, y: 200, now: 220, frame: STAND_FRAME });
    expect(pinchEnd.events[0]).toMatchObject({ kind: 'pinch', phase: 'end', zone: 'cheek_left' });
    expect(pinchEnd.events[0].reaction.soundSlots).toContain('pinchRelease');

    // 2. Cheek tap (<=4px) resolves as poke
    ctrl.onPointer({ type: 'down', x: 174, y: 90, now: 300, frame: STAND_FRAME });
    const cheekPoke = ctrl.onPointer({ type: 'up', x: 176, y: 91, now: 340, frame: STAND_FRAME });
    expect(cheekPoke.events[0]).toMatchObject({ kind: 'poke', zone: 'cheek_left' });

    // 3. Chest drag never enters grab — triggers high-sensitivity guard resistance
    ctrl.onPointer({ type: 'down', x: 200, y: 140, now: 500, frame: STAND_FRAME });
    const guardMove = ctrl.onPointer({ type: 'move', x: 220, y: 142, now: 540, frame: STAND_FRAME });
    expect(guardMove.state.mode).toBe('guard');
    expect(guardMove.state.activeGrab).toBeNull();
    expect(guardMove.events[0]).toMatchObject({ kind: 'poke', zone: 'chest', sensitivity: 'high', rubbed: true });
    const guardUp = ctrl.onPointer({ type: 'up', x: 220, y: 142, now: 580, frame: STAND_FRAME });
    expect(guardUp.events).toEqual([]);

    // 4. Body drag (>6px) enters grab, accumulates throttled shake, and drops on release
    ctrl.onPointer({ type: 'down', x: 130, y: 310, now: 1000, frame: STAND_FRAME });
    const grabStart = ctrl.onPointer({ type: 'move', x: 145, y: 310, now: 1020, frame: STAND_FRAME });
    expect(grabStart.state.mode).toBe('grab');
    expect(grabStart.events[0]).toMatchObject({ kind: 'grab', phase: 'start', zone: 'body' });
    expect(grabStart.events[0].reaction).toMatchObject({ reactionKey: 'grab_lift' });

    // Rapid horizontal reversals produce exactly one throttled shake event
    const shakeEvents = [];
    const shakeXs = [175, 140, 180, 135, 185, 130, 190, 125];
    let t = 1040;
    for (const x of shakeXs) {
      const res = ctrl.onPointer({ type: 'move', x, y: 310, now: t, frame: STAND_FRAME });
      shakeEvents.push(...res.events);
      t += 30;
    }
    expect(shakeEvents.filter((e) => e.kind === 'shake')).toHaveLength(1);
    expect(shakeEvents[0].reaction).toMatchObject({ expression: 'dizzy', emote: 'dizzy', reactionKey: 'shake_dizzy' });

    const dropRes = ctrl.onPointer({ type: 'up', x: 125, y: 310, now: t + 20, frame: STAND_FRAME });
    expect(dropRes.events[0]).toMatchObject({ kind: 'drop', phase: 'end', zone: 'body' });

    // 5. Airborne catch triggers immediately on down anywhere (even without dragging on non-grabbable chest)
    const airCatch = ctrl.onPointer({ type: 'down', x: 200, y: 140, now: 3000, frame: STAND_FRAME, isAirborne: true });
    expect(airCatch.state.mode).toBe('grab');
    expect(airCatch.state.activeGrab).toMatchObject({ zone: 'chest', dx: 0, dy: 0 });
    expect(airCatch.events[0]).toMatchObject({ kind: 'grab', phase: 'start', zone: 'chest' });
    const airDrop = ctrl.onPointer({ type: 'up', x: 200, y: 140, now: 3060, frame: STAND_FRAME, isAirborne: true });
    expect(airDrop.events[0]).toMatchObject({ kind: 'drop', phase: 'end', zone: 'chest' });
    expect(airDrop.events[0].reaction.soundSlots).toEqual(['touch_drop', 'land']);

    // 6. Sitting posture: pressing and dragging head/crown lifts her cleanly (hover head-pat stays unpressed)
    ctrl.onPointer({ type: 'down', x: 200, y: 68, now: 3500, frame: STAND_FRAME, posture: 'sit' });
    const sitGrab = ctrl.onPointer({ type: 'move', x: 200, y: 44, now: 3550, frame: STAND_FRAME, posture: 'sit' });
    expect(sitGrab.state.mode).toBe('grab');
    expect(sitGrab.events[0]).toMatchObject({ kind: 'grab', phase: 'start', zone: 'head' });
    const sitDrop = ctrl.onPointer({ type: 'up', x: 200, y: 44, now: 3620, frame: STAND_FRAME, posture: 'sit' });
    expect(sitDrop.events[0]).toMatchObject({ kind: 'drop', phase: 'end', zone: 'head' });
  });

  it('escalates high-sensitivity and sensitive touches within 2.8s window and resets afterward', () => {
    const ctrl = createTouchController();

    // 1st chest poke -> tier 1 guard flinch, no evadeHop
    ctrl.onPointer({ type: 'down', x: 210, y: 140, now: 1000, frame: STAND_FRAME });
    const hit1 = ctrl.onPointer({ type: 'up', x: 210, y: 140, now: 1030, frame: STAND_FRAME }).events[0];
    expect(hit1).toMatchObject({ kind: 'poke', zone: 'chest', sensitivity: 'high', combo: 1, comboTier: 1 });
    expect(hit1.reaction).toMatchObject({
      expression: 'blush_intense',
      emote: 'blush_intense',
      exprPriority: EXPR_PRIORITY.PHYSICS,
      motion: 'touch_guard_flinch',
      reactionKey: 'chest_t1',
    });
    expect(hit1.reaction.particles.map((p: any) => p.type)).toEqual(['sweat_burst', 'anger_puff']);
    expect(hit1.reaction.evadeHop).toBeUndefined();

    // 2nd & 3rd high-sensitivity pokes (within 2.8s) -> furious + strong evadeHop + normalized *_t2 reactionKey
    ctrl.onPointer({ type: 'down', x: 210, y: 186, now: 1800, frame: STAND_FRAME });
    const hit2 = ctrl.onPointer({ type: 'up', x: 210, y: 186, now: 1830, frame: STAND_FRAME }).events[0];
    expect(hit2).toMatchObject({ kind: 'poke', zone: 'abdomen', sensitivity: 'high', combo: 2, comboTier: 2 });
    expect(hit2.reaction).toMatchObject({
      expression: 'furious',
      emote: 'furious',
      evadeHop: 'strong',
      evadeDir: -1,
      reactionKey: 'abdomen_t2',
    });
    expect(hit2.reaction.particles.map((p: any) => p.type)).toEqual(['anger_puff', 'sweat_burst']);
    ctrl.onPointer({ type: 'down', x: 210, y: 140, now: 2200, frame: STAND_FRAME });
    const hit3 = ctrl.onPointer({ type: 'up', x: 210, y: 140, now: 2230, frame: STAND_FRAME }).events[0];
    expect(hit3).toMatchObject({ combo: 3, comboTier: 3 });
    expect(hit3.reaction).toMatchObject({ expression: 'furious', emote: 'furious', reactionKey: 'chest_t2', evadeHop: 'strong' });

    // After >3.8s window, combo resets back to tier 1
    ctrl.onPointer({ type: 'down', x: 190, y: 140, now: 6400, frame: STAND_FRAME });
    const hitReset = ctrl.onPointer({ type: 'up', x: 190, y: 140, now: 6430, frame: STAND_FRAME }).events[0];
    expect(hitReset).toMatchObject({ combo: 1, comboTier: 1 });
    expect(hitReset.reaction.evadeHop).toBeUndefined();

    // Sensitive zone (ear): 1st & 2nd -> shy + ear_t1, 3rd within window -> panic + light evadeHop + ear_t2
    for (let i = 1; i <= 3; i++) {
      const now = 7000 + i * 300;
      ctrl.onPointer({ type: 'down', x: 146, y: 70, now, frame: STAND_FRAME });
      const ev = ctrl.onPointer({ type: 'up', x: 146, y: 70, now: now + 30, frame: STAND_FRAME }).events[0];
      expect(ev.zone).toBe('ear');
      if (i < 3) {
        expect(ev.reaction).toMatchObject({ expression: 'shy', emote: 'shy', reactionKey: 'ear_t1' });
        expect(ev.reaction.evadeHop).toBeUndefined();
      } else {
        expect(ev.comboTier).toBe(3);
        expect(ev.reaction).toMatchObject({ expression: 'panic', emote: 'panic', reactionKey: 'ear_t2', evadeHop: 'light', evadeDir: 1 });
      }
    }
  });

  it('keeps pet asleep during gentle head-pat, but wakes on poke or sensitive touch', () => {
    const ctrl = createTouchController();

    // Gentle hover head-pat while sleeping in horizontal posture (head along=0.22 -> x=120, across in [0.18, 0.50] -> y in [222, 260])
    let t = 1000;
    const ys = [222, 260, 222, 260, 222];
    let petEv = null;
    for (const y of ys) {
      const res = ctrl.onPointer({
        type: 'move',
        x: 112,
        y,
        now: t,
        frame: LIE_FRAME,
        posture: 'sleep',
        isAsleep: true,
      });
      if (res.events.length) petEv = res.events[0];
      t += 80;
    }
    expect(petEv).toMatchObject({ kind: 'pet', phase: 'start', zone: 'head', asleep: true, woke: false });
    expect(petEv.reaction).toMatchObject({ expression: 'sleepy', reactionKey: 'sleep_pet' });

    // Poking head while sleeping wakes immediately
    ctrl.onPointer({ type: 'down', x: 120, y: 240, now: 2000, frame: LIE_FRAME, posture: 'sleep', isAsleep: true });
    const wakePoke = ctrl.onPointer({ type: 'up', x: 120, y: 240, now: 2030, frame: LIE_FRAME, posture: 'sleep', isAsleep: true }).events[0];
    expect(wakePoke).toMatchObject({ kind: 'poke', asleep: true, woke: true });
    expect(wakePoke.reaction).toMatchObject({ expression: 'surprised', motion: 'wake', reactionKey: 'sleep_wake' });

    // Touching high-sensitivity chest while sleeping also wakes immediately (across=0.44 -> y=253, along=0.44 -> x=173)
    ctrl.onPointer({ type: 'down', x: 173, y: 253, now: 2500, frame: LIE_FRAME, posture: 'sleep', isAsleep: true });
    const wakeChest = ctrl.onPointer({ type: 'up', x: 173, y: 253, now: 2530, frame: LIE_FRAME, posture: 'sleep', isAsleep: true }).events[0];
    expect(wakeChest).toMatchObject({ kind: 'poke', zone: 'chest', sensitivity: 'high', asleep: true, woke: true });
  });
});

describe('selectTouchReaction', () => {
  it('returns ordered sound slot fallback chains and structured reactions for every gesture', () => {
    const chestT1 = selectTouchReaction({ kind: 'poke', zone: 'chest', sensitivity: 'high', comboTier: 1 });
    expect(chestT1.soundSlots).toEqual(['touch_chest_poke', 'touch_chest', 'touch_high_sensitive', 'touch_poke', 'sensitiveHigh']);
    expect(chestT1.particles.length).toBeGreaterThan(0);

    const earT1 = selectTouchReaction({ kind: 'poke', zone: 'ear', sensitivity: 'sensitive', comboTier: 1 });
    expect(earT1.soundSlots).toEqual(['touch_ear_poke', 'touch_ear', 'touch_sensitive', 'touch_poke', 'sensitive']);

    const headPet = selectTouchReaction({ kind: 'pet', zone: 'head', sensitivity: 'normal', comboTier: 2 });
    expect(headPet).toMatchObject({ expression: 'love', emote: 'heart' });
    expect(headPet.soundSlots).toEqual(['touch_head_pet', 'touch_head', 'touch_pet', 'purr']);

    const sleepPet = selectTouchReaction({ kind: 'pet', zone: 'head', sensitivity: 'normal', asleep: true, woke: false });
    expect(sleepPet.soundSlots).toEqual(['touch_head_pet', 'touch_pet', 'purr']);

    const drop = selectTouchReaction({ kind: 'drop', zone: 'body', sensitivity: 'normal' });
    expect(drop.soundSlots).toEqual(['touch_drop', 'land']);

    const crownPet = selectTouchReaction({ kind: 'pet', zone: 'crown', sensitivity: 'normal', comboTier: 1 });
    expect(crownPet).toMatchObject({ expression: 'happy', emote: 'heart', reactionKey: 'head_pet' });

    const grab = selectTouchReaction({ kind: 'grab', zone: 'body', sensitivity: 'normal' });
    expect(grab).toMatchObject({ expression: 'flustered', emote: 'flustered', reactionKey: 'grab_lift' });

    const pinchStart = selectTouchReaction({ kind: 'pinch', phase: 'start', zone: 'cheek_left', sensitivity: 'normal' });
    expect(pinchStart).toMatchObject({ expression: 'flustered', emote: 'flustered', reactionKey: 'cheek_pinch' });
    expect(pinchStart.soundSlots).toEqual(['touch_cheek_left_pinch', 'touch_pinch', 'pinch']);
    const pinchEnd = selectTouchReaction({ kind: 'pinch', phase: 'end', zone: 'cheek_left', sensitivity: 'normal' });
    expect(pinchEnd).toMatchObject({ expression: 'pout', emote: 'pout', reactionKey: 'cheek_pinch' });

    const pokeHead = selectTouchReaction({ kind: 'poke', zone: 'head', sensitivity: 'normal', comboTier: 1 });
    expect(pokeHead).toMatchObject({ expression: 'confused', reactionKey: 'poke_neutral', emote: 'confused', particles: [] });
    const pokeNeutral = selectTouchReaction({ kind: 'poke', zone: 'body', sensitivity: 'normal', comboTier: 1 });
    expect(pokeNeutral).toMatchObject({ expression: 'deadpan', reactionKey: 'poke_neutral', emote: 'deadpan' });
    const pokeTier2 = selectTouchReaction({ kind: 'poke', zone: 'body', sensitivity: 'normal', comboTier: 2 });
    expect(pokeTier2).toMatchObject({ expression: 'speechless', reactionKey: 'poke_neutral', emote: 'speechless' });
    const pokeAnnoyed = selectTouchReaction({ kind: 'poke', zone: 'body', sensitivity: 'normal', comboTier: 3 });
    expect(pokeAnnoyed).toMatchObject({ expression: 'disgust', reactionKey: 'poke_annoyed', emote: 'disgust' });
    expect(pokeAnnoyed.particles[0].type).toBe('anger_puff');
    const pokeWake = selectTouchReaction({ kind: 'poke', zone: 'head', sensitivity: 'normal', asleep: true, woke: true });
    expect(pokeWake).toMatchObject({ reactionKey: 'sleep_wake', emote: 'surprised' });

    const shake = selectTouchReaction({ kind: 'shake', zone: 'body', sensitivity: 'normal' });
    expect(shake).toMatchObject({ expression: 'dizzy', emote: 'dizzy', reactionKey: 'shake_dizzy' });
    expect(shake.soundSlots).toEqual(['touch_shake', 'shakeDizzy']);

    // Thigh 3-tier escalation
    const thighT1 = selectTouchReaction({ kind: 'poke', zone: 'thigh', sensitivity: 'high', comboTier: 1 });
    expect(thighT1).toMatchObject({ expression: 'shy', emote: 'shy', motion: 'touch_flinch', reactionKey: 'thigh_t1' });
    expect(thighT1.evadeHop).toBeUndefined();
    const thighT2 = selectTouchReaction({ kind: 'poke', zone: 'thigh', sensitivity: 'high', comboTier: 2 });
    expect(thighT2).toMatchObject({ expression: 'blush_intense', emote: 'blush_intense', motion: 'touch_guard_flinch', reactionKey: 'thigh_t2', evadeHop: 'light' });
    const thighT3 = selectTouchReaction({ kind: 'poke', zone: 'thigh', sensitivity: 'high', comboTier: 3 });
    expect(thighT3).toMatchObject({ expression: 'furious', emote: 'furious', motion: 'touch_guard_flinch', reactionKey: 'thigh_t3', evadeHop: 'strong' });

    // Foot 2-tier escalation
    const footT1 = selectTouchReaction({ kind: 'poke', zone: 'foot', sensitivity: 'high', comboTier: 1 });
    expect(footT1).toMatchObject({ expression: 'panic', emote: 'panic', motion: 'touch_flinch', reactionKey: 'foot_t1' });
    expect(footT1.evadeHop).toBeUndefined();
    const footT2 = selectTouchReaction({ kind: 'poke', zone: 'foot', sensitivity: 'high', comboTier: 2 });
    expect(footT2).toMatchObject({ expression: 'furious', emote: 'furious', motion: 'touch_guard_flinch', reactionKey: 'foot_t2', evadeHop: 'strong' });
  });

  it('escalates high-sensitivity combo within the 3.8s window and hits widened cheek pinch zones', () => {
    // Slightly off-center cheek point (relX=0.33 -> x=166) now hits cheek_left cleanly
    expect(resolveTouchZone({ x: 166, y: 90 }, STAND_FRAME)).toMatchObject({ id: 'cheek_left', pinchable: true });

    const ctrl = createTouchController();
    ctrl.onPointer({ type: 'down', x: 200, y: 140, now: 1000, frame: STAND_FRAME });
    const t1 = ctrl.onPointer({ type: 'up', x: 200, y: 140, now: 1040, frame: STAND_FRAME }).events[0];
    expect(t1.reaction?.reactionKey).toBe('chest_t1');

    // Second poke 3.2s later (after a full voice clip finishes) still escalates to chest_t2
    ctrl.onPointer({ type: 'down', x: 200, y: 140, now: 4240, frame: STAND_FRAME });
    const t2 = ctrl.onPointer({ type: 'up', x: 200, y: 140, now: 4280, frame: STAND_FRAME }).events[0];
    expect(t2.reaction?.reactionKey).toBe('chest_t2');
    expect(t2.reaction?.evadeHop).toBe('strong');
  });
});
