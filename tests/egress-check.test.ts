import { describe, expect, it } from 'vitest';
import { probeHttpReachable } from '../core/worlds/creator/egress-check.ts';

describe('egress-check UND_ERR_HEADERS_OVERFLOW fallback', () => {
  it('falls back to large-header probe when undici fetch throws UND_ERR_HEADERS_OVERFLOW', async () => {
    const overflowErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Headers Overflow Error'), { code: 'UND_ERR_HEADERS_OVERFLOW' }),
    });
    const fakeFetch = (async () => {
      throw overflowErr;
    }) as unknown as typeof fetch;

    let fallbackCalled = false;
    const result = await probeHttpReachable(
      fakeFetch,
      'https://gemini.google.com/',
      7_000,
      async (url, ms) => {
        fallbackCalled = true;
        expect(url).toBe('https://gemini.google.com/');
        expect(ms).toBe(7_000);
        return { ok: true, status: 200, detail: 'HTTP 200' };
      },
    );

    expect(fallbackCalled).toBe(true);
    expect(result).toEqual({ ok: true, status: 200, detail: 'HTTP 200' });
  });

  it('surfaces non-overflow fetch cause codes directly without invoking fallback', async () => {
    const resetErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
    });
    const fakeFetch = (async () => {
      throw resetErr;
    }) as unknown as typeof fetch;

    let fallbackCalled = false;
    const result = await probeHttpReachable(
      fakeFetch,
      'https://gemini.google.com/',
      7_000,
      async () => {
        fallbackCalled = true;
        return { ok: true, status: 200, detail: 'HTTP 200' };
      },
    );

    expect(fallbackCalled).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('ECONNRESET');
  });
});
