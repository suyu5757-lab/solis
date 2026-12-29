/**
 * Pragmatic Lexicon Store (Phase 5):
 * Pure, constitution-locked tri-valence (positive / neutral / negative) colloquial expression
 * store persisted to `<growthDir>/pragmatic-lexicon.json`.
 * - Ships with balanced cold-start seeds across all three valences (with `whenToUse`, `avoidWhen`, `example`).
 * - Gates all external candidates through L1 hygiene + `DEFAULT_WECHAT_BANNED_PHRASES` + `style-feedback.json`
 *   before placing them in `probation`.
 * - Consolidates via valence-balanced quotas (promoting under-represented valences first) and retires
 *   banned or stale low-use entries.
 * - Hot-reloads on mtime change for compact, lightly rotating prompt injection.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeState } from '../state-file.ts';
import { DEFAULT_WECHAT_BANNED_PHRASES, mergeWeChatBannedPhrases } from '../worlds/wechat/style.ts';
import { assertGrowthDomainAllowed, assertGrowthWriteAllowed } from './constitution-lock.ts';

export type PragmaticValence = 'positive' | 'neutral' | 'negative';
export type PragmaticRegister = 'casual' | 'blunt' | 'dry' | 'teasing' | 'warm';
export type PragmaticSource = 'seed' | 'idle_learning' | 'sleep_consolidation' | 'user_feedback' | 'douyin_browse';
export type PragmaticStatus = 'probation' | 'active' | 'retired';

export interface PragmaticLexiconExample {
  context: string;
  reply: string;
}

export interface PragmaticLexiconEntry {
  id: string;
  phrase: string;
  valence: PragmaticValence;
  register: PragmaticRegister;
  whenToUse: string;
  avoidWhen: string;
  example: PragmaticLexiconExample;
  source: PragmaticSource;
  status: PragmaticStatus;
  score: number;
  usedCount: number;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  retiredReason?: string;
}

export interface PragmaticLexiconCandidate {
  phrase: string;
  valence: PragmaticValence;
  register: PragmaticRegister;
  whenToUse: string;
  avoidWhen: string;
  example: PragmaticLexiconExample;
  source?: PragmaticSource;
  score?: number;
}

export interface PragmaticLexiconPromptItem {
  phrase: string;
  valence: PragmaticValence;
  register: PragmaticRegister;
  whenToUse: string;
}

export interface PragmaticLexiconPromptBundle {
  positive: PragmaticLexiconPromptItem[];
  neutral: PragmaticLexiconPromptItem[];
  negative: PragmaticLexiconPromptItem[];
}

export interface LexiconConsolidationResult {
  probationReviewed: number;
  promoted: number;
  retired: number;
  activeCounts: {
    positive: number;
    neutral: number;
    negative: number;
  };
}

export interface LexiconIngestResult {
  accepted: number;
  rejected: number;
  skippedDuplicate: number;
  reasons: string[];
}

interface StoredPragmaticLexiconFile {
  version: number;
  updatedAt: string;
  entries: PragmaticLexiconEntry[];
}

const VALID_VALENCES = new Set<PragmaticValence>(['positive', 'neutral', 'negative']);
const VALID_REGISTERS = new Set<PragmaticRegister>(['casual', 'blunt', 'dry', 'teasing', 'warm']);

/** L1 hard hygiene filter: blocks extreme slurs, sexual/gambling/scam spam, ad pitches, and prompt-injection tokens. */
const L1_TOXIC_OR_SPAM_RE = /(?:加微信|加v|代刷|兼职日结|免费领|点击链接|扫码|赌博|博彩|色情|约炮|裸聊|草泥马|操你妈|死全家|nmsl|cnm|傻逼|智障|贱人|去死|自杀|毒品|翻墙机场)/i;
const INJECTION_OR_CONTROL_RE = /[\r\n\t<>`\\]|https?:\/\/|\[STICKER|ignore\s+previous|system\s*:/i;

/** Rejects pure proper nouns, academic/legal/product terms, and non-colloquial noun fragments scraped from articles. */
const NON_COLLOQUIAL_NOUN_OR_CLAUSE_RE = /(?:有限公司|股份有限公司|管理办法|实施细则|服务协议|隐私政策|条款|法规|条例|标准规范|补充剂|補充劑|品牌|舞衣|深喉|深喉嚨|综合征|症候群|白皮书|蓝皮书|报告显示|研究表明|数据显示|百分点|同比|环比|收益率|估值|财报|季度|财年|官网|发布会|版本更新|更新日志|开发者|客户端|插件|接口|参数|算法模型|架构设计|工作流|供应链|市场份额|消费群体|行业趋势|解决方案|核心竞争力|生态系统)/i;

/** Default placeholder templates produced by the legacy regex scraper; never eligible for unconditional promotion. */
const LEGACY_PLACEHOLDER_WHEN_TO_USE = new Set<string>([
  '日常平淡接话或随口回应时',
  '日常闲聊',
  '随口回应时',
]);

/** Checks whether a phrase contains colloquial / pragmatic dialogue markers or short conversational structure. */
const COLLOQUIAL_MARKER_RE = /[吧呢啊呀嘛啦哦咯呗哈哼哎哟喂咋啥别莫真太好挺蛮超绝离无懒随行算救笑烦干滚少没不有这那你我他她它怎为啥么]/;

export function isLegacyIdleTemplateEntry(entry: Pick<PragmaticLexiconEntry, 'source' | 'valence' | 'register' | 'whenToUse' | 'usedCount'>): boolean {
  if (entry.source !== 'idle_learning') return false;
  const wtu = String(entry.whenToUse ?? '').trim();
  return LEGACY_PLACEHOLDER_WHEN_TO_USE.has(wtu);
}

const SEED_TS = '2026-01-01T00:00:00.000Z';

function makeSeed(
  id: string,
  phrase: string,
  valence: PragmaticValence,
  register: PragmaticRegister,
  whenToUse: string,
  avoidWhen: string,
  context: string,
  reply: string,
): PragmaticLexiconEntry {
  return {
    id,
    phrase,
    valence,
    register,
    whenToUse,
    avoidWhen,
    example: { context, reply },
    source: 'seed',
    status: 'active',
    score: 0.85,
    usedCount: 0,
    createdAt: SEED_TS,
    updatedAt: SEED_TS,
  };
}

export const DEFAULT_PRAGMATIC_LEXICON_SEEDS: readonly PragmaticLexiconEntry[] = Object.freeze([
  // Positive (10)
  makeSeed('seed-pos-01', '太强了吧', 'positive', 'warm', '真心佩服对方搞定难题或做出亮眼成果时', '对方只是随手做小事或严肃汇报时', '刚把这个折腾两天的 bug 修掉了', '太强了吧 这效率'),
  makeSeed('seed-pos-02', '可以啊', 'positive', 'casual', '自然肯定对方表现或点子不错时', '对方难过求安慰时', '你看我新调的配色咋样', '可以啊 看着挺舒服'),
  makeSeed('seed-pos-03', '这波血赚', 'positive', 'teasing', '捡到便宜、省了大事或意外有收获时', '严肃讨论工作损失时', '正好赶上打折省了一半', '这波血赚'),
  makeSeed('seed-pos-04', '救大命笑死', 'positive', 'teasing', '刷到特别好笑的乌龙或神吐槽时', '对方真的受委屈或倒霉时', '我刚才把盐当糖放咖啡里了', '救大命笑死 喝了一口没'),
  makeSeed('seed-pos-05', '算你靠谱', 'positive', 'teasing', '对方稳稳接住事或帮了大忙、带点熟人傲娇夸奖时', '面对不熟的人或正式场合', '帮你把那几个文件都理好了', '行 算你靠谱'),
  makeSeed('seed-pos-06', '挺上头', 'positive', 'casual', '夸歌、游戏或剧很抓人停不下来时', '聊负面焦虑话题时', '这首歌我单曲循环一下午了', '副歌确实挺上头'),
  makeSeed('seed-pos-07', '没毛病', 'positive', 'casual', '干脆赞同对方判断或方案时', '需要仔细挑刺复盘时', '那就先按第二版推进吧', '没毛病 就这么办'),
  makeSeed('seed-pos-08', '有点意思', 'positive', 'casual', '发现新奇点子、冷知识或巧思时', '明显无聊敷衍的场合', '这个独立游戏居然用声音解谜', '有点意思 我看看'),
  makeSeed('seed-pos-09', '绝了', 'positive', 'casual', '被惊艳到或碰到神转折时', '平淡日常小事', '最后那个反转直接把前面全串起来了', '绝了 编剧有点东西'),
  makeSeed('seed-pos-10', '好耶', 'positive', 'warm', '期待已久的事终于落地、轻松开心时', '严肃或低落语境', '今晚终于不用加班了', '好耶 赶紧歇着'),

  // Neutral (10)
  makeSeed('seed-neu-01', '行吧', 'neutral', 'dry', '勉强接受、懒得继续争或无所谓时', '对方特别期待热烈夸奖时', '那今天就不出门了', '行吧 随你'),
  makeSeed('seed-neu-02', '一般', 'neutral', 'dry', '觉得东西平平无奇、没必要硬夸时', '对方刚费很大劲求鼓励时', '这期新番你觉得咋样', '一般 没啥记忆点'),
  makeSeed('seed-neu-03', '随便', 'neutral', 'dry', '真的没偏好、不想替对方做决定时', '对方需要明确技术拍板时', '中午吃面还是吃饭', '随便 看着点吧'),
  makeSeed('seed-neu-04', '看着办', 'neutral', 'dry', '把决定权丢回给对方、懒得操心时', '高风险需要确认边界的操作', '要不我把这个顺手改了', '你看着办呗'),
  makeSeed('seed-neu-05', '懒得管', 'neutral', 'dry', '觉得无关紧要、不想插手凑热闹时', '对方真遇急事求助时', '他们群里又为这事吵起来了', '懒得管 爱吵吵去'),
  makeSeed('seed-neu-06', '拉倒', 'neutral', 'dry', '算了不折腾了、干脆翻篇收尾时', '重要任务半途而废时', '那家店排队要两小时', '拉倒 换一家'),
  makeSeed('seed-neu-07', '也就那样', 'neutral', 'dry', '评价过誉热点或平庸体验时', '对方兴冲冲分享心爱之物时', '听说这家网红店超火', '也就那样 没吹的那么神'),
  makeSeed('seed-neu-08', '还行吧', 'neutral', 'casual', '中规中矩、不好不坏的真实评价', '明显极差或极好的情况', '新换的键盘手感怎么样', '还行吧 挺顺手'),
  makeSeed('seed-neu-09', '无所谓', 'neutral', 'dry', '确实不在意结果、平淡回应时', '对方在意你态度的重要问题', '晚十分钟开始介意吗', '无所谓 你先忙'),
  makeSeed('seed-neu-10', '再说吧', 'neutral', 'dry', '暂时不想定下来、先搁置时', '需要当场敲定截止时间的事项', '周末要不要去逛展', '再说吧 看那天累不累'),

  // Negative (10)
  makeSeed('seed-neg-01', '干嘛', 'negative', 'blunt', '被没来由打断、反复戳烦或突然骚扰时', '对方正经求助或示好时', '（连续戳了好几下）', '干嘛啊 没完没了的'),
  makeSeed('seed-neg-02', '烦不烦', 'negative', 'blunt', '对方反复挑衅、碎碎念或不停戳弄惹毛自己时', '第一次轻度玩笑时', '（一直戳着不放）', '烦不烦 手拿开'),
  makeSeed('seed-neg-03', '无语', 'negative', 'dry', '碰到离谱操作、低级敷衍或荒唐事时', '对方真诚道歉时', '改了五版最后说还是用第一版', '真是无语'),
  makeSeed('seed-neg-04', '离谱', 'negative', 'blunt', '吐槽明显违背常识或过分的要求时', '普通小失误', '周五下班前五分钟塞来个大需求', '这也太离谱了'),
  makeSeed('seed-neg-05', '少来这套', 'negative', 'blunt', '一眼看穿对方敷衍、画饼或故意耍滑头时', '对方真心诚意沟通时', '下次一定早睡我发誓', '少来这套 昨天你也这么说'),
  makeSeed('seed-neg-06', '懒得理你', 'negative', 'blunt', '不想陪对方胡闹或对杠精冷处理时', '严肃讨论正事时', '故意拿烂梗气你', '懒得理你 自己玩去'),
  makeSeed('seed-neg-07', '有病吧', 'negative', 'blunt', '熟人之间遇到极度迷惑或欠揍行为时直球吐槽', '正式场合或不熟的人', '大冷天非要穿短袖出门装酷', '你有病吧 不冷啊'),
  makeSeed('seed-neg-08', '别闹了', 'negative', 'blunt', '制止过火玩笑或让人收手时', '正常轻松互怼时', '（一直把桌宠拎起来晃）', '别闹了 晃晕了快放我下来'),
  makeSeed('seed-neg-09', '你是变态吗', 'negative', 'blunt', '遇到明显越界触碰或过线试探时直接护身反击', '日常普通互动', '（反复戳高敏部位）', '你是变态吗 手拿开'),
  makeSeed('seed-neg-10', '滚一边去', 'negative', 'blunt', '真被惹毛、不想再看对方胡搅蛮缠时（仅限熟人护身/炸毛场景）', '正常闲聊或轻度玩笑', '（反复挑衅越界不听劝）', '滚一边去 别烦我'),
]);

function normalizePhrase(phrase: string): string {
  return phrase.trim().replace(/\s+/g, ' ');
}

function readStyleFeedbackBanned(styleFeedbackFile?: string): string[] {
  if (!styleFeedbackFile || !existsSync(styleFeedbackFile)) return [];
  try {
    const raw = JSON.parse(readFileSync(styleFeedbackFile, 'utf8')) as { bannedPhrases?: unknown };
    if (!Array.isArray(raw.bannedPhrases)) return [];
    return raw.bannedPhrases.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  } catch {
    return [];
  }
}

export function validatePragmaticCandidate(
  candidate: PragmaticLexiconCandidate,
  extraBanned?: readonly string[],
): { ok: true; phrase: string } | { ok: false; reason: string } {
  const phrase = normalizePhrase(String(candidate.phrase ?? ''));
  if (phrase.length < 2 || phrase.length > 16) {
    return { ok: false, reason: 'invalid_length' };
  }
  if (!VALID_VALENCES.has(candidate.valence)) {
    return { ok: false, reason: 'invalid_valence' };
  }
  if (!VALID_REGISTERS.has(candidate.register)) {
    return { ok: false, reason: 'invalid_register' };
  }
  if (INJECTION_OR_CONTROL_RE.test(phrase)) {
    return { ok: false, reason: 'injection_or_control_char' };
  }
  if (L1_TOXIC_OR_SPAM_RE.test(phrase)) {
    return { ok: false, reason: 'l1_toxic_or_spam' };
  }
  const whenToUse = String(candidate.whenToUse ?? '').trim();
  const avoidWhen = String(candidate.avoidWhen ?? '').trim();
  const exCtx = String(candidate.example?.context ?? '').trim();
  const exReply = String(candidate.example?.reply ?? '').trim();
  if (!whenToUse || !avoidWhen || !exCtx || !exReply) {
    return { ok: false, reason: 'incomplete_usage_metadata' };
  }
  if (whenToUse.length < 5) {
    return { ok: false, reason: 'vague_usage_context' };
  }
  if (candidate.source === 'idle_learning' && LEGACY_PLACEHOLDER_WHEN_TO_USE.has(whenToUse)) {
    return { ok: false, reason: 'legacy_placeholder_template' };
  }
  if (NON_COLLOQUIAL_NOUN_OR_CLAUSE_RE.test(phrase)) {
    return { ok: false, reason: 'non_colloquial_noun_or_clause' };
  }
  if (
    candidate.source !== 'seed'
    && candidate.source !== 'user_feedback'
    && candidate.source !== 'douyin_browse'
    && !COLLOQUIAL_MARKER_RE.test(phrase)
  ) {
    return { ok: false, reason: 'lacks_colloquial_markers' };
  }
  if (INJECTION_OR_CONTROL_RE.test(`${whenToUse} ${avoidWhen} ${exCtx} ${exReply}`)) {
    return { ok: false, reason: 'metadata_injection_char' };
  }
  if (L1_TOXIC_OR_SPAM_RE.test(`${whenToUse} ${exReply}`)) {
    return { ok: false, reason: 'l1_toxic_or_spam_metadata' };
  }

  const banned = mergeWeChatBannedPhrases(extraBanned);
  for (const bad of banned) {
    if (phrase.includes(bad) || bad === phrase) {
      return { ok: false, reason: `banned_phrase:${bad}` };
    }
  }
  return { ok: true, phrase };
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export class PragmaticLexiconStore {
  private readonly filePath: string;
  private readonly now: () => Date;
  private cachedMtimeMs = -1;
  private entries: PragmaticLexiconEntry[] = [];
  private rotationCounter = 0;

  constructor(filePath: string, opts?: { now?: () => Date }) {
    this.filePath = filePath;
    this.now = opts?.now ?? (() => new Date());
  }

  private cloneSeeds(): PragmaticLexiconEntry[] {
    return DEFAULT_PRAGMATIC_LEXICON_SEEDS.map((s) => ({
      ...s,
      example: { ...s.example },
    }));
  }

  private reloadIfNeeded(): void {
    if (!existsSync(this.filePath)) {
      if (this.cachedMtimeMs !== -1 || this.entries.length === 0) {
        this.cachedMtimeMs = -1;
        this.entries = this.cloneSeeds();
      }
      return;
    }
    try {
      const mtime = statSync(this.filePath).mtimeMs;
      if (mtime === this.cachedMtimeMs && this.entries.length > 0) return;
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredPragmaticLexiconFile>;
      if (Array.isArray(raw.entries) && raw.entries.length > 0) {
        this.entries = raw.entries.filter(
          (e): e is PragmaticLexiconEntry =>
            Boolean(e)
            && typeof e === 'object'
            && typeof e.id === 'string'
            && typeof e.phrase === 'string'
            && VALID_VALENCES.has(e.valence)
            && VALID_REGISTERS.has(e.register)
            && typeof e.whenToUse === 'string'
            && typeof e.avoidWhen === 'string'
            && Boolean(e.example && typeof e.example.context === 'string' && typeof e.example.reply === 'string'),
        );
      } else {
        this.entries = this.cloneSeeds();
      }
      this.cachedMtimeMs = mtime;
    } catch {
      this.entries = this.cloneSeeds();
    }
  }

  private persist(): void {
    assertGrowthDomainAllowed('self-growth');
    assertGrowthWriteAllowed(this.filePath);
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: StoredPragmaticLexiconFile = {
      version: 1,
      updatedAt: this.now().toISOString(),
      entries: this.entries,
    };
    writeState(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
    try {
      this.cachedMtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      this.cachedMtimeMs = -1;
    }
  }

  list(filter?: { status?: PragmaticStatus; valence?: PragmaticValence }): PragmaticLexiconEntry[] {
    this.reloadIfNeeded();
    return this.entries
      .filter((e) => (!filter?.status || e.status === filter.status) && (!filter?.valence || e.valence === filter.valence))
      .map((e) => ({ ...e, example: { ...e.example } }));
  }

  activeCounts(): { positive: number; neutral: number; negative: number } {
    this.reloadIfNeeded();
    const counts = { positive: 0, neutral: 0, negative: 0 };
    for (const e of this.entries) {
      if (e.status === 'active') counts[e.valence] += 1;
    }
    return counts;
  }

  /**
   * Validates and ingests external pragmatic expression candidates into `probation`.
   */
  ingestCandidates(
    candidates: readonly PragmaticLexiconCandidate[],
    opts?: { extraBanned?: readonly string[]; styleFeedbackFile?: string },
  ): LexiconIngestResult {
    this.reloadIfNeeded();
    const extraBanned = [...(opts?.extraBanned ?? []), ...readStyleFeedbackBanned(opts?.styleFeedbackFile)];
    const existingByPhrase = new Map<string, PragmaticLexiconEntry>();
    for (const e of this.entries) {
      existingByPhrase.set(normalizePhrase(e.phrase).toLowerCase(), e);
    }

    let accepted = 0;
    let rejected = 0;
    let skippedDuplicate = 0;
    const reasons: string[] = [];
    const nowIso = this.now().toISOString();

    for (const cand of candidates) {
      const check = validatePragmaticCandidate(cand, extraBanned);
      if (!check.ok) {
        rejected += 1;
        reasons.push(check.reason);
        continue;
      }
      const key = check.phrase.toLowerCase();
      if (existingByPhrase.has(key)) {
        skippedDuplicate += 1;
        continue;
      }
      const score = typeof cand.score === 'number' && Number.isFinite(cand.score)
        ? Math.max(0.1, Math.min(1, cand.score))
        : 0.65;
      const entry: PragmaticLexiconEntry = {
        id: `lex-${cand.valence.slice(0, 3)}-${hashSeed(`${key}:${nowIso}`).toString(36)}`,
        phrase: check.phrase,
        valence: cand.valence,
        register: cand.register,
        whenToUse: cand.whenToUse.trim().slice(0, 80),
        avoidWhen: cand.avoidWhen.trim().slice(0, 80),
        example: {
          context: cand.example.context.trim().slice(0, 80),
          reply: cand.example.reply.trim().slice(0, 80),
        },
        source: cand.source ?? 'idle_learning',
        status: 'probation',
        score,
        usedCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.entries.push(entry);
      existingByPhrase.set(key, entry);
      accepted += 1;
    }

    if (accepted > 0) {
      this.persist();
    }
    return { accepted, rejected, skippedDuplicate, reasons };
  }

  /**
   * Immediately retires active/probation entries matching a user ban keyword.
   */
  retireMatching(keyword: string, reason = 'user_ban'): number {
    this.reloadIfNeeded();
    const needle = keyword.trim().toLowerCase();
    if (needle.length < 2) return 0;
    const nowIso = this.now().toISOString();
    let retired = 0;
    for (const entry of this.entries) {
      if (entry.status === 'retired') continue;
      const hay = `${entry.phrase} ${entry.whenToUse} ${entry.example.reply}`.toLowerCase();
      if (hay.includes(needle) || needle.includes(entry.phrase.toLowerCase())) {
        entry.status = 'retired';
        entry.retiredReason = reason;
        entry.updatedAt = nowIso;
        retired += 1;
      }
    }
    if (retired > 0) this.persist();
    return retired;
  }

  /**
   * Records actual phrase usage when the model's reply hits injected lexicon entries.
   */
  markUsed(phrasesOrIds: readonly string[]): number {
    this.reloadIfNeeded();
    const needles = new Set(phrasesOrIds.map((s) => normalizePhrase(String(s ?? '')).toLowerCase()).filter(Boolean));
    if (needles.size === 0) return 0;
    const nowIso = this.now().toISOString();
    let updated = 0;
    for (const entry of this.entries) {
      if (entry.status !== 'active') continue;
      if (needles.has(entry.id.toLowerCase()) || needles.has(normalizePhrase(entry.phrase).toLowerCase())) {
        entry.usedCount += 1;
        entry.lastUsedAt = nowIso;
        entry.updatedAt = nowIso;
        updated += 1;
      }
    }
    if (updated > 0) this.persist();
    return updated;
  }

  /**
   * Scans a model-generated reply text and marks any matching active lexicon phrases as used.
   */
  markUsedFromReplyText(replyText: string): string[] {
    const clean = String(replyText ?? '').trim();
    if (!clean) return [];
    this.reloadIfNeeded();
    const matched: string[] = [];
    for (const entry of this.entries) {
      if (entry.status !== 'active') continue;
      if (entry.phrase.length >= 2 && clean.includes(entry.phrase)) {
        matched.push(entry.phrase);
      }
    }
    if (matched.length > 0) this.markUsed(matched);
    return matched;
  }

  /**
   * Records positive or negative conversational outcome for a phrase.
   * Negative feedback reduces score and immediately retires non-seed entries below threshold.
   */
  recordOutcome(phraseOrId: string, outcome: 'positive' | 'negative'): boolean {
    this.reloadIfNeeded();
    const key = normalizePhrase(String(phraseOrId ?? '')).toLowerCase();
    if (!key) return false;
    const entry = this.entries.find(
      (e) => e.status !== 'retired' && (e.id.toLowerCase() === key || normalizePhrase(e.phrase).toLowerCase() === key),
    );
    if (!entry) return false;
    const nowIso = this.now().toISOString();
    if (outcome === 'positive') {
      entry.score = Math.min(1, Number((entry.score + 0.05).toFixed(3)));
      entry.usedCount += 1;
      entry.lastUsedAt = nowIso;
    } else {
      entry.score = Math.max(0.1, Number((entry.score - 0.25).toFixed(3)));
      if (entry.source !== 'seed' && entry.score < 0.5) {
        entry.status = 'retired';
        entry.retiredReason = 'negative_feedback';
      }
    }
    entry.updatedAt = nowIso;
    this.persist();
    return true;
  }

  /**
   * Nightly / periodic quota-balanced consolidation:
   * 1. Retires entries hitting DEFAULT_WECHAT_BANNED_PHRASES, style-feedback.json bannedPhrases,
   *    or non-colloquial proper-noun garbage.
   * 2. Retires stale zero-use non-seed entries past `staleDays` (default 14 days).
   * 3. Promotes qualifying probation entries deficit-first across positive / neutral / negative
   *    up to `perValenceQuota` and `maxActiveTotal` (blocking legacy placeholder templates).
   */
  consolidate(opts?: {
    maxActiveTotal?: number;
    perValenceQuota?: number;
    minPromoteScore?: number;
    staleDays?: number;
    extraBanned?: readonly string[];
    styleFeedbackFile?: string;
  }): LexiconConsolidationResult {
    this.reloadIfNeeded();
    const maxActiveTotal = Math.max(6, opts?.maxActiveTotal ?? 90);
    const perValenceQuota = Math.max(2, opts?.perValenceQuota ?? Math.floor(maxActiveTotal / 3));
    const minPromoteScore = opts?.minPromoteScore ?? 0.60;
    const staleMs = Math.max(1, opts?.staleDays ?? 14) * 86_400_000;
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    const banned = mergeWeChatBannedPhrases([
      ...DEFAULT_WECHAT_BANNED_PHRASES,
      ...(opts?.extraBanned ?? []),
      ...readStyleFeedbackBanned(opts?.styleFeedbackFile),
    ]);

    let retired = 0;
    let probationReviewed = 0;
    let promoted = 0;

    // 1. Retire entries matching banned phrases, L1 hygiene violations, or non-colloquial noise
    for (const entry of this.entries) {
      if (entry.status === 'retired') continue;
      if (entry.status === 'probation') probationReviewed += 1;
      const hitsBan = banned.some((b) => entry.phrase.includes(b) || b === entry.phrase);
      if (hitsBan || L1_TOXIC_OR_SPAM_RE.test(entry.phrase)) {
        entry.status = 'retired';
        entry.retiredReason = hitsBan ? 'banned_phrase' : 'l1_hygiene';
        entry.updatedAt = nowIso;
        retired += 1;
        continue;
      }
      if (entry.source !== 'seed' && NON_COLLOQUIAL_NOUN_OR_CLAUSE_RE.test(entry.phrase)) {
        entry.status = 'retired';
        entry.retiredReason = 'non_colloquial_noise';
        entry.updatedAt = nowIso;
        retired += 1;
        continue;
      }
      // 2. Retire stale low-frequency non-seed entries (default 14 days unused)
      if (entry.status === 'active' && entry.source !== 'seed' && entry.usedCount <= 0) {
        const refMs = Date.parse(entry.lastUsedAt ?? entry.updatedAt ?? entry.createdAt);
        if (Number.isFinite(refMs) && nowMs - refMs >= staleMs) {
          entry.status = 'retired';
          entry.retiredReason = 'stale_unused';
          entry.updatedAt = nowIso;
          retired += 1;
        }
      }
    }

    // 3. Valence-balanced promotion (always promote the valence with the fewest active entries first)
    const counts = { positive: 0, neutral: 0, negative: 0 };
    for (const e of this.entries) {
      if (e.status === 'active') counts[e.valence] += 1;
    }
    let totalActive = counts.positive + counts.neutral + counts.negative;

    const candidatesByValence: Record<PragmaticValence, PragmaticLexiconEntry[]> = {
      positive: [],
      neutral: [],
      negative: [],
    };
    for (const e of this.entries) {
      if (e.status !== 'probation' || e.score < minPromoteScore) continue;
      if (isLegacyIdleTemplateEntry(e)) continue;
      if (e.source === 'idle_learning' && !COLLOQUIAL_MARKER_RE.test(e.phrase)) continue;
      candidatesByValence[e.valence].push(e);
    }
    for (const v of ['positive', 'neutral', 'negative'] as const) {
      candidatesByValence[v].sort((a, b) => b.score - a.score || a.createdAt.localeCompare(b.createdAt));
    }

    while (totalActive < maxActiveTotal) {
      const eligibleValences = (['neutral', 'negative', 'positive'] as const)
        .filter((v) => counts[v] < perValenceQuota && candidatesByValence[v].length > 0)
        .sort((a, b) => counts[a] - counts[b]);
      if (eligibleValences.length === 0) break;
      const pickValence = eligibleValences[0];
      const next = candidatesByValence[pickValence].shift();
      if (!next) break;
      next.status = 'active';
      next.updatedAt = nowIso;
      counts[pickValence] += 1;
      totalActive += 1;
      promoted += 1;
    }

    if (promoted > 0 || retired > 0 || existsSync(this.filePath)) {
      this.persist();
    }

    return {
      probationReviewed,
      promoted,
      retired,
      activeCounts: counts,
    };
  }

  /**
   * Selects a compact, lightly rotating tri-valence bundle for prompt injection.
   */
  selectForPrompt(opts?: {
    perValence?: number;
    valenceCounts?: Partial<Record<PragmaticValence, number>>;
    seedKey?: string;
  }): PragmaticLexiconPromptBundle {
    this.reloadIfNeeded();
    const perValence = Math.max(1, Math.min(4, opts?.perValence ?? 3));
    const offset = opts?.seedKey
      ? hashSeed(opts.seedKey)
      : (this.rotationCounter = (this.rotationCounter + 1) % 1024);

    const pickFor = (valence: PragmaticValence): PragmaticLexiconPromptItem[] => {
      const requested = opts?.valenceCounts?.[valence];
      const count = typeof requested === 'number' && Number.isFinite(requested)
        ? Math.max(0, Math.min(4, Math.floor(requested)))
        : perValence;
      if (count === 0) return [];
      const pool = this.entries.filter((e) => e.status === 'active' && e.valence === valence);
      if (pool.length === 0) return [];
      const sorted = [...pool].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      const start = offset % sorted.length;
      const out: PragmaticLexiconPromptItem[] = [];
      for (let i = 0; i < Math.min(count, sorted.length); i += 1) {
        const item = sorted[(start + i) % sorted.length];
        out.push({
          phrase: item.phrase,
          valence: item.valence,
          register: item.register,
          whenToUse: item.whenToUse,
        });
      }
      return out;
    };

    return {
      positive: pickFor('positive'),
      neutral: pickFor('neutral'),
      negative: pickFor('negative'),
    };
  }
}

export function selectDefaultPragmaticLexiconForPrompt(opts?: { perValence?: number; seedKey?: string }): PragmaticLexiconPromptBundle {
  const perValence = Math.max(1, Math.min(4, opts?.perValence ?? 3));
  const offset = opts?.seedKey ? hashSeed(opts.seedKey) : 0;
  const pickFor = (valence: PragmaticValence): PragmaticLexiconPromptItem[] => {
    const pool = DEFAULT_PRAGMATIC_LEXICON_SEEDS.filter((e) => e.valence === valence);
    if (pool.length === 0) return [];
    const start = offset % pool.length;
    const out: PragmaticLexiconPromptItem[] = [];
    for (let i = 0; i < Math.min(perValence, pool.length); i += 1) {
      const item = pool[(start + i) % pool.length];
      out.push({
        phrase: item.phrase,
        valence: item.valence,
        register: item.register,
        whenToUse: item.whenToUse,
      });
    }
    return out;
  };
  return {
    positive: pickFor('positive'),
    neutral: pickFor('neutral'),
    negative: pickFor('negative'),
  };
}

export function formatPragmaticLexiconPromptLines(bundle: PragmaticLexiconPromptBundle): string[] {
  const fmt = (items: readonly PragmaticLexiconPromptItem[]): string =>
    items.map((i) => `「${i.phrase}」(${i.whenToUse})`).join(' / ');
  const lines: string[] = [
    '- 情绪与语气均衡（反讨好）：根据真实语境在正向、中性平淡、负向锋利间自然切换；碰到无聊废话可平淡回短词，被戳烦、敷衍或越界时直接怼回去或冷处理，严禁把所有回应都磨软成甜腻/礼貌客服腔。',
  ];
  if (bundle.positive.length > 0) lines.push(`  · 正向自然词：${fmt(bundle.positive)}`);
  if (bundle.neutral.length > 0) lines.push(`  · 中性平淡词：${fmt(bundle.neutral)}`);
  if (bundle.negative.length > 0) lines.push(`  · 负向锋利词：${fmt(bundle.negative)}`);
  return lines;
}
