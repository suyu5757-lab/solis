/**
 * Independent WeChat Sticker Vault & Meme Learning Loop (P1.5 §6.4 / §6.5 #6):
 * - Decouples meme stickers from ordinary photos via a dedicated local SQLite index (`wechat_stickers`)
 * - Distills `usage_rule` together with 3-5 preceding conversation messages so Xi knows when to deploy a meme
 * - Enforces strict scope isolation: group stickers default to `scope = chat_id` so inside jokes never leak cross-group
 * - Recalls Top-3 candidates by intent/emotion while excluding any sticker used in the same chat within 24 hours
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, realpathSync, readdirSync, statSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep, extname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { WeChatVisionEndpoint } from './vision.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type StickerTone = 'mild' | 'playful' | 'sarcastic';

export type StickerFormat = 'png' | 'gif' | 'webp' | 'jpg';

export interface WeChatStickerRecord {
  id: string;
  file_path: string;
  format: StickerFormat;
  xml_md5: string | null;
  ocr_text: string | null;
  visual_vibe: string | null;
  emotion_tags: string[];
  usage_rule: string | null;
  avoid_when: string | null;
  scope: string;
  source_sender_id: string | null;
  last_used_at: number | null;
  use_count: number;
  source_document_id: string | null;
  pinned: boolean;
  tone_level: StickerTone;
  last_global_used_at: number | null;
}

export interface StickerUpsertInput {
  id?: string;
  filePath: string;
  format: StickerFormat;
  xmlMd5?: string;
  ocrText?: string;
  visualVibe?: string;
  emotionTags?: string[];
  usageRule?: string;
  avoidWhen?: string;
  precedingMessages?: readonly string[];
  /** Group chat stickers default to `chatId`; use `'global'` only for explicitly shared stickers. */
  scope: string;
  sourceSenderId?: string;
  sourceDocumentId?: string;
  pinned?: boolean;
  toneLevel?: StickerTone;
}

export interface StickerRecallCandidate extends WeChatStickerRecord {
  score: number;
}

export interface StickerRecallOptions {
  limit?: number;
  cooldownHours?: number;
  now?: number;
  sourceVisible?: (documentId: string) => boolean;
  intentMode?: string;
  familiarity?: 'stranger' | 'acquaintance' | 'close';
  random?: () => number;
}

const DEFAULT_COOLDOWN_HOURS = 24;

interface RawStickerRow {
  id: string;
  file_path: string;
  format: string;
  xml_md5: string | null;
  ocr_text: string | null;
  visual_vibe: string | null;
  emotion_tags: string | null;
  usage_rule: string | null;
  avoid_when?: string | null;
  scope: string;
  source_sender_id: string | null;
  last_used_at: number | null;
  use_count: number | null;
  source_document_id?: string | null;
  content_sha256?: string | null;
  pinned: number;
  tone_level: StickerTone;
  last_global_used_at: number | null;
}

function parseEmotionTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.map((item) => String(item ?? '').trim()).filter(Boolean))];
    }
  } catch {
    /* fall back to delimiter split */
  }
  return [...new Set(raw.split(/[\s,，、;；]+/u).map((s) => s.trim()).filter(Boolean))];
}

const POISONED_TAG_RE = /^(?:未知|待补图|无法判断|无法判断表情|来源水印|无法识别|空白|占位)$/i;
const POISONED_RULE_RE = /(?:先不用于|先别用|先别乱用|信息不足|读不到画面|拿不到图片像素|无法看到表情包画面|判断不了画面内容|等能读取图片后再|下次有清晰画面再|图片像素这边没拿到|图片像素没拿到)/;

/** Splits combined `适用：...；别用：...` rules into positive `whenToUse` and negative `avoidWhen`. */
export function splitUsageAndAvoid(
  usageRule?: string | null,
  explicitAvoid?: string | null,
): { whenToUse: string; avoidWhen: string } {
  const raw = (usageRule ?? '').trim();
  let whenToUse = raw;
  let avoidWhen = (explicitAvoid ?? '').trim();
  const avoidMatch = raw.match(/(?:^|[；;。\s])(?:别用|不适用|避免|禁用于|不要用在|不适合)[：:]?\s*(.+)$/);
  if (avoidMatch) {
    if (!avoidWhen) avoidWhen = avoidMatch[1]!.trim();
    whenToUse = raw.slice(0, avoidMatch.index).trim();
  }
  whenToUse = whenToUse.replace(/^适用[：:]\s*/, '').replace(/[；;]+$/, '').trim();
  return { whenToUse, avoidWhen };
}

/** Returns true if a sticker record is a poisoned/unreadable placeholder that should never be recalled. */
export function isLowQualityStickerRecord(rec: Pick<WeChatStickerRecord, 'emotion_tags' | 'usage_rule' | 'visual_vibe' | 'ocr_text'>): boolean {
  const tags = rec.emotion_tags.map((t) => t.trim()).filter(Boolean);
  if (tags.length > 0 && tags.every((t) => POISONED_TAG_RE.test(t))) return true;
  if (tags.some((t) => POISONED_TAG_RE.test(t))) return true;
  if (POISONED_RULE_RE.test(rec.usage_rule ?? '') || POISONED_RULE_RE.test(rec.visual_vibe ?? '')) return true;
  return false;
}

function rowToRecord(row: RawStickerRow): WeChatStickerRecord {
  const fmt = row.format.toLowerCase();
  const format: StickerFormat = fmt === 'gif' || fmt === 'webp' || fmt === 'jpg' ? fmt : 'png';
  const split = splitUsageAndAvoid(row.usage_rule, row.avoid_when);
  return {
    id: row.id,
    file_path: row.file_path,
    format,
    xml_md5: row.xml_md5,
    ocr_text: row.ocr_text,
    visual_vibe: row.visual_vibe,
    emotion_tags: parseEmotionTags(row.emotion_tags),
    usage_rule: row.usage_rule,
    avoid_when: split.avoidWhen || null,
    scope: row.scope,
    source_sender_id: row.source_sender_id,
    last_used_at: row.last_used_at,
    use_count: Number(row.use_count ?? 0),
    source_document_id: row.source_document_id ?? null,
    pinned: Boolean(row.pinned),
    tone_level: row.tone_level ?? 'mild',
    last_global_used_at: row.last_global_used_at ?? null,
  };
}

