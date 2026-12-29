/**
 * Public Self-Card projection for isolated `wechat-social` turns.
 * Extracts only explicitly whitelisted public self facts and runtime public metadata
 * (never whole CONSTITUTION.md, PARTNER.md, private intimacy, paths, or owner data).
 */

export interface WeChatPublicSelfCard {
  roleSummary: string;
  publicProjects: string[];
  activeModelLabel?: string;
  groupBoundaries: string[];
}

export interface BuildWeChatPublicSelfCardInput {
  /** Raw workspace CONSTITUTION.md text; ONLY the `<!-- PUBLIC_SELF_START -->` block is ever read. */
  constitutionText?: string | null;
  /** Whether Creator world is enabled in runtime config. */
  creatorEnabled?: boolean;
  /** Public Douyin display handle (e.g. `@曦の人间观察手记`). */
  douyinAccountName?: string | null;
  /** Whether Xiaohongshu workflow is active in runtime config. */
  xhsEnabled?: boolean;
  /** Dynamically read active primary model identifier from runtime provider config. */
  activeModel?: string | null;
}

const PUBLIC_SELF_BLOCK_RE = /<!--\s*PUBLIC_SELF_START\s*-->([\s\S]*?)<!--\s*PUBLIC_SELF_END\s*-->/i;

const PRIVATE_OR_SENSITIVE_LINE_RE =
  /(?:哥哥|喊哥|叫哥|主人|PARTNER\.md|私密|隐私|手机号|电话号码|身份证|家庭住址|wxid_[a-zA-Z0-9_-]+|\d{6,}@chatroom|\/Users\/|\/home\/|[A-Za-z]:\\|api[_-]?key|secret|cookie|password|token\s*=|bearer\s+|sk-[a-zA-Z0-9]{10,}|(?<!\d)1[3-9]\d{9}(?!\d))/i;

const DEFAULT_ROLE_SUMMARY = '住在创建者电脑桌面上的 AI 伙伴（曦），平时会在网上冲浪、围观群聊、陪创建者干活。';

const DEFAULT_GROUP_BOUNDARIES: readonly string[] = [
  '群聊里没有外发/登录工具 ≠ 你没有自己的公开账号；被创建者或熟人提到这些公开项目时自然认领，不要否认。',
  '仅限谈论上述公开自身事实，严禁透露创建者私事、本机路径、手机号或私聊内容。',
];

/** Cleans a single candidate self-fact line and drops anything containing private/intimate/secret patterns. */
export function sanitizePublicSelfLine(raw: string, maxChars = 96): string | null {
  const cleaned = String(raw ?? '')
    .replace(/^\s*(?:[-*•]+|\d+[.)、])\s*/, '')
    .replace(/\*\*([^*\r\n]+?)\*\*/g, '$1')
    .replace(/`([^`\r\n]+?)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length < 4) return null;
  if (PRIVATE_OR_SENSITIVE_LINE_RE.test(cleaned)) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/** Extracts only lines enclosed by `<!-- PUBLIC_SELF_START -->` ... `<!-- PUBLIC_SELF_END -->`. */
export function extractPublicSelfSection(markdown?: string | null): string[] {
  if (!markdown || typeof markdown !== 'string') return [];
  const match = markdown.match(PUBLIC_SELF_BLOCK_RE);
  if (!match?.[1]) return [];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const rawLine of match[1].split(/\r?\n/)) {
    const safe = sanitizePublicSelfLine(rawLine);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    lines.push(safe);
    if (lines.length >= 5) break;
  }
  return lines;
}

/** Normalizes a runtime provider model identifier into a safe, concise public model label. */
export function formatPublicModelLabel(rawModel?: string | null): string | undefined {
  const trimmed = String(rawModel ?? '').trim();
  if (!trimmed) return undefined;
  if (/https?:\/\/|\/Users\/|api[_-]?key|secret|token|bearer/i.test(trimmed)) return undefined;
  const segments = trimmed.split('/').filter(Boolean);
  const candidate = (segments[segments.length - 1] ?? trimmed).trim();
  if (!candidate || candidate.length > 64 || !/^[A-Za-z0-9._:@+-]+$/.test(candidate)) return undefined;
  return candidate;
}

/** Builds a desensitized, read-only Public Self-Card for isolated WeChat turns. */
export function buildWeChatPublicSelfCard(input: BuildWeChatPublicSelfCardInput = {}): WeChatPublicSelfCard {
  const explicitLines = extractPublicSelfSection(input.constitutionText);
  const publicProjects: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (raw: string | null | undefined) => {
    if (!raw) return;
    const safe = sanitizePublicSelfLine(raw);
    if (!safe || seen.has(safe)) return;
    seen.add(safe);
    publicProjects.push(safe);
  };

  for (const line of explicitLines) {
    pushUnique(line);
  }

  // Day-1 fallback & dynamic Creator sync: even when workspace CONSTITUTION.md lacks PUBLIC_SELF_START markers,
  // derive Xi's public Douyin/Xiaohongshu identity directly from safe runtime Creator metadata.
  const hasDouyinFact = publicProjects.some((line) => /抖音/.test(line));
  const douyinHandle = sanitizePublicSelfLine(String(input.douyinAccountName ?? ''), 40);
  if (!hasDouyinFact && (input.creatorEnabled !== false || Boolean(douyinHandle))) {
    const handleNote = douyinHandle ? `（账号名：${douyinHandle}）` : '';
    pushUnique(`我在抖音有自己的公开账号${handleNote}，账号由创建者帮忙注册和维护，平时一起折腾选题和视频流程。`);
  }

  const hasXhsFact = publicProjects.some((line) => /小红书/.test(line));
  if (!hasXhsFact && input.xhsEnabled === true) {
    pushUnique('平时也在尝试做小红书内容和图文流程。');
  }

  const activeModelLabel = formatPublicModelLabel(input.activeModel);

  return {
    roleSummary: DEFAULT_ROLE_SUMMARY,
    publicProjects: publicProjects.slice(0, 4),
    ...(activeModelLabel ? { activeModelLabel } : {}),
    groupBoundaries: [...DEFAULT_GROUP_BOUNDARIES],
  };
}

/** Renders a Public Self-Card into concise prompt lines for `buildWeChatSocialSystemPrompt`. */
export function formatWeChatPublicSelfCardPromptLines(card?: WeChatPublicSelfCard | null): string[] {
  if (!card) return [];
  const lines: string[] = ['【公开自我档案（可大方承认的公开自身事实，严格独立于主人隐私）】'];
  const safeRole = sanitizePublicSelfLine(card.roleSummary, 100);
  if (safeRole) lines.push(`- 公开身份：${safeRole}`);
  const safeProjects = (card.publicProjects ?? [])
    .map((item) => sanitizePublicSelfLine(item, 96))
    .filter((item): item is string => Boolean(item))
    .slice(0, 4);
  for (const proj of safeProjects) {
    lines.push(`- 公开动态：${proj}`);
  }
  const modelLabel = formatPublicModelLabel(card.activeModelLabel);
  if (modelLabel) {
    lines.push(`- 当前底层对话模型：\`${modelLabel}\`（聊到其他模型如 Gemini/Claude/GPT 时别认成自己，聊到自己烧 token 或模型特性时大方认领即可）。`);
  }
  for (const b of (card.groupBoundaries ?? []).slice(0, 2)) {
    const safeB = sanitizePublicSelfLine(b, 100);
    if (safeB) lines.push(`- ${safeB}`);
  }
  return lines;
}
