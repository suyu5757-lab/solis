/**
 * Bi-Temporal Interest Graph Store (`interest-graph.sqlite`, Phase G2 + G3 + G4):
 * - Implements the exact 5-table schema (`interest_nodes`, `exploration_frontier`,
 *   `source_reputation`, `filter_audit_log`, `filter_rule_proposals`) plus `interest_reflections`
 *   (Reflection Tree) and `aesthetic_recipes` (G3 Anime Studio procedural skill library).
 * - Graphiti-inspired bi-temporal validity (`valid_from`, `valid_until`, `supersedes_id`)
 *   and Mem0-style write conflict resolution (`ADD` / `UPDATE` / `INVALIDATE` / `NOOP`).
 * - Strictly confined to `self-growth`; never touches `user-relationship`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { assertGrowthDomainAllowed } from './constitution-lock.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type InterestCategory = 'aesthetic' | 'anime' | 'life' | 'science' | 'creative' | 'light_tech' | 'meme';
export type InterestStance = 'curious' | 'fond' | 'inspired' | 'archived';
export type FrontierOrigin = 'graph_deepen' | 'seed_discovery' | 'chat_blindspot';
export type SourceTier = 'tier1_curated' | 'tier2_isolated' | 'discovered_probation';
export type SourceType = 'rss' | 'blog' | 'douyin_readonly' | 'community';
export type SourceStatus = 'active' | 'paused' | 'blocked';
export type FilterStage = 'L0' | 'L1' | 'L2' | 'L3' | 'user_feedback';
export type ProposalType = 'block_domain' | 'add_regex' | 'add_keyword' | 'adjust_threshold';
export type ProposalStatus = 'pending' | 'auto_applied' | 'approved' | 'rejected';
export type StoryPoolChannel = 'global_story_rss' | 'hn_human_ai' | 'zh_narrative_rss' | 'zh_hot_conflict';
export type StoryPoolLanguage = 'zh' | 'en';
export type StoryPoolEraScope = 'ancient' | 'modern';
export type StoryPoolRegionScope = 'china' | 'global';
export type StoryPoolPillarHint = 'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought';
export type StoryPoolStatus =
  | 'new'
  | 'triaged_pass'
  | 'triaged_reject'
  | 'reserved'
  | 'published'
  | 'rejected_curator'
  | 'rejected_script_qa'
  | 'rejected_visual_qa';

export interface DouyinStoryPoolItem {
  id: string;
  title: string;
  source_channel: StoryPoolChannel;
  source_name: string;
  source_url: string;
  url_hash: string;
  language: StoryPoolLanguage;
  char_count: number;
  era_scope: StoryPoolEraScope;
  region_scope: StoryPoolRegionScope;
  full_text: string;
  summary_zh: string;
  pillar_hint: StoryPoolPillarHint | null;
  story_score: number;
  hook_angle: string;
  status: StoryPoolStatus;
  reject_reason: string | null;
  task_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface InterestNode {
  id: string;
  topic: string;
  category: InterestCategory;
  summary: string;
  stance: InterestStance;
  importance: number;
  valid_from: number;
  valid_until: number | null;
  supersedes_id: string | null;
  source_id: string;
  source_url_hash: string;
  source_url?: string | null;
  quarantine_until: number | null;
  created_at: number;
}

export interface FrontierItem {
  id: string;
  query_term: string;
  origin: FrontierOrigin;
  parent_node_id: string | null;
  priority: number;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'blocked';
  created_at: number;
  expires_at: number;
}

export interface SourceReputation {
  source_id: string;
  name: string;
  tier: SourceTier;
  source_type: SourceType;
  endpoint: string;
  trust_score: number;
  pass_count: number;
  toxic_block_count: number;
  slop_block_count: number;
  injection_block_count: number;
  status: SourceStatus;
  last_fetched_at: number | null;
  updated_at: number;
}

export interface FilterAuditEntry {
  id: string;
  source_id: string;
  stage: FilterStage;
  reason_code: string;
  toxicity_score: number | null;
  slop_score: number | null;
  injection_risk: number | null;
  value_score: number | null;
  title_snippet: string | null;
  created_at: number;
}

export interface FilterRuleProposal {
  id: string;
  proposal_type: ProposalType;
  payload_json: string;
  evidence_count: number;
  rationale: string;
  status: ProposalStatus;
  created_at: number;
  resolved_at: number | null;
}

export interface InterestReflection {
  id: string;
  category: InterestCategory;
  topic_cluster: string;
  insight: string;
  source_node_ids: string[];
  domain: 'self-growth';
  created_at: number;
}

export interface AestheticRecipe {
  id: string;
  title: string;
  lighting: string;
  palette: string;
  composition: string;
  style_keywords: string[];
  negative_keywords: string[];
  source_id: string;
  source_tag: string;
  weight: number;
  save_count: number;
  created_at: number;
  updated_at: number;
}

export type MemoryResolutionAction = 'ADD' | 'UPDATE' | 'INVALIDATE' | 'NOOP';

export interface UpsertNodeInput {
  topic: string;
  category: InterestCategory;
  summary: string;
  stance?: InterestStance;
  importance?: number;
  sourceId: string;
  sourceUrl: string;
  quarantineUntil?: number | null;
  /** Optional explicit conflict resolver (Mem0-style). Defaults to deterministic similarity resolver. */
  resolver?: (candidate: { topic: string; summary: string; stance: InterestStance }, topMatches: InterestNode[]) => {
    action: MemoryResolutionAction;
    targetNodeId?: string;
    mergedSummary?: string;
  };
}

export interface UpsertNodeResult {
  action: MemoryResolutionAction;
  node: InterestNode;
  supersededNodeId?: string;
}

export function hashSourceUrl(url: string): string {
  return createHash('sha256').update(url.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 32);
}