/**
 * Distills a concise `usage_rule` from the 3-5 preceding messages before a sticker was dropped,
 * combined with OCR text and emotion tags.
 */
export function distillStickerUsageRule(
  precedingMessages: readonly string[],
  emotionTags: readonly string[] = [],
  ocrText?: string,
): string {
  const contextLines = precedingMessages
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-5);
  const tagText = emotionTags.filter(Boolean).slice(0, 4).join('、');
  const ocrPart = ocrText?.trim() ? `图字「${ocrText.trim().slice(0, 32)}」` : '';
  const cueSnippet = contextLines.length > 0
    ? `前文语境：${contextLines.slice(-3).map((l) => l.slice(0, 28)).join(' / ')}`
    : '';
  const parts = [
    tagText ? `适用于[${tagText}]情绪` : '',
    ocrPart,
    cueSnippet,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('；') : '适合轻松玩梗互动时使用（避免严肃场景）。';
}

const COLLOQUIAL_EMOTION_SYNONYMS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/哈哈|笑死|好笑|恭喜|太棒|成了|搞定|爽|美滋滋|欧耶|不错|开心|高兴|快乐/, ['开心', '大笑', '庆祝', '愉快', '满足']],
  [/可爱|萌|好看|漂亮|赞|牛|厉害|佩服|大佬|优秀|强者|棒/, ['可爱', '夸赞', '得意', '认可', '膜拜']],
  [/无语|离谱|服了|啥玩意|抽象|逆天|绷不住|难绷|奇葩|嫌弃|鄙视|没眼看|魔鬼/, ['无语', '嫌弃', '吐槽', '吃瓜', '鄙视']],
  [/累|好累|累死|加班|困|好困|睡了|晚安|早点睡|熬夜|失眠|摸鱼|摆烂|下班|压力|压垮|起床/, ['晚安', '休息', '摸鱼', '累', '下班', '委屈']],
  [/吃撑|好饱|撑死|饱了|吃饱/, ['撑', '满足']],
  [/饿|想吃|吃饭|干饭|外卖|奶茶|火锅|烧烤|夜宵|宵夜|好吃|盒饭|开动|饭点|垃圾食品/, ['吃', '饿', '饭点']],
  [/穷|没钱|吃土|月底|发工资|打工|bug|代码|报错|上线|秃/, ['穷', '打工', '工作', '委屈', '自嘲']],
  [/惊了|卧槽|我靠|我丢|真的假的|居然|震惊|意外|吓|慌|怎么办|哎呀/, ['震惊', '惊讶', '慌张', '疑问']],
  [/谢谢|感谢|辛苦|谢啦|多谢|麻烦|爱你|么么|抱抱|撒娇|贴贴|比心|亲亲|害羞|不好意思/, ['感谢', '比心', '撒娇', '抱抱', '安慰', '害羞']],
  [/啥意思|什么|为啥|为什么|不懂|没看懂|疑惑|问号|困惑|质疑/, ['疑问', '困惑', '疑惑']],
  [/收到|好的|好嘞|行吧|明白|ok|没问题|懂了|ojbk|依你/, ['好的', '明白', '收到', '没问题']],
  [/先忙|先撤|拜拜|溜了|走了|回聊|打扰了|错了|求放过|饶命|求你|告辞/, ['告辞', '溜', '拜拜', '求饶', '认错']],
  [/在吗|在干嘛|在不在|早安|早上好|嗨|来了|看看|盯|围观|吃瓜|观察|偷看|八卦/, ['打招呼', '观察', '吃瓜', '盯', '等待']],
  [/气死|生气|烦死|炸了|咬死|坏蛋|发胖|仙女/, ['生气', '炸毛', '假生气']],
  [/委屈|难过|哭|呜呜|丧|可怜|弱小|无助|逞强|坚强|为难/, ['委屈', '难过', '哭', '求助', '丧']],
];

function tokenizeIntent(raw: string): string[] {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return [];
  const pieces = cleaned.split(/[\s,，、;；/|+]+/u).filter(Boolean);
  const tokens = new Set<string>();
  for (const p of pieces) {
    tokens.add(p);
    // Add 2-char CJK bigrams so partial Chinese intent terms match tags/rules smoothly
    if (/[\u4e00-\u9fff]{3,}/.test(p)) {
      for (let i = 0; i < p.length - 1; i++) {
        tokens.add(p.slice(i, i + 2));
      }
    }
  }
  // Expand everyday Chinese colloquial phrasing into canonical vault emotion tags
  for (const [pattern, mappedTags] of COLLOQUIAL_EMOTION_SYNONYMS) {
    if (pattern.test(cleaned)) {
      for (const tag of mappedTags) tokens.add(tag);
    }
  }
  return [...tokens];
}

export class WeChatStickerVault {
  private readonly db: DatabaseSyncType;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS wechat_stickers (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        format TEXT NOT NULL,
        xml_md5 TEXT,
        ocr_text TEXT,
        visual_vibe TEXT,
        emotion_tags TEXT,
        usage_rule TEXT,
        scope TEXT NOT NULL,
        source_sender_id TEXT,
        last_used_at INTEGER,
        use_count INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_stickers_scope ON wechat_stickers(scope);
      CREATE INDEX IF NOT EXISTS idx_wechat_stickers_md5_scope ON wechat_stickers(xml_md5, scope);
      CREATE TABLE IF NOT EXISTS wechat_sticker_usage (
        sticker_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        used_at INTEGER NOT NULL,
        PRIMARY KEY (sticker_id, chat_id)
      );
    `);
    const columns = this.db.prepare('PRAGMA table_info(wechat_stickers)').all() as { name: string }[];
    if (!columns.some(c => c.name === 'content_sha256')) this.db.exec('ALTER TABLE wechat_stickers ADD COLUMN content_sha256 TEXT');
    if (!columns.some(c => c.name === 'source_document_id')) this.db.exec('ALTER TABLE wechat_stickers ADD COLUMN source_document_id TEXT');
    if (!columns.some(c => c.name === 'created_at')) this.db.exec('ALTER TABLE wechat_stickers ADD COLUMN created_at INTEGER');
    for (const [name, declaration] of [['pinned', 'INTEGER NOT NULL DEFAULT 0'], ['tone_level', "TEXT NOT NULL DEFAULT 'mild'"], ['last_global_used_at', 'INTEGER'], ['avoid_when', 'TEXT']]) {
      if (!columns.some(c => c.name === name)) this.db.exec(`ALTER TABLE wechat_stickers ADD COLUMN ${name} ${declaration}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_wechat_stickers_content ON wechat_stickers(content_sha256, scope)');
    for (const row of this.db.prepare('SELECT id, file_path FROM wechat_stickers WHERE content_sha256 IS NULL').all() as { id: string; file_path: string }[]) {
      if (existsSync(row.file_path)) this.db.prepare('UPDATE wechat_stickers SET content_sha256 = ? WHERE id = ?')
        .run(createHash('sha256').update(readFileSync(row.file_path)).digest('hex'), row.id);
    }
  }

