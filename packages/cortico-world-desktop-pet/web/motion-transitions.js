/**
 * Pure ESM action-chaining & transition state machine (zero DOM / zero Pixi dependencies).
 * Orchestrates multi-step motion sequences (fall -> dizzy, fall -> land, jump cycle,
 * locomotion deceleration stop, and posture bridges) with clean cancellation & fallback.
 */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class MotionTransitionController {
  constructor() {
    this._active = null;
  }

  /**
   * Start a new transition chain, cancelling any currently active chain first.
   * @param {{ name: string, steps: Array<object>, meta?: object, onCancel?: Function, onFinish?: Function }} chainDef
   * @param {object} ctx
   */
  start(chainDef, ctx = {}) {
    if (!chainDef || !Array.isArray(chainDef.steps) || chainDef.steps.length === 0) {
      return false;
    }
    if (this._active) {
      this.cancel(ctx);
    }
    const steps = chainDef.steps.map((s) => ({
      interruptible: true,
      lockExpression: false,
      poseGroup: null,
      expression: null,
      emote: null,
      emoteAtK: 0,
      ...s,
    }));
    this._active = {
      name: String(chainDef.name || 'unnamed'),
      steps,
      stepIndex: 0,
      stepElapsed: 0,
      emoteTriggered: false,
      meta: chainDef.meta ? { ...chainDef.meta } : {},
      onCancel: typeof chainDef.onCancel === 'function' ? chainDef.onCancel : null,
      onFinish: typeof chainDef.onFinish === 'function' ? chainDef.onFinish : null,
    };
    const first = steps[0];
    this._enterStep(first, ctx);
    return true;
  }

  _enterStep(step, ctx) {
    if (!step) return;
    if (this._active) this._active.emoteTriggered = false;
    if (typeof step.onEnter === 'function') {
      step.onEnter(ctx, step);
    }
    if (step.emote != null && (step.emoteAtK ?? 0) <= 0) {
      if (this._active) this._active.emoteTriggered = true;
      ctx.onEmote?.(step.emote, step);
    }
  }

  /**
   * Advance the active transition chain by dt seconds.
   * Returns snapshot of active step or null if finished/inactive.
   */
  step(dt, ctx = {}) {
    const a = this._active;
    if (!a) return null;
    const safeDt = Math.max(0, Number(dt) || 0);
    const cur = a.steps[a.stepIndex];
    if (!cur) {
      this._finish(ctx);
      return null;
    }

    a.stepElapsed += safeDt;
    const dur = Math.max(0.001, Number(cur.duration) || 0.001);
    const k = clamp(a.stepElapsed / dur, 0, 1);

    if (cur.emote != null && !a.emoteTriggered && k >= (cur.emoteAtK ?? 0)) {
      a.emoteTriggered = true;
      ctx.onEmote?.(cur.emote, cur);
    }

    if (typeof cur.onStep === 'function') {
      cur.onStep(ctx, k, safeDt, cur);
    }

    const canAdvanceByTime = a.stepElapsed >= dur;
    const holdPredicate = typeof cur.holdUntil === 'function' ? cur.holdUntil : null;
    const shouldAdvance = holdPredicate
      ? (canAdvanceByTime && !!holdPredicate(ctx, cur))
      : canAdvanceByTime;

    if (shouldAdvance) {
      this.advance(ctx);
    }

    return this.snapshot(ctx);
  }

  /** Force-advance to the next step in the chain. */
  advance(ctx = {}) {
    const a = this._active;
    if (!a) return null;
    const cur = a.steps[a.stepIndex];
    if (cur && typeof cur.onComplete === 'function') {
      cur.onComplete(ctx, cur);
    }
    a.stepIndex += 1;
    a.stepElapsed = 0;
    if (a.stepIndex >= a.steps.length) {
      this._finish(ctx);
      return null;
    }
    const next = a.steps[a.stepIndex];
    this._enterStep(next, ctx);
    return this.snapshot(ctx);
  }

  _finish(ctx) {
    const a = this._active;
    if (!a) return;
    this._active = null;
    if (a.onFinish) a.onFinish(ctx, a);
  }

  /** Cleanly cancel the active chain (drag, explicit user action, or eco switch). */
  cancel(ctx = {}) {
    const a = this._active;
    if (!a) return false;
    this._active = null;
    if (a.onCancel) a.onCancel(ctx, a);
    return true;
  }

  isActive() {
    return this._active !== null;
  }

  activeChainName() {
    return this._active?.name ?? null;
  }

  currentStep() {
    if (!this._active) return null;
    return this._active.steps[this._active.stepIndex] ?? null;
  }

  currentStepId() {
    return this.currentStep()?.id ?? null;
  }

  currentProgress() {
    const a = this._active;
    if (!a) return 0;
    const cur = a.steps[a.stepIndex];
    if (!cur) return 1;
    const dur = Math.max(0.001, Number(cur.duration) || 0.001);
    return clamp(a.stepElapsed / dur, 0, 1);
  }

  locksExpression() {
    return !!this.currentStep()?.lockExpression;
  }

  resolvePoseGroup(ctx = {}) {
    const cur = this.currentStep();
    if (!cur?.poseGroup) return null;
    if (ctx.isChibi) return null;
    if (typeof ctx.hasPoseGroup === 'function' && !ctx.hasPoseGroup(cur.poseGroup)) return null;
    return cur.poseGroup;
  }

  snapshot(ctx = {}) {
    const a = this._active;
    if (!a) return null;
    const cur = a.steps[a.stepIndex];
    if (!cur) return null;
    return {
      chain: a.name,
      stepId: cur.id,
      stepIndex: a.stepIndex,
      totalSteps: a.steps.length,
      elapsed: a.stepElapsed,
      duration: cur.duration,
      k: this.currentProgress(),
      poseGroup: this.resolvePoseGroup(ctx),
      expression: cur.expression,
      emote: cur.emote,
      lockExpression: !!cur.lockExpression,
      interruptible: cur.interruptible !== false,
    };
  }
}

