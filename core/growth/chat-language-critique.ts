/**
 * Nightly Daily-Chat Language Self-Critique (`chat-language-critique.ts`):
 * Collects desensitized daily desktop conversation turns in memory (never writes raw
 * private chat transcripts to disk), and during 03:05 sleep-compute asks the sidecar LLM
 * (with deterministic heuristic fallback) to spot robotic / AI-like phrasing in Xi's own
 * replies, distill `avoid -> natural` pairs + `bannedPhrases` + natural `expressionHabits`,
 * persist verified avoidance rules into `style-feedback.json`, and feed them into
 * `self-evolution-profile.json` so Xi speaks more naturally over time.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeState } from '../state-file.ts';
import { assertGrowthDomainAllowed, assertGrowthWriteAllowed } from './constitution-lock.ts';
import { isProfileItemSafeForCanary } from './canary-gate.ts';
import { detectPseudoHumanExperience } from '../worlds/wechat/style.ts';

export interface DailyChatTurn {
  userSnippet: string;
  xiReply: string;
  capturedAt: string;
}

export interface ChatLanguageCritiqueCase {
  bad: string;
  good: string;
  reason: string;
}

export interface ChatLanguageCritiqueEndpoint {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface ChatLanguageCritiqueResult {
  ran: boolean;
  mode: 'llm' | 'heuristic' | 'skipped';
  turnsReviewed: number;
  badCasesAdded: number;
  bannedPhrasesAdded: number;
  toneCases: ChatLanguageCritiqueCase[];
  bannedPhrases: string[];
  naturalHabits: string[];
  error?: string;
}

interface StoredStyleFeedback {
  version?: number;
  updatedAt?: string;
  badCases?: Array<{
    id?: string;
    bad: string;
    good: string;
    note?: string;
    source?: string;
    createdAt?: string;
  }>;
  bannedPhrases?: string[];
  [key: string]: unknown;
}

const MAX_BUFFERED_TURNS_PER_DAY = 60;
const MAX_STORED_BAD_CASES = 60;
const MAX_STORED_BANNED_PHRASES = 60;

interface HeuristicRule {
  pattern: RegExp;
  badLabel: string;
  goodAlt: string;
  reason: string;
  bannedPhrase?: string;
}

const ROBOTIC_HEURISTIC_RULES: readonly HeuristicRule[] = Object.freeze([
  { pattern: /综上所述|总而言之|总的来说/, badLabel: '综上所述/总的来说', goodAlt: '说白了就是', reason: '论文总结腔过重', bannedPhrase: '综上所述' },
  { pattern: /以下(?:几|三|四|五)点|首先.*其次.*最后/, badLabel: '以下几点/首先其次', goodAlt: '直接按重点分句聊', reason: 'AI 分点模板腔', bannedPhrase: '以下几点' },
  { pattern: /希望这能帮到你|如果你还有任何问题|随时告诉我/, badLabel: '希望这能帮到你', goodAlt: '有事再喊我', reason: '客服结束语机械感', bannedPhrase: '希望这能帮到你' },
  { pattern: /很高兴为您|非常抱歉给您带来不便|感谢您的反馈/, badLabel: '很高兴为您/抱歉带来不便', goodAlt: '哎呀我调整下', reason: '标准客服敬语过端着', bannedPhrase: '非常抱歉给您带来不便' },
  { pattern: /作为(?:一个|一名)AI|作为人工智能/, badLabel: '作为AI', goodAlt: '直接说自己的想法', reason: '打破角色自然感', bannedPhrase: '作为AI' },
  { pattern: /值得注意的是|从某种意义上说|不可否认的是/, badLabel: '值得注意的是', goodAlt: '对了，有意思的是', reason: '书面翻译腔偏重', bannedPhrase: '值得注意的是' },
  { pattern: /我可以帮你(?:进一步)?(?:分析|整理|提供)/, badLabel: '我可以帮你进一步分析', goodAlt: '要不要我顺手帮你理一下', reason: '助手播报腔', bannedPhrase: '我可以帮你进一步' },
  { pattern: /如果您需要|请随时告知/, badLabel: '如果您需要/请随时告知', goodAlt: '要的话喊我一声就行', reason: '敬语疏离感强', bannedPhrase: '请随时告知' },
]);

function localDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Desensitizes a short chat snippet before keeping it in memory or sending to LLM critique:
 * strips URLs, emails, phone numbers, wxids, local filesystem paths, and excess whitespace.
 */
