import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_SPEECH_SANITIZER_CONFIG,
  DEFAULT_TRUNCATION_SUFFIX_POOL,
  sanitizeForTts,
} from '../packages/solis-voice/src/speech-sanitizer.ts';
import { StreamVoiceWorld } from '../packages/solis-voice/src/world.ts';
import { STREAMVOICE_DEFAULTS } from '../packages/solis-voice/src/config.ts';
import {
  GuardedSentenceChunker,
  TurnSpokenBudget,
  createReminderCooldownState,
} from '../packages/solis-voice/src/streaming-tts-guard.ts';
import {
  createVoiceSyncRewriteStream,
  pruneVoiceSyncRewrittenStreams,
  restoreSpokenPunctuation,
  shouldBypassChunkRewrite,
  type VoiceChunkRewriter,
} from '../packages/solis-voice/src/voice-chunk-rewrite.ts';
import {
  rewriteWeChatStyleWithLocalRouter,
  sanitizeBannedWeChatPhrases,
  validateWeChatStyleRewrite,
} from '../core/worlds/wechat/style-rewriter.ts';
import { flushStyleRewriteAudit } from '../core/worlds/wechat/style-rewrite-audit.ts';
import { remapBeatsWithAnchors } from '../packages/cortico-world-desktop-pet/src/world.ts';
import type { Beat } from '../packages/cortico-world-desktop-pet/src/script.ts';

const MOCK_REWRITER_URL = 'https:' + '//rewriter.example/v1';

function stripPunctAndSpaces(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]+/gu, '');
}