/** Chain 1: High-impact fall / throw -> impact cushion -> tumble -> grounded dizzy -> recovery. */
export function createFallToDizzyChain({ groundedDuration = 4.8, isThrow = false } = {}) {
  return {
    name: 'fall_to_dizzy',
    meta: { isThrow },
    steps: [
      {
        id: 'impact_cushion',
        duration: 0.18,
        poseGroup: null,
        expression: 'scared',
        emote: 'scared',
        lockExpression: true,
        interruptible: true,
        onEnter(ctx) {
          ctx.prewarmPoseGroup?.('dizzy_fall');
          ctx.spawnDust?.(6);
          ctx.spawnSparkles?.(4);
          ctx.applySquash?.(2.6);
          if (isThrow) ctx.emitCrash?.();
        },
      },
      {
        id: 'tumble_to_dizzy',
        duration: 0.32,
        poseGroup: null,
        expression: 'dizzy',
        emote: 'dizzy',
        lockExpression: true,
        interruptible: true,
        onEnter(ctx) {
          ctx.setExpression?.('dizzy', { lock: true });
          ctx.spawnDust?.(4);
        },
      },
      {
        id: 'dizzy_grounded',
        duration: groundedDuration,
        poseGroup: 'dizzy_fall',
        expression: 'dizzy',
        emote: 'dizzy',
        lockExpression: true,
        interruptible: true,
        onEnter(ctx) {
          ctx.setExpression?.('dizzy', { lock: true });
        },
      },
      {
        id: 'dizzy_recover',
        duration: 0.65,
        poseGroup: null,
        expression: 'neutral',
        emote: null,
        lockExpression: false,
        interruptible: true,
        onEnter(ctx) {
          ctx.applySquash?.(-1.1);
          ctx.setExpression?.('neutral', { lock: false });
        },
      },
    ],
  };
}

