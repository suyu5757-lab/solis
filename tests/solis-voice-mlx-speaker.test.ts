/**
 * Solis E12 MLX (Qwen3-TTS 9882) Speaker unit tests using an in-process mock HTTP transport.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MLX_TTS_URL,
  Speaker,
  speedOf,
  type SpeechTraceV1,
} from '../packages/solis-voice/src/speaker.ts';
import { DEFAULT_VOICE, normalizeVoiceId } from '../packages/solis-voice/src/voices.ts';
import { styleOf } from '../packages/solis-voice/src/voice.ts';
import { STREAMVOICE_DEFAULTS } from '../packages/solis-voice/src/config.ts';

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubWorkerFetch(
  handler: (req: RecordedRequest, init?: RequestInit) => Response | Promise<Response>,
): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const body = typeof init?.body === 'string' && init.body.trim()
      ? JSON.parse(init.body) as Record<string, unknown>
      : {};
    const rec: RecordedRequest = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: parsed.pathname,
      body,
    };
    requests.push(rec);
    return handler(rec, init);
  });
  return requests;
}

async function until(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  const key = Symbol.for('coopanion.voiceSync.v1');
  delete (globalThis as Record<symbol, unknown>)[key];
});

describe('Solis E12 MLX Speaker (9882 protocol)', () => {
  it('sends POST /speak with normalized voice, speed, and trace metadata', async () => {
    const requests = stubWorkerFetch((req) => {
      if (req.path === '/speak' && req.method === 'POST') {
        return jsonResponse({
          ok: true,
          id: req.body.id,
          epoch: 0,
          audio_seconds: 1.42,
          first_chunk_s: 0.28,
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const speaker = new Speaker(() => {}, { url: DEFAULT_MLX_TTS_URL });
    const trace: SpeechTraceV1 = { generationId: 'gen-1', segmentId: 'gen-1#0:1', textStart: 0, textEnd: 6 };
    expect(speaker.say('你好，我是曦。', { voice: 'n1t2', rate: '+8%' }, trace)).toBe(true);
    await until(() => trace.playbackStatus === 'finished');

    const speakReq = requests.find((r) => r.path === '/speak');
    expect(speakReq).toBeDefined();
    expect(speakReq!.body).toMatchObject({
      text: '你好，我是曦。',
      voice: 'n1t2',
      speed: 1.08,
      wait: true,
      generationId: 'gen-1',
      segmentId: 'gen-1#0:1',
    });
    expect(speakReq!.body).not.toHaveProperty('instruct');
    expect(trace.audioSeconds).toBe(1.42);
    expect(trace.firstChunkMs).toBe(280);
    expect(speaker.snapshot()).toMatchObject({
      backend: 'mlx-qwen3',
      endpoint: DEFAULT_MLX_TTS_URL,
      healthy: true,
      spoken: 1,
      failed: 0,
    });
    await speaker.stop();
  });

  it('includes instruct and emotionIntensity in POST /speak when provided in style', async () => {
    const requests = stubWorkerFetch((req) => {
      if (req.path === '/speak' && req.method === 'POST') {
        return jsonResponse({
          ok: true,
          id: req.body.id,
          epoch: 0,
          audio_seconds: 1.15,
          first_chunk_s: 0.31,
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const speaker = new Speaker(() => {}, { url: DEFAULT_MLX_TTS_URL });
    const trace: SpeechTraceV1 = { generationId: 'gen-emo', segmentId: 'gen-emo#0:1' };
    speaker.say(
      '别这么看着我啦。',
      {
        voice: 'n1t2',
        rate: '+4%',
        emotion: '害羞',
        instruct: '声音放轻带点不好意思和微颤',
        strongEmotion: true,
      },
      trace,
    );
    await until(() => trace.playbackStatus === 'finished');

    const speakReq = requests.find((r) => r.path === '/speak');
    expect(speakReq).toBeDefined();
    expect(speakReq!.body).toMatchObject({
      text: '别这么看着我啦。',
      speed: 1.04,
      instruct: '声音放轻带点不好意思和微颤',
      emotionIntensity: 'expressive',
    });
    await speaker.stop();
  });

  it('hush() increments epoch, sends POST /cancel barrier, and drops stale queued chunks', async () => {
    let releaseFirst: (() => void) | null = null;
    const playedTexts: string[] = [];
    const requests = stubWorkerFetch((req, init) => {
      if (req.path === '/speak' && req.method === 'POST') {
        if (req.body.text === '第一句会被打断。') {
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            init?.signal?.addEventListener('abort', onAbort, { once: true });
            releaseFirst = () => {
              resolve(jsonResponse({ ok: false, id: req.body.id, cancelled: true, cancelSource: 'test-hush' }));
            };
          });
        }
        playedTexts.push(String(req.body.text));
        return jsonResponse({ ok: true, id: req.body.id, audio_seconds: 0.9, first_chunk_s: 0.15 });
      }
      if (req.path === '/cancel' && req.method === 'POST') {
        releaseFirst?.();
        return jsonResponse({ ok: true, dropped: 1, epoch: 1 });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const speaker = new Speaker(() => {}, { url: DEFAULT_MLX_TTS_URL });
    const t1: SpeechTraceV1 = {};
    const t2: SpeechTraceV1 = {};
    const t3: SpeechTraceV1 = {};
    speaker.say('第一句会被打断。', { voice: 'n1t2', rate: '+8%' }, t1);
    speaker.say('第二句排队应被丢弃。', { voice: 'n1t2', rate: '+8%' }, t2);
    await until(() => requests.some((r) => r.path === '/speak' && r.body.text === '第一句会被打断。'));

    speaker.hush('user-barge-in');
    await until(() => requests.some((r) => r.path === '/cancel'));
    expect(t2.playbackStatus).toBe('cancelled');
    expect(t2.cancelSource).toBe('user-barge-in');

    speaker.say('新的回复。', { voice: 'n1t2', rate: '+8%' }, t3);
    await until(() => t3.playbackStatus === 'finished');

    const cancelReq = requests.find((r) => r.path === '/cancel');
    expect(cancelReq?.body.source).toBe('user-barge-in');
    expect(playedTexts).toEqual(['新的回复。']);
    await speaker.stop();
  });

  it('GET /clock syncs playback clock to voiceSync.v1 bridge', async () => {
    const key = Symbol.for('coopanion.voiceSync.v1');
    const bridge: Record<string, unknown> = { activeGenerationId: 'gen-clock', recentJobs: [] };
    (globalThis as Record<symbol, unknown>)[key] = bridge;

    stubWorkerFetch((req) => {
      if (req.path === '/clock' && req.method === 'GET') {
        return jsonResponse({
          ok: true,
          epoch: 2,
          playing: true,
          current: { id: 'sv-1', text: '正在播报', elapsed: 0.64, duration: 1.5, done: false, generationId: 'gen-clock' },
          queue: [],
          cps: 4.8,
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const speaker = new Speaker(() => {}, { url: DEFAULT_MLX_TTS_URL });
    const clock = await speaker.fetchClock();
    expect(clock?.playing).toBe(true);
    expect(clock?.current?.elapsed).toBe(0.64);
    expect((bridge.workerClock as { current?: { id?: string } })?.current?.id).toBe('sv-1');
    await speaker.stop();
  });

  it('GET /health reports online/offline and enters cooldown on disconnect without blocking', async () => {
    let online = true;
    stubWorkerFetch((req) => {
      if (req.path === '/health') {
        if (online) return jsonResponse({ ok: true, speaker: 'n1t2', loaded: true });
        return jsonResponse({ ok: false, last_error: 'model unloading' }, 503);
      }
      return jsonResponse({ ok: false, error: 'offline' }, 503);
    });

    const speaker = new Speaker(() => {}, { url: DEFAULT_MLX_TTS_URL, cooldownMs: 5_000 });
    const h1 = await speaker.checkHealth();
    expect(h1.healthy).toBe(true);
    expect(speaker.snapshot().healthy).toBe(true);

    online = false;
    const h2 = await speaker.checkHealth();
    expect(h2.healthy).toBe(false);
    expect(h2.error).toContain('503');
    expect(speaker.snapshot().healthy).toBe(false);

    const trace: SpeechTraceV1 = {};
    expect(speaker.say('断线期间文字照常显示。', { voice: 'n1t2', rate: '+8%' }, trace)).toBe(false);
    expect(trace.playbackStatus).toBe('cancelled');
    expect(trace.fallbackReason).toBe('service-cooldown');
    expect(speaker.snapshot().omitted).toBe(1);
    await speaker.stop();
  });

  it('maps legacy deprecated voice config to n1t2 automatically', () => {
    const legacyVoice = ['xi', 'gptsovits'].join('-');
    expect(DEFAULT_VOICE).toBe('n1t2');
    expect(normalizeVoiceId(legacyVoice)).toBe('n1t2');
    expect(normalizeVoiceId('')).toBe('n1t2');
    expect(normalizeVoiceId('zh-CN-XiaoxiaoNeural')).toBe('n1t2');
    expect(normalizeVoiceId('unknown-voice')).toBe('n1t2');

    const style = styleOf({ ...STREAMVOICE_DEFAULTS, voice: legacyVoice });
    expect(style.voice).toBe('n1t2');
    expect(style.rate).toBe('+8%');
    expect(speedOf(style.rate)).toBe(1.08);
  });

  it('treats standby health (ok=true, loaded=false) as healthy and triggers best-effort /warmup', async () => {
    const requests = stubWorkerFetch((req) => {
      if (req.path === '/health') {
        return jsonResponse({ ok: true, loaded: false, standby: true, rss_mb: 110.0 });
      }
      if (req.path === '/warmup') {
        return jsonResponse({ ok: true, loaded: false, warming: true, standby: true });
      }
      return jsonResponse({ ok: true });
    });

    const speaker = new Speaker(() => {}, { url: DEFAULT_MLX_TTS_URL, cooldownMs: 5_000 });
    const health = await speaker.checkHealth();
    expect(health.healthy).toBe(true);
    expect(health.error).toBeNull();
    expect(health.data?.standby).toBe(true);
    expect(health.data?.loaded).toBe(false);

    speaker.warmup('response.created');
    await until(() => requests.some((r) => r.path === '/warmup'));
    const warmupReq = requests.find((r) => r.path === '/warmup')!;
    expect(warmupReq.method).toBe('POST');
    expect(warmupReq.body).toEqual({ source: 'response.created' });
  });
});
