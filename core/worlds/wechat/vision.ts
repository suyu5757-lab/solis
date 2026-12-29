/** Local image OCR, read-only Vision Captioner sidecar, and sticker resize helpers for WeChat. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const execFileAsync = promisify(execFile);

const WATERMARK_SEGMENT_RE = /^(?:[—\-–|｜·•\sJ小@]*)(?:抖音号|小红书号|小红书|快手号|微信号|视频号|哔哩哔哩|b站|douyin|tiktok|id)\s*[:：]?\s*[A-Za-z0-9._-]{4,}$/i;
const STATUS_BAR_UNIVERSAL_RE = /^(?:中国移动|中国联通|中国电信|中国广电|5G\+?|4G\+?|LTE|Wi-?Fi|WLAN|HD\s*VoLTE|VoLTE|VPN|NR)$/i;
const STATUS_BAR_LEADING_RE = /^(?:\d{1,2}:\d{2}|[0-9]{1,3}%|[<＜‹]\s*(?:\d+\+?|\(\d+\+?\))?|\(\d+\+?\)|微信\(\d+\+?\)|静音|勿扰|蓝牙|定位|省电模式)$/i;

/**
 * Strips pure social-media watermark noise (e.g. `— | 小抖音号：94922493649`) from OCR text
 * so stickers with no real caption never pollute chat history or StickerVault.
 */
export function stripWatermarkOnlyOcr(raw: string): string {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  const kept = trimmed
    .split(/\s*\|\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !WATERMARK_SEGMENT_RE.test(part));
  const joined = kept.join(' | ').trim();
  if (!joined || WATERMARK_SEGMENT_RE.test(joined)) return '';
  // Drop leftover solitary punctuation / single symbol scraps left after removing watermark
  if (/^[—\-–|｜·•._,，。!！?？\s]{1,4}$/.test(joined)) return '';
  return joined;
}

/**
 * Cleans local OCR output by stripping social-media watermarks and mobile top status-bar noise,
 * then bounds length to `maxChars` (default 1200) while preserving both the header (first 350 chars)
 * and the latest bottom dialogue (last `maxChars - 350` chars) on long screenshots.
 */
export function cleanAndBoundLocalOcr(raw: string, maxChars = 1_200): string {
  const stripped = stripWatermarkOnlyOcr(raw);
  if (!stripped) return '';
  const parts = stripped.split(/\s*\|\s*/).map((part) => part.trim()).filter(Boolean);
  const filtered: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (STATUS_BAR_UNIVERSAL_RE.test(part)) continue;
    if (i < 6 && STATUS_BAR_LEADING_RE.test(part)) continue;
    filtered.push(part);
  }
  const cleaned = filtered.join(' | ').trim();
  if (!cleaned) return '';
  const limit = Math.max(400, Math.floor(maxChars));
  if (cleaned.length <= limit) return cleaned;
  const headChars = Math.min(350, Math.floor(limit * 0.35));
  const tailChars = Math.max(100, limit - headChars);
  return `${cleaned.slice(0, headChars).trimEnd()} … ${cleaned.slice(-tailChars).trimStart()}`;
}

const MACOS_VISION_OCR_JXA = `
ObjC.import("Vision");
ObjC.import("AppKit");
ObjC.import("Foundation");
const path = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("COOPANION_OCR_IMAGE_PATH"));
if (!path) { ""; } else {
  const img = $.NSImage.alloc.initWithContentsOfFile(path);
  const tiff = img ? img.TIFFRepresentation : null;
  const rep = tiff ? $.NSBitmapImageRep.imageRepWithData(tiff) : null;
  const cg = rep ? rep.CGImage : null;
  if (!cg) { ""; } else {
    const req = $.VNRecognizeTextRequest.alloc.init;
    req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
    req.recognitionLanguages = $(["zh-Hans", "en-US"]);
    req.usesLanguageCorrection = true;
    const handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(cg, $({}));
    const err = Ref();
    handler.performRequestsError($([req]), err);
    const res = req.results;
    const out = [];
    if (res) {
      for (let i = 0; i < res.count; i++) {
        const top = res.objectAtIndex(i).topCandidates(1);
        if (top.count > 0) out.push(ObjC.unwrap(top.objectAtIndex(0).string));
      }
    }
    out.join(" | ");
  }
}
`;