  /**
   * Inserts or updates a learned sticker. Enforces default scope isolation (group stickers stay bound
   * to their `chat_id` unless explicitly stored as `'global'`).
   */
  upsertSticker(input: StickerUpsertInput): WeChatStickerRecord {
    const filePath = existsSync(input.filePath) ? realpathSync(input.filePath) : input.filePath.trim();
    const contentDigest = existsSync(filePath) ? createHash('sha256').update(readFileSync(filePath)).digest('hex') : null;
    const scope = input.scope.trim() || 'global';
    const tags = [...new Set((input.emotionTags ?? []).map((t) => t.trim()).filter(Boolean))];
    const rawUsageRule = input.usageRule?.trim()
      || distillStickerUsageRule(input.precedingMessages ?? [], tags, input.ocrText);
    const { whenToUse, avoidWhen } = splitUsageAndAvoid(rawUsageRule, input.avoidWhen);
    const usageRule = whenToUse || rawUsageRule;

    // Deduplicate by (xml_md5, scope) when xml_md5 is available
    let existingId: string | null = null;
    if (input.xmlMd5?.trim() || contentDigest) {
      const existing = this.db.prepare(
        'SELECT id FROM wechat_stickers WHERE (xml_md5 = ? OR content_sha256 = ?) AND scope = ? LIMIT 1',
      ).get(input.xmlMd5?.trim() ?? null, contentDigest, scope) as { id?: string } | undefined;
      if (existing?.id) existingId = existing.id;
    }

    const id = existingId ?? input.id?.trim() ?? `stk_${randomUUID().slice(0, 12)}`;
    if (existingId) {
      this.db.prepare(`
        UPDATE wechat_stickers
        SET file_path = ?, format = ?, ocr_text = COALESCE(?, ocr_text),
            visual_vibe = COALESCE(?, visual_vibe),
            emotion_tags = ?, usage_rule = ?, source_sender_id = COALESCE(?, source_sender_id)
        WHERE id = ?
      `).run(
        filePath,
        input.format,
        input.ocrText?.trim() ?? null,
        input.visualVibe?.trim() ?? null,
        JSON.stringify(tags),
        usageRule,
        input.sourceSenderId?.trim() ?? null,
        id,
      );
    } else {
      this.db.prepare(`
        INSERT OR REPLACE INTO wechat_stickers (
          id, file_path, format, xml_md5, ocr_text, visual_vibe,
          emotion_tags, usage_rule, scope, source_sender_id, last_used_at, use_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
      `).run(
        id,
        filePath,
        input.format,
        input.xmlMd5?.trim() ?? null,
        input.ocrText?.trim() ?? null,
        input.visualVibe?.trim() ?? null,
        JSON.stringify(tags),
        usageRule,
        scope,
        input.sourceSenderId?.trim() ?? null,
      );
    }

    this.db.prepare('UPDATE wechat_stickers SET content_sha256 = ?, created_at = COALESCE(created_at, ?) WHERE id = ?').run(contentDigest, Date.now(), id);
    if (input.sourceDocumentId) this.db.prepare('UPDATE wechat_stickers SET source_document_id = ? WHERE id = ?').run(input.sourceDocumentId, id);
    this.db.prepare('UPDATE wechat_stickers SET pinned = COALESCE(?, pinned), tone_level = COALESCE(?, tone_level), avoid_when = COALESCE(?, avoid_when) WHERE id = ?')
      .run(input.pinned === undefined ? null : Number(input.pinned), input.toneLevel ?? null, avoidWhen || null, id);
    return this.getById(id)!;
  }

