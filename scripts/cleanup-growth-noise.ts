/**
 * Read-only by default (`--dry-run`) cleanup script for historical `pragmatic-lexicon.json`
 * regex-scraped noise (`source === 'idle_learning'` with `usedCount === 0` or default placeholder
 * templates / non-colloquial proper nouns).
 *
 * Self-contained (zero `cortico` transitive imports) so it runs directly via:
 *   node scripts/cleanup-growth-noise.ts --dry-run
 *   node scripts/cleanup-growth-noise.ts --apply [--file /path/to/pragmatic-lexicon.json]
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface PragmaticLexiconEntry {
  id: string;
  phrase: string;
  valence: 'positive' | 'neutral' | 'negative';
  register: 'casual' | 'blunt' | 'dry' | 'teasing' | 'warm';
  whenToUse: string;
  avoidWhen: string;
  example?: string;
  source: 'seed' | 'idle_learning' | 'user_feedback' | 'douyin_browse';
  status: 'candidate' | 'active' | 'retired';
  score: number;
  usedCount?: number;
  positiveOutcomes?: number;
  negativeOutcomes?: number;
  createdAt?: string;
  updatedAt?: string;
}

interface StoredLexicon {
  version?: number;
  updatedAt?: string;
  entries?: PragmaticLexiconEntry[];
}

const LEGACY_PLACEHOLDER_WHEN_TO_USE = '日常轻松对话或吐槽时自然穿插';
const NON_COLLOQUIAL_NOUN_OR_CLAUSE_RE = /(?:公司|集团|有限|研究院|学院|大学|系统|平台|模型|算法|协议|框架|引擎|芯片|计划|项目|工程|报告|大会|发布会|产品|服务|工具|版本|功能|技术|标准|规范|指数|基金|银行|中心|实验室|工作室|团队|官方|行业|市场|经济|社会|政策|法规|条例|办法|通知|公告|新闻|媒体|网站|应用|软件|硬件|接口|数据|网络|架构|方案|流程|机制|策略|模式|体系|生态|产业|领域|趋势|方向|问题|原因|结果|方法|步骤|指南|教程|手册|文档|论文|专栏|系列|专题|第[一二三四五六七八九十\d]+[章期季集节篇部]|20\d{2}|19\d{2})/;
const COLLOQUIAL_MARKER_RE = /(?:哈哈|嘿|哎|哇|嘛|呀|啦|呗|咯|呐|捏|呜|欸|绝了|离谱|稳了|笑死|好耶|冲|躺平|摸鱼|破防|上头|下头|真香|拿捏|绷不住|狠狠|有点东西|太会了|懂的都懂|别太|咱就是说|有一说一|难绷|寄了|糊了|麻了|救命|绝绝子|好家伙|好家伙|整活|恰饭|水一下|打call|yy|xswl|666|牛哇|厉害了|服了|行吧|算了|得嘞|安排|搞起|冲冲冲|贴贴|抱抱|么么|呜呜|嘤|哼|切|噫|啧|嘶)/i;

function isLegacyIdleTemplateEntry(entry: PragmaticLexiconEntry): boolean {
  if (entry.source !== 'idle_learning') return false;
  const when = (entry.whenToUse ?? '').trim();
  if (!when || when === LEGACY_PLACEHOLDER_WHEN_TO_USE) return true;
  if (when.startsWith('来自') && when.includes('语料')) return true;
  return false;
}

function isNonColloquialNoise(phrase: string): boolean {
  const clean = phrase.trim();
  if (clean.length < 2 || clean.length > 16) return true;
  if (/[，。！？、；：""''（）【】《》\n\r\t]/.test(clean)) return true;
  if (NON_COLLOQUIAL_NOUN_OR_CLAUSE_RE.test(clean) && !COLLOQUIAL_MARKER_RE.test(clean)) {
    return true;
  }
  return false;
}

function resolveDefaultLexiconPaths(): string[] {
  const home = homedir();
  return [
    join(home, 'Library', 'Application Support', 'Solis', 'deployments', 'coopanion', 'continuous-growth', 'pragmatic-lexicon.json'),
    join(home, 'Library', 'Application Support', 'Solis', 'continuous-growth', 'pragmatic-lexicon.json'),
    join(home, 'Library', 'Application Support', 'Coopanion', 'deployments', 'coopanion', 'continuous-growth', 'pragmatic-lexicon.json'),
    join(home, 'Library', 'Application Support', 'Coopanion', 'continuous-growth', 'pragmatic-lexicon.json'),
  ];
}

function shouldCleanEntry(entry: PragmaticLexiconEntry): { remove: boolean; reason: string } {
  if (entry.source === 'seed') return { remove: false, reason: 'keep_seed' };
  if (entry.source === 'douyin_browse' || entry.source === 'user_feedback') {
    return { remove: false, reason: `keep_${entry.source}` };
  }
  if (entry.source === 'idle_learning') {
    if (isLegacyIdleTemplateEntry(entry)) {
      return { remove: true, reason: 'legacy_idle_template' };
    }
    if ((entry.usedCount ?? 0) === 0) {
      if (isNonColloquialNoise(entry.phrase)) {
        return { remove: true, reason: 'unused_non_colloquial_noise' };
      }
      return { remove: true, reason: 'unused_idle_learning' };
    }
  }
  return { remove: false, reason: 'keep' };
}

function main(): void {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const fileIdx = args.indexOf('--file');
  const explicitFile = fileIdx >= 0 ? args[fileIdx + 1] : undefined;

  const targetPath = explicitFile
    ? explicitFile
    : resolveDefaultLexiconPaths().find((p) => existsSync(p));

  if (!targetPath || !existsSync(targetPath)) {
    console.log(JSON.stringify({
      mode: apply ? 'apply' : 'dry-run',
      status: 'not_found',
      checkedPaths: explicitFile ? [explicitFile] : resolveDefaultLexiconPaths(),
    }, null, 2));
    return;
  }

  const raw = JSON.parse(readFileSync(targetPath, 'utf8')) as StoredLexicon;
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const kept: PragmaticLexiconEntry[] = [];
  const removed: Array<{ id: string; phrase: string; source: string; status: string; usedCount: number; reason: string }> = [];

  for (const entry of entries) {
    const decision = shouldCleanEntry(entry);
    if (decision.remove) {
      removed.push({
        id: entry.id,
        phrase: entry.phrase,
        source: entry.source,
        status: entry.status,
        usedCount: entry.usedCount ?? 0,
        reason: decision.reason,
      });
    } else {
      kept.push(entry);
    }
  }

  const summary = {
    mode: apply ? 'apply' : 'dry-run',
    targetPath,
    totalBefore: entries.length,
    removedCount: removed.length,
    keptCount: kept.length,
    keptBySource: kept.reduce<Record<string, number>>((acc, e) => {
      acc[e.source] = (acc[e.source] ?? 0) + 1;
      return acc;
    }, {}),
    removedSamples: removed.slice(0, 20),
  };

  if (!apply) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const backupPath = `${targetPath}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  copyFileSync(targetPath, backupPath);
  const next: StoredLexicon = {
    version: raw.version ?? 1,
    updatedAt: new Date().toISOString(),
    entries: kept,
  };
  writeFileSync(targetPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ ...summary, backupPath, applied: true }, null, 2));
}

main();
