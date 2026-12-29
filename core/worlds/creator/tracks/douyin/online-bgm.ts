/**
 * Online royalty-free instrumental BGM search & local cache for Creator Ops (Route C, Plan 1).
 *
 * Primary provider: Openverse Audio API (`https://api.openverse.org/v1/audio/`) — requires zero
 * API key, aggregates Creative Commons instrumental music from Jamendo/Freesound/Wikimedia, and
 * filters to `license_type=modification` so every track can be mixed into videos legally.
 * Optional provider: Jamendo API v3 (`COOPANION_JAMENDO_CLIENT_ID`) when configured.
 *
 * Downloaded tracks are validated by audio magic bytes and cached under
 * `<workspace>/creator-ops/assets/bgm/online/` alongside a `.meta.json` attribution sidecar.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { probeAudioDurationSec, type ResolvedBgmAsset } from './voiceover-engine.ts';

export const OPENVERSE_AUDIO_API = 'https://api.openverse.org/v1/audio/';
export const JAMENDO_TRACKS_API = 'https://api.jamendo.com/v3.0/tracks/';

const MIN_VALID_AUDIO_BYTES = 16_384;
const MAX_CACHED_ONLINE_TRACKS = 40;
const USER_AGENT = 'Coopanion/1.0 (+https://github.com/coopanion)';

export interface OnlineBgmTrackCandidate {
  id: string;
  provider: 'openverse' | 'jamendo';
  sourceProvider: string;
  title: string;
  creator: string;
  downloadUrl: string;
  landingUrl: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  filetype: 'mp3' | 'ogg' | 'wav' | 'm4a';
  durationSec: number | null;
  tags: string[];
  score: number;
}

export interface OnlineBgmFetchOptions {
  mood?: string;
  cacheDir: string;
  jamendoClientId?: string;
  excludeTrackIds?: readonly string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  ffprobePath?: string;
}

export interface OnlineBgmFetchResult {
  ok: true;
  asset: ResolvedBgmAsset;
  track: OnlineBgmTrackCandidate;
  cacheHit: boolean;
  queryUsed: string;
  metaPath: string;
}

const MOOD_ZH_TO_EN: ReadonlyArray<[RegExp, string[]]> = [
  [/宇宙|星空|太空|科幻|深海|探索|奇观/i, ['space', 'ambient', 'electronic']],
  [/都市|城市|现代|职场|科技|动漫|hiphop|hip-hop/i, ['urban', 'lofi', 'hiphop']],
  [/轻电子|电子节拍|节拍|律动|modern|electronic|beat/i, ['modern', 'chill', 'electronic']],
  [/爵士说唱|jazzhop|groove|时髦|摩登|俏皮|吐槽/i, ['stylish', 'jazzhop', 'groove']],
  [/钢琴|piano/i, ['piano', 'soft']],
  [/治愈|温柔|暖|温暖|舒缓|安静|轻柔/i, ['warm', 'calm', 'gentle']],
  [/深夜|晚安|夜晚|晚风|傍晚|黄昏|失眠/i, ['night', 'ambient', 'calm']],
  [/清晨|早晨|晨光|阳光|晴天|散步/i, ['morning', 'acoustic', 'warm']],
  [/吉他|木吉他|民谣|弹唱/i, ['acoustic', 'guitar']],
  [/雨|雨天|阴天|窗边|发呆/i, ['rain', 'ambient', 'cozy']],
  [/咖啡|书桌|学习|专注|工作|lofi|lo-fi/i, ['lofi', 'chill']],
  [/爵士|jazz/i, ['jazz', 'chill']],
  [/轻快|开心|元气|日常|vlog|轻松|惬意/i, ['chill', 'upbeat', 'acoustic']],
  [/旅行|海边|露营|自然|森林|风/i, ['ambient', 'acoustic', 'nature']],
  [/悬疑|神秘|反转|揭秘|推理|未知|微光/i, ['mysterious', 'piano', 'cinematic']],
  [/弦乐|史诗|宏大|交响|宿命/i, ['strings', 'cinematic', 'emotional']],
  [/历史|人文|工艺|匠心|演变|岁月|文明/i, ['acoustic', 'guitar', 'warm']],
  [/故事|叙事|科普|冷知识/i, ['cinematic', 'piano', 'soft']],
  [/电子|氛围|复古|胶片|电影/i, ['cinematic', 'ambient']],
];

/** Converts a Chinese/English mood phrase into a concise instrumental English search query. */
export function mapMoodToInstrumentalQuery(mood?: string): string {
  const raw = String(mood ?? '').trim();
  const keywords = new Set<string>();
  for (const [pattern, mapped] of MOOD_ZH_TO_EN) {
    if (pattern.test(raw)) {
      for (const word of mapped) keywords.add(word);
    }
  }
  // Keep any ASCII words already supplied by the caller (e.g. "lofi piano").
  for (const token of raw.toLowerCase().split(/[^a-z0-9-]+/)) {
    if (token.length >= 3 && !['bgm', 'music', 'song', 'mp3'].includes(token)) {
      keywords.add(token);
    }
  }
  if (!keywords.size) {
    keywords.add('urban');
    keywords.add('lofi');
    keywords.add('hiphop');
  }
  const ordered = [...keywords].slice(0, 3);
  if (!ordered.includes('instrumental')) ordered.push('instrumental');
  return ordered.join(' ');
}