/** Chain 2: Moderate drop -> impact cushion -> elastic landing recovery. */
export function createFallToLandChain() {
  return {
    name: 'fall_to_land',
    steps: [
      {
        id: 'impact_cushion',
        duration: 0.16,
        poseGroup: null,
        expression: 'surprised',
        emote: 'surprised',
        lockExpression: false,
        onEnter(ctx) {
          ctx.spawnDust?.(4);
          ctx.applySquash?.(2.1);
          ctx.setExpression?.('surprised', { lock: false });
        },
      },
      {
        id: 'land',
        duration: 0.55,
        poseGroup: null,
        expression: null,
        emote: null,
        lockExpression: false,
      },
    ],
  };
}

/** Chain 3: Jump / hop -> crouch anticipation -> airborne (held until touchdown) -> elastic land. */
export function createJumpCycleChain({ jumpV = 680, jumpVx = 0 } = {}) {
  return {
    name: 'jump_cycle',
    meta: { jumpV, jumpVx },
    steps: [
      {
        id: 'crouch_anticipate',
        duration: 0.12,
        poseGroup: null,
        expression: null,
        emote: null,
        onEnter(ctx) {
          ctx.applySquash?.(1.8);
        },
        onComplete(ctx) {
          ctx.launchJump?.(jumpV, jumpVx);
        },
      },
      {
        id: 'air_jump',
        duration: 0.08,
        poseGroup: null,
        expression: null,
        emote: null,
        holdUntil(ctx) {
          return !ctx.inAir;
        },
      },
      {
        id: 'land',
        duration: 0.45,
        poseGroup: null,
        expression: null,
        emote: null,
        onEnter(ctx) {
          ctx.spawnDust?.(3);
          ctx.applySquash?.(1.6);
        },
      },
    ],
  };
}

/** Chain 4: Locomotion arrival deceleration & gait phase convergence before idle Live2D stand. */
export function createLocomotionStopChain() {
  return {
    name: 'locomotion_stop',
    steps: [
      {
        id: 'decel_stop',
        duration: 0.18,
        poseGroup: null,
        expression: null,
        emote: null,
        onEnter(ctx) {
          ctx.applySquash?.(0.6);
        },
      },
    ],
  };
}

/** Chain 5: Posture bridge transitions (wake_stretch, posture_crouch_prep, mantle_settle). */
export function createPostureBridgeChain(kind, opts = {}) {
  if (kind === 'wake_stretch') {
    return {
      name: 'posture_bridge',
      meta: { kind },
      steps: [
        {
          id: 'wake_stretch',
          duration: 0.50,
          poseGroup: null,
          expression: 'happy',
          emote: null,
          onEnter(ctx) {
            ctx.applySquash?.(-1.2);
            ctx.spawnSparkles?.(3);
          },
        },
      ],
    };
  }
  if (kind === 'mantle_settle') {
    return {
      name: 'posture_bridge',
      meta: { kind },
      steps: [
        {
          id: 'mantle_settle',
          duration: 0.20,
          poseGroup: opts.poseGroup ?? null,
          expression: null,
          emote: null,
          onEnter(ctx) {
            ctx.applySquash?.(1.2);
          },
          onComplete(ctx) {
            opts.onSettled?.(ctx);
          },
        },
      ],
    };
  }
  // Default: stand -> sit / lie crouch prep
  return {
    name: 'posture_bridge',
    meta: { kind: kind || 'posture_crouch_prep' },
    steps: [
      {
        id: 'posture_crouch_prep',
        duration: 0.16,
        poseGroup: opts.poseGroup ?? null,
        expression: null,
        emote: null,
        onEnter(ctx) {
          ctx.applySquash?.(1.3);
        },
      },
    ],
  };
}

export const TRANSITION_CHAINS = Object.freeze({
  fall_to_dizzy: createFallToDizzyChain,
  fall_to_land: createFallToLandChain,
  jump_cycle: createJumpCycleChain,
  locomotion_stop: createLocomotionStopChain,
  posture_bridge: createPostureBridgeChain,
});
