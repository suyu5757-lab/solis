import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LIST_FILES_MAX_CHARS,
  LIST_FILES_MAX_ENTRIES,
  boundListFilesOutput,
} from '../core/tool-receipt-truncator.ts';

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'coopanion-list-files-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('boundListFilesOutput', () => {
  it('passes through small directory listings untouched without truncation notice', () => {
    const raw = [
      'CONSTITUTION.md',
      'PARTNER.md',
      'notes/daily-2026-11-30.md',
      'partner/preferences.md',
    ].join('\n');

    const res = boundListFilesOutput(raw);
    expect(res.truncated).toBe(false);
    expect(res.text).toBe(raw);
    expect(res.originalChars).toBe(raw.length);
    expect(res.fullOutputPath).toBeUndefined();
    expect(res.text).not.toContain('[truncated:');
  });

  it('caps oversized output (>= 18,000 chars) within char limit without slicing any path in half', () => {
    withTempDir((tempDir) => {
      const entries = Array.from({ length: 420 }, (_, i) =>
        `blobs/2026-11/session_${String(i).padStart(4, '0')}/artifact_screenshot_preview_capture_${String(i).padStart(4, '0')}.png`,
      );
      const raw = entries.join('\n');
      expect(raw.length).toBeGreaterThanOrEqual(18_000);

      const res = boundListFilesOutput(raw, { tempDir });
      expect(res.truncated).toBe(true);
      expect(res.originalChars).toBe(raw.length);
      expect(res.text.length).toBeLessThanOrEqual(LIST_FILES_MAX_CHARS);

      const outLines = res.text.split('\n');
      const notice = outLines.pop()!;
      expect(outLines.length).toBeGreaterThan(0);
      expect(outLines.length).toBeLessThanOrEqual(LIST_FILES_MAX_ENTRIES);

      // Every kept line must match the original entry verbatim in original order (no mid-path slicing)
      for (let i = 0; i < outLines.length; i += 1) {
        expect(outLines[i]).toBe(entries[i]);
      }

      // Structured truncation summary includes shown/total entries, shown/original chars, and guidance
      expect(notice).toContain(`showing ${outLines.length}/${entries.length} entries`);
      expect(notice).toContain(`/${raw.length} chars`);
      expect(notice).toContain('pass a narrower subdirectory or pattern');

      // Full listing persisted cleanly to temp file
      expect(res.fullOutputPath).toBeTruthy();
      expect(existsSync(res.fullOutputPath!)).toBe(true);
      expect(readFileSync(res.fullOutputPath!, 'utf8')).toBe(raw);
    });
  });

  it('caps by entry limit when entry count exceeds maxEntries even if total chars are under maxChars', () => {
    withTempDir((tempDir) => {
      const entries = Array.from({ length: 240 }, (_, i) => `f${i}.md`);
      const raw = entries.join('\n');
      expect(raw.length).toBeLessThan(LIST_FILES_MAX_CHARS);
      expect(entries.length).toBeGreaterThan(LIST_FILES_MAX_ENTRIES);

      const res = boundListFilesOutput(raw, { tempDir });
      expect(res.truncated).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(LIST_FILES_MAX_CHARS);

      const outLines = res.text.split('\n');
      const notice = outLines.pop()!;
      expect(outLines.length).toBe(LIST_FILES_MAX_ENTRIES);
      expect(outLines[0]).toBe('f0.md');
      expect(outLines[LIST_FILES_MAX_ENTRIES - 1]).toBe(`f${LIST_FILES_MAX_ENTRIES - 1}.md`);
      expect(notice).toContain(`showing ${LIST_FILES_MAX_ENTRIES}/240 entries`);
      expect(notice).toContain(`/${raw.length} chars`);
      expect(notice).toContain('pass a narrower subdirectory or pattern');
    });
  });

  it('handles empty directory output and single ultra-long filename without crashing or looping', () => {
    withTempDir((tempDir) => {
      // Empty string
      const emptyRes = boundListFilesOutput('', { tempDir });
      expect(emptyRes.truncated).toBe(false);
      expect(emptyRes.text).toBe('');
      expect(emptyRes.originalChars).toBe(0);

      // Single ultra-long filename exceeding LIST_FILES_MAX_CHARS
      const hugeName = `deep/${'a'.repeat(LIST_FILES_MAX_CHARS + 2_000)}.txt`;
      const hugeRes = boundListFilesOutput(hugeName, { tempDir });
      expect(hugeRes.truncated).toBe(true);
      expect(hugeRes.originalChars).toBe(hugeName.length);
      expect(hugeRes.text.length).toBeLessThanOrEqual(LIST_FILES_MAX_CHARS);
      expect(hugeRes.text).toContain(`showing 0/1 entries, 0/${hugeName.length} chars`);
      expect(hugeRes.text).toContain('pass a narrower subdirectory or pattern');
      expect(hugeRes.fullOutputPath).toBeTruthy();
      expect(existsSync(hugeRes.fullOutputPath!)).toBe(true);
    });
  });
});