function normalizeAudioExt(filetype: string, url: string): 'mp3' | 'ogg' | 'wav' | 'm4a' {
  const ft = filetype.toLowerCase();
  if (ft.includes('mp3')) return 'mp3';
  if (ft.includes('ogg') || ft.includes('oga')) return 'ogg';
  if (ft.includes('wav')) return 'wav';
  if (ft.includes('m4a') || ft.includes('aac')) return 'm4a';
  const lowerUrl = url.toLowerCase();
  if (lowerUrl.includes('.ogg')) return 'ogg';
  if (lowerUrl.includes('.wav')) return 'wav';
  if (lowerUrl.includes('.m4a')) return 'm4a';
  return 'mp3';
}

/** Verifies downloaded bytes match a real audio container header (MP3/ID3, OGG, WAV/RIFF, M4A/MP4, FLAC). */
export function looksLikeValidAudioBuffer(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  // ID3 tag or MP3 MPEG frame sync (0xFF 0xE0..0xFF)
  if (buf.toString('ascii', 0, 3) === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) return true;
  // OggS
  if (buf.toString('ascii', 0, 4) === 'OggS') return true;
  // RIFF....WAVE
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return true;
  // fLaC
  if (buf.toString('ascii', 0, 4) === 'fLaC') return true;
  // ISO BMFF / M4A (`....ftyp`)
  if (buf.toString('ascii', 4, 8) === 'ftyp') return true;
  return false;
}

function scoreCandidate(input: {
  title: string;
  tags: string[];
  license: string;
  filetype: string;
  durationSec: number | null;
}): number {
  const titleLower = input.title.toLowerCase();
  const tagSet = new Set(input.tags.map((t) => t.toLowerCase()));
  let score = 50;

  if (tagSet.has('instrumental') || /\binstrumental\b/.test(titleLower)) score += 40;
  if (/(?:vocal|singing|lyrics|speech|spoken|podcast|interview|voiceover)/i.test(`${titleLower} ${input.tags.join(' ')}`)) {
    score -= 70;
  }
  if (input.filetype === 'mp3') score += 18;
  else if (input.filetype === 'm4a' || input.filetype === 'ogg') score += 8;

  if (input.durationSec !== null) {
    if (input.durationSec < 12) score -= 80;
    else if (input.durationSec >= 25 && input.durationSec <= 240) score += 20;
    else if (input.durationSec > 240 && input.durationSec <= 420) score += 5;
  }

  const lic = input.license.toLowerCase();
  if (lic === 'cc0' || lic === 'pdm') score += 15;
  else if (lic === 'by' || lic === 'by-sa') score += 10;
  else if (lic.includes('nd')) score -= 40;

  return score;
}