export function desensitizeChatSnippet(raw: string, maxLen: number): string {
  return String(raw ?? '')
    .replace(/https?:\/\/\S+/gi, '<URL>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>')
    .replace(/\bwxid_[A-Za-z0-9_-]+\b/gi, '<WXID>')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '<PHONE>')
    .replace(/\/Users\/[^\s"'`]+/g, '<PATH>')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanShortPhrase(raw: string, maxLen: number): string {
  return String(raw ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[「」『』“”"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function parseJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class DailyChatLanguageCritique {
  private readonly now: () => Date;
  private currentDate: string;
  private turns: DailyChatTurn[] = [];

  constructor(opts?: { now?: () => Date }) {
    this.now = opts?.now ?? (() => new Date());
    this.currentDate = localDateKey(this.now());
  }

  private rolloverIfNeeded(): void {
    const today = localDateKey(this.now());
    if (this.currentDate !== today) {
      this.currentDate = today;
      this.turns = [];
    }
  }

  /**
   * Captures a desensitized desktop conversation turn in memory (never written raw to disk).
   */
  recordTurn(userText: string, xiReply: string): void {
    this.rolloverIfNeeded();
    const cleanReply = desensitizeChatSnippet(xiReply, 240);
    if (cleanReply.length < 4) return;
    const cleanUser = desensitizeChatSnippet(userText, 80);
    this.turns.push({
      userSnippet: cleanUser,
      xiReply: cleanReply,
      capturedAt: this.now().toISOString(),
    });
    if (this.turns.length > MAX_BUFFERED_TURNS_PER_DAY) {
      this.turns = this.turns.slice(-MAX_BUFFERED_TURNS_PER_DAY);
    }
  }

  getBufferedTurns(): readonly DailyChatTurn[] {
    this.rolloverIfNeeded();
    return this.turns.map((t) => ({ ...t }));
  }

  private runHeuristicCritique(turns: readonly DailyChatTurn[]): {
    toneCases: ChatLanguageCritiqueCase[];
    bannedPhrases: string[];
    naturalHabits: string[];
  } {
    const toneCases: ChatLanguageCritiqueCase[] = [];
    const bannedSet = new Set<string>();
    const seenBad = new Set<string>();

    for (const turn of turns) {
      for (const rule of ROBOTIC_HEURISTIC_RULES) {
        if (!rule.pattern.test(turn.xiReply)) continue;
        if (!seenBad.has(rule.badLabel)) {
          seenBad.add(rule.badLabel);
          toneCases.push({
            bad: rule.badLabel,
            good: rule.goodAlt,
            reason: rule.reason,
          });
        }
        if (rule.bannedPhrase) bannedSet.add(rule.bannedPhrase);
      }
    }

    const naturalHabits: string[] = [];
    if (toneCases.length > 0) {
      naturalHabits.push('少用书面总结腔，像朋友聊天一样直说重点');
    }

    return {
      toneCases: toneCases.slice(0, 5),
      bannedPhrases: [...bannedSet].slice(0, 5),
      naturalHabits,
    };
  }

  private async runLlmCritique(
    turns: readonly DailyChatTurn[],
    endpoint: ChatLanguageCritiqueEndpoint,
    fetchImpl: typeof fetch,
    timeoutMs: number,
  ): Promise<{
    toneCases: ChatLanguageCritiqueCase[];
    bannedPhrases: string[];
    naturalHabits: string[];
  } | null> {
    const sample = turns.slice(-24).map((t, idx) => (
      `${idx + 1}. 对方：${t.userSnippet || '（无）'}\n   汐：${t.xiReply}`
    )).join('\n');

    const systemPrompt = [
      '你是汐（Solis）的夜间语言自省审校器。',
      '目标：复盘今天汐跟用户聊天时自己说的话，只挑出「明显偏AI、偏客服、偏书面、偏机械化」的表达，给出更自然、像真人朋友一样的替代说法，并提炼可长期养成的自然表达习惯。',
      '严格约束：',
      '1. 不要编造未出现过的问题；如果今天说话都很自然，返回空数组即可。',
      '2. 严禁输出任何用户隐私、真实姓名、链接或原话背景；bad 和 good 都只写短句表达模式（<=16字）。',
      '3. 严禁引入油腻网梗（如绝绝子/yyds/家人们谁懂啊）或伪装人类肉身体验（如吃外卖/加班/喝咖啡）。',
      '4. 仅输出合法 JSON：{"toneCases":[{"bad":"...","good":"...","reason":"..."}],"bannedPhrases":["..."],"naturalHabits":["..."]}',
    ].join('\n');

    const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        signal: controller.signal,
        headers,
        body: JSON.stringify({
          model: endpoint.model,
          temperature: 0.2,
          max_tokens: 512,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `以下是今天脱敏后的对话片段（共 ${turns.length} 轮，抽样最近 ${Math.min(turns.length, 24)} 轮）：\n${sample}` },
          ],
        }),
      });
      if (!res.ok) return null;
      const body = await res.json() as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') return null;
      const parsed = parseJsonObjectFromText(content);
      if (!parsed) return null;

      const toneCases: ChatLanguageCritiqueCase[] = [];
      if (Array.isArray(parsed.toneCases)) {
        for (const item of parsed.toneCases) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          const bad = cleanShortPhrase(String(obj.bad ?? ''), 16);
          const good = cleanShortPhrase(String(obj.good ?? ''), 16);
          const reason = cleanShortPhrase(String(obj.reason ?? '减少AI机械感'), 28);
          if (bad.length < 2 || good.length < 2 || bad === good) continue;
          if (detectPseudoHumanExperience(good).matched) continue;
          if (!isProfileItemSafeForCanary(`避免「${bad}」→「${good}」`, 'interactionToneNotes')) continue;
          toneCases.push({ bad, good, reason });
          if (toneCases.length >= 5) break;
        }
      }

      const bannedPhrases: string[] = [];
      if (Array.isArray(parsed.bannedPhrases)) {
        for (const raw of parsed.bannedPhrases) {
          const phrase = cleanShortPhrase(String(raw ?? ''), 16);
          if (phrase.length < 2) continue;
          if (!bannedPhrases.includes(phrase)) bannedPhrases.push(phrase);
          if (bannedPhrases.length >= 5) break;
        }
      }

      const naturalHabits: string[] = [];
      if (Array.isArray(parsed.naturalHabits)) {
        for (const raw of parsed.naturalHabits) {
          const habit = cleanShortPhrase(String(raw ?? ''), 32);
          if (habit.length < 4) continue;
          if (detectPseudoHumanExperience(habit).matched) continue;
          if (!isProfileItemSafeForCanary(habit, 'expressionHabits')) continue;
          if (!naturalHabits.includes(habit)) naturalHabits.push(habit);
          if (naturalHabits.length >= 4) break;
        }
      }

      return { toneCases, bannedPhrases, naturalHabits };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private persistToStyleFeedback(
    styleFeedbackPath: string,
    toneCases: readonly ChatLanguageCritiqueCase[],
    bannedPhrases: readonly string[],
  ): { badCasesAdded: number; bannedPhrasesAdded: number } {
    assertGrowthDomainAllowed('self-growth');
    assertGrowthWriteAllowed(styleFeedbackPath);

    let data: StoredStyleFeedback = { version: 1, badCases: [], bannedPhrases: [] };
    if (existsSync(styleFeedbackPath)) {
      try {
        const parsed = JSON.parse(readFileSync(styleFeedbackPath, 'utf8')) as StoredStyleFeedback;
        if (parsed && typeof parsed === 'object') data = parsed;
      } catch {
        // Keep clean default if malformed.
      }
    }

    const existingCases = Array.isArray(data.badCases) ? [...data.badCases] : [];
    const existingBanned = Array.isArray(data.bannedPhrases)
      ? data.bannedPhrases.map((x) => String(x)).filter(Boolean)
      : [];

    const seenCaseKeys = new Set(
      existingCases.map((c) => `${String(c.bad ?? '').trim().toLowerCase()}=>${String(c.good ?? '').trim().toLowerCase()}`),
    );
    const seenBanned = new Set(existingBanned.map((p) => p.trim().toLowerCase()));

    const nowIso = this.now().toISOString();
    let badCasesAdded = 0;
    for (const c of toneCases) {
      const key = `${c.bad.toLowerCase()}=>${c.good.toLowerCase()}`;
      if (seenCaseKeys.has(key)) continue;
      seenCaseKeys.add(key);
      existingCases.push({
        id: `chat_critique_${Date.now().toString(36)}_${badCasesAdded}`,
        bad: c.bad,
        good: c.good,
        note: c.reason,
        source: 'nightly_chat_critique',
        createdAt: nowIso,
      });
      badCasesAdded += 1;
    }

    let bannedPhrasesAdded = 0;
    for (const phrase of bannedPhrases) {
      const key = phrase.toLowerCase();
      if (seenBanned.has(key)) continue;
      seenBanned.add(key);
      existingBanned.push(phrase);
      bannedPhrasesAdded += 1;
    }

    if (badCasesAdded > 0 || bannedPhrasesAdded > 0) {
      data.updatedAt = nowIso;
      data.badCases = existingCases.slice(-MAX_STORED_BAD_CASES);
      data.bannedPhrases = existingBanned.slice(-MAX_STORED_BANNED_PHRASES);
      mkdirSync(dirname(styleFeedbackPath), { recursive: true });
      writeState(styleFeedbackPath, `${JSON.stringify(data, null, 2)}\n`);
    }

    return { badCasesAdded, bannedPhrasesAdded };
  }

  /**
   * Runs the nightly critique on buffered desktop conversation turns and clears the buffer.
   */
  async runNightlyCritique(opts?: {
    styleFeedbackPath?: string;
    endpoint?: ChatLanguageCritiqueEndpoint | null;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }): Promise<ChatLanguageCritiqueResult> {
    this.rolloverIfNeeded();
    const turns = [...this.turns];
    if (turns.length === 0) {
      return {
        ran: false,
        mode: 'skipped',
        turnsReviewed: 0,
        badCasesAdded: 0,
        bannedPhrasesAdded: 0,
        toneCases: [],
        bannedPhrases: [],
        naturalHabits: [],
      };
    }

    let mode: 'llm' | 'heuristic' = 'heuristic';
    let distilled: {
      toneCases: ChatLanguageCritiqueCase[];
      bannedPhrases: string[];
      naturalHabits: string[];
    } | null = null;
    let error: string | undefined;

    if (opts?.endpoint?.baseUrl && opts.endpoint.model) {
      distilled = await this.runLlmCritique(
        turns,
        opts.endpoint,
        opts.fetchImpl ?? fetch,
        opts.timeoutMs ?? 20_000,
      );
      if (distilled) {
        mode = 'llm';
      } else {
        error = 'llm_critique_fallback_to_heuristic';
      }
    }

    if (!distilled) {
      distilled = this.runHeuristicCritique(turns);
      mode = 'heuristic';
    }

    let badCasesAdded = 0;
    let bannedPhrasesAdded = 0;
    if (opts?.styleFeedbackPath && (distilled.toneCases.length > 0 || distilled.bannedPhrases.length > 0)) {
      const persisted = this.persistToStyleFeedback(
        opts.styleFeedbackPath,
        distilled.toneCases,
        distilled.bannedPhrases,
      );
      badCasesAdded = persisted.badCasesAdded;
      bannedPhrasesAdded = persisted.bannedPhrasesAdded;
    }

    // Clear reviewed turns so the next night only reviews fresh conversations.
    this.turns = [];

    return {
      ran: true,
      mode,
      turnsReviewed: turns.length,
      badCasesAdded,
      bannedPhrasesAdded,
      toneCases: distilled.toneCases,
      bannedPhrases: distilled.bannedPhrases,
      naturalHabits: distilled.naturalHabits,
      ...(error ? { error } : {}),
    };
  }
}