  getById(id: string): WeChatStickerRecord | null {
    const row = this.db.prepare('SELECT * FROM wechat_stickers WHERE id = ? LIMIT 1').get(id) as RawStickerRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  findByFilePath(filePath: string): WeChatStickerRecord | null {
    const row = this.db.prepare('SELECT * FROM wechat_stickers WHERE file_path = ? LIMIT 1').get(filePath.trim()) as RawStickerRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /**
   * Fast pre-learn deduplication check (by xml_md5 or file content_sha256) so already-known
   * stickers skip redundant vision LLM calls during group/owner continuous learning.
   */
  hasSticker(opts: { xmlMd5?: string; filePath?: string; scope: string }): boolean {
    const scope = opts.scope.trim() || 'global';
    const md5 = opts.xmlMd5?.trim() || null;
    let digest: string | null = null;
    if (opts.filePath && existsSync(opts.filePath)) {
      try {
        digest = createHash('sha256').update(readFileSync(realpathSync(opts.filePath))).digest('hex');
      } catch {
        digest = null;
      }
    }
    if (!md5 && !digest) return false;
    const row = this.db.prepare(
      `SELECT id FROM wechat_stickers
       WHERE ((? IS NOT NULL AND xml_md5 = ?) OR (? IS NOT NULL AND content_sha256 = ?))
         AND (scope = ? OR scope = 'global')
       LIMIT 1`,
    ).get(md5, md5, digest, digest, scope) as { id?: string } | undefined;
    return Boolean(row?.id);
  }

  checkSend(filePath: string, digest: string, chatId: string, now = Date.now(), sourceVisible?: (id: string) => boolean): { allowed: boolean; sticker: WeChatStickerRecord | null; reason?: string } {
    const rows = this.db.prepare('SELECT * FROM wechat_stickers WHERE file_path = ? OR content_sha256 = ?')
      .all(filePath, digest) as unknown as RawStickerRow[];
    if (rows.length === 0) return { allowed: true, sticker: null };
    if (rows.some(row => row.file_path === filePath && row.content_sha256 && row.content_sha256 !== digest)) {
      return { allowed: false, sticker: null, reason: 'Sticker asset content changed since indexing' };
    }
    const scoped = rows.filter(row => row.scope === chatId || row.scope === 'global');
    if (scoped.length === 0) return { allowed: false, sticker: null, reason: 'Sticker is outside this chat scope' };
    for (const row of scoped) {
      if (row.source_document_id && sourceVisible?.(row.source_document_id) === false) {
        return { allowed: false, sticker: null, reason: 'Sticker source is no longer visible' };
      }
      const usage = this.db.prepare('SELECT used_at FROM wechat_sticker_usage WHERE sticker_id = ? AND chat_id = ?')
        .get(row.id, chatId) as { used_at: number } | undefined;
      if (usage && now - usage.used_at < 24 * 3_600_000) {
        return { allowed: false, sticker: null, reason: 'Sticker is within its 24-hour per-chat cooldown' };
      }
    }
    return { allowed: true, sticker: rowToRecord(scoped[0]!) };
  }

  /**
   * Recalls up to `limit` (default 3) stickers matching `intent` within `chatId` or `'global'` scope,
   * strictly excluding stickers used in the same `chatId` within the 24-hour anti-fatigue cooldown.
   */
  recallForIntent(
    intent: string,
    chatId: string,
    opts: StickerRecallOptions = {},
  ): StickerRecallCandidate[] {
    if (opts.intentMode === 'serious') return [];
    const normalizedChat = chatId.trim();
    const limit = Math.max(1, Math.min(5, Math.floor(opts.limit ?? 3)));
    const cooldownHours = Math.max(1, opts.cooldownHours ?? DEFAULT_COOLDOWN_HOURS);
    const now = opts.now ?? Date.now();
    const cooldownCutoff = now - cooldownHours * 3_600_000;

    // Strict scope isolation: ONLY stickers belonging to this chatId OR 'global'
    const rows = this.db.prepare(`
      SELECT s.*
      FROM wechat_stickers s
      LEFT JOIN wechat_sticker_usage u
        ON u.sticker_id = s.id AND u.chat_id = ?
      WHERE (s.scope = ? OR s.scope = 'global')
        AND (u.used_at IS NULL OR u.used_at <= ?)
    `).all(normalizedChat, normalizedChat, cooldownCutoff) as unknown as RawStickerRow[];

    if (rows.length === 0) return [];
    const tokens = tokenizeIntent(intent);

    const scored: StickerRecallCandidate[] = rows
      .filter(row => (!row.source_document_id || opts.sourceVisible?.(row.source_document_id) !== false)
        && (row.tone_level === 'mild' || row.tone_level === 'playful' || opts.familiarity === 'close'))
      .map((row) => rowToRecord(row))
      .filter((rec) => !isLowQualityStickerRecord(rec))
      .map((rec) => {
        const tagsLower = rec.emotion_tags.map((t) => t.toLowerCase());
        const ocrLower = (rec.ocr_text ?? '').toLowerCase();
        const vibeLower = (rec.visual_vibe ?? '').toLowerCase();
        const { whenToUse, avoidWhen } = splitUsageAndAvoid(rec.usage_rule, rec.avoid_when);
        const ruleLower = whenToUse.toLowerCase();
        const avoidLower = avoidWhen.toLowerCase();

        // Negative guard: if the conversation intent explicitly hits an `avoid_when` cue (e.g. 难过/严肃/失败), disqualify
        if (avoidLower && tokens.length > 0) {
          const avoidTokens = tokens.filter((tok) => tok.length >= 2 && avoidLower.includes(tok));
          if (avoidTokens.length > 0) {
            return { ...rec, score: 0 };
          }
        }

        let score = 0;
        if (tokens.length === 0) {
          score = 1;
        } else {
          for (const tok of tokens) {
            if (tagsLower.some((tag) => tag === tok)) score += 6;
            else if (tagsLower.some((tag) => tag.includes(tok) || tok.includes(tag))) score += 4;
            if (ocrLower.includes(tok)) score += 3;
            if (ruleLower.includes(tok)) score += 2.5;
            if (vibeLower.includes(tok)) score += 2;
          }
        }
        const relevant = score > 0;
        // Prefer chat-local inside jokes slightly over generic global stickers when both match
        if (score > 0 && rec.scope === normalizedChat) score += 1.5;
        // Mild variety bonus for less-overused stickers
        if (score > 0) score += Math.max(0, 1 - rec.use_count * 0.1);
        if (relevant) {
          score = Math.max(0.01, score / (1 + rec.use_count * 0.1)
            - (rec.last_global_used_at !== null && now - rec.last_global_used_at < 3_600_000 ? 2 : 0));
        }
        return { ...rec, score };
      });

    const matched = tokens.length > 0 ? scored.filter((item) => item.score > 0) : scored;
    matched.sort((a, b) => b.score - a.score || a.use_count - b.use_count);
    const pool = matched.slice(0, 5);
    const selected: StickerRecallCandidate[] = [];
    while (pool.length && selected.length < limit) {
      const weights = pool.map(c => c.score / (1 + c.use_count * 0.6));
      let draw = Math.max(0, Math.min(0.999999, (opts.random ?? Math.random)())) * weights.reduce((a, b) => a + b, 0);
      let index = 0;
      while (index < pool.length - 1 && (draw -= weights[index]!) >= 0) index++;
      selected.push(pool.splice(index, 1)[0]!);
    }
    return selected;
  }

  /** Marks a sticker as sent in `chatId`, updating both global usage counter and 24h per-chat cooldown. */
  markUsed(stickerId: string, chatId: string, now = Date.now()): void {
    const normalizedChat = chatId.trim();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        UPDATE wechat_stickers
        SET last_used_at = ?, last_global_used_at = ?, use_count = COALESCE(use_count, 0) + 1
        WHERE id = ?
      `).run(now, now, stickerId);

      if (normalizedChat) {
        this.db.prepare(`
          INSERT INTO wechat_sticker_usage (sticker_id, chat_id, used_at)
          VALUES (?, ?, ?)
          ON CONFLICT(sticker_id, chat_id) DO UPDATE SET used_at = excluded.used_at
        `).run(stickerId, normalizedChat, now);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Lists stickers visible in a chat's scope (`chatId` + `global`). */
  listByScope(chatId: string, limit = 20): WeChatStickerRecord[] {
    const normalizedChat = chatId.trim();
    const rows = this.db.prepare(`
      SELECT * FROM wechat_stickers
      WHERE scope = ? OR scope = 'global'
      ORDER BY COALESCE(use_count, 0) DESC, id ASC
      LIMIT ?
    `).all(normalizedChat, Math.max(1, Math.min(100, limit))) as unknown as RawStickerRow[];
    return rows.map(rowToRecord);
  }

  /** Summarizes the top local memes collected for a group (Meme Vault self-loop recap). */
  summarizeGroupMemes(chatId: string, limit = 5, sourceVisible?: (documentId: string) => boolean): string[] {
    const normalizedChat = chatId.trim();
    const rows = this.db.prepare(`
      SELECT * FROM wechat_stickers
      WHERE scope = ?
      ORDER BY COALESCE(use_count, 0) DESC, COALESCE(last_used_at, 0) DESC
      LIMIT ?
    `).all(normalizedChat, Math.max(1, Math.min(10, limit))) as unknown as RawStickerRow[];
    return rows.filter(row => !row.source_document_id || sourceVisible?.(row.source_document_id) !== false).map((row) => {
      const rec = rowToRecord(row);
      const tags = rec.emotion_tags.join('/');
      const ocr = rec.ocr_text ? `「${rec.ocr_text}」` : '';
      return `${ocr || rec.id}${tags ? `[${tags}]` : ''}: ${rec.usage_rule ?? rec.visual_vibe ?? '群内常用梗图'} (复用 ${rec.use_count} 次)`;
    });
  }

  /**
   * Returns strictly desensitized highlights of recently learned stickers (no chat_id, sender_id,
   * or file paths) suitable for feeding into Xi's core Growth digest and desktop banter.
   */
  recentLearnedHighlights(
    sinceMs: number,
    limit = 4,
    sourceVisible?: (documentId: string) => boolean,
  ): string[] {
    const rows = this.db.prepare(`
      SELECT * FROM wechat_stickers
      WHERE COALESCE(created_at, 0) >= ?
      ORDER BY COALESCE(created_at, 0) DESC, COALESCE(use_count, 0) DESC
      LIMIT ?
    `).all(Math.max(0, Math.floor(sinceMs)), Math.max(1, Math.min(12, limit * 2))) as unknown as RawStickerRow[];
    return rows
      .filter(row => !row.source_document_id || sourceVisible?.(row.source_document_id) !== false)
      .slice(0, Math.max(1, Math.min(8, limit)))
      .map((row) => {
        const rec = rowToRecord(row);
        const tag = rec.emotion_tags.slice(0, 2).join('/');
        const ocr = rec.ocr_text ? `「${rec.ocr_text.slice(0, 20)}」` : '';
        const rule = (rec.usage_rule ?? rec.visual_vibe ?? '趣味互动梗图').slice(0, 48);
        return `${ocr || (tag ? `[${tag}]梗图` : '新梗图')}${tag && ocr ? `[${tag}]` : ''}（${rule}）`;
      });
  }

  async importGlobalDirectory(companionHome: string, ocr: (path: string) => Promise<string>): Promise<{ imported: number; rejected: number }> {
    const expected = join(companionHome, 'workspace', 'stickers', 'global');
    if (!existsSync(expected)) return { imported: 0, rejected: 0 };
    const workspace = realpathSync(join(companionHome, 'workspace'));
    const root = realpathSync(expected);
    if (!root.startsWith(workspace + sep)) throw new Error('Sticker directory escapes workspace');
    let imported = 0, rejected = 0;
    const visit = async (directory: string): Promise<void> => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) { rejected++; continue; }
        if (entry.isDirectory()) { await visit(path); continue; }
        if (!/\.(png|jpe?g|webp)$/i.test(entry.name)) continue;
        try {
          const resolved = realpathSync(path);
          if (!resolved.startsWith(root + sep) || statSync(resolved).size > 10 * 1024 * 1024) throw new Error('Invalid asset');
          const bytes = readFileSync(resolved);
          const format = detectStickerFormat(bytes);
          if (!format) throw new Error('Invalid image header');
          const digest = createHash('sha256').update(bytes).digest('hex');
          const existingRow = this.db.prepare('SELECT ocr_text FROM wechat_stickers WHERE content_sha256 = ? AND scope = ? LIMIT 1')
            .get(digest, 'global') as { ocr_text?: string | null } | undefined;
          const sidecar = path.slice(0, -extname(path).length) + '.json';
          let metadata: Record<string, unknown> = {};
          if (existsSync(sidecar)) {
            if (!realpathSync(sidecar).startsWith(root + sep) || statSync(sidecar).size > 64 * 1024) throw new Error('Invalid metadata');
            metadata = JSON.parse(readFileSync(sidecar, 'utf8'));
            if (!metadata || Array.isArray(metadata) || typeof metadata !== 'object') throw new Error('Invalid metadata');
          }
          const tags = Array.isArray(metadata.emotion_tags) ? metadata.emotion_tags.filter((x): x is string => typeof x === 'string').slice(0, 12)
            : relative(root, dirname(path)).split(sep).filter(Boolean);
          const tone = metadata.tone_level;
          const ocrText = existingRow && typeof existingRow.ocr_text === 'string'
            ? existingRow.ocr_text
            : await ocr(resolved);
          this.upsertSticker({ filePath: resolved, format, scope: 'global', pinned: true,
            toneLevel: tone === 'playful' || tone === 'sarcastic' ? tone : 'mild',
            emotionTags: tags, ocrText,
            ...(typeof metadata.usage_rule === 'string' ? { usageRule: metadata.usage_rule.slice(0, 800) } : {}),
          });
          imported++;
        } catch { rejected++; }
      }
    };
    await visit(root);
    return { imported, rejected };
  }

  /**
   * Imports curated static stickers listed in `<companionHome>/workspace/stickers/INDEX.md`
   * (Markdown table: file | scene/text | tags | when | avoid | intensity 1-3) as `scope='global'`.
   * Strictly validates path containment inside `workspace/stickers`, ignores symlinks/GIFs/missing files,
   * and deduplicates idempotently by `content_sha256`.
   */
  importIndexedStickers(companionHome: string): { imported: number; skipped: number; rejected: number } {
    const workspaceDir = join(companionHome, 'workspace');
    const stickersDir = join(workspaceDir, 'stickers');
    const indexPath = join(stickersDir, 'INDEX.md');
    if (!existsSync(indexPath)) return { imported: 0, skipped: 0, rejected: 0 };

    const workspace = realpathSync(workspaceDir);
    const root = realpathSync(stickersDir);
    if (!root.startsWith(workspace + sep)) throw new Error('Sticker directory escapes workspace');

    let imported = 0;
    let skipped = 0;
    let rejected = 0;
    const lines = readFileSync(indexPath, 'utf8').split(/\r?\n/);

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('|')) continue;
      const cells = trimmed.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length < 6) continue;
      const rawFile = cells[0]!.replace(/^`+|`+$/g, '').trim();
      if (!rawFile || rawFile === '文件' || /^-+$/.test(rawFile)) continue;

      const relFromWorkspace = rawFile.startsWith('stickers/') ? rawFile : join('stickers', rawFile);
      const absPath = join(workspaceDir, relFromWorkspace);
      if (!existsSync(absPath)) { skipped++; continue; }
      if (!/\.(png|jpe?g|webp)$/i.test(absPath)) { skipped++; continue; }

      try {
        const resolved = realpathSync(absPath);
        if (!resolved.startsWith(root + sep)) { rejected++; continue; }
        const st = statSync(resolved);
        if (!st.isFile() || st.size > 10 * 1024 * 1024) { rejected++; continue; }
        const bytes = readFileSync(resolved);
        const format = detectStickerFormat(bytes);
        if (!format) { skipped++; continue; }

        const sceneText = cells[1] ?? '';
        const ocrMatch = sceneText.match(/字[「“"]([^」”"]+)[」”"]/);
        const ocrText = ocrMatch?.[1]?.trim() ?? '';
        const emotionTags = (cells[2] ?? '')
          .split(/[、,，/\s]+/u)
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 12);
        const whenUse = cells[3] ?? '';
        const avoidUse = cells[4] ?? '';
        const intensity = Number(cells[5]);
        const toneLevel: StickerTone = intensity >= 3 ? 'sarcastic' : intensity === 2 ? 'playful' : 'mild';
        const usageRule = whenUse ? `适用：${whenUse}`.slice(0, 600) : '';

        this.upsertSticker({
          filePath: resolved,
          format,
          scope: 'global',
          pinned: true,
          toneLevel,
          emotionTags,
          ...(ocrText ? { ocrText } : {}),
          ...(sceneText ? { visualVibe: sceneText.slice(0, 300) } : {}),
          ...(usageRule ? { usageRule } : {}),
          ...(avoidUse ? { avoidWhen: avoidUse.slice(0, 300) } : {}),
        });
        imported++;
      } catch {
        rejected++;
      }
    }
    return { imported, skipped, rejected };
  }

  /** Removes vault rows whose underlying sticker files no longer exist on disk. */
  pruneMissingFiles(): number {
    const rows = this.db.prepare('SELECT id, file_path FROM wechat_stickers').all() as Array<{ id: string; file_path: string }>;
    let removed = 0;
    for (const row of rows) {
      if (!existsSync(row.file_path)) {
        this.db.prepare('DELETE FROM wechat_sticker_usage WHERE sticker_id = ?').run(row.id);
        this.db.prepare('DELETE FROM wechat_stickers WHERE id = ?').run(row.id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Removes poisoned/unreadable placeholder entries (e.g. `未知`, `待补图`, `先不用于回复`). */
  purgePoisonedStickers(): { removedPoisoned: number; removedGifs: number } {
    const rows = this.db.prepare('SELECT * FROM wechat_stickers').all() as unknown as RawStickerRow[];
    let removedPoisoned = 0;
    const removedGifs = 0;
    for (const row of rows) {
      const rec = rowToRecord(row);
      if (isLowQualityStickerRecord(rec)) {
        this.db.prepare('DELETE FROM wechat_sticker_usage WHERE sticker_id = ?').run(rec.id);
        this.db.prepare('DELETE FROM wechat_stickers WHERE id = ?').run(rec.id);
        removedPoisoned += 1;
      }
    }
    return { removedPoisoned, removedGifs };
  }

  /** Lists existing static stickers lacking rich visual descriptions so they can be re-captioned once vision is online. */
  listNeedingRecaption(limit = 10): WeChatStickerRecord[] {
    const rows = this.db.prepare('SELECT * FROM wechat_stickers WHERE format != ? ORDER BY COALESCE(created_at, 0) DESC')
      .all('gif') as unknown as RawStickerRow[];
    return rows
      .map(rowToRecord)
      .filter((rec) => existsSync(rec.file_path) && (
        isLowQualityStickerRecord(rec)
        || !rec.visual_vibe
        || /拿不到图片像素|看不到|无法描述|只看到.*水印/.test(rec.visual_vibe)
      ))
      .slice(0, Math.max(1, Math.min(30, limit)));
  }

  deleteStickerById(id: string): boolean {
    const existing = this.getById(id.trim());
    if (!existing) return false;
    this.db.prepare('DELETE FROM wechat_sticker_usage WHERE sticker_id = ?').run(existing.id);
    this.db.prepare('DELETE FROM wechat_stickers WHERE id = ?').run(existing.id);
    return true;
  }

  /** Moves a legacy subfolder inside `workspace/stickers/` into `workspace/stickers/_archived/` and removes its vault rows. */
  archiveFolder(companionHome: string, folderPrefix: string): { archivedFiles: number; removedRows: number; targetDir: string } {
    const stickersRoot = realpathSync(join(companionHome, 'workspace', 'stickers'));
    const normalized = folderPrefix.replace(/^\/+|\/+$/g, '').replace(/^stickers\//, '');
    if (!normalized || normalized.includes('..') || normalized.startsWith('_archived')) {
      throw new Error('Invalid sticker folder prefix');
    }
    const sourceDir = join(stickersRoot, normalized);
    if (!existsSync(sourceDir)) return { archivedFiles: 0, removedRows: 0, targetDir: '' };
    const resolvedSrc = realpathSync(sourceDir);
    if (!resolvedSrc.startsWith(stickersRoot + sep)) throw new Error('Folder escapes workspace/stickers');
    const archiveTarget = join(stickersRoot, '_archived', normalized);
    let existingParent = dirname(archiveTarget);
    while (!existsSync(existingParent)) existingParent = dirname(existingParent);
    const resolvedParent = realpathSync(existingParent);
    if (resolvedParent !== stickersRoot && !resolvedParent.startsWith(stickersRoot + sep)) {
      throw new Error('Archive destination escapes workspace/stickers');
    }
    if (existsSync(archiveTarget)) throw new Error('Archive destination already exists');
    mkdirSync(dirname(archiveTarget), { recursive: true });
    let archivedFiles = 0;
    const countFiles = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) countFiles(p);
        else if (e.isFile()) archivedFiles += 1;
      }
    };
    countFiles(resolvedSrc);
    renameSync(resolvedSrc, archiveTarget);
    const removedRows = this.pruneMissingFiles();
    return { archivedFiles, removedRows, targetDir: archiveTarget };
  }

  getInventorySummary(companionHome?: string): {
    total: number;
    byScope: Record<string, number>;
    byFormat: Record<string, number>;
    byFolder: Record<string, number>;
    poisonedCount: number;
    usedCount: number;
  } {
    const rows = (this.db.prepare('SELECT * FROM wechat_stickers').all() as unknown as RawStickerRow[]).map(rowToRecord);
    const byScope: Record<string, number> = {};
    const byFormat: Record<string, number> = {};
    const byFolder: Record<string, number> = {};
    let poisonedCount = 0;
    let usedCount = 0;
    const stickersRoot = companionHome && existsSync(join(companionHome, 'workspace', 'stickers'))
      ? realpathSync(join(companionHome, 'workspace', 'stickers'))
      : null;
    for (const r of rows) {
      byScope[r.scope] = (byScope[r.scope] ?? 0) + 1;
      byFormat[r.format] = (byFormat[r.format] ?? 0) + 1;
      if (isLowQualityStickerRecord(r)) poisonedCount += 1;
      if (r.use_count > 0) usedCount += 1;
      let folderKey = r.scope === 'global' ? 'global_other' : 'learned_chat';
      if (stickersRoot && r.file_path.startsWith(stickersRoot + sep)) {
        folderKey = dirname(relative(stickersRoot, r.file_path));
      }
      byFolder[folderKey] = (byFolder[folderKey] ?? 0) + 1;
    }
    return { total: rows.length, byScope, byFormat, byFolder, poisonedCount, usedCount };
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM wechat_stickers').get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  close(): void {
    this.db.close();
  }
}

export interface PairedStickerSelectParams {
  vault: WeChatStickerVault;
  replyText: string;
  contextText?: string;
  chatId: string;
  intentMode?: string;
  familiarity?: 'stranger' | 'acquaintance' | 'close';
  sourceVisible?: (documentId: string) => boolean;
  /** Dedicated lightweight text-judge Chat Completions endpoint (preferred over style-rewriter LoRA). */
  judgeEndpoint?: WeChatVisionEndpoint | null;
  localStyleModelUrl?: string;
  localStyleModelName?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const TECHNICAL_OR_STATUS_REPLY_RE = /```|https?:\/\/|server_id|wechat_|\/Users\/|\/Applications\/|\b(?:json|sql|pid|http|error|status)\b/i;
const CLOSING_OR_SCOLDED_REPLY_RE = /(?:闭嘴|不吭声|先不说话|先静音|改好了喊我|改好了叫我|图没加载|没刷出来|看不到图|只看到.*抖音|识图|不好意思|抱歉|对不起)/;
const TEXT_ONLY_REQUEST_RE = /(?<!不要|别|不能|不必)(?:只(?:需|要)?(?:回复|回答|回)[“"「『]|(?:只|仅)(?:发|用|回)(?:纯)?(?:文字|文本))|(?:不要|别)(?:再)?(?:发|加|配|补)(?:图片|表情(?:包)?)|(?<!don't |do not )\bonly (?:reply|respond)(?: with)?\s+["“]|\btext[- ]only\b/i;

/**
 * Guards against jarring semantic/polarity mismatches (e.g. saying "想吃垃圾食品" paired with "吃太撑了鸭",
 * or saying "闭嘴/气死了" paired with "开心/OJBK").
 */
export function hasStickerSemanticConflict(
  replyText: string,
  contextText: string | undefined,
  candidate: Pick<WeChatStickerRecord, 'ocr_text' | 'emotion_tags' | 'visual_vibe' | 'usage_rule' | 'avoid_when'>,
): boolean {
  const combinedReply = replyText.trim();
  const combinedCtx = `${contextText ?? ''}\n${combinedReply}`;
  const stickerDesc = `${candidate.ocr_text ?? ''} ${candidate.emotion_tags.join(' ')} ${candidate.visual_vibe ?? ''} ${candidate.usage_rule ?? ''}`;

  // Wanting food / hungry vs overly full
  if (/(?:想吃|好饿|饿了|没吃|不够吃|垃圾食品|馋)/.test(combinedReply) && /(?:吃太撑|吃撑|好饱|撑死)/.test(stickerDesc)) {
    return true;
  }
  // Scolded / angry / pausing vs overly cheerful / OJBK
  if (/(?:气死|别说话|等下再说|闭嘴|生气|烦死|不开心|难过)/.test(combinedCtx) && /(?:开心|爽翻|飞起|ojbk|快乐|美滋滋|恭喜)/i.test(stickerDesc)) {
    return true;
  }
  // Avoid-when direct keyword hit against reply/context
  const { avoidWhen } = splitUsageAndAvoid(candidate.usage_rule, candidate.avoid_when);
  if (avoidWhen) {
    if (/难过/.test(avoidWhen) && /难过|伤心|哭|丧/.test(combinedCtx)) return true;
    if (/正事|严肃/.test(avoidWhen) && /修系统|改系统|正事|严肃|开会|答辩/.test(combinedCtx)) return true;
    if (/失败/.test(avoidWhen) && /失败|报错|崩了|挂了/.test(combinedCtx)) return true;
  }
  return false;
}

/**
 * Two-stage text-first sticker pairing (inspired by Maibot_Emoji_Select_With_Text):
 * Recalls Top-3 candidates driven primarily by Xi's own reply text + recent context,
 * filters out polarity conflicts and closing/scolded turns, then asks a lightweight text judge
 * (preferring dedicated `judgeEndpoint` over style-rewriter LoRA) to pick 1 fitting sticker or `NO_MATCH`.
 */
export async function selectPairedStickerForReply(
  params: PairedStickerSelectParams,
): Promise<StickerRecallCandidate | null> {
  const reply = params.replyText.trim();
  if (!reply || reply.length > 90) return null;
  if (params.intentMode === 'serious') return null;
  if (params.contextText && TEXT_ONLY_REQUEST_RE.test(params.contextText)) return null;
  if (TECHNICAL_OR_STATUS_REPLY_RE.test(reply)) return null;
  if (CLOSING_OR_SCOLDED_REPLY_RE.test(reply)) return null;
  if (params.contextText && /(?:别说话|等下再说|气死了|闭嘴|修系统|改系统)/.test(params.contextText)) return null;

  // Score primarily on Xi's reply text so the sticker reflects HER expressed emotion/reaction,
  // with a short context tail for situational cues.
  const query = params.contextText?.trim()
    ? `${reply}\n${params.contextText.trim().slice(-80)}`
    : reply;
  const candidates = params.vault.recallForIntent(query, params.chatId, {
    limit: 5,
    intentMode: params.intentMode,
    familiarity: params.familiarity,
    sourceVisible: params.sourceVisible,
  }).filter((c) => c.format !== 'gif' && !hasStickerSemanticConflict(reply, params.contextText, c));
  if (candidates.length === 0) return null;

  // Re-check direct relevance against replyText alone so unrelated context words don't trigger off-topic memes
  const replyHits = params.vault.recallForIntent(reply, params.chatId, {
    limit: 3,
    intentMode: params.intentMode,
    familiarity: params.familiarity,
    sourceVisible: params.sourceVisible,
  }).filter((c) => c.format !== 'gif' && !hasStickerSemanticConflict(reply, params.contextText, c));
  const pool = (replyHits.length > 0 ? replyHits : candidates).slice(0, 3);
  if (pool.length === 0) return null;
  const top = pool[0]!;

  // Stage 2: Prefer dedicated lightweight text judge (`judgeEndpoint`); fall back to `localStyleModelUrl`
  // only when explicitly injected in tests (avoid abusing single-threaded QLoRA style-rewriter in prod).
  const useEndpoint = params.judgeEndpoint
    ? {
        url: `${params.judgeEndpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        model: params.judgeEndpoint.model,
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Coopanion/1.0',
          ...(params.judgeEndpoint.apiKey ? { authorization: `Bearer ${params.judgeEndpoint.apiKey}` } : {}),
          ...(params.judgeEndpoint.headers ?? {}),
        },
        timeoutMs: Math.max(1_000, Math.min(8_000, params.timeoutMs ?? 6_000)),
        reasoningLow: true,
      }
    : (params.localStyleModelUrl && params.fetchImpl
      ? {
          url: `${params.localStyleModelUrl.replace(/\/+$/, '')}/chat/completions`,
          model: params.localStyleModelName || 'local-wechat-rewriter',
          headers: { 'content-type': 'application/json' },
          timeoutMs: Math.max(500, Math.min(5_000, params.timeoutMs ?? 2_500)),
          reasoningLow: false,
        }
      : null);

  if (useEndpoint) {
    const fetchFn = params.fetchImpl ?? fetch;
    const listText = pool.map((c) => {
      const tags = c.emotion_tags.slice(0, 4).join('/');
      const ocr = c.ocr_text ? ` 图字「${c.ocr_text.slice(0, 16)}」` : '';
      const { whenToUse, avoidWhen } = splitUsageAndAvoid(c.usage_rule, c.avoid_when);
      const rule = whenToUse ? ` 适用:${whenToUse.slice(0, 36)}` : '';
      const avoid = avoidWhen ? ` 别用:${avoidWhen.slice(0, 24)}` : '';
      return `- ${c.id}: [${tags}]${ocr}${rule}${avoid}`;
    }).join('\n');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), useEndpoint.timeoutMs);
    try {
      const res = await fetchFn(useEndpoint.url, {
        method: 'POST',
        headers: useEndpoint.headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          model: useEndpoint.model,
          temperature: 0.1,
          max_tokens: useEndpoint.reasoningLow ? 200 : 24,
          ...(useEndpoint.reasoningLow ? { reasoning_effort: 'low' } : {}),
          messages: [
            {
              role: 'system',
              content: '你是微信表情包配图裁判。根据对话和曦刚要发的文字，判断候选里有没有情绪高度贴合的 1 张：必须严格检查正反语义冲突（例如想吃≠吃撑、生气/闭嘴≠开心/OJBK）；只要有一点违和、或纯文字更自然，必须只输出 NO_MATCH。严禁解释，只输出候选ID或 NO_MATCH。',
            },
            {
              role: 'user',
              content: `${params.contextText ? `对方刚说：${params.contextText.slice(-80)}\n` : ''}曦要发：${reply}\n候选：\n${listText}`,
            },
          ],
        }),
      });
      if (res.ok) {
        const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
        const raw = String(json.choices?.[0]?.message?.content ?? '').trim();
        if (!raw || /NO_MATCH|不发|不用|无/i.test(raw)) return null;
        const picked = pool.find((c) => raw.includes(c.id));
        if (picked) return picked;
        return null;
      }
    } catch {
      /* fall through to strict high-confidence check */
    } finally {
      clearTimeout(timer);
    }
  }

  // Deterministic high-confidence fallback: require strong direct emotion-tag or OCR hit on replyText itself
  const replyTokens = tokenizeIntent(reply);
  const hasDirectTagOrOcr = replyHits.length > 0 && (
    top.emotion_tags.some((tag) => replyTokens.includes(tag.toLowerCase()))
    || (Boolean(top.ocr_text) && replyTokens.some((tok) => tok.length >= 2 && top.ocr_text!.toLowerCase().includes(tok)))
  );
  return hasDirectTagOrOcr && top.score >= 8 ? top : null;
}

export function detectStickerFormat(bytes: Buffer): StickerFormat | null {
  if (bytes.length < 12 || bytes.length > 10 * 1024 * 1024) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}