export async function extractLocalImageOcr(filePath: string): Promise<string> {
  if (process.platform !== 'darwin' || !existsSync(filePath)) return '';
  try {
    // Skip synthetic tiny test fixtures (< 256 bytes)
    if (statSync(filePath).size < 256) return '';
    const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MACOS_VISION_OCR_JXA], {
      timeout: 8_000,
      env: { ...process.env, COOPANION_OCR_IMAGE_PATH: filePath },
    });
    return cleanAndBoundLocalOcr(stdout, 1_200);
  } catch {
    return '';
  }
}

export interface WeChatVisionEndpoint {
  baseUrl: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface WeChatVisionCaptionResult {
  caption: string;
  ocrText?: string;
  emotionTags: string[];
  usageRule?: string;
  avoidWhen?: string;
  toneLevel?: 'mild' | 'playful' | 'sarcastic';
}

function guessImageMime(filePath: string, fallback = 'image/jpeg'): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return fallback;
}

/**
 * Decoupled read-only Vision Captioner sidecar (inspired by MaiBot EmojiDescriptionCache):
 * Calls an OpenAI-compatible Chat Completions multimodal endpoint directly to turn an inbound
 * photo or sticker into concise Chinese scene/emotion metadata so text-only primary models
 * (or Responses-API providers with `multimodal: false`) still see images without hitting evidence gates.
 */
