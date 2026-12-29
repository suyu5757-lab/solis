/**
 * Core Constitution Lock (Phase G0.5):
 * Enforces a hard read-only boundary between frozen core persona/safety files and mutable growth slots.
 * Autonomous growth pipelines may only write to `self-growth` and bounded local growth stores;
 * they may never mutate core constitution files or access the `user-relationship` memory domain.
 */
import { basename, normalize } from 'node:path';
import type { GrowthChange } from './proposals.ts';

export const FROZEN_CONSTITUTION_FILES = Object.freeze([
  'CONSTITUTION.md',
  'ORIENTATION.md',
  'SELF.md',
  'PARTNER.md',
] as const);

export const FORBIDDEN_GROWTH_DOMAINS = Object.freeze([
  'user-relationship',
] as const);

export const ALLOWED_GROWTH_DOMAINS = Object.freeze([
  'self-growth',
] as const);

export const MUTABLE_GROWTH_SLOTS = Object.freeze([
  'growth-policies.json',
  'style-rules.json',
  'style-feedback.json',
  'content-filter-rules.json',
  'interest-graph.sqlite',
  'growth-feedback-candidates.json',
  'operation-experiences.jsonl',
  'pragmatic-lexicon.json',
  'self-evolution-profile.json',
  'skill-playbooks.json',
] as const);

export class CoreConstitutionViolationError extends Error {
  readonly code: 'CORE_CONSTITUTION_LOCKED' | 'FORBIDDEN_MEMORY_DOMAIN' | 'EXTERNAL_WRITE_FORBIDDEN';
  readonly target: string;

  constructor(
    code: 'CORE_CONSTITUTION_LOCKED' | 'FORBIDDEN_MEMORY_DOMAIN' | 'EXTERNAL_WRITE_FORBIDDEN',
    target: string,
    message: string,
  ) {
    super(message);
    this.name = 'CoreConstitutionViolationError';
    this.code = code;
    this.target = target;
  }
}

const FROZEN_SET = new Set<string>(FROZEN_CONSTITUTION_FILES.map((name) => name.toUpperCase()));
const FORBIDDEN_DOMAIN_SET = new Set<string>(FORBIDDEN_GROWTH_DOMAINS);

export function isFrozenConstitutionFile(filePath: string): boolean {
  const cleaned = normalize(filePath.trim()).replace(/\\/g, '/');
  if (!cleaned) return false;
  const base = basename(cleaned).toUpperCase();
  return FROZEN_SET.has(base);
}

/** Hard guard: throws if an autonomous growth write targets any frozen core persona file. */
export function assertGrowthWriteAllowed(targetFile: string): void {
  if (isFrozenConstitutionFile(targetFile)) {
    throw new CoreConstitutionViolationError(
      'CORE_CONSTITUTION_LOCKED',
      targetFile,
      `Autonomous growth is forbidden from modifying frozen core file: ${targetFile}`,
    );
  }
}

/** Hard guard: throws if a growth pipeline tries to read or write `user-relationship` or any non-`self-growth` domain. */
export function assertGrowthDomainAllowed(domain: string): void {
  const normalized = domain.trim().toLowerCase();
  if (!normalized || FORBIDDEN_DOMAIN_SET.has(normalized) || normalized !== 'self-growth') {
    throw new CoreConstitutionViolationError(
      'FORBIDDEN_MEMORY_DOMAIN',
      domain,
      `Continuous growth engine may only access the "self-growth" domain; denied: ${domain || '(empty)'}`,
    );
  }
}

/** Validates that a set of autonomous growth changes only targets bounded `BEHAVIOR_POLICY` slots. */
export function validateAutonomousGrowthChanges(changes: readonly GrowthChange[]): { ok: true } | { ok: false; violations: string[] } {
  const violations: string[] = [];
  for (const change of changes) {
    if (isFrozenConstitutionFile(change.file) || change.file !== 'BEHAVIOR_POLICY') {
      violations.push(`Frozen core persona target denied for autonomous growth: ${change.file}`);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/** Hard guard: blocks any external platform write action (like/comment/post/follow/dm) from growth observers. */
export function assertReadOnlyExternalAction(action: string): void {
  const normalized = action.trim().toLowerCase();
  const forbidden = ['like', 'comment', 'post', 'publish', 'follow', 'unfollow', 'reply', 'dm', 'send', 'favorite', 'repost', 'share_external'];
  if (forbidden.some((verb) => normalized === verb || normalized.includes(verb))) {
    throw new CoreConstitutionViolationError(
      'EXTERNAL_WRITE_FORBIDDEN',
      action,
      `Growth observer is strictly read-only; external write action denied: ${action}`,
    );
  }
}
