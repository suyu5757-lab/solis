/**
 * Skill Playbook Store (`skill-playbooks.json`, Phase 2.3):
 * Distills repeated operational lessons from `OperationExperienceLog` into compact,
 * domain-scoped procedural playbooks (`wechat` | `browser` | `creator` | `mac_control` | `desktop_cua`).
 * - Capped at 8 active playbooks per domain.
 * - Tracks `helpfulCount` / `harmfulCount` and auto-deprecates unhelpful entries.
 * - Strictly confined to `self-growth`; never touches frozen constitution files.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeState } from '../state-file.ts';
import { assertGrowthDomainAllowed, assertGrowthWriteAllowed } from './constitution-lock.ts';
import type { ExperienceRecord, OperationExperienceLog } from './operation-experience.ts';

export type PlaybookDomain = 'wechat' | 'browser' | 'creator' | 'mac_control' | 'desktop_cua';
export type PlaybookStatus = 'active' | 'deprecated';

export const PLAYBOOK_DOMAINS: readonly PlaybookDomain[] = Object.freeze([
  'wechat',
  'browser',
  'creator',
  'mac_control',
  'desktop_cua',
]);

export const MAX_PLAYBOOKS_PER_DOMAIN = 8;

export interface SkillPlaybookEntry {
  id: string;
  domain: PlaybookDomain;
  title: string;
  guidance: string;
  pitfall?: string;
  evidenceCount: number;
  helpfulCount: number;
  harmfulCount: number;
  consecutiveFailures?: number;
  status: PlaybookStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SkillPlaybookState {
  version: number;
  domain: 'self-growth';
  updatedAt: string;
  entries: SkillPlaybookEntry[];
}

export interface PlaybookDistillationResult {
  added: number;
  updated: number;
  deprecated: number;
  totalActive: number;
  createdOrUpdatedEntries: SkillPlaybookEntry[];
}

function stablePlaybookId(domain: PlaybookDomain, key: string): string {
  return `pb_${domain}_${createHash('sha256').update(`${domain}:${key.toLowerCase()}`, 'utf8').digest('hex').slice(0, 10)}`;
}

function cleanText(raw: string, maxLen: number): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const NON_OPERATIONAL_CATEGORIES = new Set<string>([
  'image_save',
  'web_browse_study',
  'douyin_craft_study',
  'douyin_browse_comment',
]);

/** Maps an ExperienceRecord into one of the 5 canonical PlaybookDomains. */
export function mapExperienceToPlaybookDomain(rec: Pick<ExperienceRecord, 'provider' | 'category'>): PlaybookDomain | null {
  if (NON_OPERATIONAL_CATEGORIES.has(rec.category)) return null;
  if (rec.provider === 'wechat' || rec.category === 'wechat_ops') return 'wechat';
  if (rec.provider === 'douyin' || rec.provider === 'xiaohongshu' || rec.provider === 'bilibili' || rec.provider === 'anime-studio') {
    return 'creator';
  }
  if (rec.provider === 'desktop') return 'desktop_cua';
  if (rec.provider === 'system') return 'mac_control';
  if (
    rec.provider === 'chatgpt'
    || rec.provider === 'gemini'
    || rec.provider === 'browser'
    || rec.provider === 'open_web'
    || rec.provider === 'discord'
    || rec.provider === 'bluesky'
  ) {
    return 'browser';
  }
  return null;
}

export class SkillPlaybookStore {
  private readonly filePath: string;
  private readonly now: () => Date;
  private state: SkillPlaybookState;

  constructor(filePath: string, opts?: { now?: () => Date }) {
    assertGrowthDomainAllowed('self-growth');
    assertGrowthWriteAllowed(filePath);
    this.filePath = filePath;
    this.now = opts?.now ?? (() => new Date());
    this.state = this.load();
  }

  private load(): SkillPlaybookState {
    if (!existsSync(this.filePath)) {
      return {
        version: 1,
        domain: 'self-growth',
        updatedAt: this.now().toISOString(),
        entries: [],
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SkillPlaybookState>;
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        domain: 'self-growth',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : this.now().toISOString(),
        entries: entries.filter((e): e is SkillPlaybookEntry => Boolean(e && typeof e.id === 'string' && typeof e.domain === 'string')),
      };
    } catch {
      return {
        version: 1,
        domain: 'self-growth',
        updatedAt: this.now().toISOString(),
        entries: [],
      };
    }
  }