export async function describeImageWithVisionEndpoint(params: {
  filePath: string;
  mimeType?: string;
  purpose: 'photo' | 'sticker';
  detail?: boolean;
  precedingMessages?: readonly string[];
  endpoint: WeChatVisionEndpoint;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<WeChatVisionCaptionResult | null> {
  if (!existsSync(params.filePath)) return null;
  const size = statSync(params.filePath).size;
  if (size < 256 || size > 8 * 1024 * 1024) return null;

  const mime = params.mimeType?.startsWith('image/') ? params.mimeType : guessImageMime(params.filePath);
  const b64 = readFileSync(params.filePath).toString('base64');
  const baseUrl = params.endpoint.baseUrl.replace(/\/+$/, '');
  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = Math.max(3_000, Math.min(30_000, params.timeoutMs ?? 18_000));

  const contextHint = params.precedingMessages?.length
    ? `\n前文聊天参考（仅辅助理解梗图语境）：${params.precedingMessages.slice(-4).join(' / ').slice(0, 240)}`
    : '';
  const promptText = params.purpose === 'sticker'
    ? `请观察这张微信表情包，忽略角落平台水印（如抖音号/小红书号），按玩梗/搞笑表情包语境理解夸张画风（不要把魔性咧嘴笑或卡通夸张表情误判成真人“假笑”），仅返回 JSON（不要输出 Markdown 代码块）：{"caption":"1句中文描述表情包主角、夸张动作和玩梗情绪","ocr_text":"图内大字配文（无则空字符串）","emotion_tags":["2-4个中文情绪词"],"usage_rule":"适用场景（25字内）","avoid_when":"不适用场景（20字内）","tone_level":"mild或playful或sarcastic"}。${contextHint}`
    : [
        '请观察这张图片，自动判断类型并用结构化中文纯文本输出（忽略手机顶部时间/信号/电量/未读角标和角落平台水印，看不清的直说看不清，严禁编造，不要输出 Markdown 星号或代码块）：',
        '1. 若为【聊天记录截图】：先写顶栏聊天对象/群名，再按从上到下顺序还原关键对话，严格标注 `[左侧/对方]` 与 `[右侧/发图人]` 气泡（重点保留底部最新发言），文末附 1 句 `核心重点：...`，总长 450–600 字内；',
        '2. 若为【海报/菜单/商品/分享长图】：按 `主题：`、`关键价格与优惠条件：`、`使用限制：` 结构化提炼，确保商品名称与价格严格对应不错位，总长 450–600 字内；',
        '3. 若为【日常照片/食物/实物】：简洁说明人物动作、可见菜品/食材或物品特征与整体氛围，120–220 字内。',
        params.detail ? '（细节模式：请逐项说明可见细节，尽量补充关键文字、数字、状态和菜品食材位置。）' : '',
      ].filter(Boolean).join('\n');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Coopanion/1.0',
        ...(params.endpoint.apiKey ? { authorization: `Bearer ${params.endpoint.apiKey}` } : {}),
        ...(params.endpoint.headers ?? {}),
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: params.endpoint.model,
        max_tokens: 2048,
        temperature: 0.2,
        reasoning_effort: 'low',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: promptText },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) return null;
    const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
    const raw = String(json.choices?.[0]?.message?.content ?? '').trim();
    if (!raw) return null;

    if (params.purpose === 'photo') {
      const maxChars = params.detail ? 850 : 750;
      const caption = raw
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, maxChars);
      return caption ? { caption, emotionTags: [] } : null;
    }

    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    const jsonStart = cleaned.indexOf('{');
    const jsonEnd = cleaned.lastIndexOf('}');
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try {
        const parsed = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
        const caption = typeof parsed.caption === 'string' ? parsed.caption.trim().slice(0, 200) : '';
        const ocrText = typeof parsed.ocr_text === 'string' ? stripWatermarkOnlyOcr(parsed.ocr_text).slice(0, 120) : '';
        const emotionTags = Array.isArray(parsed.emotion_tags)
          ? parsed.emotion_tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim()).slice(0, 6)
          : [];
        const usageRule = typeof parsed.usage_rule === 'string' ? parsed.usage_rule.trim().slice(0, 160) : '';
        const avoidWhen = typeof parsed.avoid_when === 'string' ? parsed.avoid_when.trim().slice(0, 120) : '';
        const toneLevel = parsed.tone_level === 'playful' || parsed.tone_level === 'sarcastic' ? parsed.tone_level : 'mild';
        if (caption) {
          return {
            caption,
            ...(ocrText ? { ocrText } : {}),
            emotionTags,
            ...(usageRule ? { usageRule } : {}),
            ...(avoidWhen ? { avoidWhen } : {}),
            toneLevel,
          };
        }
      } catch { /* fall back to plain caption below */ }
    }
    return { caption: cleaned.replace(/\s+/g, ' ').slice(0, 180), emotionTags: [] };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downscales oversized static sticker images (longest edge > `maxEdge`, default 420px) via macOS `sips`
 * into a cached file so outbound WeChat `--image` stickers feel compact like native stickers and upload faster.
 */
export async function resizeStickerForWeChat(
  filePath: string,
  cacheDir: string,
  maxEdge = 420,
): Promise<string> {
  if (process.platform !== 'darwin' || !existsSync(filePath)) return filePath;
  const ext = extname(filePath).toLowerCase();
  if (!['.png', '.jpg', '.jpeg'].includes(ext)) return filePath;
  try {
    const { stdout } = await execFileAsync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath], {
      timeout: 5_000,
    });
    const wMatch = stdout.match(/pixelWidth:\s*(\d+)/);
    const hMatch = stdout.match(/pixelHeight:\s*(\d+)/);
    const width = Number(wMatch?.[1] ?? 0);
    const height = Number(hMatch?.[1] ?? 0);
    if (!Number.isFinite(width) || !Number.isFinite(height) || Math.max(width, height) <= maxEdge) {
      return filePath;
    }
    mkdirSync(cacheDir, { recursive: true });
    const digest = createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16);
    const outPath = join(cacheDir, `stk_${digest}_${maxEdge}${ext === '.png' ? '.png' : '.jpg'}`);
    if (existsSync(outPath) && statSync(outPath).size > 256) return outPath;
    await execFileAsync('/usr/bin/sips', ['-Z', String(maxEdge), filePath, '--out', outPath], {
      timeout: 8_000,
    });
    return existsSync(outPath) && statSync(outPath).size > 256 ? outPath : filePath;
  } catch {
    return filePath;
  }
}
