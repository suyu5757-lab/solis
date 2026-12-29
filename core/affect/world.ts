/**
 * Native Cortico World (`affect`) wrapping AffectEngine with atomic persistence,
 * `affect.changed` event emission, WebUI status/control panel, and zero-footprint dormancy.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldEnvPromptVars,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { ModelLanguage } from '../language.ts';
import { InvalidState, readState, writeState } from '../state-file.ts';
import { AFFECT_WORLD_ID, type AffectConfigSection } from './config.ts';
import { AffectEngine, restoreAffectState } from './engine.ts';
import { AFFECT_TOOL_DECLS } from './tools.ts';
import type {
  AffectBehaviorDirective,
  AffectChangeEvent,
  AffectProactiveSummary,
  AmbientMoodHint,
  BaselineVoiceMood,
  CreatorAffectSignal,
  DesktopAffectSignal,
  EmotionKind,
  EmotionTarget,
  ExploreAffectSignal,
  ExpressionKind,
  LexiconMoodBias,
  SocialAmbientMood,
  NeedKind,
  RepairAcceptance,
  TouchAffectInput,
  TouchAffectOutcome,
  TouchReactionMoodBucket,
  WeChatAffectSignal,
} from './types.ts';
import { EMOTION_KINDS, EMOTION_TARGETS, EXPRESSION_KINDS, NEED_KINDS } from './types.ts';
import { describeBaseline, voiceOf } from './voices.ts';

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};

export interface AffectWorldOptions {
  modelLanguage: () => ModelLanguage;
  readConfig: () => AffectConfigSection;
  dataDir: string;
  now?: () => number;
  onStateChange?: (world: AffectWorld, change?: AffectChangeEvent) => void;
}

export class AffectWorld implements World {
  readonly id = AFFECT_WORLD_ID;
  private readonly statePath: string;
  private readonly engine: AffectEngine;
  private readonly now: () => number;
  private host: WorldHost | null = null;
  private decayTimer: ReturnType<typeof setInterval> | null = null;
  private lastAmbientKey: string | null = null;

  constructor(private readonly opts: AffectWorldOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.statePath = join(opts.dataDir, 'affect-state.json');
    const loaded = readState(this.statePath, (raw) => {
      try {
        return restoreAffectState(raw, this.now());
      } catch (err) {
        throw new InvalidState(err instanceof Error ? err.message : String(err));
      }
    });
    this.engine = new AffectEngine(opts.readConfig, loaded, this.now());
  }

  private isEnabled(): boolean {
    return this.opts.readConfig().enabled;
  }

  private save(): void {
    mkdirSync(dirname(this.statePath), { recursive: true });
    writeState(this.statePath, `${JSON.stringify(this.engine.snapshot(), null, 2)}\n`);
  }

  private ambientKey(): string {
    const hint = this.toAmbientMoodHint();
    if (!hint) return 'disabled';
    return `${hint.expression}:${hint.mood}:${Math.round(hint.intensity * 10)}`;
  }

  /** Re-syncs the desktop pet ambient mood when natural exponential decay changes the visible expression. */
  syncAmbientIfChanged(): boolean {
    const nextKey = this.ambientKey();
    if (nextKey === this.lastAmbientKey) return false;
    this.lastAmbientKey = nextKey;
    this.opts.onStateChange?.(this);
    return true;
  }

  private notifyChange(change?: AffectChangeEvent): void {
    if (!this.isEnabled()) return;
    this.save();
    this.lastAmbientKey = this.ambientKey();
    if (change && this.host) {
      const summary = change.action === 'repair'
        ? `[affect] repair(${change.accepted ?? 'partial'}) on ${change.kind}: ${change.whatHappened || change.reason}`
        : `[affect] ${change.kind} (${change.intensityLabel}): ${change.reason}`;
      this.host.pushEvent({
        source: this.id,
        type: 'affect.changed',
        ts: new Date().toISOString(),
        text: summary,
        meta: { ...change },
      }, { deliver: false });
    }
    this.opts.onStateChange?.(this, change);
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.lastAmbientKey = this.ambientKey();
    if (this.isEnabled()) {
      this.opts.onStateChange?.(this);
    }
    if (this.decayTimer) clearInterval(this.decayTimer);
    this.decayTimer = setInterval(() => {
      this.syncAmbientIfChanged();
    }, 30_000);
    this.decayTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.decayTimer) {
      clearInterval(this.decayTimer);
      this.decayTimer = null;
    }
    this.host = null;
  }

  envPromptVars(): WorldEnvPromptVars | null {
    if (!this.isEnabled()) return null;
    const lang = this.opts.modelLanguage();
    const now = this.now();
    return {
      'affect.feelings': this.engine.toPromptSummary(lang, now),
      'affect.policy': this.engine.toPolicySummary(lang, now),
    };
  }

  tools(): ToolDef[] {
    if (!this.isEnabled()) return [];
    return AFFECT_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args, ctx) => this.runTool(decl.name, args, ctx),
    }));
  }

  toAmbientMoodHint(): AmbientMoodHint | null {
    if (!this.isEnabled() || !this.opts.readConfig().linkDesktopAmbient) return null;
    return this.engine.toAmbientMoodHint(this.now());
  }

  /** Channel-agnostic sanitized surface mood + energy for social channels (independent of linkDesktopAmbient). */
  toSocialAmbientMood(): SocialAmbientMood | null {
    if (!this.isEnabled()) return null;
    return this.engine.toSocialAmbientMood(this.now());
  }

  toVoiceBaseline(): BaselineVoiceMood | null {
    if (!this.isEnabled()) return null;
    return this.engine.toVoiceBaseline(this.now());
  }

  toLexiconBias(): LexiconMoodBias | null {
    if (!this.isEnabled()) return null;
    return this.engine.toLexiconBias(this.now());
  }

  toProactiveSummary(): AffectProactiveSummary | null {
    if (!this.isEnabled()) return null;
    return this.engine.toProactiveSummary(this.now());
  }

  toBehaviorDirective(): AffectBehaviorDirective | null {
    if (!this.isEnabled()) return null;
    return this.engine.toBehaviorDirective(this.now());
  }

  toTouchReactionMood(): TouchReactionMoodBucket {
    if (!this.isEnabled()) return 'calm_neutral';
    return this.engine.toTouchReactionMood(this.now());
  }

  noteTurnSentiment(valence: 'positive' | 'neutral' | 'negative', ts = this.now()): boolean {
    if (!this.isEnabled()) return false;
    const changed = this.engine.noteTurnSentiment(valence, ts);
    if (changed) {
      this.save();
      this.syncAmbientIfChanged();
    }
    return changed;
  }

  ingestTouchWithWake(touch: TouchAffectInput, ts = this.now()): TouchAffectOutcome {
    if (!this.isEnabled()) return { change: null, wakeNow: false };
    const outcome = this.engine.ingestTouchDetailed(touch, ts);
    if (outcome.change) this.notifyChange(outcome.change);
    return outcome;
  }

  ingestTouch(touch: TouchAffectInput, ts = this.now()): AffectChangeEvent | null {
    return this.ingestTouchWithWake(touch, ts).change;
  }

  ingestDesktopSignal(signal: DesktopAffectSignal, ts = this.now()): AffectChangeEvent | null {
    if (!this.isEnabled()) return null;
    const change = this.engine.ingestDesktopSignal(signal, ts);
    if (change) this.notifyChange(change);
    return change;
  }

  ingestExploreOutcome(signal: ExploreAffectSignal, ts = this.now()): AffectChangeEvent | null {
    if (!this.isEnabled()) return null;
    const change = this.engine.ingestExploreOutcome(signal, ts);
    if (change) this.notifyChange(change);
    return change;
  }

  ingestWeChatPulse(signal: WeChatAffectSignal, ts = this.now()): AffectChangeEvent | null {
    if (!this.isEnabled()) return null;
    const change = this.engine.ingestWeChatPulse(signal, ts);
    if (change) this.notifyChange(change);
    return change;
  }

  ingestCreatorOutcome(signal: CreatorAffectSignal, ts = this.now()): AffectChangeEvent | null {
    if (!this.isEnabled()) return null;
    const change = this.engine.ingestCreatorOutcome(signal, ts);
    if (change) this.notifyChange(change);
    return change;
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const enabled = this.isEnabled();
    const now = this.now();
    const live = enabled ? this.engine.activeEmotions(now) : [];
    const top = live[0];
    const hint = !enabled
      ? (en ? 'Disabled' : '未启用')
      : top
        ? (en ? `${voiceOf(top.emotion.kind).labelEn}` : `${voiceOf(top.emotion.kind).labelZh}`)
        : (en ? 'Calm' : '心境平稳');

    return {
      label: en ? 'Affect & Inner Life' : '情感与内心状态',
      lamps: [{
        label: en ? 'Affect engine' : '原生情感引擎',
        state: enabled ? 'online' : 'offline',
        hint,
      }],
      panels: [{
        id: 'status',
        title: en ? 'Affect & inner state' : '情感与内心状态',
        getMethods: ['state'],
      }],
      invoke: async (panel, method, body) => {
        if (panel !== 'status') throw new Error(`no panel ${panel}`);
        const argList = Array.isArray(body)
          ? body
          : (body && typeof body === 'object' && Array.isArray((body as { args?: unknown[] }).args))
            ? (body as { args: unknown[] }).args
            : null;
        const args = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
        if (method === 'state') return this.panelState(en ? 'en' : 'zh');
        if (method === 'reset') {
          this.engine.reset(this.now());
          this.save();
          this.lastAmbientKey = this.ambientKey();
          this.opts.onStateChange?.(this);
          return this.panelState(en ? 'en' : 'zh');
        }
        if (method === 'clearUnresolved') {
          const rawId = argList ? argList[0] : args.issueId;
          const issueId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined;
          this.engine.clearUnresolved(issueId, this.now());
          this.save();
          this.lastAmbientKey = this.ambientKey();
          this.opts.onStateChange?.(this);
          return this.panelState(en ? 'en' : 'zh');
        }
        if (method === 'setPreset') {
          const preset = argList ? argList[0] : args.preset;
          if (preset !== 'calm' && preset !== 'happy' && preset !== 'jealous' && preset !== 'angry' && preset !== 'sad') {
            throw new Error('invalid preset');
          }
          this.engine.setPreset(preset, this.now());
          this.save();
          this.lastAmbientKey = this.ambientKey();
          this.opts.onStateChange?.(this);
          return this.panelState(en ? 'en' : 'zh');
        }
        throw new Error(`no method ${panel}.${method}`);
      },
      promptDocs: [{
        key: 'worlds.affect.envPrompt',
        title: en ? 'Inner state & affect prompt' : '原生情感与内心状态环境',
        description: en
          ? 'Injects qualitative felt mood baseline, lingering emotions, and unresolved knots.'
          : '注入三维情绪基线体感、未散情绪余波与长期心结。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
        vars: [
          { name: 'affect.feelings', description: en ? 'Qualitative current mood, emotions, and knots.' : '当下情绪体感与心结摘要。' },
          { name: 'affect.policy', description: en ? 'Sensitivity and private/public boundary policy.' : '敏感度档位与私域/公域隔离规则。' },
        ],
      }],
    };
  }

  private panelState(lang: 'zh' | 'en'): Record<string, unknown> {
    const now = this.now();
    const cfg = this.opts.readConfig();
    const baseline = this.engine.decayBaseline(now);
    const emotions = this.engine.activeEmotions(now).map((item) => ({
      id: item.emotion.id,
      kind: item.emotion.kind,
      label: lang === 'en' ? voiceOf(item.emotion.kind).labelEn : voiceOf(item.emotion.kind).labelZh,
      intensity: item.currentIntensity,
      remainingMinutes: item.remainingMinutes,
      expression: item.emotion.expression,
      target: item.emotion.target,
      need: item.emotion.need ?? null,
      reason: item.emotion.reason,
      source: item.emotion.source ?? 'model',
    }));
    const unresolved = this.engine.activeUnresolved(now).map((item) => ({
      id: item.issue.id,
      kind: item.issue.kind,
      label: lang === 'en' ? voiceOf(item.issue.kind).labelEn : voiceOf(item.issue.kind).labelZh,
      intensity: item.currentIntensity,
      remainingDays: item.remainingDays,
      reason: item.issue.reason,
      repairCount: item.issue.repairs.length,
    }));
    return {
      enabled: cfg.enabled,
      sensitivity: cfg.sensitivity,
      sharpTongueWhenUpset: cfg.sharpTongueWhenUpset,
      sharpTongueActive: this.engine.isSharpTongueActive(now),
      linkTouchInput: cfg.linkTouchInput,
      realtimeTouchVoice: cfg.realtimeTouchVoice,
      behaviorMode: this.engine.toBehaviorDirective(now).mode,
      baseline,
      baselineSummary: describeBaseline(baseline, lang),
      ambient: this.engine.toAmbientMoodHint(now),
      emotions,
      unresolved,
    };
  }

  private async runTool(tool: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    if (ctx.signal?.aborted) return { text: '[affect] aborted', failed: true };
    const lang = this.opts.modelLanguage();
    const now = this.now();

    if (tool === 'affect_state') {
      const includeResolved = args.includeResolved === true;
      const lines = [this.engine.toPromptSummary(lang, now)];
      if (includeResolved) {
        const resolved = this.engine.resolvedUnresolved(5);
        if (resolved.length > 0) {
          lines.push(lang === 'en' ? '\nRecently settled knots:' : '\n最近已经过去的心结：');
          for (const u of resolved) {
            const v = voiceOf(u.kind);
            lines.push(`- [${u.id}] ${lang === 'en' ? v.labelEn : v.labelZh}: ${u.reason || (lang === 'en' ? 'settled' : '已翻篇')}`);
          }
        }
      }
      return { text: lines.join('\n') };
    }

    if (tool === 'affect_update') {
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      if (action === 'feel') {
        const kind = args.kind;
        if (typeof kind !== 'string' || !(EMOTION_KINDS as readonly string[]).includes(kind)) {
          return { text: '[affect] invalid kind; must be one of the 16 supported emotions', failed: true };
        }
        const intensity = typeof args.intensity === 'number' && Number.isFinite(args.intensity) ? args.intensity : 0.55;
        const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
        const target = typeof args.target === 'string' && (EMOTION_TARGETS as readonly string[]).includes(args.target)
          ? (args.target as EmotionTarget)
          : 'him';
        const need = typeof args.need === 'string' && (NEED_KINDS as readonly string[]).includes(args.need)
          ? (args.need as NeedKind)
          : undefined;
        const expression = typeof args.expression === 'string' && (EXPRESSION_KINDS as readonly string[]).includes(args.expression)
          ? (args.expression as ExpressionKind)
          : 'hint';
        const unresolved = args.unresolved === true;

        const { emotion, issue, change } = this.engine.recordFeel(
          { kind: kind as EmotionKind, intensity, reason, target, need, expression, unresolved, source: 'model' },
          now,
        );
        this.notifyChange(change);
        const v = voiceOf(emotion.kind);
        const reply = lang === 'en'
          ? `Recorded feeling: ${v.labelEn}${reason ? ` (${reason})` : ''}${issue ? `; also kept as unresolved knot [${issue.id}]` : ''}.`
          : `已记下此刻感受：${v.labelZh}${reason ? `（${reason}）` : ''}${issue ? `；并记为长期心结 [${issue.id}]` : ''}。`;
        return { text: reply };
      }

      if (action === 'repair') {
        const issueId = typeof args.issueId === 'string' ? args.issueId.trim() : undefined;
        const whatHappened = typeof args.whatHappened === 'string' ? args.whatHappened.trim() : '';
        const accepted: RepairAcceptance = (args.accepted === 'full' || args.accepted === 'partial' || args.accepted === 'rejected')
          ? args.accepted
          : 'partial';
        const relief = typeof args.relief === 'number' && Number.isFinite(args.relief) ? args.relief : undefined;
        const { issue, resolved, change } = this.engine.recordRepair({ issueId, whatHappened, accepted, relief }, now);
        if (!issue && !change) {
          return { text: lang === 'en' ? 'No open unresolved knots or lingering negative feelings to repair.' : '目前没有还没消下去的负面情绪或长期心结。' };
        }
        if (change) this.notifyChange(change);
        if (!issue && change) {
          const v = voiceOf(change.kind);
          const reply = lang === 'en'
            ? `Updated lingering ${v.labelEn}: ${accepted}${resolved ? ' — calmed down.' : ' — still lingering.'}`
            : `已更新余波情绪（${v.labelZh}）：${accepted === 'full' ? '这次算真正哄好了，情绪已经平复' : accepted === 'partial' ? '松了一点口，还没全消' : '这次没买账，气还没消'}${resolved ? '。' : '。'}`;
          return { text: reply };
        }
        const v = voiceOf(issue!.kind);
        const reply = lang === 'en'
          ? `Updated knot [${issue!.id}] (${v.labelEn}): ${accepted}${resolved ? ' — settled.' : ' — still lingering.'}`
          : `已更新心结 [${issue!.id}]（${v.labelZh}）：${accepted === 'full' ? '这次算真正哄好了' : accepted === 'partial' ? '松了一点口，还没全消' : '这次没买账，心结还在'}${resolved ? '（已翻篇）' : ''}。`;
        return { text: reply };
      }

      return { text: '[affect] invalid action; expected "feel" or "repair"', failed: true };
    }

    return { text: `[affect] unknown tool: ${tool}`, failed: true };
  }
}
