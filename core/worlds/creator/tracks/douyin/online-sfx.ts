/**
 * Multi-transition theater SFX catalog & zero-key Openverse (`category=sound_effect`)
 * fetcher/cache for Creator Ops "Xi's Multi-Role Theater" story videos (v1.3).
 *
 * Resolution order:
 * 1. Local user-placed SFX under `<workspace>/creator-ops/assets/sfx/<stem>.{wav,mp3,m4a,ogg}`
 * 2. Cached online SFX under `<workspace>/creator-ops/assets/sfx/online/<stem>.{mp3,wav,ogg,m4a}` (0 network)
 * 3. Live Openverse `category=sound_effect&license_type=modification` query -> magic-byte validation
 *    -> permanent cache to `assets/sfx/online/` + `.meta.json` attribution sidecar.
 * 4. On offline / timeout / failure, returns `{ ok: false }` gracefully so `narrated-video.ts`
 *    falls back to soft `-22 dB` synthesized SFX without blocking rendering.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { looksLikeValidAudioBuffer, OPENVERSE_AUDIO_API } from './online-bgm.ts';

const USER_AGENT = 'Coopanion/1.0 (+https://github.com/coopanion)';
const MIN_SFX_BYTES = 1024;
const MAX_SFX_BYTES = 3 * 1024 * 1024;
const SFX_AUDIO_EXTS = ['.wav', '.mp3', '.m4a', '.ogg'] as const;

export interface StorySfxCatalogEntry {
  id: string;
  labelZh: string;
  sceneHint: string;
  query: string;
}

export const STORY_SFX_CATALOG = {
  // 翻页 / 叙事推进
  page_turn: {
    id: 'page_turn',
    labelZh: '翻精装绘本纸页',
    sceneHint: '故事翻篇、切入下一幕或展示手账/绘本细节',
    query: 'book page turn paper foley',
  },
  soft_whoosh: {
    id: 'soft_whoosh',
    labelZh: '轻风切镜转场',
    sceneHint: '镜头丝滑推进、场景快速穿梭',
    query: 'soft whoosh transition air',
  },
  clock_tick: {
    id: 'clock_tick',
    labelZh: '时光流逝/年代跳转',
    sceneHint: '穿越回古代、跨越数十年或等待转折',
    query: 'clock tick mechanical soft',
  },
  // 换装 / Cosplay / 俏皮反差
  magic_poof: {
    id: 'magic_poof',
    labelZh: '啪一下换装变身',
    sceneHint: '一人分饰多角 Cosplay 瞬间换装（如狼切羊）',
    query: 'magic poof sparkle transition',
  },
  pop_bubble: {
    id: 'pop_bubble',
    labelZh: '俏皮弹出/小贴士',
    sceneHint: '突然冒出小道具、可爱表情或冷知识要点',
    query: 'bubble pop cute ui',
  },
  comic_boing: {
    id: 'comic_boing',
    labelZh: '轻吐槽彩蛋',
    sceneHint: '反差萌、意外窘迫或俏皮反转彩蛋',
    query: 'cartoon pop boing cute',
  },
  // 悬念 / 反转 / 揭晓
  suspense_riser: {
    id: 'suspense_riser',
    labelZh: '反转前悬念推进',
    sceneHint: '突发意外、暴雪封路或真相呼之欲出前',
    query: 'cinematic riser suspense short',
  },
  dramatic_reveal: {
    id: 'dramatic_reveal',
    labelZh: '核心真相揭晓',
    sceneHint: '高潮揭底、奇迹瞬间或神反转亮相',
    query: 'cinematic reveal hit soft',
  },
  camera_shutter: {
    id: 'camera_shutter',
    labelZh: '快门定格/切换现场',
    sceneHint: '切入现场目击、定格关键证据或历史瞬间',
    query: 'camera shutter click foley',
  },
  // 灵光 / 讲师提醒 / 余味收束
  gentle_chime: {
    id: 'gentle_chime',
    labelZh: '风铃/钢片琴灵光一闪',
    sceneHint: '灵光乍现、温柔收尾或余味定格',
    query: 'celesta chime bell gentle',
  },
  sparkle: {
    id: 'sparkle',
    labelZh: '星光亮相/奇观瞬间',
    sceneHint: '奇观展开、发光道具点亮或梦幻登场',
    query: 'magical sparkle chime twinkle',
  },
  wooden_knock: {
    id: 'wooden_knock',
    labelZh: '小讲师敲黑板/轻叩提醒',
    sceneHint: '曦化身小讲师敲黑板划重点、开场立题',
    query: 'wooden knock tap soft',
  },
  // v5.0 现代都市 / 职场 / 科技环境与拟音
  rain_ambient: {
    id: 'rain_ambient',
    labelZh: '窗外微雨环境音',
    sceneHint: '雨夜办公室、车窗或城市独白氛围铺底',
    query: 'soft rain window ambient',
  },
  keycard_beep: {
    id: 'keycard_beep',
    labelZh: '门禁刷卡滴声',
    sceneHint: '办公楼门禁、实验室入口或打卡切场',
    query: 'electronic keycard beep access',
  },
  mechanical_keyboard: {
    id: 'mechanical_keyboard',
    labelZh: '机械键盘敲击声',
    sceneHint: '深夜加班、写代码、编辑文案或查资料',
    query: 'mechanical keyboard typing short',
  },
  ac_hum: {
    id: 'ac_hum',
    labelZh: '空调/机房低鸣环境音',
    sceneHint: '深夜空荡办公室、冷色调科技空间氛围',
    query: 'office air conditioner hum ambient',
  },
  message_ping: {
    id: 'message_ping',
    labelZh: '手机消息提示音',
    sceneHint: '突然收到消息、工作群通知或剧情转折提示',
    query: 'smartphone message notification ping',
  },
} as const satisfies Record<string, StorySfxCatalogEntry>;

export type StorySfxCatalogId = keyof typeof STORY_SFX_CATALOG;

export interface AvailableSfxOption {
  id: string;
  labelZh: string;
  sceneHint: string;
  cachedLocally: boolean;
}

export interface OnlineSfxCandidate {
  id: string;
  title: string;
  creator: string;
  downloadUrl: string;
  landingUrl: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  provider: string;
  filetype: 'wav' | 'mp3' | 'ogg' | 'm4a';
  durationSec: number | null;
  tags: string[];
  score: number;
}

export interface OnlineSfxFetchOptions {
  cue: string;
  sfxDir: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  ffprobePath?: string;
}

export interface OnlineSfxFetchResult {
  ok: true;
  cue: string;
  source: 'local' | 'online_cache' | 'online_fetched';
  cacheHit: boolean;
  filePath: string;
  queryUsed: string;
  metaPath?: string;
  track?: OnlineSfxCandidate;
}

const CUSTOM_ZH_SFX_MAP: ReadonlyArray<[RegExp, string]> = [
  [/翻页|书页|纸张/i, 'book page turn paper foley'],
  [/变身|换装|魔法|烟雾/i, 'magic poof sparkle transition'],
  [/气泡|泡泡|弹出|啵/i, 'bubble pop cute ui'],
  [/弹跳|弹簧|搞笑|吐槽/i, 'cartoon pop boing cute'],
  [/悬念|紧张|推进/i, 'cinematic riser suspense short'],
  [/揭晓|反转|震撼|亮相/i, 'cinematic reveal hit soft'],
  [/快门|拍照|定格/i, 'camera shutter click foley'],
  [/钟|表|滴答|时光|穿越/i, 'clock tick mechanical soft'],
  [/风铃|叮|清脆|铃铛/i, 'celesta chime bell gentle'],
  [/星光|闪烁|发光|奇观/i, 'magical sparkle chime twinkle'],
  [/敲|黑板|木头|叩/i, 'wooden knock tap soft'],
  [/风|呼|转场|滑过/i, 'soft whoosh transition air'],
  [/鼓|咚|敲鼓/i, 'soft drum hit foley'],
  [/水滴|落水|水花/i, 'water drop plop foley'],
  [/雨声|微雨|窗外雨|下雨/i, 'soft rain window ambient'],
  [/门禁|刷卡|滴一声|打卡/i, 'electronic keycard beep access'],
  [/键盘|打字|敲字/i, 'mechanical keyboard typing short'],
  [/空调|低鸣|机房|嗡嗡/i, 'office air conditioner hum ambient'],
  [/消息|提示音|通知|微信|叮咚/i, 'smartphone message notification ping'],
];

/**
 * Sanitizes a raw `sfxCue` string from storyboard JSON.
 * Allows `'none'`, all 12 catalog IDs, safe ASCII identifiers (`^[a-z0-9_-]{1,32}$`),
 * or short natural Chinese/English mood phrases (up to 32 chars).
 */