function tokenize(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const tokens = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/.test(part)) {
      for (let i = 0; i < part.length; i++) {
        tokens.add(part[i]!);
        if (i + 1 < part.length) tokens.add(part.slice(i, i + 2));
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

function jaccardSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const item of ta) if (tb.has(item)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

export class InterestGraphStore {
  private readonly db: DatabaseSyncType;
  private readonly now: () => number;

  constructor(dbPath: string, opts?: { now?: () => number }) {
    this.now = opts?.now ?? (() => Date.now());
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
    this.migrate();
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS interest_nodes (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        category TEXT NOT NULL,
        summary TEXT NOT NULL,
        stance TEXT DEFAULT 'curious',
        importance REAL NOT NULL DEFAULT 0.5,
        valid_from INTEGER NOT NULL,
        valid_until INTEGER,
        supersedes_id TEXT,
        source_id TEXT NOT NULL,
        source_url_hash TEXT NOT NULL,
        quarantine_until INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_interest_nodes_active ON interest_nodes(valid_until, category, created_at);
      CREATE INDEX IF NOT EXISTS idx_interest_nodes_url_hash ON interest_nodes(source_url_hash);

      CREATE TABLE IF NOT EXISTS exploration_frontier (
        id TEXT PRIMARY KEY,
        query_term TEXT NOT NULL,
        origin TEXT NOT NULL,
        parent_node_id TEXT,
        priority REAL NOT NULL DEFAULT 0.5,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_frontier_status ON exploration_frontier(status, origin, priority DESC);

      CREATE TABLE IF NOT EXISTS source_reputation (
        source_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        tier TEXT NOT NULL,
        source_type TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        trust_score INTEGER NOT NULL DEFAULT 100,
        pass_count INTEGER NOT NULL DEFAULT 0,
        toxic_block_count INTEGER NOT NULL DEFAULT 0,
        slop_block_count INTEGER NOT NULL DEFAULT 0,
        injection_block_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        last_fetched_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS filter_audit_log (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        toxicity_score REAL,
        slop_score REAL,
        injection_risk REAL,
        value_score REAL,
        title_snippet TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_filter_audit_created ON filter_audit_log(created_at DESC, stage);

      CREATE TABLE IF NOT EXISTS filter_rule_proposals (
        id TEXT PRIMARY KEY,
        proposal_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        evidence_count INTEGER NOT NULL DEFAULT 1,
        rationale TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS interest_reflections (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        topic_cluster TEXT NOT NULL,
        insight TEXT NOT NULL,
        source_node_ids_json TEXT NOT NULL,
        domain TEXT NOT NULL DEFAULT 'self-growth',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS aesthetic_recipes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        lighting TEXT NOT NULL,
        palette TEXT NOT NULL,
        composition TEXT NOT NULL,
        style_keywords_json TEXT NOT NULL,
        negative_keywords_json TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_tag TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        save_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS creator_topic_consumption (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        track TEXT NOT NULL DEFAULT 'douyin-companion',
        task_id TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'reserved',
        post_id TEXT,
        consumed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(track, task_id, node_id)
      );

      CREATE INDEX IF NOT EXISTS idx_creator_consumption_node ON creator_topic_consumption(track, node_id, status);
      CREATE INDEX IF NOT EXISTS idx_creator_consumption_recent ON creator_topic_consumption(track, status, consumed_at DESC);

      CREATE TABLE IF NOT EXISTS douyin_story_pool (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source_channel TEXT NOT NULL,
        source_name TEXT NOT NULL,
        source_url TEXT NOT NULL,
        url_hash TEXT NOT NULL UNIQUE,
        language TEXT NOT NULL DEFAULT 'zh',
        char_count INTEGER NOT NULL DEFAULT 0,
        era_scope TEXT NOT NULL DEFAULT 'modern',
        region_scope TEXT NOT NULL DEFAULT 'china',
        full_text TEXT NOT NULL,
        summary_zh TEXT NOT NULL DEFAULT '',
        pillar_hint TEXT,
        story_score REAL NOT NULL DEFAULT 0,
        hook_angle TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new',
        reject_reason TEXT,
        task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_story_pool_ready
        ON douyin_story_pool(status, story_score DESC, created_at DESC);
    `);

    const nodeCols = this.db.prepare('PRAGMA table_info(interest_nodes)').all() as Array<{ name?: string }>;
    if (!nodeCols.some((c) => c.name === 'source_url')) {
      this.db.exec('ALTER TABLE interest_nodes ADD COLUMN source_url TEXT');
    }

    const consumptionCols = this.db.prepare('PRAGMA table_info(creator_topic_consumption)').all() as Array<{ name?: string }>;
    if (!consumptionCols.some((c) => c.name === 'engagement_score')) {
      this.db.exec('ALTER TABLE creator_topic_consumption ADD COLUMN engagement_score REAL');
    }
    if (!consumptionCols.some((c) => c.name === 'content_pillar')) {
      this.db.exec('ALTER TABLE creator_topic_consumption ADD COLUMN content_pillar TEXT');
    }
  }

  // ==================== Source Reputation ====================

  registerSource(input: {
    sourceId: string;
    name: string;
    tier: SourceTier;
    sourceType: SourceType;
    endpoint: string;
    trustScore?: number;
  }): SourceReputation {
    const ts = this.now();
    const existing = this.getSource(input.sourceId);
    if (existing) return existing;
    const score = Math.max(0, Math.min(100, Math.round(input.trustScore ?? 100)));
    const status: SourceStatus = score < 30 ? 'blocked' : score < 60 ? 'paused' : 'active';
    this.db.prepare(`
      INSERT INTO source_reputation (
        source_id, name, tier, source_type, endpoint, trust_score,
        pass_count, toxic_block_count, slop_block_count, injection_block_count,
        status, last_fetched_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, NULL, ?)
    `).run(input.sourceId, input.name, input.tier, input.sourceType, input.endpoint, score, status, ts);
    return this.getSource(input.sourceId)!;
  }

  getSource(sourceId: string): SourceReputation | null {
    const row = this.db.prepare('SELECT * FROM source_reputation WHERE source_id = ?').get(sourceId) as Record<string, unknown> | undefined;
    return row ? (row as unknown as SourceReputation) : null;
  }

  listSources(filter?: { tier?: SourceTier; status?: SourceStatus }): SourceReputation[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.tier) { clauses.push('tier = ?'); params.push(filter.tier); }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM source_reputation ${where} ORDER BY trust_score DESC, updated_at DESC`).all(...params);
    return rows as unknown as SourceReputation[];
  }

  /** Finds any registered source (active, paused, or blocked) matching a normalized hostname. */
  findSourceByHostname(hostname: string): SourceReputation | null {
    const needle = hostname.trim().toLowerCase().replace(/^www\./, '');
    if (!needle) return null;
    for (const src of this.listSources()) {
      try {
        const host = new URL(src.endpoint).hostname.toLowerCase().replace(/^www\./, '');
        if (host === needle) return src;
      } catch { /* ignore */ }
    }
    return null;
  }

  /** Counts auto-discovered sources created/updated since a timestamp (enforces daily new-domain quota). */
  countDiscoveredSourcesSince(sinceMs: number): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM source_reputation WHERE source_id LIKE 'disc-%' AND updated_at >= ?`,
    ).get(sinceMs) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** Counts currently probationary discovered sources. */
  countProbationSources(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM source_reputation WHERE tier = 'discovered_probation' AND status != 'blocked'`,
    ).get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Half-open cooldown recovery (24h default):
   * Paused `tier1_curated` and `tier2_isolated` sources whose `updated_at` is at least `cooldownMs` old
   * are restored to `trust_score = 62` and `status = 'active'` for a probe pass.
   */
  recoverPausedSources(cooldownMs = 24 * 3_600_000): SourceReputation[] {
    const ts = this.now();
    const cutoff = ts - Math.max(1, cooldownMs);
    const candidates = this.db.prepare(`
      SELECT * FROM source_reputation
      WHERE status = 'paused'
        AND tier IN ('tier1_curated', 'tier2_isolated')
        AND updated_at <= ?
    `).all(cutoff) as unknown as SourceReputation[];
    if (candidates.length === 0) return [];
    const stmt = this.db.prepare(`
      UPDATE source_reputation
      SET trust_score = 62, status = 'active', updated_at = ?
      WHERE source_id = ?
    `);
    const recovered: SourceReputation[] = [];
    for (const src of candidates) {
      stmt.run(ts, src.source_id);
      const updated = this.getSource(src.source_id);
      if (updated) recovered.push(updated);
    }
    return recovered;
  }

  /**
   * Adjusts source trust score dynamically:
   * - pass: +3 (max 100)
   * - l2_low_value: 0 for `tier1_curated`, -1 for `tier2_isolated`, -10 for `discovered_probation`
   * - l1_clickbait / l2_slop: -5 for `tier1_curated` / `tier2_isolated` (floor 45 so they pause instead of blocking), -10 for probation
   * - l2_toxic: -25
   * - l2_injection: -60
   * - user_ban: -80 (forces blocked)
   * Auto-transitions status: <60 -> paused, <30 -> blocked.
   */
  adjustSourceTrust(
    sourceId: string,
    event: 'pass' | 'l1_clickbait' | 'l2_toxic' | 'l2_slop' | 'l2_low_value' | 'l2_injection' | 'user_ban',
    thresholds: { pauseAt?: number; blockAt?: number } = {},
  ): SourceReputation | null {
    const src = this.getSource(sourceId);
    if (!src) return null;
    const pauseAt = thresholds.pauseAt ?? 60;
    const blockAt = thresholds.blockAt ?? 30;
    const isCuratedOrTier2 = src.tier === 'tier1_curated' || src.tier === 'tier2_isolated';
    const isSoftPenalty = event === 'l1_clickbait' || event === 'l2_slop' || event === 'l2_low_value';
    const delta = event === 'pass' ? 3
      : event === 'l2_low_value' ? (src.tier === 'tier1_curated' ? 0 : src.tier === 'tier2_isolated' ? -2 : -10)
        : event === 'l1_clickbait' || event === 'l2_slop' ? (isCuratedOrTier2 ? -5 : -10)
          : event === 'l2_toxic' ? -25
            : event === 'l2_injection' ? -60
              : -80;
    const rawNext = Math.max(0, Math.min(100, src.trust_score + delta));
    const nextScore = isCuratedOrTier2 && isSoftPenalty ? Math.max(45, rawNext) : rawNext;
    const nextStatus: SourceStatus = nextScore < blockAt ? 'blocked' : nextScore < pauseAt ? 'paused' : 'active';
    const passInc = event === 'pass' ? 1 : 0;
    const toxicInc = event === 'l2_toxic' || event === 'user_ban' ? 1 : 0;
    const slopInc = event === 'l1_clickbait' || event === 'l2_slop' || (event === 'l2_low_value' && src.tier !== 'tier1_curated') ? 1 : 0;
    const injInc = event === 'l2_injection' ? 1 : 0;
    const nextPassCount = src.pass_count + passInc;
    const nextToxicCount = src.toxic_block_count + toxicInc;
    const nextInjCount = src.injection_block_count + injInc;
    // Auto-promote clean probationary discovered sources once they sustain >= 3 high-SNR passes & trust >= 85
    const nextTier: SourceTier = src.tier === 'discovered_probation'
      && nextStatus === 'active'
      && nextPassCount >= 3
      && nextScore >= 85
      && nextToxicCount === 0
      && nextInjCount === 0
      ? 'tier1_curated'
      : src.tier;
    const ts = this.now();
    this.db.prepare(`
      UPDATE source_reputation
      SET tier = ?,
          trust_score = ?,
          pass_count = pass_count + ?,
          toxic_block_count = toxic_block_count + ?,
          slop_block_count = slop_block_count + ?,
          injection_block_count = injection_block_count + ?,
          status = ?,
          last_fetched_at = COALESCE(last_fetched_at, ?),
          updated_at = ?
      WHERE source_id = ?
    `).run(nextTier, nextScore, passInc, toxicInc, slopInc, injInc, nextStatus, ts, ts, sourceId);
    return this.getSource(sourceId);
  }

  markSourceFetched(sourceId: string): void {
    const ts = this.now();
    this.db.prepare('UPDATE source_reputation SET last_fetched_at = ?, updated_at = ? WHERE source_id = ?').run(ts, ts, sourceId);
  }

  // ==================== Bi-Temporal Interest Nodes (Mem0 + Graphiti) ====================

  hasSourceUrlHash(url: string): boolean {
    const hash = hashSourceUrl(url);
    const row = this.db.prepare('SELECT 1 FROM interest_nodes WHERE source_url_hash = ? LIMIT 1').get(hash);
    return Boolean(row);
  }

  findTopSimilarActiveNodes(topic: string, summary: string, limit = 3): Array<{ node: InterestNode; score: number }> {
    const active = this.db.prepare('SELECT * FROM interest_nodes WHERE valid_until IS NULL').all() as unknown as InterestNode[];
    const query = `${topic} ${summary}`;
    return active
      .map((node) => ({
        node,
        score: Math.max(jaccardSimilarity(topic, node.topic), jaccardSimilarity(query, `${node.topic} ${node.summary}`)),
      }))
      .filter((entry) => entry.score >= 0.25)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Upserts a distilled interest node using Mem0-style conflict resolution (`ADD`/`UPDATE`/`INVALIDATE`/`NOOP`)
   * and Graphiti-style bi-temporal chaining (`valid_from`, `valid_until`, `supersedes_id`).
   */
  upsertInterestNode(input: UpsertNodeInput): UpsertNodeResult {
    assertGrowthDomainAllowed('self-growth');
    const ts = this.now();
    const stance: InterestStance = input.stance ?? 'curious';
    const importance = Math.max(0, Math.min(1, input.importance ?? 0.6));
    const normalizedSourceUrl = input.sourceUrl.trim().slice(0, 1024) || null;
    const urlHash = hashSourceUrl(input.sourceUrl);

    // Deduplicate exact URL hash
    const existingByHash = this.db.prepare('SELECT * FROM interest_nodes WHERE source_url_hash = ? AND valid_until IS NULL LIMIT 1')
      .get(urlHash) as unknown as InterestNode | undefined;
    if (existingByHash) {
      if (!existingByHash.source_url && normalizedSourceUrl) {
        this.db.prepare('UPDATE interest_nodes SET source_url = ? WHERE id = ?').run(normalizedSourceUrl, existingByHash.id);
        return { action: 'NOOP', node: this.getNode(existingByHash.id)! };
      }
      return { action: 'NOOP', node: existingByHash };
    }

    const topMatches = this.findTopSimilarActiveNodes(input.topic, input.summary, 3);
    let decision: { action: MemoryResolutionAction; targetNodeId?: string; mergedSummary?: string } = { action: 'ADD' };

    if (input.resolver && topMatches.length > 0) {
      decision = input.resolver(
        { topic: input.topic, summary: input.summary, stance },
        topMatches.map((m) => m.node),
      );
    } else if (topMatches.length > 0) {
      const best = topMatches[0]!;
      const topicSim = jaccardSimilarity(input.topic, best.node.topic);
      const summarySim = jaccardSimilarity(input.summary, best.node.summary);
      if (topicSim >= 0.75 && summarySim >= 0.80 && best.node.stance === stance) {
        decision = { action: 'NOOP', targetNodeId: best.node.id };
      } else if (topicSim >= 0.70 && best.node.stance !== stance) {
        decision = { action: 'INVALIDATE', targetNodeId: best.node.id };
      } else if (topicSim >= 0.75 && summarySim < 0.80) {
        decision = {
          action: 'UPDATE',
          targetNodeId: best.node.id,
          mergedSummary: `${best.node.summary}；${input.summary}`.slice(0, 400),
        };
      }
    }

    if (decision.action === 'NOOP' && decision.targetNodeId) {
      const existing = this.getNode(decision.targetNodeId);
      if (existing) return { action: 'NOOP', node: existing };
    }

    if (decision.action === 'UPDATE' && decision.targetNodeId) {
      const existing = this.getNode(decision.targetNodeId);
      if (existing) {
        const merged = (decision.mergedSummary ?? `${existing.summary}；${input.summary}`).slice(0, 400);
        const nextImportance = Math.min(1, Math.max(existing.importance, importance) + 0.05);
        this.db.prepare('UPDATE interest_nodes SET summary = ?, importance = ?, source_url = COALESCE(source_url, ?) WHERE id = ?')
          .run(merged, nextImportance, normalizedSourceUrl, existing.id);
        return { action: 'UPDATE', node: this.getNode(existing.id)! };
      }
    }

    const newId = `node_${randomUUID().slice(0, 12)}`;
    let supersededNodeId: string | undefined;
    if (decision.action === 'INVALIDATE' && decision.targetNodeId) {
      const old = this.getNode(decision.targetNodeId);
      if (old && old.valid_until === null) {
        this.db.prepare('UPDATE interest_nodes SET valid_until = ?, stance = ? WHERE id = ?')
          .run(ts, 'archived', old.id);
        supersededNodeId = old.id;
      }
    }

    this.db.prepare(`
      INSERT INTO interest_nodes (
        id, topic, category, summary, stance, importance,
        valid_from, valid_until, supersedes_id, source_id, source_url_hash, source_url, quarantine_until, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(
      newId,
      input.topic.trim().slice(0, 120),
      input.category,
      input.summary.trim().slice(0, 400),
      stance,
      importance,
      ts,
      supersededNodeId ?? null,
      input.sourceId,
      urlHash,
      normalizedSourceUrl,
      input.quarantineUntil ?? null,
      ts,
    );

    return {
      action: supersededNodeId ? 'INVALIDATE' : 'ADD',
      node: this.getNode(newId)!,
      ...(supersededNodeId ? { supersededNodeId } : {}),
    };
  }

  getNode(id: string): InterestNode | null {
    const row = this.db.prepare('SELECT * FROM interest_nodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? (row as unknown as InterestNode) : null;
  }

  /**
   * Lists interest nodes. When `excludeQuarantined` is true, any node with `quarantine_until > now`
   * is strictly withheld (enforces L3 Quarantine Buffer before WeChat or Desktop expression).
   */
  listNodes(opts?: {
    activeOnly?: boolean;
    excludeQuarantined?: boolean;
    category?: InterestCategory;
    sinceMs?: number;
    limit?: number;
  }): InterestNode[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.activeOnly !== false) clauses.push('valid_until IS NULL');
    if (opts?.excludeQuarantined) {
      clauses.push('(quarantine_until IS NULL OR quarantine_until <= ?)');
      params.push(this.now());
    }
    if (opts?.category) { clauses.push('category = ?'); params.push(opts.category); }
    if (opts?.sinceMs) { clauses.push('created_at >= ?'); params.push(opts.sinceMs); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const rows = this.db.prepare(`SELECT * FROM interest_nodes ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, limit);
    return rows as unknown as InterestNode[];
  }

  /** Returns active node counts across all 7 canonical categories (optionally scoped to `sinceMs`). */
  getCategoryCounts(sinceMs?: number): Record<InterestCategory, number> {
    const counts: Record<InterestCategory, number> = {
      aesthetic: 0,
      anime: 0,
      life: 0,
      science: 0,
      creative: 0,
      light_tech: 0,
      meme: 0,
    };
    const rows = sinceMs !== undefined
      ? (this.db.prepare(
          'SELECT category, COUNT(*) AS cnt FROM interest_nodes WHERE valid_until IS NULL AND created_at >= ? GROUP BY category',
        ).all(sinceMs) as Array<{ category: string; cnt: number }>)
      : (this.db.prepare(
          'SELECT category, COUNT(*) AS cnt FROM interest_nodes WHERE valid_until IS NULL GROUP BY category',
        ).all() as Array<{ category: string; cnt: number }>);
    for (const row of rows) {
      if (row.category in counts) {
        counts[row.category as InterestCategory] = Number(row.cnt);
      }
    }
    return counts;
  }

  /** Lists pending frontier items joined with their parent node's category for diversity-aware scheduling. */
  listPendingFrontierWithCategory(
    origin?: FrontierOrigin,
    limit = 60,
  ): Array<FrontierItem & { parent_category: InterestCategory | null }> {
    const ts = this.now();
    this.db.prepare("UPDATE exploration_frontier SET status = 'skipped' WHERE status = 'pending' AND expires_at <= ?").run(ts);
    if (origin) {
      return this.db.prepare(`
        SELECT f.*, n.category AS parent_category
        FROM exploration_frontier f
        LEFT JOIN interest_nodes n ON f.parent_node_id = n.id
        WHERE f.status = 'pending' AND f.origin = ?
        ORDER BY f.priority DESC, f.created_at ASC
        LIMIT ?
      `).all(origin, limit) as unknown as Array<FrontierItem & { parent_category: InterestCategory | null }>;
    }
    return this.db.prepare(`
      SELECT f.*, n.category AS parent_category
      FROM exploration_frontier f
      LEFT JOIN interest_nodes n ON f.parent_node_id = n.id
      WHERE f.status = 'pending'
      ORDER BY f.priority DESC, f.created_at ASC
      LIMIT ?
    `).all(limit) as unknown as Array<FrontierItem & { parent_category: InterestCategory | null }>;
  }

  /** Returns taste evolution chain for a node (newest -> oldest via `supersedes_id`). */
  getEvolutionChain(nodeId: string): InterestNode[] {
    const chain: InterestNode[] = [];
    let current = this.getNode(nodeId);
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.supersedes_id ? this.getNode(current.supersedes_id) : null;
    }
    return chain;
  }

  /** Promotes matured quarantine nodes (`quarantine_until <= now`) or destroys flagged ones. */
  processQuarantineBuffer(flaggedNodeIds: readonly string[] = []): { promoted: number; destroyed: number } {
    const ts = this.now();
    let destroyed = 0;
    for (const id of flaggedNodeIds) {
      const res = this.db.prepare('DELETE FROM interest_nodes WHERE id = ? AND quarantine_until IS NOT NULL').run(id);
      if (Number(res.changes) > 0) destroyed += 1;
    }
    const promotedRes = this.db.prepare(
      'UPDATE interest_nodes SET quarantine_until = NULL WHERE quarantine_until IS NOT NULL AND quarantine_until <= ? AND valid_until IS NULL',
    ).run(ts);
    return { promoted: Number(promotedRes.changes), destroyed };
  }

  // ==================== Exploration Frontier ====================

  enqueueFrontier(input: {
    queryTerm: string;
    origin: FrontierOrigin;
    parentNodeId?: string | null;
    priority?: number;
    ttlHours?: number;
  }): FrontierItem | null {
    const term = input.queryTerm.trim().slice(0, 120);
    if (!term) return null;
    const existing = this.db.prepare(
      "SELECT * FROM exploration_frontier WHERE lower(query_term) = lower(?) AND status IN ('pending', 'running') LIMIT 1",
    ).get(term) as unknown as FrontierItem | undefined;
    if (existing) return existing;

    const ts = this.now();
    const id = `fr_${randomUUID().slice(0, 12)}`;
    const expiresAt = ts + (input.ttlHours ?? 72) * 3_600_000;
    const priority = Math.max(0, Math.min(1, input.priority ?? 0.5));
    this.db.prepare(`
      INSERT INTO exploration_frontier (id, query_term, origin, parent_node_id, priority, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(id, term, input.origin, input.parentNodeId ?? null, priority, ts, expiresAt);
    return this.db.prepare('SELECT * FROM exploration_frontier WHERE id = ?').get(id) as unknown as FrontierItem;
  }

  listPendingFrontier(origin?: FrontierOrigin, limit = 20): FrontierItem[] {
    const ts = this.now();
    // Clean expired pending items first
    this.db.prepare("UPDATE exploration_frontier SET status = 'skipped' WHERE status = 'pending' AND expires_at <= ?").run(ts);
    if (origin) {
      return this.db.prepare(
        "SELECT * FROM exploration_frontier WHERE status = 'pending' AND origin = ? ORDER BY priority DESC, created_at ASC LIMIT ?",
      ).all(origin, limit) as unknown as FrontierItem[];
    }
    return this.db.prepare(
      "SELECT * FROM exploration_frontier WHERE status = 'pending' ORDER BY priority DESC, created_at ASC LIMIT ?",
    ).all(limit) as unknown as FrontierItem[];
  }

  /** Returns true when `queryTerm` has already appeared in `exploration_frontier` (any status) since `sinceMs`. */
  hasRecentFrontierTerm(queryTerm: string, sinceMs: number): boolean {
    const term = queryTerm.trim().slice(0, 120);
    if (!term) return false;
    const row = this.db.prepare(
      'SELECT 1 FROM exploration_frontier WHERE lower(query_term) = lower(?) AND created_at >= ? LIMIT 1',
    ).get(term, sinceMs);
    return Boolean(row);
  }

  updateFrontierStatus(id: string, status: FrontierItem['status']): void {
    this.db.prepare('UPDATE exploration_frontier SET status = ? WHERE id = ?').run(status, id);
  }

  // ==================== Filter Audit Log & Rule Proposals ====================

  recordFilterAudit(entry: {
    sourceId: string;
    stage: FilterStage;
    reasonCode: string;
    toxicityScore?: number | null;
    slopScore?: number | null;
    injectionRisk?: number | null;
    valueScore?: number | null;
    titleSnippet?: string | null;
  }): FilterAuditEntry {
    const id = `aud_${randomUUID().slice(0, 12)}`;
    const ts = this.now();
    const snippet = entry.titleSnippet ? entry.titleSnippet.replace(/\s+/g, ' ').trim().slice(0, 80) : null;
    this.db.prepare(`
      INSERT INTO filter_audit_log (
        id, source_id, stage, reason_code, toxicity_score, slop_score, injection_risk, value_score, title_snippet, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      entry.sourceId,
      entry.stage,
      entry.reasonCode,
      entry.toxicityScore ?? null,
      entry.slopScore ?? null,
      entry.injectionRisk ?? null,
      entry.valueScore ?? null,
      snippet,
      ts,
    );
    return this.db.prepare('SELECT * FROM filter_audit_log WHERE id = ?').get(id) as unknown as FilterAuditEntry;
  }

  listFilterAudit(sinceMs?: number, limit = 100): FilterAuditEntry[] {
    if (sinceMs !== undefined) {
      return this.db.prepare('SELECT * FROM filter_audit_log WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?')
        .all(sinceMs, limit) as unknown as FilterAuditEntry[];
    }
    return this.db.prepare('SELECT * FROM filter_audit_log ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as FilterAuditEntry[];
  }

  getFilterAuditStats(sinceMs: number): Record<string, number> {
    const rows = this.db.prepare(
      'SELECT reason_code, COUNT(*) as cnt FROM filter_audit_log WHERE created_at >= ? GROUP BY reason_code',
    ).all(sinceMs) as Array<{ reason_code: string; cnt: number }>;
    const out: Record<string, number> = {};
    for (const row of rows) out[row.reason_code] = Number(row.cnt);
    return out;
  }

  createRuleProposal(input: {
    proposalType: ProposalType;
    payload: Record<string, unknown>;
    evidenceCount: number;
    rationale: string;
    status?: ProposalStatus;
  }): FilterRuleProposal {
    const id = `frp_${randomUUID().slice(0, 12)}`;
    const ts = this.now();
    const status = input.status ?? 'pending';
    const resolvedAt = status === 'auto_applied' ? ts : null;
    this.db.prepare(`
      INSERT INTO filter_rule_proposals (id, proposal_type, payload_json, evidence_count, rationale, status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.proposalType, JSON.stringify(input.payload), input.evidenceCount, input.rationale, status, ts, resolvedAt);
    return this.db.prepare('SELECT * FROM filter_rule_proposals WHERE id = ?').get(id) as unknown as FilterRuleProposal;
  }

  listRuleProposals(status?: ProposalStatus): FilterRuleProposal[] {
    if (status) {
      return this.db.prepare('SELECT * FROM filter_rule_proposals WHERE status = ? ORDER BY created_at DESC').all(status) as unknown as FilterRuleProposal[];
    }
    return this.db.prepare('SELECT * FROM filter_rule_proposals ORDER BY created_at DESC LIMIT 100').all() as unknown as FilterRuleProposal[];
  }

  resolveRuleProposal(id: string, status: 'approved' | 'rejected'): FilterRuleProposal | null {
    const ts = this.now();
    const res = this.db.prepare("UPDATE filter_rule_proposals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, ts, id);
    if (Number(res.changes) === 0) return null;
    return this.db.prepare('SELECT * FROM filter_rule_proposals WHERE id = ?').get(id) as unknown as FilterRuleProposal;
  }

  /** Bulk-rejects all pending filter rule proposals (e.g. clearing noisy backlog). */
  rejectAllPendingProposals(): number {
    const ts = this.now();
    const res = this.db.prepare("UPDATE filter_rule_proposals SET status = 'rejected', resolved_at = ? WHERE status = 'pending'")
      .run(ts);
    return Number(res.changes);
  }

  // ==================== Reflection Tree (G2 03:30 Sleep Compute) ====================

  /**
   * Groups active, non-quarantined nodes by category; when a category has `minNodes` (default 5)
   * unreflected high-value cards, synthesizes 1 high-level taste reflection strictly in `self-growth`.
   */
  synthesizeReflections(opts?: { minNodes?: number }): { topicsSynthesized: number; reflectionsCreated: number; created: InterestReflection[] } {
    assertGrowthDomainAllowed('self-growth');
    const minNodes = opts?.minNodes ?? 5;
    const active = this.listNodes({ activeOnly: true, excludeQuarantined: true, limit: 200 });
    const existingReflections = this.listReflections();
    const coveredNodeIds = new Set(existingReflections.flatMap((r) => r.source_node_ids));

    const byCategory = new Map<InterestCategory, InterestNode[]>();
    for (const node of active) {
      if (coveredNodeIds.has(node.id) || node.importance < 0.5) continue;
      const list = byCategory.get(node.category) ?? [];
      list.push(node);
      byCategory.set(node.category, list);
    }

    const created: InterestReflection[] = [];
    const ts = this.now();
    for (const [category, nodes] of byCategory) {
      if (nodes.length < minNodes) continue;
      const batch = nodes.slice(0, 8);
      const topics = [...new Set(batch.map((n) => n.topic))].slice(0, 4);
      const topicCluster = topics.join(' / ');
      const insight = `近期在「${category}」方向持续沉淀了 ${batch.length} 条观察（围绕 ${topicCluster}），逐渐形成偏向温和、高审美与轻盈趣味的稳定偏好。`;
      const id = `ref_${randomUUID().slice(0, 12)}`;
      const nodeIds = batch.map((n) => n.id);
      this.db.prepare(`
        INSERT INTO interest_reflections (id, category, topic_cluster, insight, source_node_ids_json, domain, created_at)
        VALUES (?, ?, ?, ?, ?, 'self-growth', ?)
      `).run(id, category, topicCluster, insight, JSON.stringify(nodeIds), ts);
      created.push({
        id,
        category,
        topic_cluster: topicCluster,
        insight,
        source_node_ids: nodeIds,
        domain: 'self-growth',
        created_at: ts,
      });
    }

    return {
      topicsSynthesized: created.length,
      reflectionsCreated: created.length,
      created,
    };
  }

  /**
   * Nightly interest graph evolution & decay (Phase 2.1):
   * - Soft-archives active nodes older than `decayDays` (default 30) with `importance < 0.75`
   *   by setting `valid_until = now` and `stance = 'archived'`.
   * - Progresses stance for reinforced high-importance nodes (`curious -> fond` at >= 0.75,
   *   `fond -> inspired` at >= 0.88).
   */
  evolveAndDecayInterestNodes(opts?: {
    decayDays?: number;
    archiveImportanceCeiling?: number;
  }): { archivedCount: number; promotedCount: number } {
    assertGrowthDomainAllowed('self-growth');
    const ts = this.now();
    const decayDays = Math.max(1, opts?.decayDays ?? 30);
    const cutoffMs = ts - decayDays * 86_400_000;
    const ceiling = opts?.archiveImportanceCeiling ?? 0.75;

    const archiveRes = this.db.prepare(`
      UPDATE interest_nodes
      SET valid_until = ?, stance = 'archived'
      WHERE valid_until IS NULL
        AND created_at <= ?
        AND importance < ?
    `).run(ts, cutoffMs, ceiling);

    const toFond = this.db.prepare(`
      UPDATE interest_nodes
      SET stance = 'fond'
      WHERE valid_until IS NULL
        AND stance = 'curious'
        AND importance >= 0.75
    `).run();

    const toInspired = this.db.prepare(`
      UPDATE interest_nodes
      SET stance = 'inspired'
      WHERE valid_until IS NULL
        AND stance = 'fond'
        AND importance >= 0.88
    `).run();

    return {
      archivedCount: Number(archiveRes.changes),
      promotedCount: Number(toFond.changes) + Number(toInspired.changes),
    };
  }

  /**
   * Async Reflection Tree synthesis (Phase 2.1):
   * Uses an optional Sidecar LLM synthesizer (falling back to a concrete non-template summary
   * built from actual node topics & summaries) and automatically enqueues a `graph_deepen`
   * curiosity term so reflections drive follow-up exploration.
   */
  async synthesizeReflectionsAsync(opts?: {
    minNodes?: number;
    synthesizer?: (input: { category: InterestCategory; nodes: InterestNode[] }) => Promise<{
      insight: string;
      nextQueryTerm?: string;
    } | null>;
  }): Promise<{
    topicsSynthesized: number;
    reflectionsCreated: number;
    created: InterestReflection[];
    enqueuedCuriosityTerms: string[];
  }> {
    assertGrowthDomainAllowed('self-growth');
    const minNodes = opts?.minNodes ?? 5;
    const active = this.listNodes({ activeOnly: true, excludeQuarantined: true, limit: 200 });
    const existingReflections = this.listReflections();
    const coveredNodeIds = new Set(existingReflections.flatMap((r) => r.source_node_ids));

    const byCategory = new Map<InterestCategory, InterestNode[]>();
    for (const node of active) {
      if (coveredNodeIds.has(node.id) || node.importance < 0.5) continue;
      const list = byCategory.get(node.category) ?? [];
      list.push(node);
      byCategory.set(node.category, list);
    }

    const created: InterestReflection[] = [];
    const enqueuedCuriosityTerms: string[] = [];
    const ts = this.now();

    for (const [category, nodes] of byCategory) {
      if (nodes.length < minNodes) continue;
      const batch = nodes.slice(0, 8);
      const topics = [...new Set(batch.map((n) => n.topic))].slice(0, 4);
      const topicCluster = topics.join(' / ');

      let insight = '';
      let nextQueryTerm = '';
      if (opts?.synthesizer) {
        try {
          const llmOut = await opts.synthesizer({ category, nodes: batch });
          if (llmOut?.insight?.trim()) {
            insight = llmOut.insight.trim().slice(0, 320);
          }
          if (llmOut?.nextQueryTerm?.trim()) {
            nextQueryTerm = llmOut.nextQueryTerm.trim().slice(0, 80);
          }
        } catch {
          // Fall back to deterministic concrete synthesis below
        }
      }

      if (!insight) {
        const highlights = batch
          .slice(0, 3)
          .map((n) => `${n.topic}（${n.summary.slice(0, 42)}）`)
          .join('；');
        insight = `在「${category}」方向累计整理了 ${batch.length} 条一手笔记，重点集中在 ${highlights}，可继续沿着 ${topics[0] ?? category} 深入延伸。`;
      }

      if (!nextQueryTerm && topics[0]) {
        nextQueryTerm = `${topics[0]} 进阶`;
      }

      const id = `ref_${randomUUID().slice(0, 12)}`;
      const nodeIds = batch.map((n) => n.id);
      this.db.prepare(`
        INSERT INTO interest_reflections (id, category, topic_cluster, insight, source_node_ids_json, domain, created_at)
        VALUES (?, ?, ?, ?, ?, 'self-growth', ?)
      `).run(id, category, topicCluster, insight, JSON.stringify(nodeIds), ts);
      created.push({
        id,
        category,
        topic_cluster: topicCluster,
        insight,
        source_node_ids: nodeIds,
        domain: 'self-growth',
        created_at: ts,
      });

      if (nextQueryTerm && !this.hasRecentFrontierTerm(nextQueryTerm, ts - 7 * 86_400_000)) {
        const queued = this.enqueueFrontier({
          queryTerm: nextQueryTerm,
          origin: 'graph_deepen',
          parentNodeId: batch[0]?.id ?? null,
          priority: 0.72,
          ttlHours: 96,
        });
        if (queued) enqueuedCuriosityTerms.push(queued.query_term);
      }
    }

    return {
      topicsSynthesized: created.length,
      reflectionsCreated: created.length,
      created,
      enqueuedCuriosityTerms,
    };
  }

  listReflections(limit = 30): InterestReflection[] {
    const rows = this.db.prepare('SELECT * FROM interest_reflections ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      category: row.category as InterestCategory,
      topic_cluster: String(row.topic_cluster),
      insight: String(row.insight),
      source_node_ids: JSON.parse(String(row.source_node_ids_json || '[]')) as string[],
      domain: 'self-growth',
      created_at: Number(row.created_at),
    }));
  }

  // ==================== Aesthetic Recipes (G3 Anime Studio Skill Library) ====================

  saveAestheticRecipe(input: {
    title: string;
    lighting: string;
    palette: string;
    composition: string;
    styleKeywords: string[];
    negativeKeywords?: string[];
    sourceId: string;
    sourceTag?: string;
    weight?: number;
  }): AestheticRecipe {
    const id = `rec_${randomUUID().slice(0, 12)}`;
    const ts = this.now();
    const weight = Math.max(0.1, Math.min(5.0, input.weight ?? 1.0));
    this.db.prepare(`
      INSERT INTO aesthetic_recipes (
        id, title, lighting, palette, composition, style_keywords_json, negative_keywords_json,
        source_id, source_tag, weight, save_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      input.title.trim().slice(0, 100),
      input.lighting.trim().slice(0, 160),
      input.palette.trim().slice(0, 160),
      input.composition.trim().slice(0, 160),
      JSON.stringify(input.styleKeywords.slice(0, 12)),
      JSON.stringify((input.negativeKeywords ?? []).slice(0, 12)),
      input.sourceId,
      (input.sourceTag ?? 'tier2_aesthetic').slice(0, 60),
      weight,
      ts,
      ts,
    );
    return this.getAestheticRecipe(id)!;
  }

  getAestheticRecipe(id: string): AestheticRecipe | null {
    const row = this.db.prepare('SELECT * FROM aesthetic_recipes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      title: String(row.title),
      lighting: String(row.lighting),
      palette: String(row.palette),
      composition: String(row.composition),
      style_keywords: JSON.parse(String(row.style_keywords_json || '[]')) as string[],
      negative_keywords: JSON.parse(String(row.negative_keywords_json || '[]')) as string[],
      source_id: String(row.source_id),
      source_tag: String(row.source_tag),
      weight: Number(row.weight),
      save_count: Number(row.save_count),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  listAestheticRecipes(limit = 10): AestheticRecipe[] {
    const rows = this.db.prepare('SELECT * FROM aesthetic_recipes ORDER BY weight DESC, save_count DESC, updated_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      lighting: String(row.lighting),
      palette: String(row.palette),
      composition: String(row.composition),
      style_keywords: JSON.parse(String(row.style_keywords_json || '[]')) as string[],
      negative_keywords: JSON.parse(String(row.negative_keywords_json || '[]')) as string[],
      source_id: String(row.source_id),
      source_tag: String(row.source_tag),
      weight: Number(row.weight),
      save_count: Number(row.save_count),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    }));
  }

  recordRecipeFeedback(recipeId: string, outcome: 'saved' | 'forwarded' | 'dismissed'): AestheticRecipe | null {
    const current = this.getAestheticRecipe(recipeId);
    if (!current) return null;
    const delta = outcome === 'forwarded' ? 0.35 : outcome === 'saved' ? 0.2 : -0.25;
    const nextWeight = Math.max(0.1, Math.min(5.0, Number((current.weight + delta).toFixed(2))));
    const saveInc = outcome === 'saved' || outcome === 'forwarded' ? 1 : 0;
    this.db.prepare('UPDATE aesthetic_recipes SET weight = ?, save_count = save_count + ?, updated_at = ? WHERE id = ?')
      .run(nextWeight, saveInc, this.now(), recipeId);
    return this.getAestheticRecipe(recipeId);
  }

  // ==================== Cascade Forget (G4) ====================

  /**
   * Cascade-deletes matching interest nodes (by exact node ID or topic/summary keyword),
   * deletes any derived reflections referencing those nodes, blocks linked frontier queries,
   * and returns the affected source IDs and topics for filter-rule injection & trust penalty.
   */
  forgetNodeCascade(targetIdOrQuery: string): {
    deletedNodeIds: string[];
    deletedReflectionIds: string[];
    blockedFrontierCount: number;
    affectedSourceIds: string[];
    affectedTopics: string[];
  } {
    const cleaned = targetIdOrQuery.trim();
    if (!cleaned) {
      return { deletedNodeIds: [], deletedReflectionIds: [], blockedFrontierCount: 0, affectedSourceIds: [], affectedTopics: [] };
    }
    const direct = this.getNode(cleaned);
    const matchedNodes: InterestNode[] = direct
      ? [direct]
      : (this.db.prepare('SELECT * FROM interest_nodes WHERE topic LIKE ? OR summary LIKE ?')
          .all(`%${cleaned}%`, `%${cleaned}%`) as unknown as InterestNode[]);

    if (matchedNodes.length === 0) {
      return { deletedNodeIds: [], deletedReflectionIds: [], blockedFrontierCount: 0, affectedSourceIds: [], affectedTopics: [] };
    }

    const deletedNodeIds = matchedNodes.map((n) => n.id);
    const deletedSet = new Set(deletedNodeIds);
    const affectedSourceIds = [...new Set(matchedNodes.map((n) => n.source_id))];
    const affectedTopics = [...new Set(matchedNodes.map((n) => n.topic))];

    // Delete matched nodes
    for (const id of deletedNodeIds) {
      this.db.prepare('DELETE FROM interest_nodes WHERE id = ?').run(id);
    }

    // Delete derived reflections referencing any deleted node
    const reflections = this.listReflections(200);
    const deletedReflectionIds: string[] = [];
    for (const ref of reflections) {
      if (ref.source_node_ids.some((nid) => deletedSet.has(nid))) {
        this.db.prepare('DELETE FROM interest_reflections WHERE id = ?').run(ref.id);
        deletedReflectionIds.push(ref.id);
      }
    }

    // Block frontier items derived from deleted nodes or matching topic
    let blockedFrontierCount = 0;
    for (const id of deletedNodeIds) {
      const res = this.db.prepare("UPDATE exploration_frontier SET status = 'blocked' WHERE parent_node_id = ?").run(id);
      blockedFrontierCount += Number(res.changes);
    }
    const byTerm = this.db.prepare("UPDATE exploration_frontier SET status = 'blocked' WHERE query_term LIKE ?").run(`%${cleaned}%`);
    blockedFrontierCount += Number(byTerm.changes);

    return {
      deletedNodeIds,
      deletedReflectionIds,
      blockedFrontierCount,
      affectedSourceIds,
      affectedTopics,
    };
  }

  // ==================== Creator Topic Consumption Bridge ====================

  recordCreatorTopicConsumption(input: {
    nodeId: string;
    track: string;
    taskId: string;
    category: InterestCategory;
    status: 'reserved' | 'published' | 'dismissed';
    postId?: string | null;
    contentPillar?: string | null;
  }): void {
    const ts = this.now();
    const track = input.track.trim() || 'douyin-companion';
    const taskId = input.taskId.trim();
    const nodeId = input.nodeId.trim();
    if (!taskId || !nodeId) return;
    const pillar = typeof input.contentPillar === 'string' && input.contentPillar.trim() ? input.contentPillar.trim() : null;
    const id = `ctc_${randomUUID().slice(0, 12)}`;
    this.db.prepare(`
      INSERT INTO creator_topic_consumption (
        id, node_id, track, task_id, category, content_pillar, status, post_id, consumed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track, task_id, node_id) DO UPDATE SET
        category = excluded.category,
        content_pillar = COALESCE(excluded.content_pillar, creator_topic_consumption.content_pillar),
        status = excluded.status,
        post_id = COALESCE(excluded.post_id, creator_topic_consumption.post_id),
        updated_at = excluded.updated_at
    `).run(id, nodeId, track, taskId, input.category, pillar, input.status, input.postId ?? null, ts, ts);
  }

  listConsumedGrowthNodeIds(opts: {
    track: string;
    statuses?: Array<'reserved' | 'published' | 'dismissed'>;
    sinceMs?: number;
  }): string[] {
    const statuses = opts.statuses?.length ? opts.statuses : ['reserved', 'published'];
    const placeholders = statuses.map(() => '?').join(', ');
    const params: Array<string | number> = [opts.track, ...statuses];
    const sinceClause = opts.sinceMs !== undefined ? ' AND consumed_at >= ?' : '';
    if (opts.sinceMs !== undefined) params.push(opts.sinceMs);
    const rows = this.db.prepare(`
      SELECT DISTINCT node_id
      FROM creator_topic_consumption
      WHERE track = ? AND status IN (${placeholders})${sinceClause}
    `).all(...params) as Array<{ node_id: string }>;
    return rows.map((r) => String(r.node_id));
  }

  getRecentConsumedCategoryCounts(track: string, sinceMs: number): Record<InterestCategory, number> {
    const counts: Record<InterestCategory, number> = {
      aesthetic: 0,
      anime: 0,
      life: 0,
      science: 0,
      creative: 0,
      light_tech: 0,
      meme: 0,
    };
    const rows = this.db.prepare(`
      SELECT category, COUNT(*) AS cnt
      FROM creator_topic_consumption
      WHERE track = ? AND status IN ('reserved', 'published') AND consumed_at >= ?
      GROUP BY category
    `).all(track, sinceMs) as Array<{ category: string; cnt: number }>;
    for (const row of rows) {
      if (row.category in counts) {
        counts[row.category as InterestCategory] = Number(row.cnt);
      }
    }
    return counts;
  }

  recordCreatorTopicEngagement(input: { taskId: string; track?: string; engagementScore: number }): number {
    assertGrowthDomainAllowed('self-growth');
    const taskId = input.taskId.trim();
    if (!taskId || !Number.isFinite(input.engagementScore)) return 0;
    const track = (input.track ?? 'douyin-companion').trim() || 'douyin-companion';
    const score = Math.max(0, Number(input.engagementScore));
    const res = this.db.prepare(`
      UPDATE creator_topic_consumption
      SET engagement_score = ?, updated_at = ?
      WHERE track = ? AND task_id = ?
    `).run(score, this.now(), track, taskId);
    return Number(res.changes);
  }

  getCategoryEngagementMultipliers(
    track = 'douyin-companion',
    sinceMs = this.now() - 30 * 86_400_000,
  ): Partial<Record<InterestCategory, number>> {
    const rows = this.db.prepare(`
      SELECT category, AVG(task_score) AS avg_score, COUNT(*) AS task_count
      FROM (
        SELECT category, task_id, AVG(engagement_score) AS task_score
        FROM creator_topic_consumption
        WHERE track = ? AND engagement_score IS NOT NULL AND updated_at >= ?
        GROUP BY category, task_id
      )
      GROUP BY category
    `).all(track, sinceMs) as Array<{ category: string; avg_score: number; task_count: number }>;

    const validCategories = new Set<InterestCategory>([
      'aesthetic', 'anime', 'life', 'science', 'creative', 'light_tech', 'meme',
    ]);
    const filtered = rows.filter((r) => validCategories.has(r.category as InterestCategory) && Number(r.task_count) > 0);
    if (filtered.length === 0) return {};

    let weightedSum = 0;
    let totalTasks = 0;
    for (const row of filtered) {
      const cnt = Number(row.task_count);
      weightedSum += Number(row.avg_score) * cnt;
      totalTasks += cnt;
    }
    const overallAvg = totalTasks > 0 ? weightedSum / totalTasks : 0;
    const multipliers: Partial<Record<InterestCategory, number>> = {};
    for (const row of filtered) {
      const cat = row.category as InterestCategory;
      if (overallAvg <= 0) {
        multipliers[cat] = 1.0;
        continue;
      }
      const ratio = Number(row.avg_score) / overallAvg;
      const bounded = Math.max(0.75, Math.min(1.45, 1 + (ratio - 1) * 0.5));
      multipliers[cat] = Number(bounded.toFixed(3));
    }
    return multipliers;
  }

  getRecentConsumedPillarCounts(
    track: string,
    sinceMs: number,
  ): Record<'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought', number> {
    const counts: Record<'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought', number> = {
      human_quirks: 0,
      ai_vs_human: 0,
      life_hack_story: 0,
      cyber_thought: 0,
    };
    const rows = this.db.prepare(`
      SELECT content_pillar, COUNT(DISTINCT task_id) AS cnt
      FROM creator_topic_consumption
      WHERE track = ? AND status IN ('reserved', 'published') AND consumed_at >= ? AND content_pillar IS NOT NULL
      GROUP BY content_pillar
    `).all(track, sinceMs) as Array<{ content_pillar: string; cnt: number }>;
    for (const row of rows) {
      if (row.content_pillar in counts) {
        counts[row.content_pillar as keyof typeof counts] = Number(row.cnt);
      }
    }
    return counts;
  }

  getPillarEngagementMultipliers(
    track = 'douyin-companion',
    sinceMs = this.now() - 30 * 86_400_000,
  ): Partial<Record<'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought', number>> {
    const rows = this.db.prepare(`
      SELECT content_pillar, AVG(task_score) AS avg_score, COUNT(*) AS task_count
      FROM (
        SELECT content_pillar, task_id, AVG(engagement_score) AS task_score
        FROM creator_topic_consumption
        WHERE track = ? AND content_pillar IS NOT NULL AND engagement_score IS NOT NULL AND updated_at >= ?
        GROUP BY content_pillar, task_id
      )
      GROUP BY content_pillar
    `).all(track, sinceMs) as Array<{ content_pillar: string; avg_score: number; task_count: number }>;

    const validPillars = new Set<'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought'>([
      'human_quirks', 'ai_vs_human', 'life_hack_story', 'cyber_thought',
    ]);
    const filtered = rows.filter((r) => validPillars.has(r.content_pillar as 'human_quirks') && Number(r.task_count) > 0);
    if (filtered.length === 0) return {};

    let weightedSum = 0;
    let totalTasks = 0;
    for (const row of filtered) {
      const cnt = Number(row.task_count);
      weightedSum += Number(row.avg_score) * cnt;
      totalTasks += cnt;
    }
    const overallAvg = totalTasks > 0 ? weightedSum / totalTasks : 0;
    const multipliers: Partial<Record<'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought', number>> = {};
    for (const row of filtered) {
      const pillar = row.content_pillar as 'human_quirks' | 'ai_vs_human' | 'life_hack_story' | 'cyber_thought';
      if (Number(row.task_count) < 2 || overallAvg <= 0) {
        multipliers[pillar] = 1.0;
        continue;
      }
      const ratio = Number(row.avg_score) / overallAvg;
      const bounded = Math.max(0.75, Math.min(1.30, 1 + (ratio - 1) * 0.45));
      multipliers[pillar] = Number(bounded.toFixed(3));
    }
    return multipliers;
  }

  // ==================== Douyin Story Pool (Standalone Step 0 Story Store) ====================

  hasStoryPoolUrl(url: string): boolean {
    const urlHash = hashSourceUrl(url);
    const row = this.db.prepare('SELECT 1 FROM douyin_story_pool WHERE url_hash = ? LIMIT 1').get(urlHash);
    return Boolean(row);
  }

  insertStoryPoolCandidate(input: {
    title: string;
    sourceChannel: StoryPoolChannel;
    sourceName: string;
    sourceUrl: string;
    language: StoryPoolLanguage;
    fullText: string;
    charCount?: number;
    eraScope?: StoryPoolEraScope;
    regionScope?: StoryPoolRegionScope;
    summaryZh?: string;
    pillarHint?: StoryPoolPillarHint | null;
    storyScore?: number;
    hookAngle?: string;
    status?: StoryPoolStatus;
  }): { inserted: boolean; item: DouyinStoryPoolItem } {
    assertGrowthDomainAllowed('self-growth');
    const urlHash = hashSourceUrl(input.sourceUrl);
    const existing = this.db.prepare('SELECT * FROM douyin_story_pool WHERE url_hash = ? LIMIT 1')
      .get(urlHash) as unknown as DouyinStoryPoolItem | undefined;
    if (existing) {
      return { inserted: false, item: existing };
    }
    const ts = this.now();
    const id = `story_${randomUUID().slice(0, 12)}`;
    const fullText = input.fullText.trim();
    const charCount = input.charCount ?? fullText.length;
    this.db.prepare(`
      INSERT INTO douyin_story_pool (
        id, title, source_channel, source_name, source_url, url_hash,
        language, char_count, era_scope, region_scope, full_text,
        summary_zh, pillar_hint, story_score, hook_angle, status,
        reject_reason, task_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      id,
      input.title.trim().slice(0, 240),
      input.sourceChannel,
      input.sourceName.trim().slice(0, 120),
      input.sourceUrl.trim().slice(0, 1024),
      urlHash,
      input.language,
      charCount,
      input.eraScope ?? 'modern',
      input.regionScope ?? (input.language === 'zh' ? 'china' : 'global'),
      fullText,
      (input.summaryZh ?? '').trim().slice(0, 400),
      input.pillarHint ?? null,
      Number.isFinite(input.storyScore) ? Number(input.storyScore) : 0,
      (input.hookAngle ?? '').trim().slice(0, 200),
      input.status ?? 'new',
      ts,
      ts,
    );
    return { inserted: true, item: this.getStoryPoolItem(id)! };
  }

  getStoryPoolItem(id: string): DouyinStoryPoolItem | null {
    const row = this.db.prepare('SELECT * FROM douyin_story_pool WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? (row as unknown as DouyinStoryPoolItem) : null;
  }

  listStoryPoolItems(opts?: {
    status?: StoryPoolStatus | StoryPoolStatus[];
    limit?: number;
    minScore?: number;
  }): DouyinStoryPoolItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.status) {
      const statuses = Array.isArray(opts.status) ? opts.status : [opts.status];
      if (statuses.length > 0) {
        clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
      }
    }
    if (opts?.minScore !== undefined) {
      clauses.push('story_score >= ?');
      params.push(opts.minScore);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const rows = this.db.prepare(`
      SELECT * FROM douyin_story_pool ${where}
      ORDER BY story_score DESC, created_at DESC
      LIMIT ?
    `).all(...params, limit);
    return rows as unknown as DouyinStoryPoolItem[];
  }

  countStoryPoolByStatus(status: StoryPoolStatus): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM douyin_story_pool WHERE status = ?').get(status) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  updateStoryPoolTriage(input: {
    id: string;
    status: 'triaged_pass' | 'triaged_reject';
    summaryZh?: string;
    pillarHint?: StoryPoolPillarHint | null;
    eraScope?: StoryPoolEraScope;
    regionScope?: StoryPoolRegionScope;
    storyScore?: number;
    hookAngle?: string;
    rejectReason?: string | null;
  }): DouyinStoryPoolItem | null {
    const existing = this.getStoryPoolItem(input.id);
    if (!existing) return null;
    const ts = this.now();
    this.db.prepare(`
      UPDATE douyin_story_pool
      SET status = ?,
          summary_zh = COALESCE(?, summary_zh),
          pillar_hint = COALESCE(?, pillar_hint),
          era_scope = COALESCE(?, era_scope),
          region_scope = COALESCE(?, region_scope),
          story_score = COALESCE(?, story_score),
          hook_angle = COALESCE(?, hook_angle),
          reject_reason = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      input.status,
      input.summaryZh !== undefined ? input.summaryZh.trim().slice(0, 400) : null,
      input.pillarHint !== undefined ? input.pillarHint : null,
      input.eraScope ?? null,
      input.regionScope ?? null,
      input.storyScore !== undefined && Number.isFinite(input.storyScore) ? Number(input.storyScore) : null,
      input.hookAngle !== undefined ? input.hookAngle.trim().slice(0, 200) : null,
      input.rejectReason ?? null,
      ts,
      input.id,
    );
    return this.getStoryPoolItem(input.id);
  }

  updateStoryPoolStatus(input: {
    id: string;
    status: StoryPoolStatus;
    taskId?: string | null;
    rejectReason?: string | null;
    pillarHint?: StoryPoolPillarHint | null;
  }): DouyinStoryPoolItem | null {
    const existing = this.getStoryPoolItem(input.id);
    if (!existing) return null;
    const ts = this.now();
    this.db.prepare(`
      UPDATE douyin_story_pool
      SET status = ?,
          task_id = COALESCE(?, task_id),
          reject_reason = CASE WHEN ? IS NOT NULL THEN ? ELSE reject_reason END,
          pillar_hint = COALESCE(?, pillar_hint),
          updated_at = ?
      WHERE id = ?
    `).run(
      input.status,
      input.taskId !== undefined ? input.taskId : null,
      input.rejectReason !== undefined ? input.rejectReason : null,
      input.rejectReason !== undefined ? input.rejectReason : null,
      input.pillarHint !== undefined ? input.pillarHint : null,
      ts,
      input.id,
    );
    return this.getStoryPoolItem(input.id);
  }

  listRecentConsumedStoryPoolItems(limit = 3): DouyinStoryPoolItem[] {
    const safeLimit = Math.max(1, Math.min(20, limit));
    return this.db.prepare(`
      SELECT * FROM douyin_story_pool
      WHERE status IN ('reserved', 'published')
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(safeLimit) as unknown as DouyinStoryPoolItem[];
  }
}
