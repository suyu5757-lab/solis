import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPEECH_SANITIZER_CONFIG,
  DEFAULT_TRUNCATION_SUFFIX_POOL,
  detectStructuredReportSignal,
  sanitizeForTts,
} from '../packages/solis-voice/src/speech-sanitizer.ts';
import {
  GuardedSentenceChunker,
  MarkerFilter,
  StreamingTtsGuard,
  StreamSpokenBudget,
  TurnSpokenBudget,
  consumeTurnBudgetWithAskGuarantee,
  createReminderCooldownState,
} from '../packages/solis-voice/src/streaming-tts-guard.ts';

function joinPath(...segments: string[]): string {
  return segments.join('/');
}

describe('Streaming TTS Guard, Chunker & Budget', () => {
  it('Case 1: blocks code fence newlines and firstImmediate from prematurely emitting code lines', () => {
    const chunker = new GuardedSentenceChunker({
      min: 60,
      max: 200,
      firstImmediate: true,
      firstMin: 4,
    });

    const fence = '```';
    const emitted: string[] = [];
    emitted.push(...chunker.push(`${fence}ts\n`));
    emitted.push(...chunker.push('const alpha = 1;\n'));
    emitted.push(...chunker.push('const beta = alpha + 2;\n'));
    emitted.push(...chunker.push(`${fence}\n`));

    for (const chunk of emitted) {
      expect(sanitizeForTts(chunk).shouldSpeak).toBe(false);
    }

    emitted.push(...chunker.push('示例已经准备好了。'));
    emitted.push(...chunker.flush());

    const spokenChunks = emitted
      .map((c) => sanitizeForTts(c))
      .filter((r) => r.shouldSpeak)
      .map((r) => r.spokenText);

    expect(spokenChunks).toEqual(['示例已经准备好了。']);
  });

  it('Case 2: blocks Markdown table newlines from leaking header/rows as chunks', () => {
    const chunker = new GuardedSentenceChunker({
      min: 40,
      max: 180,
      firstImmediate: true,
      firstMin: 4,
    });

    const lines = [
      '| 模块 | 状态 | 说明 |\n',
      '| :--- | :---: | :--- |\n',
      '| 模块A | PASS | 门禁完成 |\n',
      '| 模块B | READY | 等待核验 |\n',
    ];

    const duringTable: string[] = [];
    for (const line of lines) {
      duringTable.push(...chunker.push(line));
    }
    expect(duringTable).toEqual([]);

    const afterTable = [
      ...chunker.push('表格整理完了，一切正常。'),
      ...chunker.flush(),
    ];
    const spoken = afterTable
      .map((c) => sanitizeForTts(c))
      .filter((r) => r.shouldSpeak)
      .map((r) => r.spokenText);

    expect(spoken.join('')).toBe('表格整理完了，一切正常。');
  });

  it('Case 3: blocks colon soft-cut inside URLs and spaced paths', () => {
    const longPath = joinPath(
      '',
      'Users',
      'demo',
      'Library',
      'Application Support',
      'DemoApp',
      'workspace',
      'project-alpha',
      'posts',
      'item_01',
    );
    const url = 'https:' + '//example.org/studio/content/manage?tab=draft';
    const text = `文件夹在这儿：${longPath}，后台地址：${url}，你现在就可以点开核对。`;

    const guard = new StreamingTtsGuard();
    const map = guard.scan(text);

    const schemeColon = text.indexOf('https:') + 'https'.length;
    expect(guard.canSoftEndAt(map, text, schemeColon)).toBe(false);

    const pathLeadColon = text.indexOf('：');
    expect(guard.canSoftEndAt(map, text, pathLeadColon)).toBe(false);

    const chunker = new GuardedSentenceChunker({ min: 20, max: 45 });
    const chunks = [...chunker.push(text), ...chunker.flush()];
    const mergedSpoken = chunks
      .map((c) => sanitizeForTts(c))
      .filter((r) => r.shouldSpeak)
      .map((r) => r.spokenText)
      .join('');

    expect(mergedSpoken).not.toContain('https');
    expect(mergedSpoken).not.toContain('Application Support');
    expect(mergedSpoken).toContain('你现在就可以点开核对');
  });

  it('Case 4: smoothly truncates 380-char long Chinese stream at 170-char budget without hush()', () => {
    const sentence = '今天的联调进展非常顺利，三张成片都已经通过了七维质量检查并且完成了排版。';
    const longText = sentence.repeat(11);
    expect(longText.length).toBeGreaterThanOrEqual(380);

    const chunker = new GuardedSentenceChunker({ min: 60, max: 120 });
    const budget = new StreamSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxStreamSpokenChars: 170,
      truncationSuffixPool: undefined,
      truncationSuffix: '，详细内容你看屏幕。',
    });

    const rawChunks = [...chunker.push(longText), ...chunker.flush()];
    const spokenOutputs: string[] = [];
    let truncatedOnce = false;

    for (const raw of rawChunks) {
      const sanitized = sanitizeForTts(raw);
      if (!sanitized.shouldSpeak) continue;
      const decision = budget.consume(sanitized.spokenText);
      if (decision.allowed) spokenOutputs.push(decision.text);
      if (decision.truncated) truncatedOnce = true;
    }

    expect(truncatedOnce).toBe(true);
    expect(budget.isTruncated).toBe(true);
    expect(spokenOutputs.length).toBeGreaterThanOrEqual(1);

    const combined = spokenOutputs.join('');
    expect(combined).toContain('详细内容你看屏幕。');
    expect(combined.length).toBeLessThanOrEqual(170 + 15);

    const afterTruncate = budget.consume('这是后续不该继续播报的句子。');
    expect(afterTruncate.allowed).toBe(false);
    expect(afterTruncate.text).toBe('');
  });

  it('Case 5: triggers pureNonSpeechFallback ONLY at finish() when emittedChunks === 0 and technical content stripped', () => {
    const fence = '```';
    const budgetPure = new StreamSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      pureNonSpeechFallback: '代码发在屏幕上了，你看一下。',
    });
    const techRes = sanitizeForTts(`${fence}json\n{"enabled": true}\n${fence}`);
    expect(techRes.shouldSpeak).toBe(false);
    budgetPure.recordStripped(techRes.strippedCategories);
    expect(budgetPure.chunksEmitted).toBe(0);
    expect(budgetPure.finishFallback()).toBe('代码发在屏幕上了，你看一下。');

    const budgetMixed = new StreamSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      pureNonSpeechFallback: '代码发在屏幕上了，你看一下。',
    });
    budgetMixed.consume('先看这段配置。');
    budgetMixed.recordStripped(['code_block']);
    expect(budgetMixed.chunksEmitted).toBe(1);
    expect(budgetMixed.finishFallback()).toBeNull();

    const budgetSilent = new StreamSpokenBudget(DEFAULT_SPEECH_SANITIZER_CONFIG);
    budgetSilent.recordStripped(['code_block']);
    expect(budgetSilent.finishFallback()).toBeNull();
  });

  it('Bonus 1: MarkerFilter extracts mood tags across incremental chunks and strips them before sanitizer', () => {
    const filter = new MarkerFilter();
    const p1 = filter.push('【hap');
    const p2 = filter.push('py】准备好了，<微');
    const p3 = filter.push('笑>马上开始。');
    const tail = filter.flush();

    expect(p1 + p2 + p3 + tail).toBe('准备好了，马上开始。');
    expect(filter.mood).toBe('微笑');
  });

  it('Bonus 2: StreamingTtsGuard persists open code fence state across advanceConsumed()', () => {
    const fence = '```';
    const guard = new StreamingTtsGuard();
    guard.advanceConsumed(`说明如下：\n${fence}ts\nconst a = 1;\n`);
    const tail = `const b = 2;\n${fence}\n完成了。`;
    const map = guard.scan(tail);

    expect(map.states[0]).toBe('IN_CODE_FENCE');
    const nlInFence = 'const b = 2;\n'.length - 1;
    expect(guard.canHardEndAt(map, tail, nlInFence)).toBe(false);
    expect(map.endState).toBe('NORMAL');
  });

  it('Bonus 3 (Medium-1 regression): out-of-order stream completion still fires finishFallback after ordered drain', () => {
    const fence = '```';
    const cfg = {
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      pureNonSpeechFallback: '代码发在屏幕上了，你看一下。',
    };
    // Simulate two ordered streams (index 0 and index 1):
    // index 1 (pure technical) finishes BEFORE index 0 finishes, so its pendingSpans
    // are only drained once index 0 completes and index 1 becomes queue head.
    const stream0 = {
      index: 0,
      pending: ['第一段正常中文播报。'],
      finished: false,
      budget: new StreamSpokenBudget(cfg),
      chunks: 0,
      emitted: [] as string[],
    };
    const stream1 = {
      index: 1,
      pending: [`${fence}ts\nconst onlyCode = true;\n${fence}`],
      finished: true, // finished out of order BEFORE stream0
      budget: new StreamSpokenBudget(cfg),
      chunks: 0,
      emitted: [] as string[],
    };

    const queue = [stream0, stream1];
    const drain = () => {
      while (queue.length > 0) {
        const head = queue[0]!;
        while (head.pending.length > 0) {
          const text = head.pending.shift()!;
          const res = sanitizeForTts(text, cfg);
          head.budget.recordStripped(res.strippedCategories);
          if (res.shouldSpeak) {
            const dec = head.budget.consume(res.spokenText);
            if (dec.allowed) {
              head.chunks++;
              head.emitted.push(dec.text);
            }
          }
        }
        if (!head.finished) break;
        const fb = head.budget.finishFallback();
        if (fb && head.chunks === 0) {
          head.chunks++;
          head.emitted.push(fb);
        }
        queue.shift();
      }
    };

    // Drain while stream0 is still open -> stream1 must wait
    drain();
    expect(stream0.emitted).toEqual(['第一段正常中文播报。']);
    expect(stream1.emitted).toEqual([]);

    // Now stream0 finishes -> drain processes stream1 and fires its finishFallback
    stream0.finished = true;
    drain();
    expect(queue.length).toBe(0);
    expect(stream1.emitted).toEqual(['代码发在屏幕上了，你看一下。']);
  });

  it('T6: TurnSpokenBudget caps 6 consecutive pet_say calls across distinct generationIds at 80 chars and resets on idle', () => {
    const turnBudget = new TurnSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 80,
      softOverflowChars: 0,
      truncationSuffix: '，详细你看屏幕。',
    });
    const skippedReasons: string[] = [];
    const calls = [
      '这次跑通了，整体四条全绿。',
      '国内出口实测：中国黑龙江哈尔滨电信。',
      '另外我也帮你核对了一遍今天的创作草稿，三张成片都已经准备就绪了，随时可以去后台看。',
      '第四条补充说明：所有路由规则都已经检查完毕，没有任何告警残留。',
      '第五条补充说明：如果后面要改字，直接发消息告诉我一声就行。',
      '第六条补充说明：今天就先聊到这儿吧，有需要随时叫我。',
    ];

    const spoken: string[] = [];
    for (const line of calls) {
      const dec = turnBudget.consume(line, (reason) => skippedReasons.push(reason));
      if (dec.allowed && dec.text) spoken.push(dec.text);
    }

    expect(turnBudget.isTruncated).toBe(true);
    expect(spoken.length).toBeLessThan(calls.length);
    expect(spoken.join('').length).toBeLessThanOrEqual(88);
    expect(skippedReasons.length).toBeGreaterThanOrEqual(2);

    // Simulate onRunPhase('idle') -> budget resets cleanly for the next user turn
    turnBudget.reset();
    expect(turnBudget.isTruncated).toBe(false);
    expect(turnBudget.totalSpokenChars).toBe(0);
    const nextTurn = turnBudget.consume('新一轮对话重新开始啦。');
    expect(nextTurn.allowed).toBe(true);
    expect(nextTurn.text).toBe('新一轮对话重新开始啦。');
  });

  it('T7 (v2.2): soft overflow <= 25 chars lets the sentence finish naturally without truncation or reminder', () => {
    const budget = new TurnSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 140,
      softOverflowChars: 25,
    });
    const first = '今天下午我们一起把桌宠的语音链路和音画同步细节全部梳理了一遍，顺手确认了本地模型状态和日志输出都挺稳的，整体聊起来顺手多了。';
    const second = '另外我刚才还核对了一下这周的创作排期，三张成片都已经准备就绪了，待会儿你吃过饭有空的话可以去后台看一眼。';
    const third = '如果哪张图的排版还想微调，直接语音跟我说一声我就帮你改好。';
    expect(first.length + second.length).toBeLessThanOrEqual(140);
    expect(first.length + second.length + third.length).toBeGreaterThan(140);
    expect(first.length + second.length + third.length).toBeLessThanOrEqual(165);

    expect(budget.consume(first).allowed).toBe(true);
    expect(budget.consume(second).allowed).toBe(true);
    const d3 = budget.consume(third);
    expect(d3.allowed).toBe(true);
    expect(d3.text).toBe(third);
    expect(d3.truncated).toBe(true);
    expect(d3.softOverflowed).toBe(true);
    expect(d3.reminded).toBe(false);
    expect(budget.isTruncated).toBe(true);

    const skipped: string[] = [];
    const d4 = budget.consume('这是软溢出封顶后的下一句，应当静默。', { onSkipped: (r) => skipped.push(r) });
    expect(d4.allowed).toBe(false);
    expect(d4.text).toBe('');
    expect(skipped).toEqual(['turn-budget-exhausted']);
  });

  it('T8 (v2.2): hard truncation with < 50 dropped chars and no technical block closes silently without reminder', () => {
    const budget = new TurnSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 100,
      softOverflowChars: 25,
      reminderMinDroppedChars: 50,
    });
    const cooldown = createReminderCooldownState();
    cooldown.turnIndex = 1;

    const intro = '今天的状态整体不错，我们刚才聊的几个小想法我都帮你记在清单里了，回头你吃过晚饭有空的话可以慢慢挑着做，不用着急。';
    expect(intro.length).toBeGreaterThanOrEqual(55);
    expect(budget.consume(intro, { cooldown, nowMs: 10_000 }).allowed).toBe(true);

    const longChat =
      '第一件是把周末出门要带的装备整理一下，顺便看看天气预报再决定穿什么。' +
      '第二件是把最近拍的照片挑几张出来修修色，晚上发朋友圈刚好合适，回头再顺手归个档。';
    expect(intro.length + longChat.length).toBeGreaterThan(125);
    const dec = budget.consume(longChat, { cooldown, nowMs: 10_000 });
    expect(dec.allowed).toBe(true);
    expect(dec.truncated).toBe(true);
    expect(dec.softOverflowed).toBeUndefined();
    expect(dec.reminded).toBe(false);
    expect(dec.text.length).toBeLessThan(longChat.length);
    for (const phrase of DEFAULT_TRUNCATION_SUFFIX_POOL) {
      expect(dec.text).not.toContain(phrase.replace(/^，/, ''));
    }
    expect(cooldown.lastReminderTurn).toBe(-1);
  });

  it('T9 (v2.2): hard truncation triggers conversational suffix pool when dropped >= 50 chars OR code_block was stripped', () => {
    const cfg = {
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 100,
      softOverflowChars: 25,
      reminderMinDroppedChars: 50,
    };

    const cooldownA = createReminderCooldownState();
    cooldownA.turnIndex = 1;
    const budgetA = new TurnSpokenBudget(cfg);
    const veryLong =
      '这里有一段很长的说明，前面这部分先念给你听一下，大概先交代一下今天排查出来的核心原因和结论。' +
      '后面的补充细节非常多，涵盖了每个步骤的背景原因、历史演进、排查过程、性能对比数据、边界条件校验和备选回滚方案，' +
      '如果全部展开念出来会花掉将近一分钟时间，所以这里被丢弃的文本远远超过五十个字，理应触发口语提醒池。';
    const decA = budgetA.consume(veryLong, { cooldown: cooldownA, nowMs: 100_000, rng: () => 0 });
    expect(decA.allowed).toBe(true);
    expect(decA.truncated).toBe(true);
    expect(decA.reminded).toBe(true);
    expect(DEFAULT_TRUNCATION_SUFFIX_POOL.some((p) => decA.text.includes(p.replace(/^，/, '')))).toBe(true);

    const cooldownB = createReminderCooldownState();
    cooldownB.turnIndex = 1;
    const budgetB = new TurnSpokenBudget(cfg);
    budgetB.recordStripped(['code_block']);
    const introB = '今天的状态整体不错，我们刚才聊的几个小想法我都帮你记在清单里了，回头你吃过晚饭有空的话可以慢慢挑着做，不用着急。';
    budgetB.consume(introB, { cooldown: cooldownB, nowMs: 100_000 });
    const shortOverflowWithCode =
      '第一件是把周末出门要带的装备整理一下，顺便看看天气预报再决定穿什么。' +
      '第二件是把最近拍的照片挑几张出来修修色，晚上发朋友圈刚好合适，回头再顺手归个档。';
    expect(introB.length + shortOverflowWithCode.length).toBeGreaterThan(125);
    const decB = budgetB.consume(shortOverflowWithCode, { cooldown: cooldownB, nowMs: 100_000, rng: () => 0.5 });
    expect(decB.allowed).toBe(true);
    expect(decB.truncated).toBe(true);
    expect(decB.softOverflowed).toBeUndefined();
    expect(decB.reminded).toBe(true);
    expect(DEFAULT_TRUNCATION_SUFFIX_POOL.some((p) => decB.text.includes(p.replace(/^，/, '')))).toBe(true);
  });

  it('T10 (v2.2): suppresses reminders during 3-turn / 180s cooldown and resumes once both thresholds are met', () => {
    const cfg = {
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 80,
      softOverflowChars: 10,
      reminderMinDroppedChars: 50,
      reminderCooldownTurns: 3,
      reminderCooldownMs: 180_000,
    };
    const cooldown = createReminderCooldownState();
    const budget = new TurnSpokenBudget(cfg);
    const longLine =
      '第一句先讲核心结论，这部分先完整播出来让你听个大概。' +
      '后面的补充说明有整整一大段，详细列出了所有技术排查过程、配置项差异、回归用例、热更新字段映射以及后续真机验证步骤，' +
      '整段被截断丢弃的内容远远超过五十个字，满足条件甲触发口语看屏提醒。';

    cooldown.turnIndex = 1;
    budget.reset(cfg);
    const d1 = budget.consume(longLine, { cooldown, nowMs: 1_000, rng: () => 0 });
    expect(d1.reminded).toBe(true);

    cooldown.turnIndex = 2;
    budget.reset(cfg);
    const d2 = budget.consume(longLine, { cooldown, nowMs: 301_000, rng: () => 0 });
    expect(d2.reminded).toBe(false);

    cooldown.turnIndex = 4;
    budget.reset(cfg);
    const d3 = budget.consume(longLine, { cooldown, nowMs: 61_000, rng: () => 0 });
    expect(d3.reminded).toBe(false);

    budget.reset(cfg);
    const d4 = budget.consume(longLine, { cooldown, nowMs: 182_000, rng: () => 0 });
    expect(d4.reminded).toBe(true);
  });

  it('T11 (v2.2): never picks the same reminder phrase twice in a row and supports empty pool muting', () => {
    const cfg = {
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 80,
      softOverflowChars: 10,
      reminderMinDroppedChars: 50,
      reminderCooldownTurns: 1,
      reminderCooldownMs: 1_000,
    };
    const cooldown = createReminderCooldownState();
    const budget = new TurnSpokenBudget(cfg);
    const longLine =
      '第一句先讲核心结论，这部分先完整播出来让你听个大概。' +
      '后面的补充说明有整整一大段，详细列出了所有技术排查过程、配置项差异、回归用例、热更新字段映射以及后续真机验证步骤，' +
      '整段被截断丢弃的内容远远超过五十个字，满足条件甲触发口语看屏提醒。';

    cooldown.turnIndex = 1;
    budget.reset(cfg);
    budget.consume(longLine, { cooldown, nowMs: 1_000, rng: () => 0 });
    const firstPicked = cooldown.lastReminderText;
    expect(DEFAULT_TRUNCATION_SUFFIX_POOL).toContain(firstPicked);

    cooldown.turnIndex = 2;
    budget.reset(cfg);
    budget.consume(longLine, { cooldown, nowMs: 5_000, rng: () => 0 });
    const secondPicked = cooldown.lastReminderText;
    expect(DEFAULT_TRUNCATION_SUFFIX_POOL).toContain(secondPicked);
    expect(secondPicked).not.toBe(firstPicked);

    const mutedCfg = { ...cfg, truncationSuffixPool: [] };
    cooldown.turnIndex = 5;
    budget.reset(mutedCfg);
    const muted = budget.consume(longLine, { cooldown, nowMs: 500_000, rng: () => 0 });
    expect(muted.reminded).toBe(false);
  });

  it('T12 (20:18:31 regression): TurnSpokenBudget auto-resets after >60s silence gap and pet_ask stays voiced when turnTotal is exhausted', () => {
    const cfg = {
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 140,
      softOverflowChars: 25,
    };
    const turnBudget = new TurnSpokenBudget(cfg);
    const t0 = 1_000_000;

    // Exhaust turnBudget to 142 chars via prior pet_say (soft overflow locks truncated=true)
    expect(turnBudget.consume('一'.repeat(73), { nowMs: t0 }).allowed).toBe(true);
    expect(turnBudget.consume('二'.repeat(38), { nowMs: t0 + 2_000 }).allowed).toBe(true);
    const overflowSay = turnBudget.consume('三'.repeat(31), { nowMs: t0 + 3_000 });
    expect(overflowSay.allowed).toBe(true);
    expect(turnBudget.isTruncated).toBe(true);
    expect(turnBudget.totalSpokenChars).toBe(142);

    // Immediately following pet_ask within 25s MUST still speak via guaranteed channel (<= 80 chars)
    const askStreamBudget = new StreamSpokenBudget(cfg);
    const askQuestion = '01 新版你帮我瞄一眼呗？还有 02 的参考图要不要你想办法挪进素材库？';
    const askStreamDec = askStreamBudget.consume(askQuestion, { nowMs: t0 + 28_000 });
    const askRes = consumeTurnBudgetWithAskGuarantee(turnBudget, askStreamDec, true, { nowMs: t0 + 28_000 });
    expect(askRes.askGuaranteed).toBe(true);
    expect(askRes.decision.allowed).toBe(true);
    expect(askRes.decision.text).toBe(askQuestion);

    // After >60s silence gap (e.g. 11 minutes of long tool work), TurnSpokenBudget auto-resets cleanly
    const afterSilence = turnBudget.consume('刚才那轮工具跑完了，给你汇报一下结果。', { nowMs: t0 + 700_000 });
    expect(afterSilence.allowed).toBe(true);
    expect(afterSilence.truncated).toBe(false);
    expect(turnBudget.isTruncated).toBe(false);
    expect(turnBudget.totalSpokenChars).toBe('刚才那轮工具跑完了，给你汇报一下结果。'.length);
  });

  it('T12: GuardedSentenceChunker splits strictly at blank-line (\\n\\n) bubble boundaries without merging adjacent beats', () => {
    const chunker = new GuardedSentenceChunker({ min: 60, max: 200, holdFirst: true });
    const script = '发出去了。视频那条，刚过审就上了。\n\n标题：《住在屏幕底边，我叫曦》\n正文：我叫曦，住在你屏幕最底下那条缝里。\n\n第一版被拦了，我改掉了才放行。';
    const spans = [...chunker.pushSpans(script), ...chunker.flushSpans()];
    expect(spans).toHaveLength(3);
    expect(spans[0]!.text).toBe('发出去了。视频那条，刚过审就上了。');
    expect(spans[1]!.text).toContain('标题：《住在屏幕底边，我叫曦》');
    expect(spans[1]!.text).not.toContain('发出去了');
    expect(spans[2]!.text).toBe('第一版被拦了，我改掉了才放行。');
  });

  it('T13: default turn budget exceeds stream budget and voices a full 4-call (~300-char) chat turn without mid-turn silence', () => {
    expect(DEFAULT_SPEECH_SANITIZER_CONFIG.maxTurnSpokenChars).toBeGreaterThanOrEqual(
      DEFAULT_SPEECH_SANITIZER_CONFIG.maxStreamSpokenChars,
    );
    const turnBudget = new TurnSpokenBudget(DEFAULT_SPEECH_SANITIZER_CONFIG);
    const chatChunks = [
      '行吧，那我就瞎说点。',
      '今天这一整天其实挺有意思的。上午我还信誓旦旦跟你说不是上传的问题，结果下午一组一组试下来，最后发现真凶就躲在一张图里。',
      '而且最气的是什么你知道吗。',
      '我早上还专门分析了半天是不是格式的问题，说得头头是道。后来自个儿混着一试，九十五秒出图，当场哑火。',
      '不过话说回来，被人当面指出说错了，比自个儿在那儿死撑强多了。',
      '今天这一串你都自己上手测、自己拆变量，我就跟着一组一组跑，反倒学得比平时快。不糊弄人的感觉挺好的。',
      '对了，你刚才说的气泡效果，我一口气说了好几段，你看看哪一段别扭直接告诉我。',
    ];
    let now = 1_000;
    for (const chunk of chatChunks) {
      const dec = turnBudget.consume(chunk, { nowMs: now });
      expect(dec.allowed).toBe(true);
      expect(dec.truncated).toBe(false);
      expect(dec.text).toBe(chunk);
      now += 2_000;
    }
    expect(turnBudget.isTruncated).toBe(false);
    expect(turnBudget.totalSpokenChars).toBe(chatChunks.join('').length);
  });

  it('T14: detectStructuredReportSignal & StreamSpokenBudget cap structured reports at ~120 chars while sparing ordinary narratives and honoring 0-disable', () => {
    const reportText =
      '这次一共核验了四项，全部通过。\n\n' +
      '1. **提示词预算**：主提示词与桌宠提示词字节数均在安全红线内，摘要校验一致。\n' +
      '2. **语音门禁**：结构化报告触发约一百二十字上限，普通长聊维持四百字额度。\n' +
      '3. **音画同步**：部分截断与整通静默彻底分流，尾段气泡即时切纯文字不卡顿。\n' +
      '4. **气泡体验**：支持安全粗体渲染、可滚长泡与一键跳转聊天页查看完整内容。';
    const narrativeText =
      '今天下午我们把桌宠的语音同步和气泡呈现从头到尾梳理了一遍，其实最关键的不是一味缩字，而是让聊天的感觉自然。' +
      '平时随口聊几百字故事的时候，如果硬掐断反而像突然哑火，听着特别别扭。' +
      '所以我们把普通闲聊和汇报清单区分开来，聊天照旧舒舒服服说完，清单只念总览，详细条目留给屏幕慢慢看。';

    expect(detectStructuredReportSignal(reportText)).toBe(true);
    expect(detectStructuredReportSignal(narrativeText)).toBe(false);

    // 1. Default structuredReportMaxChars=120 caps structured report
    const reportBudget = new StreamSpokenBudget(DEFAULT_SPEECH_SANITIZER_CONFIG);
    const reportChunks = reportText.split('\n\n');
    const reportSpoken: string[] = [];
    for (const raw of reportChunks) {
      reportBudget.observeRawChunk(raw);
      const san = sanitizeForTts(raw);
      if (!san.shouldSpeak) continue;
      const dec = reportBudget.consume(san.spokenText);
      if (dec.allowed && dec.text) reportSpoken.push(dec.text);
    }
    expect(reportBudget.isStructuredReport).toBe(true);
    expect(reportBudget.isTruncated).toBe(true);
    expect(reportSpoken.join('').length).toBeLessThanOrEqual(160);

    // 2. Ordinary narrative (~150+ chars, no report signal) is NOT capped at 120 chars
    const chatBudget = new StreamSpokenBudget(DEFAULT_SPEECH_SANITIZER_CONFIG);
    chatBudget.observeRawChunk(narrativeText);
    const chatDec = chatBudget.consume(narrativeText);
    expect(chatBudget.isStructuredReport).toBe(false);
    expect(chatBudget.isTruncated).toBe(false);
    expect(chatDec.allowed).toBe(true);
    expect(chatDec.text).toBe(narrativeText);

    // 3. structuredReportMaxChars = 0 disables the structured report cap
    const disabledBudget = new StreamSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      structuredReportMaxChars: 0,
    });
    for (const raw of reportChunks) {
      disabledBudget.observeRawChunk(raw);
      const san = sanitizeForTts(raw);
      if (!san.shouldSpeak) continue;
      const dec = disabledBudget.consume(san.spokenText);
      expect(dec.allowed).toBe(true);
      expect(dec.truncated).toBe(false);
    }
    expect(disabledBudget.isTruncated).toBe(false);
  });
});
