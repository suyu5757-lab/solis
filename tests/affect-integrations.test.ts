import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PragmaticLexiconStore } from '../core/growth/pragmatic-lexicon.ts';
import { buildAutonomousExplorePrompt, buildProactiveTickPrompt } from '../core/proactive/prompt.ts';
import { DEPLOYMENT, seed } from '../core/seed.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Affect cross-surface integrations (Phase 2 / 4 / 5)', () => {
  it('idempotently seeds all inner-life workspace files without overwriting user edits', () => {
    const home = makeTempDir('coopanion-seed-inner-');
    seed(home, 'zh');
    const ws = join(home, DEPLOYMENT, 'workspace');
    const expected = [
      'SELF.md',
      'SELF.history.md',
      'agenda/now.md',
      'mind/README.md',
      'mind/now.md',
      'mind/intentions.md',
      'self-review/README.md',
      'self-review/TEMPLATE.md',
    ];
    for (const rel of expected) {
      expect(existsSync(join(ws, rel)), rel).toBe(true);
    }

    // Mutate SELF.md and mind/now.md, then re-run seed() — edits MUST survive.
    writeFileSync(join(ws, 'SELF.md'), '# 我\n自定义近况', 'utf8');
    writeFileSync(join(ws, 'mind/now.md'), '今天想吃草莓蛋糕', 'utf8');
    seed(home, 'zh');
    expect(readFileSync(join(ws, 'SELF.md'), 'utf8')).toBe('# 我\n自定义近况');
    expect(readFileSync(join(ws, 'mind/now.md'), 'utf8')).toBe('今天想吃草莓蛋糕');
  });

  it('dynamically biases pragmatic lexicon valence counts while keeping L1 hygiene intact', () => {
    const dir = makeTempDir('coopanion-lexicon-bias-');
    const store = new PragmaticLexiconStore(join(dir, 'pragmatic-lexicon.json'));
    const biased = store.selectForPrompt({
      perValence: 3,
      valenceCounts: { positive: 1, neutral: 2, negative: 4 },
      seedKey: 'test-seed',
    });
    expect(biased.positive).toHaveLength(1);
    expect(biased.neutral).toHaveLength(2);
    expect(biased.negative).toHaveLength(4);

    // L1 toxic candidate still rejected
    const ingest = store.ingestCandidates([
      {
        phrase: '傻逼滚蛋',
        valence: 'negative',
        register: 'blunt',
        whenToUse: '生气时',
        avoidWhen: '平时',
        example: { context: '吵架', reply: '傻逼滚蛋' },
      },
    ]);
    expect(ingest.accepted).toBe(0);
    expect(ingest.rejected).toBe(1);
  });

  it('injects affectSnapshot into private heartbeat and only sanitized exploreMoodCue into autonomous explore', () => {
    const now = new Date('2026-12-07T15:30:00+08:00');
    const privatePrompt = buildProactiveTickPrompt({
      lang: 'zh',
      now,
      quietSeconds: 1800,
      desktop: {
        capturedAt: now.getTime(),
        appName: 'VS Code',
        category: 'coding',
        dwellSeconds: 1200,
        frontAppFullscreen: false,
        sameAppMinutes: 20,
        continuousCodingMinutes: 20,
        nowPlaying: null,
        idleSeconds: 60,
      },
      pomodoro: null,
      focusAlertMinutes: 90,
      affectSnapshot: '心里还憋着一点小委屈，嘴上硬着不肯先软。',
    });
    expect(privatePrompt.text).toContain('心里还憋着一点小委屈');

    const explorePrompt = buildAutonomousExplorePrompt({
      lang: 'zh',
      now,
      mode: 'open_web',
      triggerKind: 'idle',
      sessionNumberToday: 1,
      maxSessionsPerDay: 3,
      maxMinutesPerSession: 8,
      maxWritesPerSession: 1,
      muteAudio: true,
      allowSocialInteract: true,
      platforms: [],
      exploreMoodCue: '精力不错，好奇心在线，适合顺手逛点新鲜东西。',
    });
    expect(explorePrompt).toContain('精力不错，好奇心在线');
    expect(explorePrompt).toContain('公开互动保持克制友善');
  });
});