describe('Phase C: Route B Single-Source Streaming Chunk Rewrite (voiceSync.v1)', () => {
  it('Case 1: normal chunk rewrite keeps voiceSync.v1 bubble and TTS audio 100% character-aligned with lossless punctuation recovery', async () => {
    const chunker = new GuardedSentenceChunker({ min: 8, max: 50 });
    const rawInput = '赶紧去躺着吧你，别硬撑着看屏幕了。我嘴上让你早点躺，其实怕你明天起不来。';
    const rawChunks = [...chunker.push(rawInput), ...chunker.flush()];
    expect(rawChunks.length).toBeGreaterThanOrEqual(2);

    const stream = createVoiceSyncRewriteStream('gen-c1', 0);
    const rewriter: VoiceChunkRewriter = async ({ chunkIndex }) => ({
      text: chunkIndex === 0 ? '早点睡吧\n别硬撑着看屏幕' : '嘴上催你早点睡\n怕你明天起不来',
      rewritten: true,
      route: 'rewritten',
      latencyMs: 120,
    });

    const turnAbort = new AbortController();
    const spokenOutputs: string[] = [];

    for (let i = 0; i < rawChunks.length; i++) {
      const rawChunk = rawChunks[i]!;
      const p = rewriter({
        rawChunk,
        generationId: 'gen-c1',
        outputIndex: 0,
        chunkIndex: i,
        timeoutMs: 1500,
        signal: turnAbort.signal,
      }).then((r) => r.text);
      stream.chunks.push({ chunkIndex: i, rawChunk, promise: p });
    }
    stream.markFinished();

    const bubbleChunks = await stream.waitAll();
    for (const chunk of bubbleChunks) {
      const voiceText = restoreSpokenPunctuation(chunk);
      expect(stripPunctAndSpaces(voiceText)).toBe(stripPunctAndSpaces(chunk));
      expect(/[。！？!?…—]$/.test(voiceText)).toBe(true);
      const san = sanitizeForTts(voiceText);
      expect(san.shouldSpeak).toBe(true);
      spokenOutputs.push(san.spokenText);
    }

    const bubbleFullText = bubbleChunks.join('\n');
    const ttsFullText = spokenOutputs.join('');
    expect(stripPunctAndSpaces(bubbleFullText)).toBe(stripPunctAndSpaces(ttsFullText));
  });

  it('Case 2: >140 chars triggers v2.2 hard truncation with suffix pool on TTS while voiceSync.v1 screen bubble stays complete and rewritten', async () => {
    const rawChunks = [
      '第一段先说结论，今天把桌面端改写链路全部理顺了，整体响应速度比之前稳了不少，日常聊天也不会卡顿。',
      '第二段补充说明，我们把按块改写挂在了语音门禁上游，并把每块结果登记到单源汇聚桥里面。',
      '第三段展开讲一下回退和边界条件，这里包含非常详细的排查过程、多组对照数据、熔断条件、异常恢复步骤以及完整边界校验细节，哪怕后面触发了单回合一百四十字上限静默截断，屏幕气泡仍然能拿到完整的改写文本。',
      '第四段收尾总结，如果哪天想临时切回原版行为，只要在热配置里关掉开关就能立刻恢复原样，完全不需要重启应用。',
    ];

    const stream = createVoiceSyncRewriteStream('gen-c2', 0);
    const turnAbort = new AbortController();
    const turnBudget = new TurnSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 140,
      softOverflowChars: 10,
      reminderMinDroppedChars: 50,
    });
    const cooldown = createReminderCooldownState();
    cooldown.turnIndex = 1;

    const spokenOutputs: string[] = [];
    let truncated = false;
    let reminded = false;

    for (let i = 0; i < rawChunks.length; i++) {
      const rawChunk = rawChunks[i]!;
      const promise = Promise.resolve(`口语化第${i + 1}段：${rawChunk}`);
      stream.chunks.push({ chunkIndex: i, rawChunk, promise });

      const rewritten = await promise;
      const voiceText = restoreSpokenPunctuation(rewritten);
      const san = sanitizeForTts(voiceText);
      const dec = turnBudget.consume(san.spokenText, {
        strippedCategories: san.strippedCategories,
        cooldown,
        nowMs: 100_000,
        rng: () => 0,
      });
      if (dec.allowed && dec.text) spokenOutputs.push(dec.text);
      if (dec.truncated) truncated = true;
      if (dec.reminded) reminded = true;
    }
    stream.markFinished();

    const bubbleChunks = await stream.waitAll();
    expect(truncated).toBe(true);
    expect(reminded).toBe(true);
    expect(spokenOutputs.length).toBeLessThan(rawChunks.length);
    expect(
      DEFAULT_TRUNCATION_SUFFIX_POOL.some((p) => spokenOutputs.join('').includes(p.replace(/^，/, ''))),
    ).toBe(true);
    expect(bubbleChunks).toHaveLength(4);
    expect(bubbleChunks[3]).toContain('口语化第4段');
    expect(turnAbort.signal.aborted).toBe(false);
  });

  it('Case 3: code blocks, URLs, and file paths bypass LoRA untouched so downstream v2.2 Condition B captures strippedCategories', () => {
    const fence = '```';
    const codeChunk = `${fence}ts\nconst answer = 42;\n${fence}`;
    const urlChunk = '文档地址在这里 ' + 'https:' + '//example.org/docs/voice-sync 你点开看下';
    const pathChunk = '日志文件在 /Users/demo/Library/Logs/coopanion.log 里';
    const shortChunk = '好的呀';

    expect(shouldBypassChunkRewrite(codeChunk)).toBe('technical_content');
    expect(shouldBypassChunkRewrite(urlChunk)).toBe('technical_content');
    expect(shouldBypassChunkRewrite(pathChunk)).toBe('technical_content');
    expect(shouldBypassChunkRewrite(shortChunk)).toBe('too_short');
    expect(shouldBypassChunkRewrite('赶紧去躺着吧你，别熬夜看屏幕了。')).toBeNull();

    const budget = new TurnSpokenBudget({
      ...DEFAULT_SPEECH_SANITIZER_CONFIG,
      maxTurnSpokenChars: 80,
      softOverflowChars: 10,
      reminderMinDroppedChars: 50,
    });
    const cooldown = createReminderCooldownState();
    cooldown.turnIndex = 1;

    const codeSan = sanitizeForTts(codeChunk);
    expect(codeSan.shouldSpeak).toBe(false);
    expect(codeSan.strippedCategories).toContain('code_block');
    budget.recordStripped(codeSan.strippedCategories);

    const dec = budget.consume(
      '前面先简单说一句背景情况，这部分先念给你听个大概。然后后面还有一大段非常详细的排查记录、参数对比表、边界条件校验结果和回滚方案说明，整体字数超过了软溢出上限，需要你自己看一下屏幕上的完整内容。',
      { strippedCategories: ['code_block'], cooldown, nowMs: 100_000, rng: () => 0 },
    );
    expect(dec.truncated).toBe(true);
    expect(dec.reminded).toBe(true);
  });

  it('Case 4: timeout or disconnect falls back within budget to sanitizeBannedWeChatPhrases and writes desktop_voice audit log', async () => {
    const auditFile = join(tmpdir(), `coopanion-c4-audit-${Date.now()}.jsonl`);
    process.env.COOPANION_STYLE_AUDIT_LOG = auditFile;
    try {
      const slowFetch: typeof fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('AbortError: aborted')), { once: true });
        });

      const started = Date.now();
      const res = await rewriteWeChatStyleWithLocalRouter({
        draftText: '行了行了，我刚拍完屏幕在缓劲儿呢，盒子饭吃完可以躺了。',
        baseUrl: MOCK_REWRITER_URL,
        timeoutMs: 500,
        fetchImpl: slowFetch,
        audit: { enabled: true, channel: 'desktop_voice', turnId: 'gen-timeout', chunkIdx: 0 },
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(1_200);
      expect(res.route).toBe('fallback');
      expect(res.reason).toBe('timeout');
      expect(res.text).not.toContain('缓劲儿');
      expect(res.text).not.toContain('盒子饭');
      expect(res.text).not.toContain('可以躺了');
      expect(res.text).toContain('缓口气');
      expect(res.text).toContain('盒饭');
      expect(res.text).toContain('可以歇着了');

      await flushStyleRewriteAudit();
      const auditLine = JSON.parse(readFileSync(auditFile, 'utf8').trim());
      expect(auditLine.channel).toBe('desktop_voice');
      expect(auditLine.turnId).toBe('gen-timeout');
      expect(auditLine.chunkIdx).toBe(0);
      expect(auditLine.fallbackReason).toBe('timeout');
    } finally {
      delete process.env.COOPANION_STYLE_AUDIT_LOG;
    }
  });

  it('Case 5: hush("user-barge-in") immediately aborts in-flight rewrite via AbortSignal with zero stale bleed', async () => {
    const bargeInController = new AbortController();
    let fetchSignalAborted = false;

    const hangingFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            fetchSignalAborted = true;
            reject(new Error('AbortError: user-barge-in'));
          },
          { once: true },
        );
      });

    const pending = rewriteWeChatStyleWithLocalRouter({
      draftText: '赶紧去躺着吧你，别在这里硬撑着了。',
      baseUrl: MOCK_REWRITER_URL,
      timeoutMs: 5_000,
      signal: bargeInController.signal,
      fetchImpl: hangingFetch,
    });

    setTimeout(() => bargeInController.abort('user-barge-in'), 30);
    const result = await pending;

    expect(fetchSignalAborted).toBe(true);
    expect(result.route).toBe('fallback');
    expect(result.reason).toBe('aborted');
  });

  it('Case 6: proportional <action> anchor remapping, multi-bubble split, fallback to beat.actions, rewriteChunks:false gate, and voiceSync TTL pruning', () => {
    const origBeats: Beat[] = [
      {
        actions: ['happy'],
        text: '赶紧去躺着吧你，别熬夜看屏幕了！',
        anchors: [{ at: 8, actions: ['smile'] }],
      },
    ];
    const remapped = remapBeatsWithAnchors(origBeats, '早点睡吧\n别硬撑了');
    expect(remapped.beats).toHaveLength(2);
    expect(remapped.beats[0]!.actions).toContain('happy');
    expect(remapped.beats[0]!.text).toBe('早点睡吧');
    expect(remapped.beats[1]!.text).toBe('别硬撑了');
    expect(remapped.beats[1]!.actions).toContain('smile');
    expect(remapped.spans).toEqual([
      { scriptStart: 0, scriptEnd: 4 },
      { scriptStart: 4, scriptEnd: 8 },
    ]);

    const singleRemap = remapBeatsWithAnchors(
      [{ actions: [], text: '一二三四五六七八九十', anchors: [{ at: 6, actions: ['wink'] }] }],
      '甲乙丙丁戊己',
    );
    expect(singleRemap.beats).toHaveLength(1);
    expect(singleRemap.beats[0]!.anchors).toEqual([{ at: 4, actions: ['wink'] }]);
    expect(singleRemap.spans).toEqual([{ scriptStart: 0, scriptEnd: 6 }]);

    const degraded = remapBeatsWithAnchors(
      [{ actions: [], text: '', anchors: [{ at: 0, actions: ['nod'] }] }],
      '好呀',
    );
    expect(degraded.beats[0]!.actions).toContain('nod');

    expect(sanitizeBannedWeChatPhrases('我刚在缓劲儿，盒子饭还没吃')).toBe('我刚在缓口气，盒饭还没吃');

    const map = new Map();
    map.set('old:0', createVoiceSyncRewriteStream('old', 0, 1_000));
    map.set('fresh:0', createVoiceSyncRewriteStream('fresh', 0, 200_000));
    pruneVoiceSyncRewrittenStreams(map, 250_000, 120_000, 64);
    expect(map.has('old:0')).toBe(false);
    expect(map.has('fresh:0')).toBe(true);

    const cfgSrc = readFileSync(join(process.cwd(), 'packages/solis-voice/src/config.ts'), 'utf8');
    expect(cfgSrc).toContain('rewriteChunks: true');
    expect(cfgSrc).toContain('return cfg.rewriteChunks !== false;');
    expect(cfgSrc).toContain("[at('rewriteChunks')]");
    expect(cfgSrc).toContain("[at('rewriteTimeoutMs')]");
  });

  it('Case 7: restores Chinese commas for inline CJK spaces in TTS branch only while preserving bubble spaces, English phrases, and digit spacing', () => {
    const rawBubble1 = '行啊 那你测吧 我陪你多说几句';
    const spoken1 = restoreSpokenPunctuation(rawBubble1);
    expect(spoken1).toBe('行啊，那你测吧，我陪你多说几句。');
    expect(rawBubble1).toBe('行啊 那你测吧 我陪你多说几句');
    expect(stripPunctAndSpaces(spoken1)).toBe(stripPunctAndSpaces(rawBubble1));

    const rawBubble2 = '行 那我等你那句\n别真弄到天亮啊';
    const spoken2 = restoreSpokenPunctuation(rawBubble2);
    expect(spoken2).toBe('行，那我等你那句，别真弄到天亮啊。');
    expect(stripPunctAndSpaces(spoken2)).toBe(stripPunctAndSpaces(rawBubble2));

    expect(restoreSpokenPunctuation('行啊\u3000那你先忙')).toBe('行啊，那你先忙。');
    expect(restoreSpokenPunctuation('Hello World 测试一下')).toBe('Hello World 测试一下。');
    expect(restoreSpokenPunctuation('原价 78 元')).toBe('原价 78 元。');
    expect(restoreSpokenPunctuation('才 2 点')).toBe('才 2 点。');
    expect(restoreSpokenPunctuation('原价 78 元 我觉得挺划算')).toBe('原价 78 元，我觉得挺划算。');
  });

  it('Case 8 (20:02:06 regression): rejects over-compressed rewrite, dropped question mark, and repeated-subject stutter', () => {
    const orig = '我自己的浏览器额度用完了窗口被关了,要接着跑得等额度刷新或者你手动开一下。你说重试还是切个账号槽位?';

    // 1. Over-compression (56 -> 23 chars < 56 * 0.48 = 26)
    const badCompressed = validateWeChatStyleRewrite(orig, '我额度没了，我窗口被关了，重试还是切个账号槽位');
    expect(badCompressed.accepted).toBe(false);
    expect(badCompressed.reason).toBe('severe_truncation');

    // 2. Dropped question mark on question-ending draft
    const badNoQuestion = validateWeChatStyleRewrite(
      orig,
      '我浏览器额度用完了，窗口被关了，得等刷新或者你手动开一下，咱重试还是换个号',
    );
    expect(badNoQuestion.accepted).toBe(false);
    expect(badNoQuestion.reason).toBe('dropped_question_mark');

    // 3. Newly introduced adjacent repeated-subject stutter ("我...，我...")
    const badStutter = validateWeChatStyleRewrite(
      orig,
      '我额度没了，我窗口被关了，要接着跑得等刷新或手动开，重试还是换个号？',
    );
    expect(badStutter.accepted).toBe(false);
    expect(badStutter.reason).toBe('repeated_subject_stutter');

    // 4. Clean natural rewrite preserving subject, detail, and question mark passes
    const good = validateWeChatStyleRewrite(
      orig,
      '我浏览器额度用完了，窗口被关了\n得等刷新或者你手动开一下，咱重试还是换个号？',
    );
    expect(good.accepted).toBe(true);
  });

  it('Case 9 (Phase 2/3/4): enforces single-concurrency serial rewriteChain with tiered timeout, skips pet_ask, aligns bubble/voice coords, blocks wechat fallback, and logs emotionSource', async () => {
    const key = Symbol.for('coopanion.voiceSync.v1');
    const prevBridge = (globalThis as Record<symbol, unknown>)[key];
    try {
      const spoken: Array<{ text: string; trace?: Record<string, unknown> }> = [];
      const earlyChunks: Array<{ text: string; textStart: number; textEnd: number }> = [];
      const logs: string[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const timeoutsSeen: number[] = [];

      const fakeSpeaker = {
        speaking: false,
        queued: 0,
        setOptions: () => {},
        warm: async () => {},
        prime: () => {},
        stop: async () => {},
        hush: () => {},
        checkHealth: async () => ({ healthy: true, endpoint: 'http://127.0.0.1:9882', error: null, checkedAt: Date.now() }),
        fetchClock: async () => ({ ok: true, playing: false }),
        snapshot: () => ({ healthy: true }),
        say: (text: string, _style: unknown, trace?: Record<string, unknown>) => {
          spoken.push({ text, trace });
        },
        audition: async () => ({ ok: true, ms: 10 }),
      } as unknown as import('../packages/solis-voice/src/speaker.ts').Speaker;

      const world = new StreamVoiceWorld({
        cfg: {
          ...STREAMVOICE_DEFAULTS,
          enabled: true,
          rewriteChunks: true,
          rewriteTimeoutMs: 2200,
          chunkMinChars: 4,
          chunkMaxChars: 40,
        },
        botDir: '/tmp',
        persist: () => {},
        speaker: fakeSpeaker,
        chunkRewriter: async (req) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          timeoutsSeen.push(req.timeoutMs);
          await new Promise((r) => setTimeout(r, 25));
          inFlight--;
          return { text: req.rawChunk.replace(/。$/, ''), rewritten: true, route: 'rewritten' as const, elapsedMs: 25 };
        },
      });

      const host = {
        log: {
          info: (msg: string) => logs.push(msg),
          warn: (msg: string) => logs.push(msg),
          error: (msg: string) => logs.push(msg),
          debug: (msg: string) => logs.push(msg),
        },
      } as unknown as Parameters<StreamVoiceWorld['start']>[0];

      await world.start(host);
      expect(world.envPromptVars()['streamvoice.voices']).toContain('中文：曦 · E12 MLX');
      const bridge = (globalThis as Record<symbol, unknown>)[key] as {
        onEarlySpeakChunk?: (ev: { text: string; textStart: number; textEnd: number }) => void;
      };
      bridge.onEarlySpeakChunk = (ev) => earlyChunks.push(ev);

      const tap = world.outputTap()!;
      tap.onEvent({ type: 'response.created', response: { id: 'gen-serial-1' } } as never);
      tap.onEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'pet_say' } } as never);
      const script = JSON.stringify({ script: '【happy】<tone: 轻快带笑>第一句话写长一点测试串行。第二句话也写长一点测试梯度超时。' });
      tap.onEvent({ type: 'response.function_call_arguments.delta', output_index: 0, delta: script } as never);
      tap.onEvent({ type: 'response.function_call_arguments.done', output_index: 0, arguments: script } as never);
      tap.onEvent({ type: 'response.completed', response: { id: 'gen-serial-1', output: [] } } as never);

      await new Promise((r) => setTimeout(r, 120));

      expect(maxInFlight).toBe(1);
      expect(timeoutsSeen.length).toBe(2);
      expect(timeoutsSeen[0]).toBe(2200);
      expect(timeoutsSeen[1]).toBe(3200);

      // Early preview bubble gets bubble-side text (without synthetic trailing 。), while TTS gets restored punctuation
      expect(earlyChunks.length).toBe(1);
      expect(earlyChunks[0]!.text).toBe('第一句话写长一点测试串行');
      expect(earlyChunks[0]!.textStart).toBe(0);
      expect(earlyChunks[0]!.textEnd).toBe('第一句话写长一点测试串行'.length);
      expect(spoken[0]!.text).toBe('第一句话写长一点测试串行。');
      expect(spoken[0]!.trace?.textEnd).toBe('第一句话写长一点测试串行'.length);

      // Phase 4: [tts-gate] log includes emotion observability fields
      const gateLog = logs.find((l) => l.includes('[tts-gate]') && l.includes('shouldSpeak=true'));
      expect(gateLog).toBeDefined();
      expect(gateLog).toContain('emotionSource=tone');
      expect(gateLog).toContain('mood=happy');
      expect(gateLog).toContain('speed=');
      expect(gateLog).toContain('intensity=');
      expect(gateLog).toContain('instruct=');

      // Phase 2: pet_ask skips chunk rewriter
      const prevCount = timeoutsSeen.length;
      tap.onEvent({ type: 'response.created', response: { id: 'gen-ask-1' } } as never);
      tap.onEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'pet_ask' } } as never);
      const askArgs = JSON.stringify({ question: '你现在要继续吗？' });
      tap.onEvent({ type: 'response.function_call_arguments.delta', output_index: 0, delta: askArgs } as never);
      tap.onEvent({ type: 'response.function_call_arguments.done', output_index: 0, arguments: askArgs } as never);
      tap.onEvent({ type: 'response.completed', response: { id: 'gen-ask-1', output: [] } } as never);
      expect(timeoutsSeen.length).toBe(prevCount);

      // Phase 3: wechat_send suppresses response.completed desktop voice fallback
      world.onRunPhase({ state: 'idle' } as never);
      const beforeWechat = spoken.length;
      tap.onEvent({ type: 'response.created', response: { id: 'gen-wx-1' } } as never);
      tap.onEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'wechat_send' } } as never);
      tap.onEvent({
        type: 'response.completed',
        response: {
          id: 'gen-wx-1',
          output: [{ type: 'message', content: [{ type: 'output_text', text: '微信已回复完毕，不要串台念出来。' }] }],
        },
      } as never);
      await new Promise((r) => setTimeout(r, 40));
      expect(spoken.length).toBe(beforeWechat);

      // Multi-line rewrite chunk cursor excludes internal \n to match remapBeatsWithAnchors
      world.onRunPhase({ state: 'idle' } as never);
      const multiWorld = new StreamVoiceWorld({
        cfg: {
          ...STREAMVOICE_DEFAULTS,
          enabled: true,
          rewriteChunks: true,
          rewriteTimeoutMs: 2200,
          chunkMinChars: 4,
          chunkMaxChars: 40,
        },
        botDir: '/tmp',
        persist: () => {},
        speaker: fakeSpeaker,
        chunkRewriter: async (req) => ({
          text: req.chunkIndex === 0 ? '早点睡吧\n别硬撑着' : '明天再看',
          rewritten: true,
          route: 'rewritten' as const,
          elapsedMs: 5,
        }),
      });
      await multiWorld.start(host);
      const beforeMulti = spoken.length;
      const multiTap = multiWorld.outputTap()!;
      multiTap.onEvent({ type: 'response.created', response: { id: 'gen-nl-1' } } as never);
      multiTap.onEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'pet_say' } } as never);
      const multiScript = JSON.stringify({ script: '【happy】第一块很长用来测试多行。第二块也用来测试偏移。' });
      multiTap.onEvent({ type: 'response.function_call_arguments.delta', output_index: 0, delta: multiScript } as never);
      multiTap.onEvent({ type: 'response.function_call_arguments.done', output_index: 0, arguments: multiScript } as never);
      multiTap.onEvent({ type: 'response.completed', response: { id: 'gen-nl-1', output: [] } } as never);
      await new Promise((r) => setTimeout(r, 60));
      const nlSpoken = spoken.slice(beforeMulti);
      expect(nlSpoken.length).toBe(2);
      expect(nlSpoken[0]!.trace?.textStart).toBe(0);
      expect(nlSpoken[0]!.trace?.textEnd).toBe('早点睡吧别硬撑着'.length);
      expect(nlSpoken[1]!.trace?.textStart).toBe('早点睡吧别硬撑着'.length);
      expect(nlSpoken[1]!.trace?.textEnd).toBe('早点睡吧别硬撑着明天再看'.length);
      await multiWorld.stop();

      await world.stop();
    } finally {
      if (prevBridge === undefined) delete (globalThis as Record<symbol, unknown>)[key];
      else (globalThis as Record<symbol, unknown>)[key] = prevBridge;
    }
  });
});