  private save(): void {
    assertGrowthWriteAllowed(this.filePath);
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.state.updatedAt = this.now().toISOString();
    writeState(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  list(opts?: { domain?: PlaybookDomain; status?: PlaybookStatus; limit?: number }): SkillPlaybookEntry[] {
    const filtered = this.state.entries.filter((e) => {
      if (opts?.domain && e.domain !== opts.domain) return false;
      if (opts?.status && e.status !== opts.status) return false;
      return true;
    });
    filtered.sort((a, b) => (b.helpfulCount - b.harmfulCount) - (a.helpfulCount - a.harmfulCount)
      || b.evidenceCount - a.evidenceCount
      || b.updatedAt.localeCompare(a.updatedAt));
    return filtered.slice(0, opts?.limit ?? 40).map((e) => ({ ...e }));
  }

  upsertEntry(input: {
    domain: PlaybookDomain;
    title: string;
    guidance: string;
    pitfall?: string;
    evidenceCount?: number;
  }): { action: 'added' | 'updated'; entry: SkillPlaybookEntry } {
    assertGrowthDomainAllowed('self-growth');
    const title = cleanText(input.title, 72);
    const guidance = cleanText(input.guidance, 200);
    const pitfall = input.pitfall ? cleanText(input.pitfall, 140) : undefined;
    const id = stablePlaybookId(input.domain, title);
    const nowIso = this.now().toISOString();
    const existing = this.state.entries.find((e) => e.id === id);

    if (existing) {
      existing.guidance = guidance || existing.guidance;
      if (pitfall) existing.pitfall = pitfall;
      existing.evidenceCount = Math.max(existing.evidenceCount, input.evidenceCount ?? existing.evidenceCount + 1);
      existing.consecutiveFailures = 0;
      existing.status = 'active';
      existing.updatedAt = nowIso;
      this.enforceDomainCap(input.domain);
      this.save();
      return { action: 'updated', entry: { ...existing } };
    }

    const created: SkillPlaybookEntry = {
      id,
      domain: input.domain,
      title,
      guidance,
      ...(pitfall ? { pitfall } : {}),
      evidenceCount: Math.max(1, input.evidenceCount ?? 1),
      helpfulCount: 0,
      harmfulCount: 0,
      consecutiveFailures: 0,
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.entries.push(created);
    this.enforceDomainCap(input.domain);
    this.save();
    return { action: 'added', entry: { ...created } };
  }

  recordFeedback(id: string, outcome: 'helpful' | 'harmful'): SkillPlaybookEntry | null {
    const entry = this.state.entries.find((e) => e.id === id);
    if (!entry) return null;
    if (outcome === 'helpful') {
      entry.helpfulCount += 1;
      entry.consecutiveFailures = 0;
    } else {
      entry.harmfulCount += 1;
      entry.consecutiveFailures = (entry.consecutiveFailures ?? 0) + 1;
    }
    if ((entry.consecutiveFailures ?? 0) >= 2 || (entry.harmfulCount >= 3 && entry.harmfulCount > entry.helpfulCount)) {
      entry.status = 'deprecated';
    }
    entry.updatedAt = this.now().toISOString();
    this.save();
    return { ...entry };
  }

  /**
   * Records post-task reuse feedback for the top active playbooks of a domain.
   * Returns updated entries (auto-deprecating any entry that reaches 2 consecutive failures).
   */
  recordDomainFeedback(domain: PlaybookDomain, outcome: 'helpful' | 'harmful', limit = 4): SkillPlaybookEntry[] {
    const active = this.list({ domain, status: 'active', limit });
    if (active.length === 0) return [];
    const updated: SkillPlaybookEntry[] = [];
    for (const item of active) {
      const res = this.recordFeedback(item.id, outcome);
      if (res) updated.push(res);
    }
    return updated;
  }

  /**
   * Nightly distillation from `OperationExperienceLog`.
   * Groups recent records by `(domain, category/goal)` and distills actionable playbooks
   * when there is a verified workaround/pitfall or repeated pattern.
   */
  distillFromExperiences(
    opLog: OperationExperienceLog | null | undefined,
    opts?: { lookbackHours?: number },
  ): PlaybookDistillationResult {
    assertGrowthDomainAllowed('self-growth');
    if (!opLog) {
      return {
        added: 0,
        updated: 0,
        deprecated: 0,
        totalActive: this.list({ status: 'active' }).length,
        createdOrUpdatedEntries: [],
      };
    }

    const lookbackMs = Math.max(1, opts?.lookbackHours ?? 72) * 3_600_000;
    const cutoffIso = new Date(this.now().getTime() - lookbackMs).toISOString();
    const records = opLog.recallRelevant({ limit: 120, includeFailed: true, deduplicate: false })
      .filter((r) => r.createdAt >= cutoffIso && !NON_OPERATIONAL_CATEGORIES.has(r.category));

    const grouped = new Map<string, { domain: PlaybookDomain; key: string; records: ExperienceRecord[] }>();
    for (const rec of records) {
      const domain = mapExperienceToPlaybookDomain(rec);
      if (!domain) continue;
      const key = cleanText(rec.taskSlug || rec.category, 48).toLowerCase();
      if (!key) continue;
      const gKey = `${domain}::${key}`;
      const bucket = grouped.get(gKey) ?? { domain, key, records: [] };
      bucket.records.push(rec);
      grouped.set(gKey, bucket);
    }

    let added = 0;
    let updated = 0;
    const createdOrUpdatedEntries: SkillPlaybookEntry[] = [];

    for (const bucket of grouped.values()) {
      const hasFailure = bucket.records.some((r) => r.outcome === 'failed');
      const hasLesson = bucket.records.some((r) => Boolean(r.lesson?.trim()));
      if (bucket.records.length < 2 && !hasFailure) continue;
      if (!hasFailure && !hasLesson) continue;

      const latestSuccess = bucket.records.find((r) => r.outcome !== 'failed' && Boolean(r.lesson?.trim()));
      const latestFailure = bucket.records.find((r) => r.outcome === 'failed');
      const sample = latestSuccess ?? latestFailure ?? bucket.records[0]!;
      const title = cleanText(sample.taskSlug || `${bucket.domain} ${sample.category}`, 60);
      const guidance = cleanText(latestSuccess?.lesson || sample.lesson || sample.summary, 180);
      const pitfall = latestFailure
        ? cleanText(latestFailure.lesson || latestFailure.summary, 120)
        : undefined;

      if (!title || !guidance) continue;
      const res = this.upsertEntry({
        domain: bucket.domain,
        title,
        guidance,
        ...(pitfall ? { pitfall } : {}),
        evidenceCount: bucket.records.length,
      });
      if (res.action === 'added') added += 1;
      else updated += 1;
      createdOrUpdatedEntries.push(res.entry);
    }

    // Auto-deprecate entries with harmful >= 3 > helpful
    let deprecated = 0;
    for (const entry of this.state.entries) {
      if (entry.status === 'active' && entry.harmfulCount >= 3 && entry.harmfulCount > entry.helpfulCount) {
        entry.status = 'deprecated';
        entry.updatedAt = this.now().toISOString();
        deprecated += 1;
      }
    }
    if (deprecated > 0) this.save();

    return {
      added,
      updated,
      deprecated,
      totalActive: this.list({ status: 'active' }).length,
      createdOrUpdatedEntries,
    };
  }

  private enforceDomainCap(domain: PlaybookDomain): void {
    const active = this.state.entries
      .filter((e) => e.domain === domain && e.status === 'active')
      .sort((a, b) => (b.helpfulCount - b.harmfulCount) - (a.helpfulCount - a.harmfulCount)
        || b.evidenceCount - a.evidenceCount
        || b.updatedAt.localeCompare(a.updatedAt));
    if (active.length <= MAX_PLAYBOOKS_PER_DOMAIN) return;
    const toDeprecate = new Set(active.slice(MAX_PLAYBOOKS_PER_DOMAIN).map((e) => e.id));
    const nowIso = this.now().toISOString();
    for (const entry of this.state.entries) {
      if (toDeprecate.has(entry.id)) {
        entry.status = 'deprecated';
        entry.updatedAt = nowIso;
      }
    }
  }

  /** Renders a compact pre-task recall hint for the specified world domain. */
  renderDomainHint(domain: PlaybookDomain, maxItems = 4, maxChars = 480): string | null {
    const active = this.list({ domain, status: 'active', limit: maxItems });
    if (active.length === 0) return null;
    const lines = active.map((entry) => {
      const pit = entry.pitfall ? `（避坑：${entry.pitfall}）` : '';
      return `- ${entry.title}：${entry.guidance}${pit}`;
    });
    const text = `[${domain} 技能剧本]\n${lines.join('\n')}`;
    return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
  }
}