export async function searchOpenverseBgm(
  query: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: true; tracks: OnlineBgmTrackCandidate[] } | { ok: false; error: string }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(4_000, Math.min(30_000, opts.timeoutMs ?? 12_000));
  const params = new URLSearchParams({
    q: query,
    category: 'music',
    license_type: 'modification',
    page_size: '12',
  });
  const url = `${OPENVERSE_AUDIO_API}?${params.toString()}`;
  try {
    const resp = await fetchFn(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      return { ok: false, error: `Openverse HTTP ${resp.status}` };
    }
    const body = (await resp.json()) as {
      results?: Array<{
        id?: string;
        title?: string;
        url?: string;
        foreign_landing_url?: string;
        creator?: string;
        license?: string;
        license_url?: string;
        attribution?: string;
        provider?: string;
        source?: string;
        filetype?: string;
        duration?: number | null;
        tags?: Array<{ name?: string } | string>;
        mature?: boolean;
      }>;
    };
    const tracks: OnlineBgmTrackCandidate[] = [];
    for (const item of body?.results ?? []) {
      if (item.mature === true) continue;
      const downloadUrl = typeof item.url === 'string' ? item.url.trim() : '';
      if (!/^https?:\/\//i.test(downloadUrl)) continue;
      const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Untitled BGM';
      const tags = (item.tags ?? [])
        .map((t) => (typeof t === 'string' ? t : (typeof t?.name === 'string' ? t.name : '')))
        .filter(Boolean);
      const filetype = normalizeAudioExt(String(item.filetype ?? ''), downloadUrl);
      const durationMs = typeof item.duration === 'number' && Number.isFinite(item.duration) ? item.duration : null;
      const durationSec = durationMs && durationMs > 0 ? Number((durationMs / 1000).toFixed(2)) : null;
      const license = String(item.license ?? 'cc').trim();
      const score = scoreCandidate({ title, tags, license, filetype, durationSec });
      if (score <= 0) continue;
      tracks.push({
        id: String(item.id || createHash('sha1').update(downloadUrl).digest('hex').slice(0, 12)),
        provider: 'openverse',
        sourceProvider: String(item.provider || item.source || 'openverse'),
        title,
        creator: String(item.creator ?? 'Unknown').trim(),
        downloadUrl,
        landingUrl: String(item.foreign_landing_url ?? downloadUrl).trim(),
        license,
        licenseUrl: String(item.license_url ?? '').trim(),
        attribution: String(item.attribution ?? `${title} (${license})`).trim(),
        filetype,
        durationSec,
        tags,
        score,
      });
    }
    tracks.sort((a, b) => b.score - a.score);
    return { ok: true, tracks };
  } catch (err) {
    return { ok: false, error: `Openverse search failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function searchJamendoBgm(
  query: string,
  clientId: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: true; tracks: OnlineBgmTrackCandidate[] } | { ok: false; error: string }> {
  const cleanId = clientId.trim();
  if (!cleanId) return { ok: false, error: 'jamendo client_id missing' };
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(4_000, Math.min(30_000, opts.timeoutMs ?? 12_000));
  const fuzzytags = query.split(/\s+/).filter((t) => t && t !== 'instrumental').slice(0, 3).join('+');
  const params = new URLSearchParams({
    client_id: cleanId,
    format: 'json',
    limit: '10',
    vocalinstrumental: 'instrumental',
    audioformat: 'mp32',
    order: 'popularity_month',
    ...(fuzzytags ? { fuzzytags } : { tags: 'ambient' }),
  });
  const url = `${JAMENDO_TRACKS_API}?${params.toString()}`;
  try {
    const resp = await fetchFn(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return { ok: false, error: `Jamendo HTTP ${resp.status}` };
    const body = (await resp.json()) as {
      results?: Array<{
        id?: string;
        name?: string;
        artist_name?: string;
        duration?: number;
        audio?: string;
        audiodownload?: string;
        audiodownload_allowed?: boolean;
        shareurl?: string;
        license_ccurl?: string;
      }>;
    };
    const tracks: OnlineBgmTrackCandidate[] = [];
    for (const item of body?.results ?? []) {
      const dl = (item.audiodownload_allowed !== false && item.audiodownload) || item.audio || '';
      if (!/^https?:\/\//i.test(dl)) continue;
      const title = String(item.name ?? 'Jamendo Instrumental').trim();
      const durationSec = typeof item.duration === 'number' && item.duration > 0 ? item.duration : null;
      const score = scoreCandidate({
        title,
        tags: ['instrumental', ...query.split(/\s+/)],
        license: 'cc-by',
        filetype: 'mp3',
        durationSec,
      });
      tracks.push({
        id: String(item.id || createHash('sha1').update(dl).digest('hex').slice(0, 12)),
        provider: 'jamendo',
        sourceProvider: 'jamendo',
        title,
        creator: String(item.artist_name ?? 'Jamendo Artist').trim(),
        downloadUrl: dl,
        landingUrl: String(item.shareurl ?? dl).trim(),
        license: 'cc',
        licenseUrl: String(item.license_ccurl ?? '').trim(),
        attribution: `"${title}" by ${String(item.artist_name ?? 'Jamendo Artist')} (Jamendo CC)`,
        filetype: 'mp3',
        durationSec,
        tags: ['instrumental'],
        score,
      });
    }
    tracks.sort((a, b) => b.score - a.score);
    return { ok: true, tracks };
  } catch (err) {
    return { ok: false, error: `Jamendo search failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function pruneOldOnlineCache(cacheDir: string): void {
  try {
    const audioFiles = readdirSync(cacheDir)
      .filter((f) => /\.(mp3|ogg|wav|m4a)$/i.test(f))
      .map((f) => {
        const full = join(cacheDir, f);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of audioFiles.slice(MAX_CACHED_ONLINE_TRACKS)) {
      try { unlinkSync(stale.full); } catch { /* ignore */ }
      try { unlinkSync(`${stale.full}.meta.json`); } catch { /* ignore */ }
    }
  } catch { /* non-fatal */ }
}

/**
 * Searches public royalty-free instrumental BGM libraries (Jamendo if configured, Openverse zero-key default),
 * downloads the highest-scoring valid track to `<cacheDir>`, and writes attribution metadata beside it.
 */
export async function fetchAndCacheOnlineBgm(
  opts: OnlineBgmFetchOptions,
): Promise<OnlineBgmFetchResult | { ok: false; error: string; queryUsed: string }> {
  const queryUsed = mapMoodToInstrumentalQuery(opts.mood);
  const cacheDir = resolve(opts.cacheDir);
  mkdirSync(cacheDir, { recursive: true });
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(5_000, Math.min(45_000, opts.timeoutMs ?? 20_000));
  const exclude = new Set((opts.excludeTrackIds ?? []).map((id) => id.trim()));

  let candidates: OnlineBgmTrackCandidate[] = [];
  const errors: string[] = [];

  const jamendoKey = (opts.jamendoClientId || process.env.COOPANION_JAMENDO_CLIENT_ID || '').trim();
  if (jamendoKey) {
    const jRes = await searchJamendoBgm(queryUsed, jamendoKey, { timeoutMs, fetchImpl: fetchFn });
    if (jRes.ok) candidates.push(...jRes.tracks);
    else errors.push(jRes.error);
  }

  if (!candidates.length) {
    const ovRes = await searchOpenverseBgm(queryUsed, { timeoutMs, fetchImpl: fetchFn });
    if (ovRes.ok) candidates.push(...ovRes.tracks);
    else errors.push(ovRes.error);
  }

  // Broaden to modern anime lofi / chill electronic instrumental if specific mood returned zero tracks.
  if (!candidates.length && queryUsed !== 'urban lofi hiphop instrumental') {
    const broad = await searchOpenverseBgm('urban lofi hiphop instrumental', { timeoutMs, fetchImpl: fetchFn });
    if (broad.ok) candidates.push(...broad.tracks);
    else errors.push(broad.error);
  }
  if (!candidates.length && queryUsed !== 'modern chill electronic beat instrumental') {
    const broad2 = await searchOpenverseBgm('modern chill electronic beat instrumental', { timeoutMs, fetchImpl: fetchFn });
    if (broad2.ok) candidates.push(...broad2.tracks);
    else errors.push(broad2.error);
  }

  const filtered = candidates.filter((c) => !exclude.has(c.id));
  const ordered = filtered.length ? filtered : candidates;
  if (!ordered.length) {
    return {
      ok: false,
      error: errors.join('; ') || `no online instrumental BGM found for query "${queryUsed}"`,
      queryUsed,
    };
  }

  // Try top 3 candidates in case one upstream CDN URL fails or returns invalid bytes.
  for (const track of ordered.slice(0, 3)) {
    const slug = track.title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'bgm';
    const shortId = createHash('sha1').update(`${track.provider}:${track.id}`).digest('hex').slice(0, 10);
    const filename = `${track.provider}_${slug}_${shortId}.${track.filetype}`;
    const destPath = join(cacheDir, filename);
    const metaPath = `${destPath}.meta.json`;

    if (existsSync(destPath)) {
      try {
        if (statSync(destPath).size >= MIN_VALID_AUDIO_BYTES) {
          const durationSec = track.durationSec ?? await probeAudioDurationSec(destPath, opts.ffprobePath);
          return {
            ok: true,
            asset: { path: destPath, name: basename(destPath), source: 'online_library', durationSec },
            track,
            cacheHit: true,
            queryUsed,
            metaPath,
          };
        }
      } catch { /* re-download */ }
    }

    const tmpPath = `${destPath}.tmp-${Date.now()}`;
    try {
      const dlResp = await fetchFn(track.downloadUrl, {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!dlResp.ok) {
        errors.push(`${track.title}: download HTTP ${dlResp.status}`);
        continue;
      }
      const buf = Buffer.from(await dlResp.arrayBuffer());
      if (buf.length < MIN_VALID_AUDIO_BYTES || !looksLikeValidAudioBuffer(buf)) {
        errors.push(`${track.title}: invalid or too-small audio payload (${buf.length} bytes)`);
        continue;
      }
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, destPath);
      writeFileSync(
        metaPath,
        `${JSON.stringify({ ...track, moodQuery: opts.mood ?? '', queryUsed, downloadedAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8',
      );
      pruneOldOnlineCache(cacheDir);
      const durationSec = track.durationSec ?? await probeAudioDurationSec(destPath, opts.ffprobePath);
      return {
        ok: true,
        asset: { path: destPath, name: basename(destPath), source: 'online_library', durationSec },
        track,
        cacheHit: false,
        queryUsed,
        metaPath,
      };
    } catch (err) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
      errors.push(`${track.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: false,
    error: errors.join('; ') || 'online BGM download failed for all candidates',
    queryUsed,
  };
}
