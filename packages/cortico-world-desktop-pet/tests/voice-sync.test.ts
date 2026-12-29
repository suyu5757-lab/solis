import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { parseScriptWithSpans } from '../src/script.ts';
import { PetServer } from '../src/server.ts';
import {
  BUSY_QUEUE_WAIT_S,
  INTER_JOB_GRACE_S,
  MATCHED_STALL_S,
  MIN_SKIPPED_DWELL_S,
  TRUNCATED_TAIL_GRACE_S,
  VOICED_NO_AUDIO_GRACE_S,
  VOICE_DONE_HOLD_S,
  buildRhythmWeights,
  createVoiceSyncState,
  extrapolateClockSnapshot,
  mergePreviewIntoVoiceSyncState,
  normalizeClockSnapshot,
  resolveFormalSayAfterCompletedPreview,
  speechClean,
  stepVoiceSync,
} from '../web/voice-sync.js';

describe('Rev31 Voice V5 unified voice-bubble sync', () => {
  it('isolates identical phrases across generations and rejects late receipts from old turns', () => {
    const phrase = '好，我知道了。';
    const beatA = {
      bubbleId: 's1:b0',
      generationId: 'resp_gen_A',
      outputIndex: 0,
      segmentPrefix: 'resp_gen_A#0:',
      sayEpoch: 1,
      scriptStart: 0,
      scriptEnd: phrase.length,
      text: phrase,
    };
    const beatB = {
      bubbleId: 's2:b0',
      generationId: 'resp_gen_B',
      outputIndex: 0,
      segmentPrefix: 'resp_gen_B#0:',
      sayEpoch: 2,
      scriptStart: 0,
      scriptEnd: phrase.length,
      text: phrase,
    };

    const stateB = createVoiceSyncState(beatB, 10);

    // Generation A is still playing the exact same Chinese phrase -> Beat B MUST NOT bind to it.
    const r1 = stepVoiceSync(stateB, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-job-A',
        text: phrase,
        elapsed: 0.6,
        duration: 1.4,
        done: false,
        generation_done: true,
        generationId: 'resp_gen_A',
        segmentId: 'resp_gen_A#0:1',
        textStart: 0,
        textEnd: phrase.length,
      },
      queue: [],
      recent_finished: [],
    }, 10.2, 0.05);

    expect(r1.handled).toBe(true);
    expect(r1.shown).toBe(0);
    expect(stateB.jobs.size).toBe(0);
    expect(stateB.matched).toBe(false);

    // Late receipt from Generation A must also be ignored by Beat B.
    const r2 = stepVoiceSync(stateB, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{
        id: 'sv-job-A',
        ok: true,
        cancelled: false,
        error: null,
        generationId: 'resp_gen_A',
        segmentId: 'resp_gen_A#0:1',
      }],
    }, 10.4, 0.05);

    expect(r2.beatDone).toBe(false);
    expect(r2.shown).toBe(0);

    // Now Generation B's own job plays and finishes -> Beat B binds and completes cleanly.
    const r3 = stepVoiceSync(stateB, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-job-B',
        text: phrase,
        elapsed: 0.7,
        duration: 1.4,
        done: false,
        generation_done: true,
        generationId: 'resp_gen_B',
        segmentId: 'resp_gen_B#0:1',
        textStart: 0,
        textEnd: phrase.length,
      },
      queue: [],
      recent_finished: [],
    }, 10.6, 0.1);

    expect(stateB.matched).toBe(true);
    expect(stateB.jobs.has('sv-job-B')).toBe(true);
    expect(r3.shown).toBeGreaterThan(0);
    expect(r3.shown).toBeLessThan(phrase.length);

    const r4 = stepVoiceSync(stateB, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{
        id: 'sv-job-B',
        ok: true,
        cancelled: false,
        error: null,
        generationId: 'resp_gen_B',
        segmentId: 'resp_gen_B#0:1',
      }],
    }, 11.6, 0.1);

    expect(r4.beatDone).toBe(true);
    expect(r4.shown).toBe(phrase.length);
    expect(r4.holdSeconds).toBe(VOICE_DONE_HOLD_S);
    expect(beatA.bubbleId).not.toBe(beatB.bubbleId);
  });

  it('handles 1 bubble -> 2 jobs, cross-bubble job slicing, and emoji/Markdown normalization', () => {
    // 1) One bubble spanning 2 jobs with emoji & Markdown.
    const rawText = '先看**第一句**😊，再看第二句！';
    const beat = {
      bubbleId: 's3:b0',
      generationId: 'resp_multi',
      outputIndex: 0,
      segmentPrefix: 'resp_multi#0:',
      sayEpoch: 1,
      scriptStart: 0,
      scriptEnd: rawText.length,
      text: rawText,
    };
    const st = createVoiceSyncState(beat, 0);
    expect(speechClean(rawText).clean).toBe('先看第一句，再看第二句！');

    const job1 = {
      id: 'sv-1',
      text: '先看 第一句 ，',
      elapsed: 0.9,
      duration: 1.5,
      done: false,
      generation_done: true,
      generationId: 'resp_multi',
      segmentId: 'resp_multi#0:1',
      textStart: 0,
      textEnd: 12,
    };
    const job2 = {
      id: 'sv-2',
      text: '再看第二句！',
      elapsed: 0,
      duration: 1.3,
      done: false,
      generation_done: true,
      generationId: 'resp_multi',
      segmentId: 'resp_multi#0:2',
      textStart: 12,
      textEnd: rawText.length,
    };

    let res = stepVoiceSync(st, { ok: true, clockStatus: 'ok', epoch: 0, playing: true, current: job1, queue: [job2], recent_finished: [] }, 0.9, 0.1);
    const midShown = res.shown;
    expect(midShown).toBeGreaterThan(0);
    expect(res.beatDone).toBe(false);

    // Job 1 finishes, Job 2 starts -> monotonic, never jumps backwards.
    res = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 0,
      playing: true,
      current: { ...job2, elapsed: 0.4 },
      queue: [],
      recent_finished: [{ id: 'sv-1', ok: true, generationId: 'resp_multi' }],
    }, 1.8, 0.1);
    expect(res.shown).toBeGreaterThanOrEqual(midShown);
    expect(res.beatDone).toBe(false);

    // Job 2 finishes -> whole bubble completes.
    res = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 0,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [
        { id: 'sv-1', ok: true, generationId: 'resp_multi' },
        { id: 'sv-2', ok: true, generationId: 'resp_multi' },
      ],
    }, 3.0, 0.1);
    expect(res.beatDone).toBe(true);
    expect(res.shown).toBe(rawText.length);

    // 2) Cross-bubble job: parseScriptWithSpans produces exact scriptStart/scriptEnd for 2 beats covered by 1 job.
    const { beats, spans } = parseScriptWithSpans('【happy】前半句先说。【smile】后半句接着说。', [
      { id: 'happy', kind: 'expression', names: {}, about: {}, seconds: 1 },
      { id: 'smile', kind: 'expression', names: {}, about: {}, seconds: 1 },
    ]);
    expect(beats).toHaveLength(2);
    expect(spans[0]!.scriptStart).toBe(0);
    expect(spans[0]!.scriptEnd).toBe(6);
    expect(spans[1]!.scriptStart).toBe(6);
    expect(spans[1]!.scriptEnd).toBe(13);

    const b0State = createVoiceSyncState({ ...beats[0], ...spans[0], generationId: 'resp_cross', outputIndex: 0, bubbleId: 's4:b0' }, 0);
    const crossJob = {
      id: 'sv-cross',
      text: '前半句先说。后半句接着说。',
      elapsed: 1.5,
      duration: 2.6,
      done: false,
      generation_done: true,
      generationId: 'resp_cross',
      segmentId: 'resp_cross#0:1',
      textStart: 0,
      textEnd: 13,
    };
    const crossRes = stepVoiceSync(b0State, { ok: true, clockStatus: 'ok', epoch: 0, playing: true, current: crossJob, queue: [], recent_finished: [] }, 1.5, 0.1);
    expect(crossRes.beatDone).toBe(true);
    expect(crossRes.shown).toBe(beats[0]!.text.length);
  });

  it('distinguishes clock outages from idle/finished, freezes briefly, recovers smoothly, and degrades cleanly', () => {
    const text = '这是一段用来测试时钟短暂故障和恢复的长句子，应该平滑追赶而不是直接跳完。';
    const st = createVoiceSyncState({
      bubbleId: 's5:b0',
      generationId: 'resp_clk',
      outputIndex: 0,
      scriptStart: 0,
      scriptEnd: text.length,
      text,
    }, 0);

    // Starts playing cleanly.
    const r0 = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 0,
      playing: true,
      current: {
        id: 'sv-clk',
        text,
        elapsed: 1.2,
        duration: 7.0,
        done: false,
        generation_done: true,
        generationId: 'resp_clk',
        segmentId: 'resp_clk#0:1',
        textStart: 0,
        textEnd: text.length,
      },
      queue: [],
      recent_finished: [],
    }, 1.2, 0.1);
    expect(st.syncMode).toBe('synced');
    const shownBeforeOutage = r0.shown;

    // 1.5s transient timeout outage: MUST NOT mark finished or fall back yet.
    const rOut1 = stepVoiceSync(st, { ok: false, clockStatus: 'timeout', playing: false, current: null, queue: [] }, 1.7, 0.1);
    const rOut2 = stepVoiceSync(st, { ok: false, clockStatus: 'unavailable', playing: false, current: null, queue: [] }, 2.7, 0.1);
    expect(rOut1.handled).toBe(true);
    expect(rOut1.beatDone).toBe(false);
    expect(rOut2.handled).toBe(true);
    expect(rOut2.syncMode).toBe('degraded');
    expect(rOut2.shown).toBe(shownBeforeOutage);

    // Clock recovers at elapsed=3.5s -> smooth rate-limited catch-up (MUST NOT teleport all chars in 1 frame).
    const rRec = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 0,
      playing: true,
      current: {
        id: 'sv-clk',
        text,
        elapsed: 3.5,
        duration: 7.0,
        done: false,
        generation_done: true,
        generationId: 'resp_clk',
        segmentId: 'resp_clk#0:1',
        textStart: 0,
        textEnd: text.length,
      },
      queue: [],
      recent_finished: [],
    }, 3.5, 0.05);
    expect(rRec.syncMode).toBe('synced');
    expect(rRec.shown - shownBeforeOutage).toBeLessThanOrEqual(2);

    // Sustained outage (> 2.5s) -> explicit unsynced fallback, never faking finished.
    stepVoiceSync(st, { ok: false, clockStatus: 'timeout', playing: false, current: null, queue: [] }, 4.0, 0.05);
    const rFall = stepVoiceSync(st, { ok: false, clockStatus: 'timeout', playing: false, current: null, queue: [] }, 7.0, 0.05);
    expect(rFall.handled).toBe(false);
    expect(rFall.beatDone).toBe(false);
    expect(rFall.syncMode).toBe('fallback');
    expect(rFall.reason).toBe('clock-timeout');

    // Pure text-only bubble when worker is healthy & idle -> exits waiting after 1.6s grace.
    const textOnly = createVoiceSyncState({ bubbleId: 's6:b0', text: '纯文字气泡' }, 20);
    const w1 = stepVoiceSync(textOnly, { ok: true, clockStatus: 'ok', epoch: 0, playing: false, current: null, queue: [] }, 20.5, 0.05);
    expect(w1.handled).toBe(true);
    const w2 = stepVoiceSync(textOnly, { ok: true, clockStatus: 'ok', epoch: 0, playing: false, current: null, queue: [] }, 21.8, 0.05);
    expect(w2.handled).toBe(false);
    expect(w2.syncMode).toBe('text-only');
  });

  it('gates reveal on audio onset, uses sentence-level fast reveal while holding beatDone, and handles worker epoch cancellation cleanly', () => {
    const text = '今天天气真不错，我们一起出去散散步吧。';
    const st = createVoiceSyncState({
      bubbleId: 's7:b0',
      generationId: 'resp_pace',
      outputIndex: 0,
      scriptStart: 0,
      scriptEnd: text.length,
      text,
    }, 0);

    // Before audio onset (elapsed=0), bubble stays at 0 chars (no 1-2 char stall ahead of audio).
    const preOnset = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 3,
      playing: true,
      current: {
        id: 'sv-pace',
        text,
        elapsed: 0,
        duration: 4.0,
        done: false,
        generation_done: true,
        generationId: 'resp_pace',
        segmentId: 'resp_pace#0:1',
        textStart: 0,
        textEnd: text.length,
      },
      queue: [],
      recent_finished: [],
    }, 0.02, 0.02);
    expect(preOnset.shown).toBe(0);
    expect(preOnset.beatDone).toBe(false);

    // After audio onset, sentence-level fast reveal displays the full sentence within ~0.45-0.8s while keeping beatDone=false until audio ends.
    let res = { shown: 0, beatDone: false, cancelled: false, holdSeconds: 0, handled: true, syncMode: 'waiting', reason: null as string | null };
    for (let t = 0.2; t <= 2.0; t += 0.1) {
      res = stepVoiceSync(st, {
        ok: true,
        clockStatus: 'ok',
        epoch: 3,
        playing: true,
        current: {
          id: 'sv-pace',
          text,
          elapsed: t,
          duration: 4.0,
          done: false,
          generation_done: true,
          generationId: 'resp_pace',
          segmentId: 'resp_pace#0:1',
          textStart: 0,
          textEnd: text.length,
        },
        queue: [],
        recent_finished: [],
      }, t, 0.1);
    }
    expect(res.shown).toBeGreaterThanOrEqual(text.length - 1);
    expect(res.beatDone).toBe(false);

    // Worker epoch bump while active -> immediate cancellation with 0s hold.
    const cancelRes = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 4,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [],
    }, 2.2, 0.05);
    expect(cancelRes.beatDone).toBe(true);
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.holdSeconds).toBe(0);
  });

  it('server /api/clock distinguishes ok vs error vs timeout without disguising faults as idle', async () => {
    let mode: 'ok' | 'error' | 'timeout' = 'ok';
    const fakeWorker = createServer((req, res) => {
      if (req.url === '/clock') {
        if (mode === 'ok') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, epoch: 7, playing: false, current: null, queue: [], recent_finished: [] }));
          return;
        }
        if (mode === 'error') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'busy' }));
          return;
        }
        // timeout: hold longer than 500ms
        setTimeout(() => { if (!res.writableEnded) res.end(); }, 900);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => fakeWorker.listen(0, '127.0.0.1', () => r()));
    const workerPort = (fakeWorker.address() as { port: number }).port;
    const prevUrl = process.env.COOPANION_MLX_URL;
    process.env.COOPANION_MLX_URL = `http://127.0.0.1:${workerPort}`;

    const petServer = new PetServer({
      port: () => 0,
      webDir: new URL('../web/', import.meta.url).pathname,
      snapshot: () => ({}),
      onPetMessage: () => {},
      onAudio: () => {},
      onPetConnect: () => {},
      onPetDisconnect: () => {},
      onSkin: () => {},
      onPrefs: () => {},
    });
    await petServer.start();
    try {
      const okJson = await (await fetch(`${petServer.origin}/api/clock`)).json() as Record<string, unknown>;
      expect(okJson.ok).toBe(true);
      expect(okJson.clockStatus).toBe('ok');
      expect(okJson.playing).toBe(false);

      mode = 'error';
      const errJson = await (await fetch(`${petServer.origin}/api/clock`)).json() as Record<string, unknown>;
      expect(errJson.ok).toBe(false);
      expect(errJson.clockStatus).toBe('error');
      expect(errJson.httpStatus).toBe(503);

      mode = 'timeout';
      const toJson = await (await fetch(`${petServer.origin}/api/clock`)).json() as Record<string, unknown>;
      expect(toJson.ok).toBe(false);
      expect(toJson.clockStatus).toBe('timeout');
      expect(normalizeClockSnapshot(toJson).ok).toBe(false);
    } finally {
      await petServer.stop();
      fakeWorker.close();
      if (prevUrl === undefined) delete process.env.COOPANION_MLX_URL;
      else process.env.COOPANION_MLX_URL = prevUrl;
    }
  });

  it('enforces strict outputIndex / segmentPrefix ordering within a generation even when later segments arrive first', () => {
    const textA = '第一句先说，不能被第二句抢跑。';
    const textB = '第二句字数更长，即使先到达也不能绑定到第一句的气泡上。';
    const beat1 = createVoiceSyncState({
      bubbleId: 's10:b0',
      generationId: 'gen_order_1',
      outputIndex: 1,
      segmentPrefix: 'gen_order_1#1:',
      sayEpoch: 5,
      scriptStart: 0,
      scriptEnd: textA.length,
      text: textA,
    }, 0);

    // Even if #2:1 somehow appeared in clock ahead of #1:1, Beat 1 (#1:) MUST NOT bind to #2:1.
    const rWrong = stepVoiceSync(beat1, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-order-2',
        text: textB,
        elapsed: 0.5,
        duration: 3.0,
        done: false,
        generation_done: true,
        generationId: 'gen_order_1',
        segmentId: 'gen_order_1#2:1',
        textStart: 0,
        textEnd: textB.length,
      },
      queue: [],
      recent_finished: [],
    }, 0.5, 0.05);
    expect(beat1.matched).toBe(false);
    expect(beat1.jobs.size).toBe(0);
    expect(rWrong.shown).toBe(0);

    // Once #1:1 plays, Beat 1 binds cleanly and advances.
    const rRight = stepVoiceSync(beat1, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-order-1',
        text: textA,
        elapsed: 0.8,
        duration: 2.2,
        done: false,
        generation_done: true,
        generationId: 'gen_order_1',
        segmentId: 'gen_order_1#1:1',
        textStart: 0,
        textEnd: textA.length,
      },
      queue: [],
      recent_finished: [],
    }, 1.0, 0.1);
    expect(beat1.matched).toBe(true);
    expect(beat1.jobs.has('sv-order-1')).toBe(true);
    expect(rRight.shown).toBeGreaterThan(0);
  });

  it('extrapolates playing clock elapsed smoothly within bounds without faking completion and deduplicates concurrent /api/clock calls', async () => {
    const snap = {
      ok: true,
      clockStatus: 'ok',
      epoch: 2,
      playing: true,
      current: {
        id: 'sv-extrap-1',
        text: '测试本地时钟外推',
        elapsed: 1.0,
        duration: 1.4,
        done: false,
        generation_done: true,
      },
      queue: [],
      recent_finished: [],
    };
    const e1 = extrapolateClockSnapshot(snap, 0.25);
    expect(e1.current?.elapsed).toBeCloseTo(1.25, 3);
    expect(e1.current?.done).toBe(false);

    // Clamped to duration and max 0.6s bound; never sets done=true
    const e2 = extrapolateClockSnapshot(snap, 2.0);
    expect(e2.current?.elapsed).toBeCloseTo(1.4, 3);
    expect(e2.current?.done).toBe(false);

    // Server single-flight deduplication: 3 simultaneous /api/clock requests issue only 1 upstream fetch
    let upstreamHits = 0;
    const fakeWorker = createServer((req, res) => {
      if (req.url === '/clock') {
        upstreamHits++;
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, epoch: 1, playing: true, current: null, queue: [], recent_finished: [] }));
        }, 40);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => fakeWorker.listen(0, '127.0.0.1', () => r()));
    const workerPort = (fakeWorker.address() as { port: number }).port;
    const prevUrl = process.env.COOPANION_MLX_URL;
    process.env.COOPANION_MLX_URL = `http://127.0.0.1:${workerPort}`;

    const petServer = new PetServer({
      port: () => 0,
      webDir: new URL('../web/', import.meta.url).pathname,
      snapshot: () => ({}),
      onPetMessage: () => {},
      onAudio: () => {},
      onPetConnect: () => {},
      onPetDisconnect: () => {},
      onSkin: () => {},
      onPrefs: () => {},
    });
    await petServer.start();
    try {
      const results = await Promise.all([
        fetch(`${petServer.origin}/api/clock`).then((r) => r.json()),
        fetch(`${petServer.origin}/api/clock`).then((r) => r.json()),
        fetch(`${petServer.origin}/api/clock`).then((r) => r.json()),
      ]);
      expect(results.every((r: any) => r.ok === true && r.clockStatus === 'ok')).toBe(true);
      expect(upstreamHits).toBe(1);
    } finally {
      await petServer.stop();
      fakeWorker.close();
      if (prevUrl === undefined) delete process.env.COOPANION_MLX_URL;
      else process.env.COOPANION_MLX_URL = prevUrl;
    }
  });

  it('completes immediately when skippedSpans shrink spoken text instead of stalling for MATCHED_STALL_S', () => {
    const raw = '这次跑通了，整体 networkPreflight.ok = true，warnings 是空数组，四条全绿。';
    const st = createVoiceSyncState({
      bubbleId: 's20:b0',
      generationId: 'resp_san_1',
      outputIndex: 0,
      segmentPrefix: 'resp_san_1#0:',
      scriptStart: 0,
      scriptEnd: raw.length,
      text: raw,
    }, 0);

    const job = {
      id: 'sv-san-1',
      text: '这次跑通了，整体四条全绿。',
      elapsed: 1.0,
      duration: 2.2,
      done: false,
      generation_done: true,
      generationId: 'resp_san_1',
      segmentId: 'resp_san_1#0:1',
      textStart: 0,
      textEnd: 20,
      skippedSpans: [{ start: 8, end: 42, kind: 'tech_id', raw: 'networkPreflight.ok = true，warnings 是空数组，' }],
    };

    const r1 = stepVoiceSync(st, { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: job, queue: [], recent_finished: [] }, 1.0, 0.1);
    expect(st.matched).toBe(true);
    expect(r1.beatDone).toBe(false);

    const r2 = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{ id: 'sv-san-1', ok: true, generationId: 'resp_san_1', segmentId: 'resp_san_1#0:1' }],
    }, 2.3, 0.1);
    expect(r2.beatDone).toBe(true);
    expect(r2.shown).toBe(raw.length);
  });

  it('exits audio wait immediately when /api/clock skippedKeys marks a segment silent', () => {
    const st = createVoiceSyncState({
      bubbleId: 's21:b0',
      generationId: 'resp_muted_1',
      outputIndex: 0,
      segmentPrefix: 'resp_muted_1#0:',
      scriptStart: 0,
      scriptEnd: 18,
      text: 'route=direct, ok=true',
    }, 10);

    const r = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: { id: 'sv-other', text: '其他播报', elapsed: 0.5, duration: 5.0, done: false, generationId: 'resp_prev' },
      queue: [],
      recent_finished: [],
      skippedKeys: ['resp_muted_1:0'],
    }, 10.1, 0.05);

    expect(r.handled).toBe(false);
    expect(r.syncMode).toBe('text-only');
    expect(r.reason).toBe('skipped-by-gate');
  });

  it('yields immediately when a strictly newer queued generationId starts playing', () => {
    const stOld = createVoiceSyncState({
      bubbleId: 's22:b0',
      generationId: 'resp_old_1',
      outputIndex: 0,
      segmentPrefix: 'resp_old_1#0:',
      scriptStart: 0,
      scriptEnd: 10,
      text: '旧气泡还在等音频。',
    }, 0);

    const r = stepVoiceSync(stOld, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-new-1',
        text: '新气泡已经开口啦！',
        elapsed: 0.3,
        duration: 2.0,
        done: false,
        generationId: 'resp_new_2',
        segmentId: 'resp_new_2#0:1',
      },
      queue: [],
      recent_finished: [],
    }, 0.5, 0.05, { newerGenerationIds: new Set(['resp_new_2']) });

    expect(r.beatDone).toBe(true);
    expect(r.holdSeconds).toBe(0);
    expect(r.reason).toBe('superseded-by-newer-audio');
  });

  it('enforces bounded stall and busy-queue wait thresholds and holds voiced beats while MLX synthesizes', () => {
    expect(MATCHED_STALL_S).toBeLessThanOrEqual(4);
    expect(BUSY_QUEUE_WAIT_S).toBeLessThanOrEqual(8);
    expect(INTER_JOB_GRACE_S).toBeLessThanOrEqual(1.5);
    expect(VOICED_NO_AUDIO_GRACE_S).toBeGreaterThanOrEqual(5.0);

    // Voiced beat with generationId stays in waiting at +3.0s while MLX prepares first chunk.
    const st = createVoiceSyncState({
      bubbleId: 's23:b0',
      generationId: 'resp_cold_mlx',
      outputIndex: 0,
      scriptStart: 0,
      scriptEnd: 9,
      text: '能听到，清清楚楚。',
    }, 0);
    const w3s = stepVoiceSync(st, { ok: true, clockStatus: 'ok', epoch: 1, playing: false, current: null, queue: [], recent_finished: [], skippedKeys: [] }, 3.0, 0.1);
    expect(w3s.handled).toBe(true);
    expect(w3s.syncMode).toBe('waiting');
    expect(w3s.shown).toBe(0);
  });

  it('syncs pet_ask question bubbles with generationId/outputIndex bindings until audio completes', () => {
    const question = '那你想怎么走？';
    const st = createVoiceSyncState({
      bubbleId: 'a1:b0',
      generationId: 'resp_ask_1',
      outputIndex: 1,
      segmentPrefix: 'resp_ask_1#1:',
      sayEpoch: 3,
      scriptStart: 0,
      scriptEnd: question.length,
      text: question,
    }, 20);

    // Prior pet_say from another generation is still playing -> pet_ask stays hidden and waits.
    const waiting = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-prev-say',
        text: '顺手汇报下进度。',
        elapsed: 0.8,
        duration: 2.0,
        done: false,
        generationId: 'resp_prev_say',
        segmentId: 'resp_prev_say#0:1',
      },
      queue: [],
      recent_finished: [],
    }, 20.5, 0.05);
    expect(waiting.handled).toBe(true);
    expect(waiting.shown).toBe(0);
    expect(waiting.beatDone).toBe(false);

    // Once pet_ask's own audio starts playing, characters reveal in lockstep.
    const mid = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-ask-1',
        text: question,
        elapsed: 0.7,
        duration: 1.4,
        done: false,
        generation_done: true,
        generationId: 'resp_ask_1',
        segmentId: 'resp_ask_1#1:1',
        textStart: 0,
        textEnd: question.length,
      },
      queue: [],
      recent_finished: [],
    }, 21.2, 0.1);
    expect(mid.shown).toBeGreaterThan(0);
    expect(mid.shown).toBeLessThan(question.length);
    expect(mid.beatDone).toBe(false);

    // Receipt confirms audio finished -> beatDone triggers so options appear right on cue.
    const done = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{
        id: 'sv-ask-1',
        ok: true,
        cancelled: false,
        error: null,
        generationId: 'resp_ask_1',
        segmentId: 'resp_ask_1#1:1',
      }],
    }, 22.0, 0.05);
    expect(done.beatDone).toBe(true);
    expect(done.shown).toBe(question.length);
  });

  it('exits quickly to text-only on a truncated tail beat once prior generation audio has finished', () => {
    const tailText = '有个事儿得跟你说清楚：视频里配音还是老的。';
    const st = createVoiceSyncState({
      bubbleId: 's30:b3',
      generationId: 'resp_trunc_1',
      outputIndex: 1,
      segmentPrefix: 'resp_trunc_1#1:',
      sayEpoch: 4,
      scriptStart: 163,
      scriptEnd: 163 + tailText.length,
      text: tailText,
    }, 30);

    const idleClockWithPriorFinished = {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{
        id: 'sv-job-3',
        ok: true,
        cancelled: false,
        error: null,
        generationId: 'resp_trunc_1',
        segmentId: 'resp_trunc_1#1:3',
      }],
    };

    // At +0.4s (>= TRUNCATED_TAIL_GRACE_S), must immediately degrade to text-only instead of stalling 6.5s.
    const r = stepVoiceSync(st, idleClockWithPriorFinished, 30 + TRUNCATED_TAIL_GRACE_S + 0.05, 0.05);
    expect(r.handled).toBe(false);
    expect(r.syncMode).toBe('text-only');
    expect(r.reason).toBe('truncated-tail-no-audio');
  });

  it('WP-3: assigns zero rhythm weight to skippedSpans and enforces minimum reading dwell on fast completion', () => {
    // 1. Direct buildRhythmWeights zero-mask contract
    const cum = buildRhythmWeights('看a=1吧', [false, true, true, true, false]);
    expect(cum).toEqual([0, 1, 1, 1, 1, 2]);

    // 2. End-to-end skippedSpans zero-weight progression + minimum reading dwell
    const raw = '先看代码路径 /Users/demo/test/file.ts，马上就好。';
    const skipStart = raw.indexOf('/Users');
    const skipEnd = raw.indexOf('，马上');
    const st = createVoiceSyncState({
      bubbleId: 's31:b0',
      generationId: 'resp_skip_zero',
      outputIndex: 0,
      segmentPrefix: 'resp_skip_zero#0:',
      scriptStart: 0,
      scriptEnd: raw.length,
      text: raw,
    }, 10);

    const job = {
      id: 'sv-skip-zero',
      text: '先看代码路径，马上就好。',
      elapsed: 0.7,
      duration: 1.4,
      done: false,
      generation_done: true,
      generationId: 'resp_skip_zero',
      segmentId: 'resp_skip_zero#0:1',
      textStart: 0,
      textEnd: raw.length,
      skippedSpans: [{ start: skipStart, end: skipEnd }],
    };

    // Mid-playback: spoken prefix finished -> zero-weight skipped path reveals without consuming speech budget
    let mid = stepVoiceSync(st, { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: job, queue: [], recent_finished: [] }, 10.7, 0.1);
    const bound = st.jobs.get('sv-skip-zero') as { weights: number[] } | undefined;
    expect(bound?.weights).toBeDefined();
    // Verify zero-weight plateau across skippedSpans (total weight equals only the spoken chars)
    expect(bound!.weights[bound!.weights.length - 1]).toBeLessThan(20);
    for (let k = 0; k < 25; k++) {
      mid = stepVoiceSync(st, { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: { ...job, elapsed: 0.85 }, queue: [], recent_finished: [] }, 10.75 + k * 0.05, 0.05);
    }
    expect(mid.shown).toBeGreaterThanOrEqual(skipEnd);
    expect(mid.beatDone).toBe(false);

    // Fast finish -> holdSeconds extended to protect reading dwell (> VOICE_DONE_HOLD_S)
    const done = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{ id: 'sv-skip-zero', ok: true, generationId: 'resp_skip_zero', segmentId: 'resp_skip_zero#0:1' }],
    }, 11.2, 0.05);
    expect(done.beatDone).toBe(true);
    expect(done.shown).toBe(raw.length);
    expect(done.holdSeconds).toBeGreaterThan(VOICE_DONE_HOLD_S);
    expect(done.holdSeconds).toBeGreaterThanOrEqual(MIN_SKIPPED_DWELL_S - 0.55);
  });

  it('WP-3: mergePreviewIntoVoiceSyncState upgrades preview beat 0 to formal say without resetting typing progress or bound jobs', () => {
    const previewText = '第一句先说出来，';
    const formalText = '第一句先说出来，后面再补一句。';
    const st = createVoiceSyncState({
      bubbleId: 'p1:preview',
      generationId: 'resp_merge_1',
      outputIndex: 0,
      segmentPrefix: 'resp_merge_1#0:',
      sayEpoch: 2,
      scriptStart: 0,
      scriptEnd: previewText.length,
      text: previewText,
    }, 5);

    const r1 = stepVoiceSync(st, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-merge-1',
        text: previewText,
        elapsed: 0.8,
        duration: 1.5,
        done: false,
        generation_done: true,
        generationId: 'resp_merge_1',
        segmentId: 'resp_merge_1#0:1',
        textStart: 0,
        textEnd: previewText.length,
      },
      queue: [],
      recent_finished: [],
    }, 5.8, 0.1);
    expect(st.matched).toBe(true);
    expect(r1.shown).toBeGreaterThan(0);
    const shownBeforeMerge = st.lastShown;
    const cursorBeforeMerge = st.displayCursor;

    mergePreviewIntoVoiceSyncState(st, {
      bubbleId: 's9:b0',
      generationId: 'resp_merge_1',
      outputIndex: 0,
      segmentPrefix: 'resp_merge_1#0:',
      sayEpoch: 2,
      scriptStart: 0,
      scriptEnd: formalText.length,
      text: formalText,
    });

    expect(st.bubbleId).toBe('s9:b0');
    expect(st.text).toBe(formalText);
    expect(st.lastShown).toBe(shownBeforeMerge);
    expect(st.displayCursor).toBe(cursorBeforeMerge);
    expect(st.matched).toBe(true);
    expect(st.jobs.has('sv-merge-1')).toBe(true);
  });

  it('WP-3: skips already-spoken beats[0] (or drops single-beat formal say) when say-preview finished before formal say arrived', () => {
    const completed = new Set<string>(['gen_long_1:0', 'gen_short_1:0']);

    // 1. Multi-beat formal say after completed preview -> drops beats[0] & bindings[0], keeps beats[1..N]
    const multi = resolveFormalSayAfterCompletedPreview(
      'gen_long_1:0',
      completed,
      [{ text: '第一句已播完' }, { text: '第二句接着播' }, { text: '第三句收尾' }],
      [{ bubbleId: 's1:b0' }, { bubbleId: 's1:b1' }, { bubbleId: 's1:b2' }],
    );
    expect(multi.skippedFirst).toBe(true);
    expect(multi.beats).toEqual([{ text: '第二句接着播' }, { text: '第三句收尾' }]);
    expect(multi.bindings).toEqual([{ bubbleId: 's1:b1' }, { bubbleId: 's1:b2' }]);
    expect(completed.has('gen_long_1:0')).toBe(false);

    // 2. Single-beat formal say after completed preview -> returns empty beats so caller ignores without re-popping
    const single = resolveFormalSayAfterCompletedPreview(
      'gen_short_1:0',
      completed,
      [{ text: '只有一句且已播完' }],
      [{ bubbleId: 's2:b0' }],
    );
    expect(single.skippedFirst).toBe(true);
    expect(single.beats).toEqual([]);
    expect(single.bindings).toBeNull();
    expect(completed.has('gen_short_1:0')).toBe(false);

    // 3. Unmatched previewKey (or cleared after dropSays) -> preserves all beats intact
    const normal = resolveFormalSayAfterCompletedPreview(
      'gen_fresh_2:0',
      completed,
      [{ text: '全新一轮第一句' }],
      [{ bubbleId: 's3:b0' }],
    );
    expect(normal.skippedFirst).toBe(false);
    expect(normal.beats).toEqual([{ text: '全新一轮第一句' }]);
    expect(normal.bindings).toEqual([{ bubbleId: 's3:b0' }]);
  });

  it('rebinds preview job slice ratios when formal say shrinks beat 0 out of a multi-beat preview chunk', () => {
    const mergedChunk = '拆出来了，没改提示词，第二张头身换成了d，八十五秒出图了。';
    const beat0Text = '拆出来了，';
    const st = createVoiceSyncState({
      bubbleId: 'p2:preview',
      generationId: 'resp_shrink_1',
      outputIndex: 0,
      segmentPrefix: 'resp_shrink_1#0:',
      sayEpoch: 5,
      scriptStart: 0,
      scriptEnd: mergedChunk.length,
      text: mergedChunk,
    }, 10);

    const job1 = {
      id: 'sv-shrink-1',
      text: mergedChunk,
      elapsed: 0.4,
      duration: 5.8,
      done: false,
      generation_done: true,
      generationId: 'resp_shrink_1',
      segmentId: 'resp_shrink_1#0:1',
      textStart: 0,
      textEnd: mergedChunk.length,
    };

    stepVoiceSync(st, { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: job1, queue: [], recent_finished: [] }, 10.4, 0.05);
    expect(st.matched).toBe(true);
    expect((st.jobs.get('sv-shrink-1') as { audioEndRatio: number }).audioEndRatio).toBe(1);

    // Formal say splits the 29-char preview into short beats: beat 0 is only [0, 5)
    mergePreviewIntoVoiceSyncState(st, {
      bubbleId: 's40:b0',
      generationId: 'resp_shrink_1',
      outputIndex: 0,
      segmentPrefix: 'resp_shrink_1#0:',
      sayEpoch: 5,
      scriptStart: 0,
      scriptEnd: beat0Text.length,
      text: beat0Text,
    });

    const rebound = st.jobs.get('sv-shrink-1') as { audioStartRatio: number; audioEndRatio: number; len: number };
    expect(rebound.audioStartRatio).toBe(0);
    expect(rebound.audioEndRatio).toBeCloseTo(beat0Text.length / mergedChunk.length, 3);

    // Once audio passes beat 0's slice (~1.0s + latency), beat 0 completes via cross-bubble-slice-done instead of hogging all 5.8s
    const done = stepVoiceSync(
      st,
      { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: { ...job1, elapsed: 1.5 }, queue: [], recent_finished: [] },
      11.5,
      0.05,
    );
    expect(done.beatDone).toBe(true);
    expect(done.reason).toBe('cross-bubble-slice-done');
    expect(done.shown).toBe(beat0Text.length);
  });

  it('fast-skips beats superseded by a later segment or already finished in recent_finished instead of stalling 6s', () => {
    const stLate = createVoiceSyncState({
      bubbleId: 's41:b1',
      generationId: 'resp_catchup_1',
      outputIndex: 0,
      segmentPrefix: 'resp_catchup_1#0:',
      scriptStart: 5,
      scriptEnd: 11,
      text: '没改提示词，',
    }, 20);

    // Audio is already speaking beat 4 (`textStart: 29`) of the same utterance -> instant skip with holdSeconds=0
    const superseded = stepVoiceSync(stLate, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: {
        id: 'sv-catchup-2',
        text: '我这边把后面的图也顺手检查了一遍。',
        elapsed: 0.5,
        duration: 3.0,
        done: false,
        generation_done: true,
        generationId: 'resp_catchup_1',
        segmentId: 'resp_catchup_1#0:2',
        textStart: 29,
        textEnd: 46,
      },
      queue: [],
      recent_finished: [],
    }, 20.05, 0.05, { hasNextBeat: true });
    expect(superseded.beatDone).toBe(true);
    expect(superseded.holdSeconds).toBe(0);
    expect(superseded.reason).toBe('superseded-by-later-segment');

    // Beat already covered by a completed job in recent_finished:
    // - with upcoming beat -> holdSeconds = 0
    const stDoneMid = createVoiceSyncState({
      bubbleId: 's41:b2',
      generationId: 'resp_catchup_1',
      outputIndex: 0,
      segmentPrefix: 'resp_catchup_1#0:',
      scriptStart: 11,
      scriptEnd: 21,
      text: '第二张头身换成了d，',
    }, 20);
    const finishedClock = {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{
        id: 'sv-catchup-1',
        ok: true,
        cancelled: false,
        error: null,
        generationId: 'resp_catchup_1',
        segmentId: 'resp_catchup_1#0:1',
        text: '拆出来了，没改提示词，第二张头身换成了d，八十五秒出图了。',
        textStart: 0,
        textEnd: 29,
      }],
    };
    const midDone = stepVoiceSync(stDoneMid, finishedClock, 20.05, 0.05, { hasNextBeat: true });
    expect(midDone.beatDone).toBe(true);
    expect(midDone.holdSeconds).toBe(0);
    expect(midDone.reason).toBe('already-finished-before-start');

    // - on final beat with nothing upcoming -> keeps VOICE_DONE_HOLD_S so user can read it
    const stDoneLast = createVoiceSyncState({
      bubbleId: 's41:b3',
      generationId: 'resp_catchup_1',
      outputIndex: 0,
      segmentPrefix: 'resp_catchup_1#0:',
      scriptStart: 21,
      scriptEnd: 29,
      text: '八十五秒出图了。',
    }, 20);
    const lastDone = stepVoiceSync(stDoneLast, finishedClock, 20.05, 0.05, { hasNextBeat: false });
    expect(lastDone.beatDone).toBe(true);
    expect(lastDone.holdSeconds).toBe(VOICE_DONE_HOLD_S);
    expect(lastDone.reason).toBe('already-finished-before-start');
  });

  it('rejects spurious paragraph-drift boundary overlaps and binds exact-text beats shifted by blank lines', () => {
    const beat1Text = '补丁验收过了，这把挺顺的。';
    const beat2Text = '二十五秒出图，一次没拒。';

    // Beat 1 span [6, 19) overlaps shifted job 3 [17, 29) by 2 unrelated chars ("的。") due to \n\n drift
    const stBeat1 = createVoiceSyncState({
      bubbleId: 's42:b1',
      generationId: 'resp_drift_1',
      outputIndex: 0,
      segmentPrefix: 'resp_drift_1#0:',
      scriptStart: 6,
      scriptEnd: 6 + beat1Text.length,
      text: beat1Text,
    }, 30);

    const job3 = {
      id: 'sv-drift-3',
      text: beat2Text,
      elapsed: 0.4,
      duration: 2.0,
      done: false,
      generation_done: true,
      generationId: 'resp_drift_1',
      segmentId: 'resp_drift_1#0:3',
      textStart: 17,
      textEnd: 17 + beat2Text.length,
    };

    stepVoiceSync(stBeat1, { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: job3, queue: [], recent_finished: [] }, 30.1, 0.05);
    expect(stBeat1.jobs.has('sv-drift-3')).toBe(false);

    // Beat 2 span [21, 33) shifted +4 from job 3 [17, 29): binds full beat 2 cleanly (start=0, len=clean.length)
    const stBeat2 = createVoiceSyncState({
      bubbleId: 's42:b2',
      generationId: 'resp_drift_1',
      outputIndex: 0,
      segmentPrefix: 'resp_drift_1#0:',
      scriptStart: 21,
      scriptEnd: 21 + beat2Text.length,
      text: beat2Text,
    }, 30);

    const rBeat2 = stepVoiceSync(stBeat2, { ok: true, clockStatus: 'ok', epoch: 1, playing: true, current: job3, queue: [], recent_finished: [] }, 30.4, 0.05);
    expect(stBeat2.matched).toBe(true);
    const bound = stBeat2.jobs.get('sv-drift-3') as { start: number; len: number; audioStartRatio: number; audioEndRatio: number };
    expect(bound.start).toBe(0);
    expect(bound.len).toBe(stBeat2.clean.length);
    expect(bound.audioStartRatio).toBe(0);
    expect(bound.audioEndRatio).toBe(1);
    expect(rBeat2.shown).toBeGreaterThan(0);
  });

  it('partial truncation (truncatedOffsets / truncatedAt) keeps voiced head synced with dwell floor and exits truncated tail immediately', () => {
    const headText = '这次一共检查了四项，核心结论先说：全部通过。下面展开第一项细节说明。';
    const tailText = '2. 第二项详细条目留给屏幕查看，不再由语音逐条念出。';
    const truncOffset = 22; // Voiced head covers [0..22), truncated tail starts at 22

    // Beat 0 straddles truncOffset [0..headText.length): stays synced (NOT skipped), closes once bound job finishes, and gets MIN_SKIPPED_DWELL_S floor.
    const stHead = createVoiceSyncState({
      bubbleId: 's50:b0',
      generationId: 'resp_part_1',
      outputIndex: 0,
      segmentPrefix: 'resp_part_1#0:',
      scriptStart: 0,
      scriptEnd: headText.length,
      text: headText,
    }, 40);

    const headJob = {
      id: 'sv-part-1',
      text: headText.slice(0, truncOffset),
      elapsed: 0.9,
      duration: 1.8,
      done: false,
      generation_done: true,
      generationId: 'resp_part_1',
      segmentId: 'resp_part_1#0:1',
      textStart: 0,
      textEnd: truncOffset,
    };

    const rPlay = stepVoiceSync(stHead, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: true,
      current: headJob,
      queue: [],
      recent_finished: [],
      skippedKeys: [],
      truncatedOffsets: { 'resp_part_1:0': truncOffset },
    }, 40.9, 0.1);
    expect(rPlay.handled).toBe(true);
    expect(stHead.matched).toBe(true);
    expect(rPlay.beatDone).toBe(false);

    const rDone = stepVoiceSync(stHead, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [{ id: 'sv-part-1', ok: true, generationId: 'resp_part_1', segmentId: 'resp_part_1#0:1' }],
      skippedKeys: [],
      truncatedOffsets: { 'resp_part_1:0': truncOffset },
    }, 41.2, 0.05);
    expect(rDone.beatDone).toBe(true);
    expect(rDone.shown).toBe(headText.length);
    expect(rDone.holdSeconds).toBeGreaterThan(VOICE_DONE_HOLD_S);
    expect(rDone.holdSeconds).toBeGreaterThanOrEqual(MIN_SKIPPED_DWELL_S - 0.35);

    // Beat 1 starts after truncOffset: exits immediately on frame 1 without stalling VOICED_NO_AUDIO_GRACE_S.
    const stTail = createVoiceSyncState({
      bubbleId: 's50:b1',
      generationId: 'resp_part_1',
      outputIndex: 0,
      segmentPrefix: 'resp_part_1#0:',
      scriptStart: headText.length + 2,
      scriptEnd: headText.length + 2 + tailText.length,
      text: tailText,
    }, 42.0);
    const rTail = stepVoiceSync(stTail, {
      ok: true,
      clockStatus: 'ok',
      epoch: 1,
      playing: false,
      current: null,
      queue: [],
      recent_finished: [],
      skippedKeys: [],
      truncatedOffsets: { 'resp_part_1:0': truncOffset },
    }, 42.01, 0.01);
    expect(rTail.handled).toBe(false);
    expect(rTail.syncMode).toBe('text-only');
    expect(rTail.reason).toBe('truncated-tail-no-audio');
  });
});