export function sanitizeSfxCueValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, 32);
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'off' || lower === 'null') return 'none';
  if (lower in STORY_SFX_CATALOG) return lower;
  // Clean unsafe filesystem/control characters while preserving letters, digits, CJK, _, -
  const cleaned = trimmed.replace(/[^\p{L}\p{N}_\-\s]+/gu, '').trim().slice(0, 32);
  if (!cleaned) return undefined;
  if (/^[a-zA-Z0-9_\-\s]+$/.test(cleaned)) {
    const slug = cleaned.toLowerCase().replace(/\s+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
    return slug || undefined;
  }
  return cleaned;
}

/** Converts any cue (ASCII or CJK) into a deterministic filesystem-safe stem. */
export function sfxCueToSafeStem(rawCue: string): string {
  const trimmed = rawCue.trim().toLowerCase();
  if (!trimmed) return '';
  if (/^[a-z0-9_-]+$/.test(trimmed)) return trimmed.slice(0, 32);
  const asciiPart = trimmed.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (asciiPart.length >= 3) return asciiPart.slice(0, 32);
  const hash = createHash('sha1').update(trimmed).digest('hex').slice(0, 10);
  return `sfx_${hash}`;
}

/** Maps a built-in catalog ID or custom cue phrase into an English Openverse sound_effect query. */
export function mapSfxCueToOpenverseQuery(cue: string): string {
  const trimmed = String(cue ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (lower in STORY_SFX_CATALOG) {
    return STORY_SFX_CATALOG[lower as StorySfxCatalogId].query;
  }
  for (const [re, mapped] of CUSTOM_ZH_SFX_MAP) {
    if (re.test(trimmed)) return mapped;
  }
  const asciiWords = lower
    .replace(/[_-]+/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && w !== 'sfx' && w !== 'none')
    .slice(0, 4);
  if (asciiWords.length > 0) {
    return `${asciiWords.join(' ')} foley`;
  }
  return 'soft transition foley';
}

/**
 * Resolves an existing local or online-cached SFX audio file for `rawCue`:
 * 1. Exact or keyword match inside `<sfxDir>/` (user-placed local files take top priority)
 * 2. Exact match inside `<sfxDir>/online/` (previously fetched Openverse cache)
 */
export function resolveLocalSfxAsset(
  sfxDir: string | undefined,
  rawCue: string,
): { filePath: string; source: 'local' | 'online_cache' } | null {
  if (!sfxDir) return null;
  const stem = sfxCueToSafeStem(rawCue);
  if (!stem) return null;

  // Priority 1: exact match in <sfxDir>/
  for (const ext of SFX_AUDIO_EXTS) {
    const candidate = join(sfxDir, `${stem}${ext}`);
    if (existsSync(candidate)) return { filePath: candidate, source: 'local' };
  }
  // Priority 1b: fuzzy stem match in <sfxDir>/ (e.g. "whoosh_01.wav" matches "soft_whoosh")
  if (existsSync(sfxDir)) {
    try {
      const tokens = stem.split(/[_-]+/).filter((t) => t.length >= 3);
      if (tokens.length > 0) {
        const files = readdirSync(sfxDir).filter((f) => /\.(wav|mp3|m4a|ogg)$/i.test(f)).sort();
        const fuzzy = files.find((f) => {
          const base = f.toLowerCase();
          return tokens.every((t) => base.includes(t)) || base.includes(stem);
        });
        if (fuzzy) return { filePath: join(sfxDir, fuzzy), source: 'local' };
      }
    } catch { /* ignore unreadable dir */ }
  }

  // Priority 2: exact match in <sfxDir>/online/
  const onlineDir = join(sfxDir, 'online');
  for (const ext of ['.mp3', '.wav', '.ogg', '.m4a'] as const) {
    const candidate = join(onlineDir, `${stem}${ext}`);
    if (existsSync(candidate)) return { filePath: candidate, source: 'online_cache' };
  }
  return null;
}

/**
 * Lists all 12 built-in theater SFX cues merged with any custom local audio files found in
 * `<sfxDir>/` (or `<sfxDir>/online/`) so Xi can pick freely during storyboard planning.
 */
export function listAvailableSfxOptions(sfxDir: string): AvailableSfxOption[] {
  const options: AvailableSfxOption[] = [];
  const seenIds = new Set<string>();

  for (const entry of Object.values(STORY_SFX_CATALOG)) {
    seenIds.add(entry.id);
    const hit = resolveLocalSfxAsset(sfxDir, entry.id);
    options.push({
      id: entry.id,
      labelZh: entry.labelZh,
      sceneHint: entry.sceneHint,
      cachedLocally: Boolean(hit),
    });
  }

  const scanExtraDir = (dir: string, labelPrefix: string) => {
    if (!existsSync(dir)) return;
    try {
      const entries = readdirSync(dir)
        .filter((f) => /\.(wav|mp3|m4a|ogg)$/i.test(f))
        .sort();
      for (const file of entries) {
        const stem = file.slice(0, -extname(file).length).trim().toLowerCase();
        if (!stem || seenIds.has(stem)) continue;
        seenIds.add(stem);
        options.push({
          id: stem,
          labelZh: `${labelPrefix}：${stem}`,
          sceneHint: '本地自定义/已缓存真实拟音，可直接选用',
          cachedLocally: true,
        });
      }
    } catch { /* ignore */ }
  };

  scanExtraDir(sfxDir, '本地音效');
  scanExtraDir(join(sfxDir, 'online'), '已缓存拟音');
  return options;
}

function normalizeSfxExt(filetype: string, url: string): 'wav' | 'mp3' | 'ogg' | 'm4a' {
  const ft = filetype.toLowerCase();
  if (ft.includes('wav')) return 'wav';
  if (ft.includes('mp3')) return 'mp3';
  if (ft.includes('ogg') || ft.includes('oga')) return 'ogg';
  if (ft.includes('m4a') || ft.includes('aac')) return 'm4a';
  const lowerUrl = url.toLowerCase();
  if (lowerUrl.includes('.wav')) return 'wav';
  if (lowerUrl.includes('.ogg')) return 'ogg';
  if (lowerUrl.includes('.m4a')) return 'm4a';
  return 'mp3';
}

function isAmbientSfxCue(cue: string): boolean {
  return /^(?:rain_ambient|ac_hum)$/i.test(cue.trim()) || /(?:ambient|ambience|rain|hum|环境音|微雨|空调|低鸣)/i.test(cue);
}

function scoreSfxCandidate(input: {
  title: string;
  tags: string[];
  license: string;
  filetype: string;
  durationSec: number | null;
  allowAmbient?: boolean;
}): number {
  const combined = `${input.title} ${input.tags.join(' ')}`.toLowerCase();
  let score = 50;

  // Exclude / heavily penalize speech, vocals, long music (allow ambience/ambient when cue is ambient)
  const forbiddenRe = input.allowAmbient
    ? /(?:speech|vocal|spoken|voice|narration|podcast|interview|singing|lyrics|music|song|10\s*min|hour)/i
    : /(?:speech|vocal|spoken|voice|narration|podcast|interview|singing|lyrics|music|song|loop|ambience|ambient|10\s*min|hour)/i;
  if (forbiddenRe.test(combined)) {
    score -= 80;
  }

  // Prefer crisp short foley duration (or 1.0s - 12.0s for ambient bed cues)
  if (input.durationSec !== null) {
    if (input.allowAmbient) {
      if (input.durationSec >= 1.0 && input.durationSec <= 12.0) score += 30;
      else if (input.durationSec > 12.0 && input.durationSec <= 25.0) score += 10;
      else if (input.durationSec > 30.0) score -= 70;
      else if (input.durationSec < 0.3) score -= 35;
    } else {
      if (input.durationSec >= 0.15 && input.durationSec <= 2.5) score += 35;
      else if (input.durationSec > 2.5 && input.durationSec <= 4.0) score += 15;
      else if (input.durationSec > 6.0) score -= 90;
      else if (input.durationSec < 0.08) score -= 40;
    }
  }

  if (input.filetype === 'wav' || input.filetype === 'mp3') score += 15;
  else if (input.filetype === 'ogg' || input.filetype === 'm4a') score += 6;

  const lic = input.license.toLowerCase();
  if (lic === 'cc0' || lic === 'pdm') score += 18;
  else if (lic === 'by' || lic === 'by-sa') score += 10;
  else if (lic.includes('nd')) score -= 45;

  return score;
}

/**
 * Resolves a real SFX file for `cue`: checks local `<sfxDir>/` and `<sfxDir>/online/` first (0 network),
 * then queries Openverse (`category=sound_effect&license_type=modification`), validates audio magic bytes,
 * and caches permanently to `<sfxDir>/online/<stem>.<ext>` + `.meta.json`.
 * Never throws; returns `{ ok: false, error, queryUsed }` on timeout/offline/failure.
 */
export async function fetchAndCacheOnlineSfx(
  opts: OnlineSfxFetchOptions,
): Promise<OnlineSfxFetchResult | { ok: false; error: string; queryUsed: string }> {
  const cue = String(opts.cue ?? '').trim();
  const queryUsed = mapSfxCueToOpenverseQuery(cue);
  if (!cue || cue.toLowerCase() === 'none') {
    return { ok: false, error: 'inactive or empty sfx cue', queryUsed };
  }

  const sfxDir = resolve(opts.sfxDir);
  const existing = resolveLocalSfxAsset(sfxDir, cue);
  if (existing) {
    return {
      ok: true,
      cue,
      source: existing.source,
      cacheHit: true,
      filePath: existing.filePath,
      queryUsed,
    };
  }

  const onlineDir = join(sfxDir, 'online');
  mkdirSync(onlineDir, { recursive: true });
  const stem = sfxCueToSafeStem(cue);
  const fetchFn = opts.fetchImpl ?? fetch;
  const totalTimeoutMs = Math.max(1_000, Math.min(8_000, opts.timeoutMs ?? 8_000));
  const deadline = Date.now() + totalTimeoutMs;
  const remainingMs = () => Math.max(500, deadline - Date.now());

  const params = new URLSearchParams({
    q: queryUsed,
    category: 'sound_effect',
    license_type: 'modification',
    page_size: '12',
  });
  const searchUrl = `${OPENVERSE_AUDIO_API}?${params.toString()}`;

  let candidates: OnlineSfxCandidate[] = [];
  try {
    const resp = await fetchFn(searchUrl, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(remainingMs()),
    });
    if (!resp.ok) {
      return { ok: false, error: `Openverse SFX HTTP ${resp.status}`, queryUsed };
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

    for (const item of body?.results ?? []) {
      if (item.mature === true) continue;
      const downloadUrl = typeof item.url === 'string' ? item.url.trim() : '';
      if (!/^https?:\/\//i.test(downloadUrl)) continue;
      const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `SFX ${cue}`;
      const tags = (item.tags ?? [])
        .map((t) => (typeof t === 'string' ? t : (typeof t?.name === 'string' ? t.name : '')))
        .filter(Boolean);
      const filetype = normalizeSfxExt(String(item.filetype ?? ''), downloadUrl);
      const durationMs = typeof item.duration === 'number' && Number.isFinite(item.duration) ? item.duration : null;
      const durationSec = durationMs && durationMs > 0 ? Number((durationMs / 1000).toFixed(3)) : null;
      const license = String(item.license ?? 'cc0').trim();
      const score = scoreSfxCandidate({ title, tags, license, filetype, durationSec, allowAmbient: isAmbientSfxCue(cue) });
      if (score <= 0) continue;
      candidates.push({
        id: String(item.id || createHash('sha1').update(downloadUrl).digest('hex').slice(0, 12)),
        title,
        creator: String(item.creator ?? 'Unknown').trim(),
        downloadUrl,
        landingUrl: String(item.foreign_landing_url ?? downloadUrl).trim(),
        license,
        licenseUrl: String(item.license_url ?? '').trim(),
        attribution: String(item.attribution ?? `${title} (${license})`).trim(),
        provider: String(item.provider || item.source || 'openverse'),
        filetype,
        durationSec,
        tags,
        score,
      });
    }
    candidates.sort((a, b) => b.score - a.score);
  } catch (err) {
    return {
      ok: false,
      error: `Openverse SFX search failed: ${err instanceof Error ? err.message : String(err)}`,
      queryUsed,
    };
  }

  if (!candidates.length) {
    return { ok: false, error: `no clean short SFX found for "${cue}"`, queryUsed };
  }

  const errors: string[] = [];
  for (const track of candidates.slice(0, 3)) {
    if (Date.now() >= deadline) {
      errors.push('sfx fetch timeout exceeded');
      break;
    }
    const destPath = join(onlineDir, `${stem}.${track.filetype}`);
    const metaPath = `${destPath}.meta.json`;
    const tmpPath = `${destPath}.tmp-${Date.now()}`;
    try {
      const dlResp = await fetchFn(track.downloadUrl, {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'follow',
        signal: AbortSignal.timeout(remainingMs()),
      });
      if (!dlResp.ok) {
        errors.push(`${track.title}: HTTP ${dlResp.status}`);
        continue;
      }
      const buf = Buffer.from(await dlResp.arrayBuffer());
      if (buf.length < MIN_SFX_BYTES || buf.length > MAX_SFX_BYTES || !looksLikeValidAudioBuffer(buf)) {
        errors.push(`${track.title}: invalid or out-of-range audio payload (${buf.length} bytes)`);
        continue;
      }
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, destPath);
      writeFileSync(
        metaPath,
        `${JSON.stringify({
          cue,
          safeStem: stem,
          queryUsed,
          title: track.title,
          creator: track.creator,
          license: track.license,
          licenseUrl: track.licenseUrl,
          attribution: track.attribution,
          landingUrl: track.landingUrl,
          provider: track.provider,
          durationSec: track.durationSec,
          bytes: statSync(destPath).size,
          downloadedAt: new Date().toISOString(),
        }, null, 2)}\n`,
        'utf8',
      );
      return {
        ok: true,
        cue,
        source: 'online_fetched',
        cacheHit: false,
        filePath: destPath,
        metaPath,
        queryUsed,
        track,
      };
    } catch (err) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
      errors.push(`${track.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: false,
    error: errors.join('; ') || `SFX download failed for "${cue}"`,
    queryUsed,
  };
}
