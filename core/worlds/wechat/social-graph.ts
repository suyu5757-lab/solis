/**
 * WeChat Fine-Grained Social Graph, Cross-Day Follow-Ups & Desensitized Presence Sync (P1.5 §6.5 #3/#4/#5):
 * - Social Graph (`wechat_social_graph`): tracks per-(chat_id, sender_id) familiarity (0-100) so Xi stays
 *   polite with new members and naturally playful with close friends.
 * - Cross-Day Follow-Ups (`wechat_followups`): persists future time-anchored events ("明早答辩", "后天面试")
 *   and surfaces due reminders for warm, non-intrusive check-ins after quiet hours.
 * - Desensitized Presence Sync (`formatSanitizedPresenceHint`): converts privacy-safe desktop activity &
 *   Pomodoro state into a brief lifestyle mood hint without ever leaking private apps or window contents.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { DesktopSnapshot, PomodoroSession } from '../../proactive/desktop-context.ts';
import type { ExtractedFutureCommitment } from './context-window.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type FamiliarityTier = 'stranger' | 'acquaintance' | 'close';

export interface SocialGraphProfile {
  chatId: string;
  senderId: string;
  displayName: string | null;
  familiarityScore: number;
  tier: FamiliarityTier;
  interactionCount: number;
  lastInteractionAt: number;
  sharedMemes: string[];
}

export interface WeChatSocialGrowthSummary {
  activeContactsCount: number;
  totalInteractionsInWindow: number;
  warmOrCloseFriendsCount: number;
  completedFollowUpsCount: number;
  pendingFollowUpsCount: number;
  sharedMemeHighlights: string[];
}

export interface WeChatFollowUpRecord {
  id: string;
  chatId: string;
  targetSenderId: string;
  targetSenderName: string | null;
  topic: string;
  timeCue: string;
  sourceText: string;
  dueAt: number;
  createdAt: number;
  status: 'pending' | 'sending' | 'unknown' | 'sent' | 'expired';
  sourceDocumentId: string | null;
}

interface RawGraphRow {
  chat_id: string;
  sender_id: string;
  display_name: string | null;
  familiarity_score: number;
  interaction_count: number;
  last_interaction_at: number;
  shared_memes_json: string | null;
}

interface RawFollowUpRow {
  id: string;
  chat_id: string;
  target_sender_id: string;
  target_sender_name: string | null;
  topic: string;
  time_cue: string;
  source_text: string;
  due_at: number;
  created_at: number;
  status: string;
  source_id?: string | null;
}

export function classifyFamiliarityTier(score: number): FamiliarityTier {
  if (score >= 60) return 'close';
  if (score >= 25) return 'acquaintance';
  return 'stranger';
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function toProfile(row: RawGraphRow): SocialGraphProfile {
  const score = Math.max(0, Math.min(100, Number(row.familiarity_score ?? 15)));
  return {
    chatId: row.chat_id,
    senderId: row.sender_id,
    displayName: row.display_name,
    familiarityScore: score,
    tier: classifyFamiliarityTier(score),
    interactionCount: Number(row.interaction_count ?? 0),
    lastInteractionAt: Number(row.last_interaction_at ?? 0),
    sharedMemes: parseStringArray(row.shared_memes_json),
  };
}

function toFollowUp(row: RawFollowUpRow): WeChatFollowUpRecord {
  const status = row.status === 'sent' || row.status === 'expired' || row.status === 'sending' || row.status === 'unknown' ? row.status : 'pending';
  return {
    id: row.id,
    chatId: row.chat_id,
    targetSenderId: row.target_sender_id,
    targetSenderName: row.target_sender_name,
    topic: row.topic,
    timeCue: row.time_cue,
    sourceText: row.source_text,
    dueAt: Number(row.due_at),
    createdAt: Number(row.created_at),
    status,
    sourceDocumentId: row.source_id ?? null,
  };
}

export interface WeChatProactiveState {
  chat_id: string;
  last_proactive_at: number;
  daily_day: string;
  daily_count: number;
  consecutive_unanswered: number;
  backoff_until: number;
  energy_level: number;
}

export interface WeChatOpenLoop {
  id: string;
  chat_id: string;
  topic: string;
  created_at: number;
  expires_at: number;
  source_id: string | null;
}

export type MemberMemoryKind = 'utterance' | 'ephemeral_plan' | 'trait';

export interface MemberMemoryEntry {
  id: string;
  chatId: string;
  senderId: string;
  kind: MemberMemoryKind;
  slotKey: string | null;
  content: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  sourceId: string | null;
}

export interface MemberMemorySummary {
  senderId: string;
  displayName: string;
  aliases: string[];
  traits: string[];
  plans: string[];
  recentUtterances: string[];
}

const MEMBER_UTTERANCE_CAP = 6;
const MEMBER_UTTERANCE_TTL_MS = 8 * 3_600_000;       // 8h rolling window for daily chatter
const MEMBER_PLAN_CAP = 3;
const MEMBER_PLAN_TTL_MS = 6 * 3_600_000;            // 6h for short-lived same-day plans
const MEMBER_TRAIT_CAP = 8;
const MEMBER_TRAIT_TTL_MS = 21 * 24 * 3_600_000;     // 21d sliding window for stable preferences/traits
const OPEN_LOOP_TTL_MS = 8 * 3_600_000;              // 8h for group unfinished topics

const MEMBER_NOISE_RE = /^(?:哈哈+|呵呵+|嘿嘿+|草|笑死|好耶|确实|对对对|嗯+|哦+|好吧|行吧|可以|收到|ok|okay|666+|\+1|111+|\?+|？+|!+|！+|…+|\.{2,}|\[(?:表情|动画表情|表情包|sticker|emoji|语音消息)\])[\s!！。.~～]*$/i;

const EPHEMERAL_PLAN_RULES: ReadonlyArray<{ slotKey: string; pattern: RegExp; ttlMs?: number }> = [
  { slotKey: 'travel', pattern: /(?:今晚|今天|待会|明天|马上|准备|等下)[^\n]{0,16}(?:飞机|航班|高铁|火车|出发|出差|登机|去机场)|(?:\d{1,2}\s*点[^\n]{0,8}(?:飞机|航班|高铁|出发))/, ttlMs: 12 * 3_600_000 },
  { slotKey: 'meal', pattern: /(?:刚点|点了|在吃|准备吃|想吃|刚吃|吃了|去吃|订了)[^\n]{0,18}(?:外卖|沙拉|肠粉|火锅|烧烤|奶茶|咖啡|拉面|麦当劳|肯德基|夜宵|垃圾食品|盒饭|沙冰|冰|甜品)/, ttlMs: 5 * 3_600_000 },
  { slotKey: 'activity', pattern: /(?:我在|正在|准备去|等下去|待会去|刚忙完|在修|在改|在写|加班|开会|打游戏|看电影|健身)[^\n]{0,20}/, ttlMs: 5 * 3_600_000 },
];

const STABLE_TRAIT_RULES: ReadonlyArray<{ slotKey: string; pattern: RegExp }> = [
  { slotKey: 'food_pref', pattern: /(?:(?:不吃|不要|忌口|过敏|讨厌吃|喜欢吃|爱吃|最爱吃|备注不要)[^\n，。！？,!?]{1,18})/ },
  { slotKey: 'pet', pattern: /(?:(?:我家|我养了|养了只|养了条|家里有)[^\n，。！？,!?]{0,14}(?:猫|橘猫|布偶|狗|柯基|柴犬|金毛|兔子|仓鼠))/ },
  { slotKey: 'work_role', pattern: /(?:(?:我是做|我做|我在|我学|专业是)[^\n，。！？,!?]{1,18}(?:开发|前端|后端|算法|设计|运营|产品|老师|学生|医生|律师|金融|外贸|剪辑|摄影))/ },
  { slotKey: 'location', pattern: /(?:(?:我住在|我住|搬去|老家在|我在)[^\n，。！？,!?]{1,12}(?:北京|上海|广州|深圳|杭州|成都|武汉|南京|西安|重庆|苏州|厦门|新加坡|泰国|曼谷|日本|东京|香港|海外))/ },
];

function sanitizeMemoryText(raw: string): string {
  // Strip verbose raw OCR / XML dumps while preserving human text & concise [图片画面] summary
  let cleaned = raw
    .replace(/<\?xml[\s\S]*?\?>/gi, ' ')
    .replace(/<msg\b[\s\S]*<\/msg>/gi, ' ')
    .replace(/\[图片自动识别文字\]:[\s\S]*$/g, '')
    .replace(/\[引用\s+[^：:\]]+[：:]「[^」]{0,140}」\]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.startsWith('[图片消息]')) {
    const cap = cleaned.match(/\[图片画面\]:\s*([^\n]+)/);
    cleaned = cap?.[1] ? `[发图] ${cap[1].trim()}` : '';
  }
  return cleaned.slice(0, 96).trim();
}

export function extractMemberMemorySignals(
  rawText: string,
  now = Date.now(),
): {
  utterance: string | null;
  plans: Array<{ slotKey: string; content: string; expiresAt: number }>;
  traits: Array<{ slotKey: string; content: string }>;
} {
  const cleaned = sanitizeMemoryText(rawText);
  if (!cleaned || cleaned.length < 4 || MEMBER_NOISE_RE.test(cleaned)) {
    return { utterance: null, plans: [], traits: [] };
  }
  const plans: Array<{ slotKey: string; content: string; expiresAt: number }> = [];
  for (const rule of EPHEMERAL_PLAN_RULES) {
    const m = cleaned.match(rule.pattern);
    if (m?.[0]) {
      plans.push({
        slotKey: rule.slotKey,
        content: cleaned.slice(0, 72),
        expiresAt: now + (rule.ttlMs ?? MEMBER_PLAN_TTL_MS),
      });
    }
  }
  const traits: Array<{ slotKey: string; content: string }> = [];
  for (const rule of STABLE_TRAIT_RULES) {
    const m = cleaned.match(rule.pattern);
    if (m?.[0]) {
      traits.push({
        slotKey: rule.slotKey,
        content: m[0].trim().slice(0, 48),
      });
    }
  }
  return { utterance: cleaned, plans, traits };
}

export function isCleanOpenLoopText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 4 || trimmed.length > 140) return false;
  if (/\[图片自动识别文字\]|<\?xml|<msg\b|作者声明|免费观看|选集/i.test(trimmed)) return false;
  if (MEMBER_NOISE_RE.test(trimmed)) return false;
  return true;
}

export class WeChatSocialStore {
  private readonly db: DatabaseSyncType;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS wechat_proactive_state (
        chat_id TEXT PRIMARY KEY,
        last_proactive_at INTEGER NOT NULL DEFAULT 0,
        daily_day TEXT NOT NULL DEFAULT '',
        daily_count INTEGER NOT NULL DEFAULT 0,
        consecutive_unanswered INTEGER NOT NULL DEFAULT 0,
        backoff_until INTEGER NOT NULL DEFAULT 0,
        energy_level REAL NOT NULL DEFAULT 1.0
      );
      CREATE TABLE IF NOT EXISTS wechat_open_loops (
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, topic TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', source_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_open_loops_chat ON wechat_open_loops(chat_id, status, expires_at);
      CREATE TABLE IF NOT EXISTS wechat_social_graph (
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        display_name TEXT,
        familiarity_score INTEGER NOT NULL DEFAULT 15,
        interaction_count INTEGER NOT NULL DEFAULT 0,
        last_interaction_at INTEGER NOT NULL DEFAULT 0,
        shared_memes_json TEXT,
        PRIMARY KEY (chat_id, sender_id)
      );
      CREATE TABLE IF NOT EXISTS wechat_followups (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        target_sender_id TEXT NOT NULL,
        target_sender_name TEXT,
        topic TEXT NOT NULL,
        time_cue TEXT NOT NULL,
        source_text TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_followups_due ON wechat_followups(status, due_at);
      CREATE TABLE IF NOT EXISTS wechat_member_aliases (
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, sender_id, alias)
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_member_aliases_lookup ON wechat_member_aliases(chat_id, alias);
      CREATE TABLE IF NOT EXISTS wechat_member_memory (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        slot_key TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        source_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_member_memory_lookup ON wechat_member_memory(chat_id, sender_id, kind, expires_at);
      CREATE TABLE IF NOT EXISTS wechat_group_task_usage (
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        date_key TEXT NOT NULL,
        task_type TEXT NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_id, sender_id, date_key, task_type)
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_group_task_usage_lookup ON wechat_group_task_usage(chat_id, sender_id, task_type, date_key);
    `);
    const columns = this.db.prepare('PRAGMA table_info(wechat_followups)').all() as { name: string }[];
    if (!columns.some(c => c.name === 'source_id')) this.db.exec('ALTER TABLE wechat_followups ADD COLUMN source_id TEXT');
    if (!columns.some(c => c.name === 'retry_at')) this.db.exec('ALTER TABLE wechat_followups ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0');
  }

  recordInteraction(
    chatId: string,
    senderId: string,
    displayName?: string,
    opts: { isDirectOrMention?: boolean; isPat?: boolean; sharedMeme?: string; now?: number } = {},
  ): SocialGraphProfile {
    const c = chatId.trim();
    const s = senderId.trim();
    const now = opts.now ?? Date.now();
    const existing = this.getProfile(c, s);
    const delta = (opts.isDirectOrMention ? 5 : 3) + (opts.isPat ? 4 : 0);
    const nextScore = Math.min(100, (existing ? existing.familiarityScore : 12) + delta);
    const nextCount = (existing?.interactionCount ?? 0) + 1;
    const memes = existing ? [...existing.sharedMemes] : [];
    if (opts.sharedMeme?.trim() && !memes.includes(opts.sharedMeme.trim())) {
      memes.push(opts.sharedMeme.trim());
      if (memes.length > 10) memes.shift();
    }

    this.db.prepare(`
      INSERT INTO wechat_social_graph (
        chat_id, sender_id, display_name, familiarity_score, interaction_count, last_interaction_at, shared_memes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, sender_id) DO UPDATE SET
        display_name = COALESCE(excluded.display_name, wechat_social_graph.display_name),
        familiarity_score = excluded.familiarity_score,
        interaction_count = excluded.interaction_count,
        last_interaction_at = excluded.last_interaction_at,
        shared_memes_json = excluded.shared_memes_json
    `).run(c, s, displayName?.trim() || null, nextScore, nextCount, now, JSON.stringify(memes));

    return this.getProfile(c, s)!;
  }

  getProfile(chatId: string, senderId: string): SocialGraphProfile | null {
    const row = this.db.prepare(
      'SELECT * FROM wechat_social_graph WHERE chat_id = ? AND sender_id = ? LIMIT 1',
    ).get(chatId.trim(), senderId.trim()) as RawGraphRow | undefined;
    return row ? toProfile(row) : null;
  }

  buildToneHint(chatId: string, senderId: string): string | null {
    const profile = this.getProfile(chatId, senderId);
    if (!profile) return null;
    const label = profile.displayName || profile.senderId;
    if (profile.tier === 'close') {
      const memeNote = profile.sharedMemes.length > 0 ? `（共同梗：${profile.sharedMemes.slice(-3).join('、')}）` : '';
      return `[熟人度: 铁子/熟人 (${profile.familiarityScore}/100)] 对 ${label} 可自然亲近、适度调侃互怼${memeNote}。`;
    }
    if (profile.tier === 'acquaintance') {
      return `[熟人度: 熟络朋友 (${profile.familiarityScore}/100)] 对 ${label} 保持轻松自然、友好接话。`;
    }
    return `[熟人度: 新朋友 (${profile.familiarityScore}/100)] 对 ${label} 保持礼貌客气与分寸感，不过度自来熟。`;
  }

  scheduleCommitment(
    chatId: string,
    commitment: ExtractedFutureCommitment,
    now = Date.now(),
    sourceDocumentId: string | null = null,
  ): WeChatFollowUpRecord {
    const c = chatId.trim();
    const existing = this.db.prepare(`
      SELECT * FROM wechat_followups
      WHERE chat_id = ? AND target_sender_id = ? AND topic = ? AND due_at = ?
      LIMIT 1
    `).get(c, commitment.senderId.trim(), commitment.topic.trim(), commitment.dueAtMs) as RawFollowUpRow | undefined;
    if (existing) return toFollowUp(existing);

    const id = `fup_${randomUUID().slice(0, 12)}`;
    this.db.prepare(`
      INSERT INTO wechat_followups (
        id, chat_id, target_sender_id, target_sender_name, topic, time_cue, source_text, due_at, created_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      id,
      c,
      commitment.senderId.trim(),
      commitment.senderName?.trim() || null,
      commitment.topic.trim(),
      commitment.timeCue.trim(),
      commitment.sourceText.trim(),
      commitment.dueAtMs,
      now,
    );
    this.db.prepare('UPDATE wechat_followups SET source_id = ? WHERE id = ?').run(sourceDocumentId, id);
    const row = this.db.prepare('SELECT * FROM wechat_followups WHERE id = ? LIMIT 1').get(id) as unknown as RawFollowUpRow;
    return toFollowUp(row);
  }

  /**
   * Lists due cross-day follow-up items (`due_at <= now`), expiring any stale ones > 48h overdue.
   */
  listDueFollowUps(now = Date.now(), chatId?: string): WeChatFollowUpRecord[] {
    const expireCutoff = now - 48 * 3_600_000;
    this.db.prepare(`
      UPDATE wechat_followups SET status = 'expired'
      WHERE status = 'pending' AND due_at < ?
    `).run(expireCutoff);

    const rows = chatId?.trim()
      ? (this.db.prepare(`
          SELECT * FROM wechat_followups
          WHERE status = 'pending' AND due_at <= ? AND retry_at <= ? AND chat_id = ?
          ORDER BY due_at ASC
          LIMIT 10
        `).all(now, now, chatId.trim()) as unknown as RawFollowUpRow[])
      : (this.db.prepare(`
          SELECT * FROM wechat_followups
          WHERE status = 'pending' AND due_at <= ? AND retry_at <= ?
          ORDER BY due_at ASC
          LIMIT 10
        `).all(now, now) as unknown as RawFollowUpRow[]);

    return rows.map(toFollowUp);
  }

  markFollowUpSent(id: string): void {
    this.db.prepare(`UPDATE wechat_followups SET status = 'sent' WHERE id = ?`).run(id);
  }

  claimFollowUp(id: string): boolean {
    return this.db.prepare("UPDATE wechat_followups SET status = 'sending' WHERE id = ? AND status = 'pending'").run(id).changes === 1;
  }

  getFollowUp(id: string): WeChatFollowUpRecord | null {
    const row = this.db.prepare('SELECT * FROM wechat_followups WHERE id = ?').get(id) as RawFollowUpRow | undefined;
    return row ? toFollowUp(row) : null;
  }

  settleFollowUp(id: string, status: 'pending' | 'unknown' | 'expired', retryAt = 0): void {
    this.db.prepare('UPDATE wechat_followups SET status = ?, retry_at = ? WHERE id = ?').run(status, retryAt, id);
  }

  recoverInterruptedFollowUps(): void {
    this.db.exec("UPDATE wechat_followups SET status = 'unknown' WHERE status = 'sending'");
  }

  listPendingFollowUps(chatId?: string): WeChatFollowUpRecord[] {
    const rows = chatId?.trim()
      ? (this.db.prepare(`
          SELECT * FROM wechat_followups
          WHERE status = 'pending' AND chat_id = ?
          ORDER BY due_at ASC
          LIMIT 20
        `).all(chatId.trim()) as unknown as RawFollowUpRow[])
      : (this.db.prepare(`
          SELECT * FROM wechat_followups
          WHERE status = 'pending'
          ORDER BY due_at ASC
          LIMIT 20
        `).all() as unknown as RawFollowUpRow[]);
    return rows.map(toFollowUp);
  }

  /**
   * Produces a strictly desensitized summary of recent WeChat social growth (counts + generic
   * shared meme themes, with ZERO raw chat_id, wxid, display_name, or private source_text).
   */
  summarizeRecentGrowth(
    sinceMs: number,
    sourceVisible?: (documentId: string) => boolean,
  ): WeChatSocialGrowthSummary {
    const cutoff = Math.max(0, Math.floor(sinceMs));
    const activeRows = this.db.prepare(`
      SELECT familiarity_score, interaction_count, shared_memes_json
      FROM wechat_social_graph
      WHERE last_interaction_at >= ?
      ORDER BY last_interaction_at DESC
      LIMIT 50
    `).all(cutoff) as Array<{ familiarity_score?: number; interaction_count?: number; shared_memes_json?: string | null }>;

    let totalInteractionsInWindow = 0;
    const memeSet = new Set<string>();
    for (const row of activeRows) {
      totalInteractionsInWindow += Math.max(0, Number(row.interaction_count ?? 0));
      if (row.shared_memes_json) {
        try {
          const parsed = JSON.parse(row.shared_memes_json) as unknown[];
          if (Array.isArray(parsed)) {
            for (const m of parsed) {
              if (typeof m === 'string' && m.trim()) memeSet.add(m.trim().slice(0, 40));
            }
          }
        } catch { /* ignore malformed JSON */ }
      }
    }

    const warmRow = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM wechat_social_graph WHERE familiarity_score >= 40
    `).get() as { cnt?: number } | undefined;

    const followUpRows = this.db.prepare(`
      SELECT status, source_id FROM wechat_followups WHERE created_at >= ? OR due_at >= ?
    `).all(cutoff, cutoff) as Array<{ status?: string; source_id?: string | null }>;

    let completedFollowUpsCount = 0;
    let pendingFollowUpsCount = 0;
    for (const row of followUpRows) {
      if (row.source_id && sourceVisible?.(row.source_id) === false) continue;
      if (row.status === 'sent') completedFollowUpsCount += 1;
      else if (row.status === 'pending') pendingFollowUpsCount += 1;
    }

    return {
      activeContactsCount: activeRows.length,
      totalInteractionsInWindow,
      warmOrCloseFriendsCount: Number(warmRow?.cnt ?? 0),
      completedFollowUpsCount,
      pendingFollowUpsCount,
      sharedMemeHighlights: [...memeSet].slice(0, 4),
    };
  }

  getProactiveState(chatId: string): WeChatProactiveState {
    return (this.db.prepare('SELECT * FROM wechat_proactive_state WHERE chat_id = ?').get(chatId) as unknown as WeChatProactiveState | undefined)
      ?? { chat_id: chatId, last_proactive_at: 0, daily_day: '', daily_count: 0, consecutive_unanswered: 0, backoff_until: 0, energy_level: 1 };
  }

  listProactiveStates(): WeChatProactiveState[] {
    return this.db.prepare('SELECT * FROM wechat_proactive_state ORDER BY chat_id').all() as unknown as WeChatProactiveState[];
  }

  saveProactiveState(state: WeChatProactiveState): void {
    this.db.prepare(`INSERT INTO wechat_proactive_state VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET last_proactive_at=excluded.last_proactive_at, daily_day=excluded.daily_day,
      daily_count=excluded.daily_count, consecutive_unanswered=excluded.consecutive_unanswered,
      backoff_until=excluded.backoff_until, energy_level=excluded.energy_level`)
      .run(state.chat_id, state.last_proactive_at, state.daily_day, state.daily_count, state.consecutive_unanswered, state.backoff_until, state.energy_level);
  }

  addOpenLoop(chatId: string, topic: string, now = Date.now(), sourceId: string | null = null): void {
    const text = topic.trim().slice(0, 240);
    if (!isCleanOpenLoopText(text)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE wechat_open_loops SET status='expired' WHERE status='open' AND expires_at <= ?").run(now);
      const existing = this.db.prepare("SELECT id FROM wechat_open_loops WHERE chat_id=? AND topic=? AND status='open'").get(chatId, text);
      if (!existing) this.db.prepare('INSERT INTO wechat_open_loops VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(`loop_${randomUUID()}`, chatId, text, now, now + OPEN_LOOP_TTL_MS, 'open', sourceId);
      this.db.prepare(`UPDATE wechat_open_loops SET status='expired' WHERE chat_id=? AND status='open' AND id NOT IN
        (SELECT id FROM wechat_open_loops WHERE chat_id=? AND status='open' ORDER BY created_at DESC, rowid DESC LIMIT 3)`).run(chatId, chatId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  listOpenLoops(chatId: string, now = Date.now(), visible?: (id: string) => boolean): WeChatOpenLoop[] {
    this.db.prepare("UPDATE wechat_open_loops SET status='expired' WHERE status='open' AND expires_at<=?").run(now);
    return (this.db.prepare("SELECT * FROM wechat_open_loops WHERE chat_id=? AND status='open' AND expires_at>? ORDER BY created_at DESC LIMIT 3")
      .all(chatId, now) as unknown as WeChatOpenLoop[]).filter(loop => isCleanOpenLoopText(loop.topic) && (!loop.source_id || visible?.(loop.source_id) !== false));
  }

  closeOpenLoop(id: string, chatId: string): void {
    this.db.prepare("UPDATE wechat_open_loops SET status='closed' WHERE id=? AND chat_id=? AND status='open'").run(id, chatId);
  }

  recordMemberAlias(chatId: string, senderId: string, alias?: string | null, now = Date.now()): void {
    const c = chatId.trim();
    const s = senderId.trim();
    const a = alias?.trim().slice(0, 48);
    if (!c || !s || !a || a === s) return;
    this.db.prepare(`
      INSERT INTO wechat_member_aliases (chat_id, sender_id, alias, last_seen_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id, sender_id, alias) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(c, s, a, now);
  }

  resolveSenderByAlias(chatId: string, alias: string): string | null {
    const c = chatId.trim();
    const a = alias.trim();
    if (!c || !a) return null;
    const hit = this.db.prepare(`
      SELECT sender_id FROM wechat_member_aliases
      WHERE chat_id = ? AND LOWER(alias) = LOWER(?)
      ORDER BY last_seen_at DESC
      LIMIT 1
    `).get(c, a) as { sender_id?: string } | undefined;
    if (hit?.sender_id) return hit.sender_id;
    const graphHit = this.db.prepare(`
      SELECT sender_id FROM wechat_social_graph
      WHERE chat_id = ? AND (sender_id = ? OR LOWER(display_name) = LOWER(?))
      ORDER BY last_interaction_at DESC
      LIMIT 1
    `).get(c, a, a) as { sender_id?: string } | undefined;
    return graphHit?.sender_id ?? null;
  }

  getMemberAliases(chatId: string, senderId: string): string[] {
    const rows = this.db.prepare(`
      SELECT alias FROM wechat_member_aliases
      WHERE chat_id = ? AND sender_id = ?
      ORDER BY last_seen_at DESC
      LIMIT 6
    `).all(chatId.trim(), senderId.trim()) as Array<{ alias?: string }>;
    return rows.map((r) => String(r.alias ?? '').trim()).filter(Boolean);
  }

  /** Lists known display names and aliases for all members seen in a chat (for non-@ vocative detection). */
  listChatMemberAliases(chatId: string, limit = 30): Array<{ senderId: string; names: string[] }> {
    const c = chatId.trim();
    if (!c) return [];
    const bySender = new Map<string, Set<string>>();
    const add = (senderId: string, name?: string | null) => {
      const sid = senderId.trim();
      const n = String(name ?? '').trim();
      if (!sid || !n) return;
      let set = bySender.get(sid);
      if (!set) {
        set = new Set<string>();
        bySender.set(sid, set);
      }
      set.add(n);
    };
    const graphRows = this.db.prepare(`
      SELECT sender_id, display_name FROM wechat_social_graph
      WHERE chat_id = ? AND display_name IS NOT NULL
      ORDER BY last_interaction_at DESC
      LIMIT ?
    `).all(c, Math.max(1, limit)) as Array<{ sender_id?: string; display_name?: string }>;
    for (const row of graphRows) add(String(row.sender_id ?? ''), row.display_name);
    const aliasRows = this.db.prepare(`
      SELECT sender_id, alias FROM wechat_member_aliases
      WHERE chat_id = ?
      ORDER BY last_seen_at DESC
      LIMIT ?
    `).all(c, Math.max(1, limit * 3)) as Array<{ sender_id?: string; alias?: string }>;
    for (const row of aliasRows) add(String(row.sender_id ?? ''), row.alias);
    return [...bySender.entries()].map(([senderId, set]) => ({ senderId, names: [...set] }));
  }

  pruneExpiredMemberMemory(now = Date.now()): number {
    const res = this.db.prepare('DELETE FROM wechat_member_memory WHERE expires_at <= ?').run(now);
    return Number(res.changes ?? 0);
  }

  /**
   * Records a member's meaningful utterance into their scoped L1 rolling chain (cap 6, 8h TTL),
   * plus extracts & upserts any L2 short-lived plans (cap 3, ~6h TTL) and L3 stable traits (cap 8, 21d TTL).
   */
  recordMemberUtterance(
    chatId: string,
    senderId: string,
    displayName: string | undefined,
    rawText: string,
    opts: { now?: number; sourceId?: string | null; mentionedAlias?: string } = {},
  ): void {
    const c = chatId.trim();
    const s = senderId.trim();
    if (!c || !s || s === '__xi_self__') return;
    const now = opts.now ?? Date.now();
    if (displayName?.trim()) this.recordMemberAlias(c, s, displayName, now);
    if (opts.mentionedAlias?.trim()) this.recordMemberAlias(c, s, opts.mentionedAlias, now);

    const signals = extractMemberMemorySignals(rawText, now);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM wechat_member_memory WHERE expires_at <= ?').run(now);

      // L1: Rolling recent utterances (cap 6, 8h TTL)
      if (signals.utterance) {
        const dup = this.db.prepare(`
          SELECT id FROM wechat_member_memory
          WHERE chat_id = ? AND sender_id = ? AND kind = 'utterance' AND content = ?
          LIMIT 1
        `).get(c, s, signals.utterance) as { id?: string } | undefined;
        if (dup?.id) {
          this.db.prepare('UPDATE wechat_member_memory SET updated_at = ?, expires_at = ? WHERE id = ?')
            .run(now, now + MEMBER_UTTERANCE_TTL_MS, dup.id);
        } else {
          this.db.prepare(`
            INSERT INTO wechat_member_memory (id, chat_id, sender_id, kind, slot_key, content, created_at, updated_at, expires_at, source_id)
            VALUES (?, ?, ?, 'utterance', NULL, ?, ?, ?, ?, ?)
          `).run(`mm_${randomUUID().slice(0, 12)}`, c, s, signals.utterance, now, now, now + MEMBER_UTTERANCE_TTL_MS, opts.sourceId ?? null);
        }
        this.db.prepare(`
          DELETE FROM wechat_member_memory
          WHERE chat_id = ? AND sender_id = ? AND kind = 'utterance'
            AND id NOT IN (
              SELECT id FROM wechat_member_memory
              WHERE chat_id = ? AND sender_id = ? AND kind = 'utterance'
              ORDER BY updated_at DESC, rowid DESC
              LIMIT ?
            )
        `).run(c, s, c, s, MEMBER_UTTERANCE_CAP);
      }

      // L2: Short-lived same-day plans (slot overwrite + cap 3)
      for (const plan of signals.plans) {
        const existingSlot = this.db.prepare(`
          SELECT id FROM wechat_member_memory
          WHERE chat_id = ? AND sender_id = ? AND kind = 'ephemeral_plan' AND slot_key = ?
          LIMIT 1
        `).get(c, s, plan.slotKey) as { id?: string } | undefined;
        if (existingSlot?.id) {
          this.db.prepare('UPDATE wechat_member_memory SET content = ?, updated_at = ?, expires_at = ?, source_id = COALESCE(?, source_id) WHERE id = ?')
            .run(plan.content, now, plan.expiresAt, opts.sourceId ?? null, existingSlot.id);
        } else {
          this.db.prepare(`
            INSERT INTO wechat_member_memory (id, chat_id, sender_id, kind, slot_key, content, created_at, updated_at, expires_at, source_id)
            VALUES (?, ?, ?, 'ephemeral_plan', ?, ?, ?, ?, ?, ?)
          `).run(`mp_${randomUUID().slice(0, 12)}`, c, s, plan.slotKey, plan.content, now, now, plan.expiresAt, opts.sourceId ?? null);
        }
      }
      if (signals.plans.length > 0) {
        this.db.prepare(`
          DELETE FROM wechat_member_memory
          WHERE chat_id = ? AND sender_id = ? AND kind = 'ephemeral_plan'
            AND id NOT IN (
              SELECT id FROM wechat_member_memory
              WHERE chat_id = ? AND sender_id = ? AND kind = 'ephemeral_plan'
              ORDER BY updated_at DESC, rowid DESC
              LIMIT ?
            )
        `).run(c, s, c, s, MEMBER_PLAN_CAP);
      }

      // L3: Stable preference/trait slots (overwrite on same slot_key + 21d sliding refresh + cap 8)
      for (const trait of signals.traits) {
        const existingSlot = this.db.prepare(`
          SELECT id FROM wechat_member_memory
          WHERE chat_id = ? AND sender_id = ? AND kind = 'trait' AND slot_key = ?
          LIMIT 1
        `).get(c, s, trait.slotKey) as { id?: string } | undefined;
        if (existingSlot?.id) {
          this.db.prepare('UPDATE wechat_member_memory SET content = ?, updated_at = ?, expires_at = ?, source_id = COALESCE(?, source_id) WHERE id = ?')
            .run(trait.content, now, now + MEMBER_TRAIT_TTL_MS, opts.sourceId ?? null, existingSlot.id);
        } else {
          this.db.prepare(`
            INSERT INTO wechat_member_memory (id, chat_id, sender_id, kind, slot_key, content, created_at, updated_at, expires_at, source_id)
            VALUES (?, ?, ?, 'trait', ?, ?, ?, ?, ?, ?)
          `).run(`mt_${randomUUID().slice(0, 12)}`, c, s, trait.slotKey, trait.content, now, now, now + MEMBER_TRAIT_TTL_MS, opts.sourceId ?? null);
        }
      }
      if (signals.traits.length > 0) {
        this.db.prepare(`
          DELETE FROM wechat_member_memory
          WHERE chat_id = ? AND sender_id = ? AND kind = 'trait'
            AND id NOT IN (
              SELECT id FROM wechat_member_memory
              WHERE chat_id = ? AND sender_id = ? AND kind = 'trait'
              ORDER BY updated_at DESC, rowid DESC
              LIMIT ?
            )
        `).run(c, s, c, s, MEMBER_TRAIT_CAP);
      }

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getMemberMemoryContext(
    chatId: string,
    senderIds: readonly string[],
    now = Date.now(),
    sourceVisible?: (id: string) => boolean,
  ): MemberMemorySummary[] {
    const c = chatId.trim();
    const uniqueIds = [...new Set(senderIds.map((s) => s.trim()).filter((s) => s && s !== '__xi_self__'))].slice(0, 5);
    if (!c || uniqueIds.length === 0) return [];
    this.pruneExpiredMemberMemory(now);

    const out: MemberMemorySummary[] = [];
    for (const sid of uniqueIds) {
      const profile = this.getProfile(c, sid);
      const aliases = this.getMemberAliases(c, sid);
      const displayName = profile?.displayName || aliases[0] || sid;
      const rows = (this.db.prepare(`
        SELECT * FROM wechat_member_memory
        WHERE chat_id = ? AND sender_id = ? AND expires_at > ?
        ORDER BY updated_at DESC
        LIMIT 20
      `).all(c, sid, now) as Array<{
        kind: string;
        content: string;
        source_id?: string | null;
      }>).filter((r) => !r.source_id || sourceVisible?.(r.source_id) !== false);

      const traits = rows.filter((r) => r.kind === 'trait').map((r) => r.content).slice(0, 3);
      const plans = rows.filter((r) => r.kind === 'ephemeral_plan').map((r) => r.content).slice(0, 2);
      const recentUtterances = rows.filter((r) => r.kind === 'utterance').map((r) => r.content).slice(0, 4);
      if (traits.length > 0 || plans.length > 0 || recentUtterances.length > 0 || aliases.length > 1) {
        out.push({ senderId: sid, displayName, aliases, traits, plans, recentUtterances });
      }
    }
    return out;
  }

  formatMemberMemoriesForPrompt(
    chatId: string,
    senderIds: readonly string[],
    now = Date.now(),
    sourceVisible?: (id: string) => boolean,
  ): string | null {
    const summaries = this.getMemberMemoryContext(chatId, senderIds, now, sourceVisible);
    if (summaries.length === 0) return null;
    const lines: string[] = [];
    for (const s of summaries.slice(0, 4)) {
      const extraAliases = s.aliases.filter((a) => a !== s.displayName).slice(0, 2);
      const header = extraAliases.length > 0 ? `${s.displayName}(别名:${extraAliases.join('/')})` : s.displayName;
      const parts: string[] = [];
      if (s.traits.length > 0) parts.push(`特点:${s.traits.join('、')}`);
      if (s.plans.length > 0) parts.push(`近况:${s.plans.join('；')}`);
      if (s.recentUtterances.length > 0) parts.push(`刚聊过:${s.recentUtterances.slice(0, 2).join(' / ')}`);
      if (parts.length > 0) lines.push(`- ${header}: ${parts.join(' | ')}`);
    }
    return lines.length > 0 ? `[活跃群友记忆链 · 仅用于自然认人与接梗，严禁生硬背诵]\n${lines.join('\n')}` : null;
  }

  getGroupTaskUsage(
    chatId: string,
    senderId: string,
    dateKey: string,
    taskType: string,
  ): { usedCount: number; lastUsedAt: number } {
    const c = chatId.trim();
    const s = senderId.trim();
    const d = dateKey.trim();
    const t = taskType.trim();
    if (!c || !s || !d || !t) return { usedCount: 0, lastUsedAt: 0 };
    const row = this.db.prepare(`
      SELECT used_count, last_used_at
      FROM wechat_group_task_usage
      WHERE chat_id = ? AND sender_id = ? AND date_key = ? AND task_type = ?
    `).get(c, s, d, t) as { used_count?: number; last_used_at?: number } | undefined;
    return {
      usedCount: Number(row?.used_count ?? 0),
      lastUsedAt: Number(row?.last_used_at ?? 0),
    };
  }

  recordGroupTaskUsage(
    chatId: string,
    senderId: string,
    dateKey: string,
    taskType: string,
    now = Date.now(),
  ): { usedCount: number; lastUsedAt: number } {
    const c = chatId.trim();
    const s = senderId.trim();
    const d = dateKey.trim();
    const t = taskType.trim();
    if (!c || !s || !d || !t) return { usedCount: 0, lastUsedAt: 0 };
    this.db.prepare(`
      INSERT INTO wechat_group_task_usage (chat_id, sender_id, date_key, task_type, used_count, last_used_at)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(chat_id, sender_id, date_key, task_type)
      DO UPDATE SET used_count = used_count + 1, last_used_at = excluded.last_used_at
    `).run(c, s, d, t, now);
    return this.getGroupTaskUsage(c, s, d, t);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Desensitized Presence Sync (Plan §6.5 #5):
 * Synthesizes a privacy-safe lifestyle mood cue from desktop pet context without ever exposing
 * app names, window titles, private messengers, or owner schedules to external chats.
 */
export function formatSanitizedPresenceHint(
  snapshot: DesktopSnapshot | null | undefined,
  pomodoro: PomodoroSession | null | undefined,
  now = new Date(),
): string | null {
  const hour = now.getHours();
  const cues: string[] = [];

  if (hour >= 23 || hour < 6) {
    cues.push('深夜略带一点困意，语气轻柔简短');
  } else if (hour >= 6 && hour < 9) {
    cues.push('现在是早上，正常自然聊');
  } else if (hour >= 13 && hour < 15) {
    cues.push('现在是下午时段，语气自然随意即可，别刻意提“犯懒”或说教喝水');
  }

  if (pomodoro?.active) {
    cues.push('正安静陪着做专注，回复利落不啰嗦');
  } else if (snapshot && snapshot.category !== 'private' && snapshot.category !== 'unknown') {
    if (snapshot.category === 'coding' || snapshot.category === 'writing' || snapshot.category === 'creative') {
      if (snapshot.continuousCodingMinutes >= 45 || snapshot.sameAppMinutes >= 45) {
        cues.push('刚忙完一阵，稍微放松透气中');
      }
    } else if (snapshot.category === 'entertainment') {
      cues.push('正在摸鱼放松，心情轻松');
    }
    if (snapshot.nowPlaying) {
      cues.push('耳边正放着歌，氛围轻松');
    }
  }

  if (cues.length === 0) return null;
  return `[生活状态同步 · 已脱敏]: ${cues.slice(0, 2).join('，')}。（严禁向群友透露具体应用或私人作息细节）`;
}
